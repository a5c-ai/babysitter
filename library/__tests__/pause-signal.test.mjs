/**
 * The SDK pauses a run by throwing: a step or a question that has no answer yet throws an error that carries
 * `isIntrinsic`, the run stops there, the step is carried out, and the process is run again from the top with the
 * answer in place. A `catch` around a step that keeps this error takes the pause for a failure of the step.
 *
 * Each process is run here the way the SDK runs it: on a stand-in context that throws such an error at every step
 * and question that has no answer yet, and runs the process again once the answer is given. A step counts as
 * carried out only when its pause reached the caller. Stand-in answers only; no cloud command, no agent, no network.
 *
 * A cancelled step (`task:cancel`) throws an error of the same family, EffectCancelledError. That one is a failure of
 * the step and stays with the catch: the teardown and the report depend on it.
 */
import { describe, it, expect } from 'vitest';

const CANCEL = Symbol('cancel this step');
const cancelled = (id) => Object.assign(new Error(`Effect ${id} cancelled`), { name: 'EffectCancelledError', isIntrinsic: true });
const pause = (id) => Object.assign(new Error(`Effect ${id} requested`), { name: 'EffectRequestedError', isIntrinsic: true });

/**
 * Runs `process` to its end. `answerTask(id)` and `answerQuestion(breakpointId)` give the answer of a step or question;
 * the answer CANCEL cancels the step.
 * Returns the result (or the error the process ended with) and the steps and questions that were carried out, in order.
 */
async function runPaused(process, inputs, { answerTask, answerQuestion = () => ({ approved: true, response: 'Approve' }) }) {
  const answers = new Map();
  const carriedOut = [];
  for (let round = 0; round < 500; round++) {
    const seen = {};
    const key = (kind, id) => { const k = `${kind}:${id}`; seen[k] = (seen[k] ?? 0) + 1; return `${k}#${seen[k]}`; };
    const ctx = {
      runId: 'run-1',
      log() {},
      now: () => '2027-01-02T00:00:00.000Z',
      async task(definition) {
        const id = String(definition?.id ?? 'task');
        const k = key('task', id);
        if (!answers.has(k)) throw Object.assign(pause(k), { pending: { k, id, kind: 'task' } });
        if (answers.get(k) === CANCEL) throw cancelled(k);
        return answers.get(k);
      },
      async breakpoint(payload, options) {
        const id = String(options?.breakpointId ?? payload?.title ?? 'question');
        const k = key('question', id);
        if (!answers.has(k)) throw Object.assign(pause(k), { pending: { k, id, kind: 'question' } });
        return answers.get(k);
      },
    };
    try {
      return { result: await process(inputs, ctx), carriedOut };
    } catch (err) {
      if (!err?.pending) return { error: err, carriedOut };
      const { k, id, kind } = err.pending;
      carriedOut.push(kind === 'task' ? id : `? ${id}`);
      answers.set(k, kind === 'task' ? answerTask(id) : answerQuestion(id));
    }
  }
  throw new Error('no end after 500 rounds');
}

const proposal = (id) => ({
  id, tier: 4, category: 'idle', title: `idle disk ${id}`, description: 'd', rationale: 'r', consequences: [],
  resource: { kind: 'disk', id: `d-${id}`, name: `d-${id}`, project: 'p' }, resourceName: `d-${id}`, resourceType: 'disk',
  suggestedAction: `delete d-${id}`, backupCommand: `snapshot d-${id}`, backupNeeded: true, backupKind: 'snapshot',
  savingsUsd: 1, estimatedMonthlySavingsUsd: 1,
});

describe.each([['aws', { accountId: 'a' }], ['gcp', { projectId: 'p' }]])('%s-systems-cost-reduction: an approved change is carried out', (cloud, inputs) => {
  it('each approved proposal is applied and verified, and the report says so', async () => {
    const { process } = await import(`../specializations/devops-sre-platform/${cloud}-systems-cost-reduction.js`);
    const recommendations = [proposal('r1'), proposal('r2')];
    const { result, error, carriedOut } = await runPaused(process, inputs, {
      answerTask: () => ({
        value: {
          ready: true, loggedIn: true, success: true, verified: true, reportFile: 'report.md',
          account: { id: 'a' }, currentProject: { projectId: 'p' }, recommendations, data: recommendations,
        },
      }),
      answerQuestion: (id) => (id.includes('.action.') ? { approved: true, response: 'Apply WITHOUT backup' } : { approved: true, response: 'Approve' }),
    });
    expect(error).toBeUndefined();
    const steps = carriedOut.map((id) => id.replace(`${cloud}-`, ''));
    expect(steps.filter((id) => id === 'apply')).toHaveLength(2);
    expect(steps.filter((id) => id === 'verify')).toHaveLength(2);
    expect(result).toMatchObject({ success: true, actionsApplied: 2, actionsSkipped: 0 });
  });

  it('a cancelled apply step is listed as failed, and the next proposal is asked and applied', async () => {
    const { process } = await import(`../specializations/devops-sre-platform/${cloud}-systems-cost-reduction.js`);
    const recommendations = [proposal('r1'), proposal('r2')];
    let applies = 0;
    const { result, error, carriedOut } = await runPaused(process, inputs, {
      answerTask: (id) => (id.replace(`${cloud}-`, '') === 'apply' && ++applies === 1 ? CANCEL : {
        value: {
          ready: true, loggedIn: true, success: true, verified: true, reportFile: 'report.md',
          account: { id: 'a' }, currentProject: { projectId: 'p' }, recommendations, data: recommendations,
        },
      }),
      answerQuestion: (id) => (id.includes('.action.') ? { approved: true, response: 'Apply WITHOUT backup' } : { approved: true, response: 'Approve' }),
    });
    expect(error).toBeUndefined();
    expect(carriedOut.filter((id) => id.startsWith('? ') && id.includes('.action.'))).toHaveLength(2);
    expect(result).toMatchObject({ success: true, actionsApplied: 1, actionsSkipped: 1 });
  });
});

