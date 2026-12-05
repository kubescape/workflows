'use strict';

// Offline before/after evidence: identical mocked events, no GitHub writes.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { fixture, issue, pr, user, label } = require('../.github/actions/contribution-policy/tests/fixture.cjs');
const config = require('../.github/actions/contribution-policy/config.json');
const root = resolve(__dirname, '..');
const action = '.github/actions/contribution-policy';
const ref = process.argv[2];
const mode = process.argv[3];
if (!ref || (mode && mode !== '--assignments') || process.argv.length > 4) throw new Error('Usage: node scripts/contribution-policy-proof.cjs REF [--assignments]');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const sha = git('rev-parse', '--verify', `${ref}^{commit}`);
const installed = git('ls-tree', sha, `${action}/policy.cjs`) !== '';
const directory = mkdtempSync(join(tmpdir(), 'contribution-policy-proof-'));

async function assignmentProof(policyRun) {
  const scenarios = [
    { name: 'self-assignment after triage', command: '/assign-me', actor: 'alice', needsTriage: false, assignees: ['alice'], message: /@alice, assigned\./ },
    { name: 'self-assignment before triage', command: '/assign-me', actor: 'alice', needsTriage: true, assignees: [], message: /wait for a maintainer to triage/ },
    { name: 'triager assigns before triage', command: '/assign @bob', actor: 'tara', role: 'triage', needsTriage: true, assignees: ['bob'], message: /@bob, assigned\./ },
    { name: 'GitHub drops requested assignee', command: '/assign @ghost', actor: 'maintainer', needsTriage: false, assignees: [], dropped: true, message: /GitHub did not assign ghost/ },
  ];
  let passed = 0;
  for (const scenario of scenarios) {
    const f = fixture({ issues: [issue(1, { labels: scenario.needsTriage ? [label(config.needsTriageLabel)] : [] })], policyRun });
    if (scenario.role) f.state.permissions.set(scenario.actor, scenario.role);
    if (scenario.dropped) f.github.rest.issues.addAssignees = async a => ({ data: structuredClone(f.state.issues.get(a.issue_number)) });
    await f.command(1, scenario.command, scenario.actor);
    const current = f.state.issues.get(1);
    const result = {
      assignees: current.assignees.map(a => a.login),
      assignedLabel: current.labels.some(l => l.name === config.assignedLabel),
      needsTriage: current.labels.some(l => l.name === config.needsTriageLabel),
    };
    const note = f.state.comments.get(1).filter(c => c.user.type === 'Bot').at(-1)?.body ?? '';
    console.log(`${scenario.name}: ${JSON.stringify(result)}`);
    console.log(`bot: ${note.split('\n').slice(1).join('\n')}`);
    try {
      assert.deepEqual(result, { assignees: scenario.assignees, assignedLabel: scenario.assignees.length > 0, needsTriage: scenario.needsTriage && scenario.assignees.length === 0 });
      assert.match(note, scenario.message);
      passed++;
      console.log('PASS');
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      console.log('FAIL: does not match the proposed assignment behavior');
    }
  }
  console.log(`assignment scenarios: ${passed}/${scenarios.length} passed`);
  if (passed !== scenarios.length) process.exitCode = 1;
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
  if (mode === '--assignments') {
    if (!installed) throw new Error('Assignment proof requires a revision containing the policy action');
    return assignmentProof(policyRun);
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
