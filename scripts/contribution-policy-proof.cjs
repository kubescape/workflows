'use strict';

// Offline before/after evidence: identical mocked events, no GitHub writes.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { fixture, DAY, epoch, date, issue, pr, user, label } = require('../.github/actions/contribution-policy/tests/fixture.cjs');
const config = require('../.github/actions/contribution-policy/config.json');
const root = resolve(__dirname, '..');
const action = '.github/actions/contribution-policy';
const ref = process.argv[2];
const mode = process.argv[3];
if (!ref || (mode && !['--fixes', '--assignment'].includes(mode)) || process.argv.length > 4) throw new Error('Usage: node scripts/contribution-policy-proof.cjs REF [--fixes|--assignment]');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const sha = git('rev-parse', '--verify', `${ref}^{commit}`);
const installed = git('ls-tree', sha, `${action}/policy.cjs`) !== '';
const directory = mkdtempSync(join(tmpdir(), 'contribution-policy-proof-'));

// --fixes asserts the corrected assignment and closure behavior.
// --assignment: unchanged rules must hold on every revision; proposed rules are the
// assignment policy change and differ from the earlier revision.
async function scenarioProof(policyRun) {
  const runAt = (f, day, event = 'schedule', payload = {}) => { f.at(epoch + day * DAY); return f.execute(event, payload); };
  const has = (item, name) => item.labels.some(l => l.name === name);
  const botTexts = (f, n, pattern) => (f.state.comments.get(n) ?? []).filter(c => c.user.type === 'Bot' && pattern.test(c.body));
  async function assignment({ command, actor, role, untriaged, dropped, assignees = [] }) {
    const f = fixture({ issues: [issue(1, { labels: untriaged ? [label(config.needsTriageLabel)] : [], assignees: assignees.map(login => user(login)) })], policyRun });
    if (role) f.state.permissions.set(actor, role);
    if (dropped) f.github.rest.issues.addAssignees = async a => ({ data: structuredClone(f.state.issues.get(a.issue_number)) });
    await f.command(1, command, actor);
    const current = f.state.issues.get(1);
    const bot = botTexts(f, 1, /./).at(-1)?.body.split('\n').slice(1).join(' ') ?? '';
    return { assignees: current.assignees.map(a => a.login), assignedLabel: has(current, config.assignedLabel), needsTriage: has(current, config.needsTriageLabel), bot };
  }
  // Alice's PR #10 fixes her issue #1. Changes were requested on day 1, so the PR is
  // reminded on day 8 and closed for inactivity on day 15.
  function inactivePR() {
    const f = fixture({ day: 1, issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('alice')] })], prs: [pr(10)], policyRun });
    f.state.events.get(1).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
    f.state.reviews.set(10, [{ id: 1, user: user('maintainer'), state: 'CHANGES_REQUESTED', submitted_at: date(1), commit_id: f.state.prs.get(10).head.sha }]);
    return f;
  }
  const none = { assignees: [], assignedLabel: false, needsTriage: false };
  const assigned = login => ({ assignees: [login], assignedLabel: true, needsTriage: false });
  const assignmentScenarios = [
    { group: 'unchanged', name: 'contributor /assign-me before triage', run: () => assignment({ command: '/assign-me', actor: 'alice', untriaged: true }), expect: { ...none, needsTriage: true }, bot: /triage/ },
    // Still refused; the earlier revision refuses for maintainer permission instead of triage.
    { group: 'unchanged', name: 'contributor /assign @bob before triage', run: () => assignment({ command: '/assign @bob', actor: 'alice', untriaged: true }), expect: { ...none, needsTriage: true }, bot: /triage|Only maintainers can assign/ },
    { group: 'unchanged', name: 'contributor /unassign @bob', run: () => assignment({ command: '/unassign @bob', actor: 'alice', assignees: ['bob'] }), expect: { assignees: ['bob'], assignedLabel: false, needsTriage: false }, bot: /Only .*maintainers can .*unassign/ },
    { group: 'proposed', name: 'contributor /assign-me after triage', run: () => assignment({ command: '/assign-me', actor: 'alice' }), expect: assigned('alice'), bot: /@alice, assigned/ },
    { group: 'proposed', name: 'contributor /assign @bob after triage', run: () => assignment({ command: '/assign @bob', actor: 'alice' }), expect: assigned('bob'), bot: /@bob, assigned/ },
    { group: 'proposed', name: 'triager /assign @bob before triage', run: () => assignment({ command: '/assign @bob', actor: 'tara', role: 'triage', untriaged: true }), expect: assigned('bob'), bot: /@bob, assigned/ },
    { group: 'proposed', name: 'maintainer /assign-me before triage', run: () => assignment({ command: '/assign-me', actor: 'maintainer', untriaged: true }), expect: assigned('maintainer'), bot: /@maintainer, assigned/ },
    { group: 'proposed', name: 'triager /unassign @bob', run: () => assignment({ command: '/unassign @bob', actor: 'tara', role: 'triage', assignees: ['bob'] }), expect: none, bot: /released/ },
  ];
  const fixScenarios = [
    { group: 'fix', name: 'maintainer /assign @ghost; GitHub drops the assignee', run: () => assignment({ command: '/assign @ghost', actor: 'maintainer', dropped: true }), expect: none, bot: /GitHub did not assign ghost/ },
    {
      group: 'fix', name: 'closure response still shows the PR open',
      run: async () => {
        const f = inactivePR();
        await runAt(f, 8);
        f.github.rest.pulls.update = async a => ({ data: { ...f.state.prs.get(a.pull_number), state: 'open' } });
        const error = await runAt(f, 15).then(() => '', e => e.message);
        return { pr: f.state.prs.get(10).state, assignees: f.state.issues.get(1).assignees.map(a => a.login), closureRecord: botTexts(f, 10, /stale-closure-/).length > 0, failureReported: /still open after the closure request/.test(error) };
      },
      expect: { pr: 'open', assignees: ['alice'], closureRecord: false, failureReported: true },
    },
    {
      group: 'fix', name: 'second inactivity closure after the author reopens',
      run: async () => {
        const f = inactivePR();
        await runAt(f, 8);
        await runAt(f, 15);
        f.state.prs.get(10).state = 'open';
        f.state.events.set(10, [...(f.state.events.get(10) ?? []), { id: 1000, event: 'reopened', actor: user('alice'), created_at: date(17) }]);
        await runAt(f, 17, 'pull_request_target', { action: 'reopened', pull_request: f.state.prs.get(10) });
        await runAt(f, 24);
        await runAt(f, 31);
        return { pr: f.state.prs.get(10).state, explanations: botTexts(f, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/).length };
      },
      expect: { pr: 'closed', explanations: 2 },
    },
  ];
  const scenarios = mode === '--assignment' ? assignmentScenarios : fixScenarios;
  const groups = { unchanged: ['unchanged rules', 'FAIL: differs from the rules this change keeps'], proposed: ['proposed rules', 'FAIL: does not follow the proposed assignment rules'], fix: ['fix scenarios', 'FAIL: does not match the corrected behavior'] };
  const totals = {};
  for (const scenario of scenarios) {
    const { bot, ...result } = await scenario.run();
    const total = totals[scenario.group] ??= [0, 0];
    total[1]++;
    console.log(`[${scenario.group}] ${scenario.name}: ${JSON.stringify(result)}`);
    if (bot !== undefined) console.log(`bot: ${bot}`);
    try {
      assert.deepEqual(result, scenario.expect);
      if (scenario.bot) assert.match(bot, scenario.bot);
      total[0]++;
      console.log('PASS');
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      console.log(groups[scenario.group][1]);
    }
  }
  for (const [group, [passed, count]] of Object.entries(totals)) console.log(`${groups[group][0]}: ${passed}/${count} passed`);
  if (Object.values(totals).some(([passed, count]) => passed !== count)) process.exitCode = 1;
}