describe('cloud-chaos-monkey: the test environment stands while the test runs, and is taken down once at the end', () => {
  const scenarios = [{ id: 'S1', title: 'kill a node', executionType: 'automated' }];
  const run = async ({ cancelAfterProvisioning = false } = {}) => {
    let last = '';
    const { process } = await import('../specializations/devops-sre-platform/cloud-chaos-monkey.js');
    return runPaused(process, { provider: 'aws', projectIdentifier: '000000000000', region: 'eu-west-1' }, {
      answerTask: (id) => {
        const afterProvisioning = last === 'provision-shadow-environment';
        last = id;
        if (cancelAfterProvisioning && afterProvisioning) return CANCEL;
        return id === 'process-scenario-selection'
          ? { selectedScenarios: scenarios }
          : { summary: 'ok', scenarioCount: scenarios.length, scenarios, resilienceScore: 80, reportPath: 'report.html' };
      },
      answerQuestion: () => ({ approved: true, response: 'all' }),
    });
  };

  it('the teardown runs once, after the chaos test, and is verified; the run ends with its result', async () => {
    const { result, error, carriedOut } = await run();
    expect(error).toBeUndefined();
    const tasks = carriedOut.filter((id) => !id.startsWith('? '));
    expect(tasks.filter((id) => /teardown-shadow-environment/.test(id))).toHaveLength(1);
    expect(tasks.slice(-2)).toEqual(['teardown-shadow-environment', 'verify-teardown']);
    expect(tasks.indexOf('teardown-shadow-environment')).toBeGreaterThan(tasks.indexOf('execute-automated-chaos'));
    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.phasesExecuted).not.toContain('emergency-teardown');
    expect(result.teardown?.verification).toBeDefined();
  });

  it('a step cancelled while the environment stands: the environment is taken down, once', async () => {
    const { result, error, carriedOut } = await run({ cancelAfterProvisioning: true });
    expect(error).toBeUndefined();
    expect(carriedOut).toContain('provision-shadow-environment');
    expect(carriedOut.filter((id) => /teardown-shadow-environment/.test(id))).toHaveLength(1);
    expect(result.success).toBe(false);
    expect(result.phasesExecuted).toContain('emergency-teardown');
  });
});

describe('the shared patterns', () => {
  it('safeTask passes a pause on and does not record it as a failed attempt', async () => {
    const { safeTask } = await import('../methodologies/process-hardening/process-hardening-patterns.js');
    const results = { deviations: [] };
    const logged = [];
    const ctx = { log: (message) => logged.push(message), task: async () => { throw pause('step'); } };
    await expect(safeTask(ctx, { id: 'step' }, {}, { phase: 'p', results, retries: 2 })).rejects.toMatchObject({ isIntrinsic: true });
    expect(results.deviations).toEqual([]);
    expect(logged).toEqual([]);
  });

  it('safeTask still records a step that really failed', async () => {
    const { safeTask } = await import('../methodologies/process-hardening/process-hardening-patterns.js');
    const results = { deviations: [] };
    const ctx = { log() {}, task: async () => { throw new Error('boom'); } };
    await safeTask(ctx, { id: 'step' }, {}, { phase: 'p', results }).catch(() => {});
    expect(results.deviations).toHaveLength(1);
  });

  it('safeTask records a cancelled step as a failed one', async () => {
    const { safeTask } = await import('../methodologies/process-hardening/process-hardening-patterns.js');
    const results = { deviations: [] };
    const ctx = { log() {}, task: async () => { throw cancelled('step'); } };
    await safeTask(ctx, { id: 'step' }, {}, { phase: 'p', results }).catch(() => {});
    expect(results.deviations).toHaveLength(1);
  });

  it('state-machine-orchestration: the first step is carried out and the machine does not fall into its failed state by the pause', async () => {
    const { process } = await import('../methodologies/state-machine-orchestration.js');
    const { result, error, carriedOut } = await runPaused(process, { task: 'demo' }, {
      answerTask: () => ({ success: true, passed: true, valid: true, approved: true, plan: { steps: [] }, steps: [], score: 100, issues: [] }),
    });
    expect(error).toBeUndefined();
    expect(carriedOut.length).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toMatch(/Effect task:[^"]* requested/);
  });
});
