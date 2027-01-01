import { afterEach, beforeEach, describe, expect, test } from "vitest";
import os from "os";
import path from "path";
import { promises as fs } from "fs";
import { commitEffectResult, SHELL_OUTPUT_IN_VALUE_MAX_BYTES } from "../commitEffectResult";
import { runTaskIntrinsic } from "../intrinsics/task";
import type { DefinedTask } from "../types";
import { EffectRequestedError } from "../exceptions";
import { buildTaskContext, createTestRun } from "./testHelpers";
import { readTaskResult } from "../../storage/tasks";

// Issue #2130: a shell effect resolved as ok hands its posted stdout and
// stderr to the process in the value, as a failed one already does.

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "babysitter-shell-output-"));
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

const task: DefinedTask<{ kind: string }, unknown> = {
  id: "shell-output-task",
  async build(args) {
    return { kind: args.kind, title: "shell-output" };
  },
};

let runCounter = 0;

async function request(kind = "shell") {
  runCounter += 1;
  const { runDir, runId } = await createTestRun(tmpRoot, `run-shell-output-${runCounter}`);
  const context = await buildTaskContext(runDir, runId);
  try {
    await runTaskIntrinsic({ task, args: { kind }, context });
  } catch (error) {
    if (error instanceof EffectRequestedError) {
      return { runDir, runId, kind, effectId: error.action.effectId };
    }
    throw error;
  }
  throw new Error("Expected EffectRequestedError");
}

/** What the process receives for the effect when the run is replayed. */
async function replayed(effect: { runDir: string; runId: string; kind: string }) {
  const context = await buildTaskContext(effect.runDir, effect.runId);
  return await runTaskIntrinsic({ task, args: { kind: effect.kind }, context });
}

describe("stdout and stderr of a shell effect resolved as ok", () => {
  test("reach the process in the value", async () => {
    const effect = await request();

    await commitEffectResult({
      runDir: effect.runDir,
      effectId: effect.effectId,
      result: { status: "ok", value: { exitCode: 0 }, stdout: "hello\n", stderr: "" },
    });

    const expected = { exitCode: 0, stdout: "hello\n", stderr: "" };
    expect((await readTaskResult(effect.runDir, effect.effectId))?.value).toEqual(expected);
    expect(await replayed(effect)).toEqual(expected);
  });

  test("do not replace a field that the value defines itself", async () => {
    const effect = await request();
    await commitEffectResult({
      runDir: effect.runDir,
      effectId: effect.effectId,
      result: { status: "ok", value: { exitCode: 0, stdout: "from the value", stderr: null }, stdout: "from the file", stderr: "from the file" },
    });
    expect(await replayed(effect)).toEqual({ exitCode: 0, stdout: "from the value", stderr: null });
  });

  test("leave a value that is not an object, a post without output, and other kinds as posted", async () => {
    const text = await request();
    await commitEffectResult({ runDir: text.runDir, effectId: text.effectId, result: { status: "ok", value: "plain text", stdout: "from the file" } });
    expect(await replayed(text)).toBe("plain text");

    const list = await request();
    await commitEffectResult({ runDir: list.runDir, effectId: list.effectId, result: { status: "ok", value: [1, 2], stdout: "from the file" } });
    expect(await replayed(list)).toEqual([1, 2]);

    const noOutput = await request();
    await commitEffectResult({ runDir: noOutput.runDir, effectId: noOutput.effectId, result: { status: "ok", value: { exitCode: 0 } } });
    expect(await replayed(noOutput)).toEqual({ exitCode: 0 });

    const node = await request("node");
    await commitEffectResult({ runDir: node.runDir, effectId: node.effectId, result: { status: "ok", value: { doubled: 4 }, stdout: "from the file" } });
    expect(await replayed(node)).toEqual({ doubled: 4 });
  });

  test("are not copied and not cut above the limit; the value says so and the file holds everything", async () => {
    const effect = await request();
    const atLimit = "a".repeat(SHELL_OUTPUT_IN_VALUE_MAX_BYTES);
    const aboveLimit = "b".repeat(SHELL_OUTPUT_IN_VALUE_MAX_BYTES + 1);

    await commitEffectResult({
      runDir: effect.runDir,
      effectId: effect.effectId,
      result: { status: "ok", value: { exitCode: 0 }, stdout: aboveLimit, stderr: atLimit },
    });

    const value = (await replayed(effect)) as Record<string, unknown>;
    expect(value.exitCode).toBe(0);
    expect(value.stdout).toBeUndefined();
    expect(value.stderr).toBe(atLimit);
    const note = value.outputOmitted as Record<string, string>;
    expect(Object.keys(note)).toEqual(["stdout"]);
    expect(note.stdout).toContain(`${SHELL_OUTPUT_IN_VALUE_MAX_BYTES + 1} bytes`);
    expect(note.stdout).toContain(`tasks/${effect.effectId}/stdout.log`);
    const stdoutFile = path.join(effect.runDir, "tasks", effect.effectId, "stdout.log");
    expect((await fs.readFile(stdoutFile, "utf8")).length).toBe(aboveLimit.length);
  });

  test("count bytes, not characters, against the limit", async () => {
    const effect = await request();
    const twoBytesEach = "é".repeat(SHELL_OUTPUT_IN_VALUE_MAX_BYTES / 2 + 1);
    await commitEffectResult({
      runDir: effect.runDir,
      effectId: effect.effectId,
      result: { status: "ok", value: { exitCode: 0 }, stdout: twoBytesEach },
    });
    const value = (await replayed(effect)) as Record<string, unknown>;
    expect(value.stdout).toBeUndefined();
    expect(value.outputOmitted).toBeDefined();
  });
});