async function main() {
  let policyRun = async () => {}; // No policy at the base revision: no policy writes.
  if (installed) {
    for (const name of ['policy.cjs', 'config.json']) {
      writeFileSync(join(directory, name), git('show', `${sha}:${action}/${name}`));
    }
    policyRun = require(join(directory, 'policy.cjs')).run;
  }
  console.log(`revision=${sha} policy=${installed ? 'present' : 'absent'} mode=offline-mocked-api`);
  if (mode) {
    if (!installed) throw new Error(`The ${mode} proof requires a revision containing the policy action`);
    return scenarioProof(policyRun);
  }
  const scenarios = [
    { name: 'assigned, triaged PR', issues: [issue(1, { assignees: [user('alice')] })], prs: [pr()], states: ['open'], check: 'success' },
    { name: 'non-assignee PR', issues: [issue(1, { assignees: [user('bob')] })], prs: [pr()], states: ['closed'], check: 'failure' },
    { name: 'colon-form non-assignee link', issues: [issue(1, { assignees: [user('bob')] })], prs: [pr(10, { body: 'Fixes: #1' })], states: ['closed'], check: 'failure' },
    { name: 'same-head invalid PR and exempt sibling', issues: [issue(1)], prs: [pr(10, { body: '' }), pr(11, { user: user('maintainer'), head: { sha: 'a'.repeat(40) } })], states: ['open', 'open'], check: 'failure' },
  ];
  for (const scenario of scenarios) {
    const f = fixture({ ...scenario, policyRun });
    await f.execute('pull_request_target', { pull_request: scenario.prs[0] });
    const states = [...f.state.prs.values()].map(p => p.state);
    const check = f.state.checkWrites.at(-1)?.conclusion ?? 'none';
    assert.deepEqual(states, installed ? scenario.states : scenario.prs.map(() => 'open'));
    assert.equal(check, installed ? scenario.check : 'none');
    console.log(`${scenario.name}: PRs=${states.join(',')} check=${check}`);
  }
  if (installed) {
    const f = fixture({ prs: [pr()], policyRun });
    await f.execute('pull_request_target', { pull_request: pr() });
    await f.execute('pull_request_target', { pull_request: pr() });
    assert.equal(f.state.checks.size, 1);
    console.log('repeat same event: check runs=1 (updated, not appended)');
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => rmSync(directory, { recursive: true, force: true }));
