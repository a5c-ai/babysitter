/** Shared stop-hook handler: common 9-step sequence for ALL stop hooks. */
import * as path from "node:path";
import { resolveRunsDir, crossSubagentsEnabled } from "../../config";
import {
  getSessionFilePath,
  readSessionFile,
  sessionFileExists,
} from "../../session/parse";
import { extractPromiseTag } from "../../session/transcript";
import type { SessionState } from "../../session/types";
import {
  getCurrentTimestamp,
  updateIterationTimes,
  writeSessionFile,
} from "../../session/write";
import { findLastLifecycleEventType } from "../../runtime/runLifecycleState";
import { loadJournal } from "../../storage/journal";
import type { JournalEvent } from "../../storage/types";
import type { HookHandlerArgs } from "../types";
import { recoverFirstMissingSession } from "./stopHookRecovery";
import {
  appendStopHookEvent,
  markSessionInactive,
  createHookLogger,
  type HookLogger,
  parseHookInput,
  readStdin,
  safeStr,
} from "./utils";
import { resolveHookRunState, type HookRunStateSummary } from "./runState";
import {
  parseAssistantStopState,
  resolveBoundRunDir,
  resolveStopHookRunState,
  type StopHookRunStateDetails,
} from "./stopHookContinuation";
import { resolveExternalAgentEffectsForStopHook } from "./externalAgentEffect";

export interface StopHookCommonResult {
  shouldContinue: boolean;
  exitCode: number;
  exitReason?: string;
  sessionId: string;
  filePath: string;
  state: SessionState;
  prompt: string;
  runStateDetails?: StopHookRunStateDetails;
  runStateSummary?: HookRunStateSummary;
  hasPromise: boolean;
  promiseValue: string | null;
  resolvedPluginRoot: string;
  runsDir: string;
  updatedTimes: number[];
  nextIteration: number;
  log: HookLogger;
}

export interface StopHookCommonOptions {
  harness: string;
  logLabel?: string;
  sessionIdFields: string[];
  resolveSessionIdFallback?: () => string | undefined;
  responseFields?: string[];
  pluginRootEnvVars?: string[];
  useDetailedRunState?: boolean;
  resolveStateDir: (args: HookHandlerArgs) => string;
}

interface StopHookBackoffResult {
  effectId?: string;
  fireCount?: number;
  delaySeconds?: number;
  interrupted?: boolean;
}

const DEFAULT_BACKOFF_BASE_SECONDS = 10;
const DEFAULT_BACKOFF_CAP_SECONDS = 300;
const MAX_BACKOFF_POLL_SECONDS = 1;

function parsePositiveNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function computeBackoffDelaySeconds(fireCount: number): number {
  const base = parsePositiveNumberEnv(
    "BABYSITTER_HOOK_BACKOFF_BASE",
    DEFAULT_BACKOFF_BASE_SECONDS,
  );
  const cap = parsePositiveNumberEnv(
    "BABYSITTER_HOOK_BACKOFF_CAP",
    DEFAULT_BACKOFF_CAP_SECONDS,
  );
  const delay = base * (3 ** Math.max(0, fireCount));
  return Math.min(delay, cap);
}

function countPriorStopHookFires(events: JournalEvent[], effectId: string): number {
  let latestRequestIndex = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const data = event.data as Record<string, unknown> | undefined;
    if (event.type === "EFFECT_REQUESTED" && data?.effectId === effectId) {
      latestRequestIndex = index;
      break;
    }
  }
  if (latestRequestIndex < 0) return 0;

  let count = 0;
  for (let index = latestRequestIndex + 1; index < events.length; index += 1) {
    const event = events[index];
    const data = event.data as Record<string, unknown> | undefined;
    if (
      (event.type === "EFFECT_RESOLVED" || event.type === "EFFECT_CANCELLED")
      && data?.effectId === effectId
    ) {
      return 0;
    }
    if (event.type === "STOP_HOOK_INVOKED" && data?.effectId === effectId) {
      count += 1;
    }
  }
  return count;
}

