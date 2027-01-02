/**
 * The question before each change in the three cost-reduction processes (aws, gcp, azure): which answers carry the change
 * out, which pass it by, and which end the run; and the ids of the questions. Stand-in tasks only; no cloud command is run.
 */
import { describe, it, expect } from 'vitest';

const AUTO = { approved: true, response: 'Auto-approved (non-interactive mode)' };
const APPROVE = { approved: true, response: 'Approve' };
const NO_BACKUP = 'no-backup-possible: this proposal has no backup; choose "Apply WITHOUT backup" to apply it';

const clouds = {
  aws: {
    inputs: { accountId: 'a' },
    skipTier: () => 'Skip all in this tier',
    made: { success: true, backedUp: true },
    notMade: [{ success: true, backedUp: false }, { success: true }, { success: false }, { backedUp: true }, { success: false, backedUp: true }, {}],
    signIn: ['SSO login', 'Static access keys', 'Assume role'],
    questions: ['install-clis', 'auth-method', 'sso-profile', 'static-creds', 'assume-arn', 'scope', 'final-review'],
  },
  gcp: {
    inputs: { projectId: 'p' },
    skipTier: () => 'Skip all in this tier',
    made: { success: true, backupRef: 'snapshot-1' },
    notMade: [{ success: false, reason: 'no-backup-command-supplied' }, { backupRef: 'snapshot-1' }, {}],
    signIn: ['Service account key file'],
    questions: ['install-clis', 'auth-method', 'sa-key', 'project-pick', 'scope', 'final-review'],
  },
  azure: {
    inputs: { subscriptionId: 's' },
    skipTier: (tier) => `Skip ALL tier ${tier} actions`,
    made: { success: true, skipped: false, backupArtifacts: ['copy-1'] },
    notMade: [{ success: true, skipped: true, reason: 'no backup needed' }, { success: false, skipped: true }, { success: false }, {}],
    signIn: ['Use service principal (will ask for creds)'],
    questions: ['install-clis', 'auth-method', 'sp-creds', 'subscription-pick', 'scope', 'final-review'],
  },
};

const proposal = (id, tier = 4, more = {}) => ({
  id, tier, category: 'idle', title: `idle disk ${id}`, description: 'd', rationale: 'r', consequences: [],
  resource: { kind: 'disk', id: `d-${id}`, name: `d-${id}`, project: 'p' }, resourceName: `d-${id}`, resourceType: 'disk',
  suggestedAction: `delete d-${id}`, backupCommand: `snapshot d-${id}`, backupNeeded: true, backupKind: 'snapshot',
  savingsUsd: 1, estimatedMonthlySavingsUsd: 1, ...more,
});
const rec = proposal('r1');
const second = proposal('r2');