function isEffectStillPending(events: JournalEvent[], effectId: string): boolean {
  let pending = false;
  for (const event of events) {
    const data = event.data as Record<string, unknown> | undefined;
    if (event.type === "RUN_COMPLETED" || event.type === "RUN_HALTED" || event.type === "RUN_FAILED") {
      pending = false;
    }
    if (event.type === "EFFECT_REQUESTED" && data?.effectId === effectId) {
      pending = true;
    }
    if (
      (event.type === "EFFECT_RESOLVED" || event.type === "EFFECT_CANCELLED")
      && data?.effectId === effectId
    ) {
      pending = false;
    }
  }
  return pending;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function applyStopHookBackoff(args: {
  runDir: string;
  effectId?: string;
  runState: string;
  log: HookLogger;
}): Promise<StopHookBackoffResult> {
  if (args.runState !== "waiting" || !args.effectId) {
    return {};
  }

  let events: JournalEvent[];
  try {
    events = await loadJournal(args.runDir);
  } catch {
    return { effectId: args.effectId };
  }

  const lastLifecycleEventType = findLastLifecycleEventType(events);
  if (lastLifecycleEventType === "RUN_COMPLETED" || lastLifecycleEventType === "RUN_HALTED" || lastLifecycleEventType === "RUN_FAILED") {
    return {};
  }

  const fireCount = countPriorStopHookFires(events, args.effectId);
  const plannedDelaySeconds = computeBackoffDelaySeconds(fireCount);
  const startedAt = Date.now();
  let interrupted = false;

  while ((Date.now() - startedAt) / 1000 < plannedDelaySeconds) {
    const remainingMs = plannedDelaySeconds * 1000 - (Date.now() - startedAt);
    const pollSeconds = Math.min(MAX_BACKOFF_POLL_SECONDS, Math.max(0.001, plannedDelaySeconds / 10));
    await sleep(Math.min(pollSeconds * 1000, Math.max(0, remainingMs)));
    try {
      const latestEvents = await loadJournal(args.runDir);
      if (!isEffectStillPending(latestEvents, args.effectId)) {
        interrupted = true;
        break;
      }
    } catch {
      break;
    }
  }

  const actualDelaySeconds = Math.min(
    plannedDelaySeconds,
    Math.max(0, (Date.now() - startedAt) / 1000),
  );
  args.log.info(
    `Stop-hook backoff applied for effect ${args.effectId}: planned=${plannedDelaySeconds}s actual=${actualDelaySeconds}s count=${fireCount}`,
  );
  return {
    effectId: args.effectId,
    fireCount,
    delaySeconds: interrupted ? actualDelaySeconds : plannedDelaySeconds,
    interrupted,
  };
}

function resolveSessionIdFromInput(
  hookInput: Record<string, unknown>,
  fields: string[],
  fallback?: () => string | undefined,
): string {
  for (const field of fields) {
    const value = safeStr(hookInput, field);
    if (value) return value;
  }
  // Try AGENT_SESSION_ID as universal fallback
  if (process.env.AGENT_SESSION_ID) {
    return process.env.AGENT_SESSION_ID;
  }
  if (fallback) {
    return fallback() ?? "";
  }
  return "";
}

export async function handleStopHookCommon(
  args: HookHandlerArgs,
  options: StopHookCommonOptions,
): Promise<StopHookCommonResult> {
  const { verbose } = args;
  const log = createHookLogger(options.logLabel ?? `babysitter-${options.harness}-stop-hook`);
  log.info(`handleStopHook started (${options.harness})`);
  // Read stdin
  let rawInput: string;
  if (args.stdinPayload !== undefined) {
    rawInput = args.stdinPayload;
  } else {
    try {
      rawInput = await readStdin();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn(`stdin read error: ${msg}`);
      if (verbose) {
        process.stderr.write(`[hook:run stop] stdin read error: ${msg}\n`);
      }
      process.stdout.write("{}\n");
      return makeExit(log, 0, "stdin_error");
    } finally {
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
      }
    }
  }
  const hookInput = parseHookInput(rawInput);
  log.info("Hook input received");
  // Get sessionId
  const sessionId = resolveSessionIdFromInput(
    hookInput,
    options.sessionIdFields,
    options.resolveSessionIdFallback,
  );
  if (!sessionId) {
    log.info("No session ID — allowing exit");
    if (verbose) {
      process.stderr.write("[hook:run stop] No session ID in hook input\n");
    }
    process.stdout.write("{}\n");
    return makeExit(log, 0, "no_session_id");
  }
  log.setContext("session", sessionId);
  const pluginRoot = args.pluginRoot
    || resolvePluginRootFromEnv(options.pluginRootEnvVars ?? [])
    || "";
  const resolvedPluginRoot = pluginRoot ? path.resolve(pluginRoot) : "";
  const stateDir = options.resolveStateDir(args);
  if (!stateDir) {
    log.warn("Cannot determine state directory — allowing exit");
    if (verbose) {
      process.stderr.write("[hook:run stop] Cannot determine state directory\n");
    }
    process.stdout.write("{}\n");
    return makeExit(log, 0, "no_state_dir");
  }
  const runsDir = path.resolve(args.runsDir || resolveRunsDir());
  let activeSessionId = sessionId;
  let filePath = getSessionFilePath(stateDir, activeSessionId);
  log.info(`Checking session file at: ${filePath}`);
  // Load session state (with env fallback retry)
  let sessionFile;
  try {
    if (!(await sessionFileExists(filePath))) {
      // Retry with AGENT_SESSION_ID if the input session is stale
      const envSessionId = process.env.AGENT_SESSION_ID;
      if (envSessionId && envSessionId !== activeSessionId) {
        log.info(`Payload session ${activeSessionId} is stale; env session is ${envSessionId} — retrying lookup`);
        const retryPath = getSessionFilePath(stateDir, envSessionId);
        if (await sessionFileExists(retryPath)) {
          filePath = retryPath;
          activeSessionId = envSessionId;
          log.setContext("session", activeSessionId);
          log.info(`Found session file for env session: ${filePath}`);
        } else {
          const recovery = await recoverFirstMissingSession({
            sessionIds: [activeSessionId, envSessionId],
            stateDir,
            runsDir,
            harness: options.harness,
            log,
          });
          if (recovery.status === "recovered") {
            activeSessionId = recovery.sessionId;
            filePath = recovery.filePath;
            log.setContext("session", activeSessionId);
          } else if (recovery.status === "ambiguous" || recovery.status === "error") {
            const message = recovery.message ?? `Unable to recover missing session ${activeSessionId}`;
            log.error(message);
            process.stderr.write(`[hook:run stop] ${message}\n`);
            process.stdout.write("{}\n");
            return makeExit(log, 1, "missing_session_recovery_failed");
          } else {
            log.info(`No active loop found for session ${activeSessionId} or env session ${envSessionId} — allowing exit`);
            if (verbose) {
              process.stderr.write(`[hook:run stop] No active loop for session ${activeSessionId} or ${envSessionId}\n`);
            }
            process.stdout.write("{}\n");
            return makeExit(log, 0, "no_session_file");
          }
        }
      } else {
        const recovery = await recoverFirstMissingSession({
          sessionIds: [activeSessionId],
          stateDir,
          runsDir,
          harness: options.harness,
          log,
        });
        if (recovery.status === "recovered") {
          activeSessionId = recovery.sessionId;
          filePath = recovery.filePath;
          log.setContext("session", activeSessionId);
        } else if (recovery.status === "ambiguous" || recovery.status === "error") {
          const message = recovery.message ?? `Unable to recover missing session ${activeSessionId}`;
          log.error(message);
          process.stderr.write(`[hook:run stop] ${message}\n`);
          process.stdout.write("{}\n");
          return makeExit(log, 1, "missing_session_recovery_failed");
        } else {
          log.info(`No active loop found for session ${activeSessionId} — allowing exit`);
          if (verbose) {
            process.stderr.write(`[hook:run stop] No active loop for session ${activeSessionId}\n`);
          }
          process.stdout.write("{}\n");
          return makeExit(log, 0, "no_session_file");
        }
      }
    }
    sessionFile = await readSessionFile(filePath);
  } catch {
    log.warn(`Session file read error at ${filePath} — allowing exit`);
    process.stdout.write("{}\n");
    return makeExit(log, 0, "session_read_error");
  }
  const { state } = sessionFile;
  const prompt = sessionFile.prompt ?? "";
  if (!state.active) {
    log.info("Session is inactive — allowing exit");
    process.stdout.write("{}\n");
    return makeExit(log, 0, "session_inactive", { sessionId: activeSessionId, filePath, state, prompt, resolvedPluginRoot, runsDir });
  }
  const boundRunDir = resolveBoundRunDir(state, log);
  // Check max iterations
  if (state.maxIterations > 0 && state.iteration >= state.maxIterations) {
    if (verbose) {
      process.stderr.write(`[hook:run stop] Max iterations (${state.maxIterations}) reached\n`);
    }
    const runId = state.runId ?? "";
    if (runId) {
      const eventDir = boundRunDir || path.join(runsDir, runId);
      await appendStopHookEvent(eventDir, {
        sessionId: activeSessionId,
        iteration: state.iteration,
        decision: "approve",
        reason: "max_iterations_reached",
        runState: "",
        pendingKinds: "",
        hasPromise: false,
      }, options.harness);
    }
    await markSessionInactive(filePath, state, prompt, "max_iterations_reached");
    process.stdout.write("{}\n");
    return makeExit(log, 0, "max_iterations_reached", { sessionId: activeSessionId, filePath, state, prompt, resolvedPluginRoot, runsDir });
  }
  // Check iteration speed
  const now = getCurrentTimestamp();
  const updatedTimes =
    state.iteration >= 5
      ? updateIterationTimes(state.iterationTimes, state.lastIterationAt, now)
      : state.iterationTimes;

  // Extract promise from response
  const runId = state.runId ?? "";
  if (runId) log.setContext("run", runId);

  let hasPromise = false;
  let promiseValue: string | null = null;

  if (options.useDetailedRunState) {
    const assistantState = parseAssistantStopState(hookInput, log);
    hasPromise = assistantState.hasPromise;
    promiseValue = assistantState.promiseValue;
  } else {
    const responseFields = options.responseFields ?? ["last_response", "prompt_response"];
    for (const field of responseFields) {
      const text = safeStr(hookInput, field);
      if (text) {
        promiseValue = extractPromiseTag(text);
        hasPromise = promiseValue !== null;
        if (hasPromise) break;
      }
    }
  }

  // No runId → exit
  if (!runId) {
    log.info("No run associated with session — allowing exit");
    if (verbose) {
      process.stderr.write(`[hook:run stop] No run for session ${activeSessionId}\n`);
    }
    await markSessionInactive(filePath, state, prompt, "no_run_id");
    process.stdout.write("{}\n");
    return makeExit(log, 0, "no_run_id", { sessionId: activeSessionId, filePath, state, prompt, resolvedPluginRoot, runsDir });
  }

  // Resolve run state
  let runStateDetails: StopHookRunStateDetails | undefined;
  let runStateSummary: HookRunStateSummary | undefined;
  let runState = "";
  let completionProof = "";
  let pendingKinds = "";
  let onlyBreakpointsPending = false;
  let currentPendingEffectId: string | undefined;

  if (options.useDetailedRunState) {
    runStateDetails = await resolveStopHookRunState({
      runId,
      runsDir,
      preferredRunDir: boundRunDir,
      log,
    });
    runState = runStateDetails.runState;
    completionProof = runStateDetails.completionProof;
    pendingKinds = runStateDetails.pendingKinds;
    onlyBreakpointsPending = runStateDetails.onlyBreakpointsPending;
    currentPendingEffectId = runStateDetails.currentPendingEffectId;
  } else {
    runStateSummary = await resolveHookRunState({ runId, runsDir, log });
    runState = runStateSummary.runState;
    completionProof = runStateSummary.completionProof;
    pendingKinds = runStateSummary.pendingKinds;
    onlyBreakpointsPending = runStateSummary.onlyBreakpointsPending;
    currentPendingEffectId = runStateSummary.currentPendingEffectId;
  }

  const runEventDir = runStateDetails?.runDir || boundRunDir || path.join(runsDir, runId);

  log.info(`Run state: ${runState || "unknown"}`);
  if (completionProof) log.info("Completion proof available");
  // Check terminal conditions
  if (!runState) {
    const errorMessage = runStateDetails?.lookupError ??
      `Run ${runId} could not be resolved during the stop hook.`;
    log.error(errorMessage);
    process.stderr.write(`[hook:run stop] ${errorMessage}\n`);
    await appendStopHookEvent(runEventDir, {
      sessionId: activeSessionId,
      iteration: state.iteration,
      decision: "approve",
      reason: "run_state_unknown",
      runState,
      pendingKinds,
      hasPromise,
    }, options.harness);
    process.stdout.write("{}\n");
    return makeExit(log, options.useDetailedRunState ? 1 : 0, "run_state_unknown", { sessionId: activeSessionId, filePath, state, prompt, resolvedPluginRoot, runsDir });
  }

  if (runState === "waiting" && crossSubagentsEnabled()) {
    const externalResolution = await resolveExternalAgentEffectsForStopHook({
      runDir: runEventDir,
      workspace: process.cwd(),
      log,
    });
    if (externalResolution.attempted > 0) {
      log.info(`Resolved ${externalResolution.resolved.length} external agent effect(s) before returning to host`);
      if (options.useDetailedRunState) {
        runStateDetails = await resolveStopHookRunState({
          runId,
          runsDir,
          preferredRunDir: boundRunDir,
          log,
        });
        runState = runStateDetails.runState;
        completionProof = runStateDetails.completionProof;
        pendingKinds = runStateDetails.pendingKinds;
        onlyBreakpointsPending = runStateDetails.onlyBreakpointsPending;
        currentPendingEffectId = runStateDetails.currentPendingEffectId;
      } else {
        runStateSummary = await resolveHookRunState({ runId, runsDir, log });
        runState = runStateSummary.runState;
        completionProof = runStateSummary.completionProof;
        pendingKinds = runStateSummary.pendingKinds;
        onlyBreakpointsPending = runStateSummary.onlyBreakpointsPending;
        currentPendingEffectId = runStateSummary.currentPendingEffectId;
      }
    }
  }

  if (runState === "waiting" && onlyBreakpointsPending) {
    log.info(`Run waiting on breakpoints only (${pendingKinds}) — allowing exit`);
    if (verbose) {
      process.stderr.write("[hook:run stop] Run waiting on breakpoint(s) — allowing exit\n");
    }
    await appendStopHookEvent(runEventDir, {
      sessionId: activeSessionId,
      iteration: state.iteration,
      decision: "approve",
      reason: "breakpoint_waiting",
      runState,
      pendingKinds,
      hasPromise,
    }, options.harness);
    process.stdout.write("{}\n");
    return makeExit(log, 0, "breakpoint_waiting", { sessionId: activeSessionId, filePath, state, prompt, resolvedPluginRoot, runsDir });
  }

  if (runState === "waiting" && pendingKinds && !currentPendingEffectId) {
    log.info(`Run waiting on non-host-delegable effects only (${pendingKinds}) — allowing exit`);
    await appendStopHookEvent(runEventDir, {
      sessionId: activeSessionId,
      iteration: state.iteration,
      decision: "approve",
      reason: "external_waiting",
      runState,
      pendingKinds,
      hasPromise,
    }, options.harness);
    process.stdout.write("{}\n");
    return makeExit(log, 0, "external_waiting", { sessionId: activeSessionId, filePath, state, prompt, resolvedPluginRoot, runsDir });
  }

  if (hasPromise && completionProof && promiseValue === completionProof) {
    log.info("Promise matches completion proof — allowing exit");
    if (verbose) {
      process.stderr.write("[hook:run stop] Valid promise tag detected - run complete\n");
    }
    await appendStopHookEvent(runEventDir, {
      sessionId: activeSessionId,
      iteration: state.iteration,
      decision: "approve",
      reason: "completion_proof_matched",
      runState,
      pendingKinds,
      hasPromise,
    }, options.harness);
    await markSessionInactive(filePath, state, prompt, "completion_proof_matched");
    process.stdout.write("{}\n");
    return makeExit(log, 0, "completion_proof_matched", { sessionId: activeSessionId, filePath, state, prompt, resolvedPluginRoot, runsDir });
  }

  // Should continue → update session and return
  const nextIteration = state.iteration + 1;
  const currentTime = getCurrentTimestamp();
  const updatedState: SessionState = {
    ...state,
    iteration: nextIteration,
    lastIterationAt: currentTime,
    iterationTimes: updatedTimes,
  };

  try {
    await writeSessionFile(filePath, updatedState, prompt);
  } catch {
    if (verbose) {
      process.stderr.write("[hook:run stop] Failed to update session state\n");
    }
  }

  const backoff = await applyStopHookBackoff({
    runDir: runEventDir,
    effectId: currentPendingEffectId,
    runState,
    log,
  });

  await appendStopHookEvent(runEventDir, {
    sessionId: activeSessionId,
    iteration: state.iteration,
    decision: "block",
    reason: "continue_loop",
    runState,
    pendingKinds,
    hasPromise,
    effectId: backoff.effectId,
    hookBackoffFireCount: backoff.fireCount,
    hookBackoffDelaySeconds: backoff.delaySeconds,
    hookBackoffInterrupted: backoff.interrupted,
  }, options.harness);

  return { shouldContinue: true, exitCode: 0, sessionId: activeSessionId, filePath, state: updatedState,
    prompt, runStateDetails, runStateSummary, hasPromise, promiseValue, resolvedPluginRoot,
    runsDir, updatedTimes, nextIteration, log };
}

function resolvePluginRootFromEnv(envVars: string[]): string | undefined {
  for (const v of envVars) { if (process.env[v]) return process.env[v]; }
  return process.env.AGENT_PLUGIN_ROOT;
}

function makeExit(log: HookLogger, exitCode: number, reason: string, extra?: Partial<StopHookCommonResult>): StopHookCommonResult {
  return {
    shouldContinue: false, exitCode, exitReason: reason,
    sessionId: "", filePath: "", state: {} as SessionState, prompt: "",
    hasPromise: false, promiseValue: null, resolvedPluginRoot: "", runsDir: "",
    updatedTimes: [], nextIteration: 0, log, ...extra,
  };
}