describe.each(Object.keys(clouds))('the question before each change of %s-systems-cost-reduction', (cloud) => {
  const c = clouds[cloud];
  let result;
  let asked;      // the questions before a change: { payload, options, id }
  let questions;  // every question, in order

  /**
   * Runs the process; returns the backup and apply steps that ran, in order.
   * `fresh` starts on a machine without the tools and without a session, so that every earlier question is asked too.
   */
  const run = async (answer, { backup = c.made, recommendations = [rec], other = APPROVE, fresh = false, inputs = c.inputs, signIn } = {}) => {
    const done = [];
    const calls = {};
    asked = [];
    questions = [];
    const { process } = await import(`../specializations/devops-sre-platform/${cloud}-systems-cost-reduction.js`);
    const ctx = {
      log() {},
      async task(t) {
        const id = t.id.replace(`${cloud}-`, '');
        done.push(id);
        calls[id] = (calls[id] ?? 0) + 1;
        if (id === 'backup') return { value: backup };
        const first = fresh && calls[id] === 1 && ['cli-bootstrap', 'auth', 'login'].includes(id);
        return {
          value: {
            ready: !first, loggedIn: !first, success: true, verified: true, reportFile: 'report.md',
            account: { id: 'a' }, currentAccount: { id: 's', name: 's' }, currentProject: { projectId: fresh ? 'q' : 'p' },
            recommendations, data: recommendations,
          },
        };
      },
      async breakpoint(payload, options) {
        const id = String(options?.breakpointId ?? '');
        const name = id;
        questions.push({ payload, options, id });
        if (name.includes('.action.')) {
          asked.push({ payload, options, id });
          return typeof answer === 'function' ? answer(payload) : answer;
        }
        if (name.endsWith('.auth-method') && signIn) return { approved: true, response: signIn };
        if (name.endsWith('.install-clis')) return { approved: true, response: 'Approve install' };
        if (/\.(sso-profile|static-creds|assume-arn|sa-key|sp-creds)$/.test(name)) return { approved: true, response: 'Submitted', feedback: '{}' };
        return other;
      },
    };
    result = await process(inputs, ctx);
    return done.filter((id) => id === 'backup' || id === 'apply');
  };

  it('"Apply with backup" makes the backup, then applies', async () => {
    expect(await run({ approved: true, response: 'Apply with backup' })).toEqual(['backup', 'apply']);
    expect(result).toMatchObject({ success: true, actionsApplied: 1 });
  });

  it('"Apply WITHOUT backup" applies', async () => {
    expect(await run({ approved: true, response: 'Apply WITHOUT backup' })).toEqual(['apply']);
    expect(result).toMatchObject({ success: true, actionsApplied: 1 });
  });

  it('"Skip" passes one proposal by and goes on to the next, approved or not', async () => {
    for (const approved of [true, false]) {
      const answers = [{ approved, response: 'Skip' }, { approved: true, response: 'Apply WITHOUT backup' }];
      expect(await run(() => answers.shift(), { recommendations: [rec, second] })).toEqual(['apply']);
      expect(result).toMatchObject({ success: true, actionsApplied: 1, actionsSkipped: 1 });
    }
  });

  it('the skip of a tier passes by every proposal of that tier, unasked', async () => {
    expect(await run({ approved: true, response: c.skipTier(rec.tier) }, { recommendations: [rec, second] })).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(result).toMatchObject({ success: true, actionsApplied: 0, actionsSkipped: 2 });
  });

  it.each([
    ['Skip ALL'],
    ['Skip ALL tiers'],
    ['Skip all'],
    ['skip'],
  ])('"%s" is none of the offered options: nothing is skipped by it, the run ends', async (text) => {
    expect(await run({ approved: true, response: text }, { recommendations: [rec, second] })).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(result).toMatchObject({ success: false, actionsApplied: 0, actionsSkipped: 0 });
  });

  it.each([
    ['a no with a reason', { approved: false, response: 'Stop here' }],
    ['an approval in words of one\'s own', { approved: true, response: 'ok but only the first' }],
    ['an approval without a text', { approved: true }],
    ['no answer', undefined],
  ])('%s applies nothing and ends the run there', async (_what, answer) => {
    expect(await run(answer, { recommendations: [rec, second] })).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(result).toMatchObject({ success: false, actionsApplied: 0, reportFile: null, carriedOut: [], notCarriedOut: ['r1 (delete d-r1)', 'r2 (delete d-r2)'] });
    expect(result.reason).toContain('delete d-r1');
    expect(result.reason).toContain('r2');
    expect(result.reason).toContain('Carried out before: nothing.');
  });

  it('an "Apply ..." that is not approved applies nothing, ends the run and says that it was not approved', async () => {
    expect(await run({ approved: false, response: 'Apply WITHOUT backup' }, { recommendations: [rec, second] })).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(result).toMatchObject({ success: false, actionsApplied: 0, reportFile: null });
    expect(result.reason).toContain('the answer "Apply WITHOUT backup" was not approved');
  });

  it('a non-interactive run ends before the first change and names the proposals', async () => {
    expect(await run(AUTO, { recommendations: [rec, second], other: AUTO })).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(result).toMatchObject({ success: false, actionsApplied: 0, reportFile: null, carriedOut: [] });
    expect(result.reason).toMatch(/non-interactive/);
    expect(result.reason).toContain('r1 (delete d-r1)');
    expect(result.reason).toContain('r2 (delete d-r2)');
  });

  it('a run that ends after earlier changes names what was carried out beside what was not', async () => {
    const third = proposal('r3');
    const answers = [{ approved: true, response: 'Apply WITHOUT backup' }, { approved: false, response: 'Stop here' }];
    expect(await run(() => answers.shift(), { recommendations: [rec, second, third] })).toEqual(['apply']);
    expect(result).toMatchObject({
      success: false, actionsApplied: 1, reportFile: null,
      carriedOut: ['r1 (delete d-r1)'], notCarriedOut: ['r2 (delete d-r2)', 'r3 (delete d-r3)'],
    });
    expect(result.reason).toContain('Carried out before: r1 (delete d-r1).');
    expect(result.reason).toContain('Not carried out: r2 (delete d-r2); r3 (delete d-r3).');
  });

  it('the proposals named as not carried out are the open ones: none above the tier limit, none of a skipped tier', async () => {
    const recommendations = [proposal('low1', 2), proposal('low2', 2), proposal('mid', 4), proposal('high', 5)];
    const answers = [{ approved: true, response: c.skipTier(2) }, { approved: false, response: 'Stop here' }];
    expect(await run(() => answers.shift(), { recommendations })).toEqual([]);
    expect(asked).toHaveLength(2);
    expect(result.notCarriedOut).toEqual(['mid (delete d-mid)']);
    expect(result.reason).toContain('Not carried out: mid (delete d-mid).');
    for (const id of ['low1', 'low2', 'high']) expect(result.reason.includes(id)).toBe(false);
  });

  it('"Apply with backup" applies nothing when no backup was made', async () => {
    for (const backup of c.notMade) {
      expect(await run({ approved: true, response: 'Apply with backup' }, { backup })).toEqual(['backup']);
      expect(result).toMatchObject({ actionsApplied: 0, actionsSkipped: 1 });
    }
  });

  it('a proposal that needs no backup is asked without "Apply with backup"; that answer is passed by with its own reason', async () => {
    const plain = proposal('r1', 4, { backupNeeded: false, backupCommand: '' });
    const answers = [{ approved: true, response: 'Apply with backup' }, { approved: true, response: 'Apply WITHOUT backup' }];
    expect(await run(() => answers.shift(), { recommendations: [plain, second] })).toEqual(['apply']);
    expect(asked[0].payload.options).toEqual(['Apply WITHOUT backup', 'Skip', c.skipTier(4)]);
    expect(asked[1].payload.options).toEqual(['Apply with backup', 'Apply WITHOUT backup', 'Skip', c.skipTier(4)]);
    expect(result).toMatchObject({ success: true, actionsApplied: 1, actionsSkipped: 1 });
    expect(result.skipped).toEqual([{ id: 'r1', reason: NO_BACKUP }]);
  });

  it('every skip has its reason in the result', async () => {
    const recommendations = [proposal('a', 2), proposal('b', 2), proposal('c', 4), proposal('d', 4), proposal('e', 5)];
    const answers = [{ approved: true, response: c.skipTier(2) }, { approved: true, response: 'Skip' }, { approved: true, response: 'Apply with backup' }];
    expect(await run(() => answers.shift(), { recommendations, backup: c.notMade[0] })).toEqual(['backup']);
    expect(result.skipped.map((s) => s.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    for (const s of result.skipped) expect(typeof s.reason === 'string' && s.reason.length > 0).toBe(true);
    expect(result.skipped[3].reason).toMatch(/^backup-failed: /);
  });

  describe('the ids of the questions', () => {
    const everyQuestion = async () => {
      const seen = [];
      for (const signIn of c.signIn) {
        await run({ approved: true, response: 'Apply WITHOUT backup' }, { fresh: true, signIn, inputs: cloud === 'azure' ? {} : c.inputs, recommendations: [rec, second] });
        seen.push(...questions);
      }
      return seen;
    };

    it('each question has an id of its own', async () => {
      const seen = await everyQuestion();
      const names = new Set(seen.map((q) => q.id.replace(/^destroy\./, '').replace(`${cloud}-systems-cost-reduction.`, '')));
      expect([...names].sort()).toEqual([...c.questions, 'action.r1', 'action.r2'].sort());
      for (const q of seen) {
        expect(typeof q.options?.breakpointId).toBe('string');
        expect(q.options.expert).toBe('owner');
        expect(Array.isArray(q.options.tags) && q.options.tags.length > 0).toBe(true);
      }
      const ids = questions.map((q) => q.id);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('the same question has the same id when the run is replayed', async () => {
      await run({ approved: true, response: 'Apply WITHOUT backup' }, { recommendations: [rec, second] });
      const first = questions.map((q) => q.id);
      await run({ approved: true, response: 'Apply WITHOUT backup' }, { recommendations: [rec, second] });
      expect(questions.map((q) => q.id)).toEqual(first);
    });

    it('the questions before a change are asked every time', async () => {
      const seen = await everyQuestion();
      const changing = seen.filter((q) => q.payload.options.includes('Apply WITHOUT backup') || q.payload.options.includes('Approve install'));
      expect(changing.length).toBeGreaterThan(2);
      for (const q of changing) {
        expect(q.options?.presentAlwaysApprove).toBe(false);
        expect(q.options?.autoApproveAfterN).toBe(-1);
      }
      const actions = seen.filter((x) => x.payload.options.includes('Apply WITHOUT backup'));
      expect(actions.length).toBeGreaterThan(1);
      for (const q of actions) expect(q.id.startsWith(`destroy.${cloud}-systems-cost-reduction.action.`)).toBe(true);
    });
  });
});
