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
if (!ref || (mode && !['--fixes', '--closure', '--assignment'].includes(mode)) || process.argv.length > 4) throw new Error('Usage: node scripts/contribution-policy-proof.cjs REF [--fixes|--closure|--assignment]');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const sha = git('rev-parse', '--verify', `${ref}^{commit}`);
const installed = git('ls-tree', sha, `${action}/policy.cjs`) !== '';
const directory = mkdtempSync(join(tmpdir(), 'contribution-policy-proof-'));

// Policy checks are the approved assignment rules and must hold on every revision.
// Fix scenarios assert the corrected assignment and closure behavior.
async function fixesProof(policyRun) {
  const runAt = (f, day, event = 'schedule', payload = {}) => { f.at(epoch + day * DAY); return f.execute(event, payload); };
  const has = (item, name) => item.labels.some(l => l.name === name);
  const botTexts = (f, n, pattern) => (f.state.comments.get(n) ?? []).filter(c => c.user.type === 'Bot' && pattern.test(c.body));
  async function assignment({ command, actor, role, untriaged, dropped }) {
    const f = fixture({ issues: [issue(1, { labels: untriaged ? [label(config.needsTriageLabel)] : [] })], policyRun });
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
  const scenarios = [
    { group: 'policy', name: 'contributor /assign-me after triage', run: () => assignment({ command: '/assign-me', actor: 'alice' }), expect: none, bot: /Self-assignment is not allowed/ },
    { group: 'policy', name: 'triager /assign @bob after triage', run: () => assignment({ command: '/assign @bob', actor: 'tara', role: 'triage' }), expect: none, bot: /Only maintainers can assign/ },
    { group: 'policy', name: 'maintainer /assign @bob before triage', run: () => assignment({ command: '/assign @bob', actor: 'maintainer', untriaged: true }), expect: { ...none, needsTriage: true }, bot: /wait for a maintainer to triage/ },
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
  const totals = { policy: [0, 0], fix: [0, 0] };
  for (const scenario of scenarios) {
    const { bot, ...result } = await scenario.run();
    totals[scenario.group][1]++;
    console.log(`[${scenario.group}] ${scenario.name}: ${JSON.stringify(result)}`);
    if (bot !== undefined) console.log(`bot: ${bot}`);
    try {
      assert.deepEqual(result, scenario.expect);
      if (scenario.bot) assert.match(bot, scenario.bot);
      totals[scenario.group][0]++;
      console.log('PASS');
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      console.log(scenario.group === 'policy' ? 'FAIL: differs from the approved assignment rules' : 'FAIL: does not match the corrected behavior');
    }
  }
  console.log(`policy checks: ${totals.policy[0]}/${totals.policy[1]} passed`);
  console.log(`fix scenarios: ${totals.fix[0]}/${totals.fix[1]} passed`);
  if (totals.policy[0] !== totals.policy[1] || totals.fix[0] !== totals.fix[1]) process.exitCode = 1;
}

// --assignment: the approved rules (no self-assignment on any path; another maintainer
// assigns, only after triage; a reversed assignment is never triage) must hold on every
// revision. The fix scenarios are the limit reply to a maintainer who assigns someone else,
// and UI assignments while the bot cannot write the triage label.
async function assignmentProof(policyRun) {
  const NEEDS = config.needsTriageLabel;
  const has = (item, name) => item.labels.some(l => l.name === name);
  let nextEvent = 500;
  async function assignment({ older, labelled, queued, labelOutage, assignees = [], author = 'reporter', held = 0, steps }) {
    const issues = [
      issue(1, { labels: labelled ? [label(NEEDS)] : [], assignees: assignees.map(login => user(login)), user: user(author), ...(older ? { created_at: date(-30), updated_at: date(-30) } : {}) }),
      ...[2, 3, 4].slice(0, held).map(n => issue(n, { assignees: [user('alice')] })),
    ];
    const f = fixture({ issues, policyRun });
    // An older issue never had the label; a labelled one never had it removed; for a queued
    // one GitHub has not delivered the opened event, so the label was never added.
    if (older || labelled || queued) f.state.events.set(1, f.state.events.get(1).filter(e => e.event !== 'unlabeled'));
    f.state.permissions.set('tara', 'triage');
    f.state.permissions.set('owner', 'write');
    if (labelOutage) {
      for (const name of ['addLabels', 'removeLabel']) {
        const call = f.github.rest.issues[name];
        f.github.rest.issues[name] = async a => {
          if (a.name === NEEDS || a.labels?.includes(NEEDS)) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
          return call(a);
        };
      }
    }
    let runFailed = false;
    let botAssigned = 0;
    const add = f.github.rest.issues.addAssignees, remove = f.github.rest.issues.removeAssignees;
    f.github.rest.issues.addAssignees = async a => { botAssigned++; return add(a); };
    // GitHub records the bot's reversal on the timeline after the rejected assignment.
    f.github.rest.issues.removeAssignees = async a => {
      const result = await remove(a);
      for (const login of a.assignees) f.state.events.get(1).push({ id: nextEvent++, event: 'unassigned', actor: user('github-actions[bot]', 'Bot'), assignee: user(login), created_at: date(12) });
      return result;
    };
    for (const [kind, actor, value] of steps) {
      if (kind === 'command') { await f.command(1, value, actor); continue; }
      // An assignment made in GitHub's UI, then its issues.assigned event.
      f.state.events.get(1).push({ id: nextEvent++, event: 'assigned', actor: user(actor), assignee: user(value), created_at: date(12) });
      f.state.issues.get(1).assignees.push(user(value));
      await f.execute('issues', { action: 'assigned', issue: structuredClone(f.state.issues.get(1)), assignee: user(value), sender: user(actor) })
        .catch(() => { runFailed = true; });
    }
    const current = f.state.issues.get(1);
    const bot = (f.state.comments.get(1) ?? []).filter(c => c.user.type === 'Bot').at(-1)?.body.split('\n').slice(1).join(' ') ?? '';
    return { assignees: current.assignees.map(a => a.login), assignedLabel: has(current, config.assignedLabel), needsTriage: has(current, NEEDS), botAssigned, runFailed, bot };
  }
  const none = { assignees: [], assignedLabel: false, needsTriage: false, botAssigned: 0, runFailed: false };
  const waiting = { ...none, needsTriage: true };
  const ui = (actor, target) => ['ui', actor, target];
  const command = (actor, body) => ['command', actor, body];
  const self = /Self-assignment is not allowed/i;
  const onlyMaintainers = /Only maintainers can assign/i;
  const scenarios = [
    { group: 'approved', name: 'older untriaged issue: mallory assigns bob in the UI, then bob /assign-me', run: () => assignment({ older: true, steps: [ui('mallory', 'bob'), command('bob', '/assign-me')] }), expect: none, bot: self },
    { group: 'approved', name: 'older untriaged issue: mallory assigns bob in the UI, then mallory /assign @bob', run: () => assignment({ older: true, steps: [ui('mallory', 'bob'), command('mallory', '/assign @bob')] }), expect: none, bot: onlyMaintainers },
    { group: 'approved', name: 'older issue labelled for triage: triager assigns bob in the UI, then maintainer /assign @bob', run: () => assignment({ older: true, labelled: true, steps: [ui('tara', 'bob'), command('maintainer', '/assign @bob')] }), expect: waiting, bot: /wait for a maintainer to triage/ },
    { group: 'approved', name: 'contributor /assign-me after triage', run: () => assignment({ steps: [command('alice', '/assign-me')] }), expect: none, bot: self },
    { group: 'approved', name: 'issue author /assign-me after triage', run: () => assignment({ author: 'alice', steps: [command('alice', '/assign-me')] }), expect: none, bot: self },
    { group: 'approved', name: 'maintainer /assign-me after triage', run: () => assignment({ steps: [command('maintainer', '/assign-me')] }), expect: none, bot: self },
    { group: 'approved', name: 'maintainer /assign @maintainer after triage', run: () => assignment({ steps: [command('maintainer', '/assign @maintainer')] }), expect: none, bot: self },
    { group: 'approved', name: 'contributor /assign @bob after triage', run: () => assignment({ steps: [command('alice', '/assign @bob')] }), expect: none, bot: onlyMaintainers },
    { group: 'approved', name: 'triager /assign @bob after triage', run: () => assignment({ steps: [command('tara', '/assign @bob')] }), expect: none, bot: onlyMaintainers },
    { group: 'approved', name: 'triager /assign @bob before triage', run: () => assignment({ labelled: true, steps: [command('tara', '/assign @bob')] }), expect: waiting, bot: onlyMaintainers },
    { group: 'approved', name: 'maintainer /assign @bob before triage', run: () => assignment({ labelled: true, steps: [command('maintainer', '/assign @bob')] }), expect: waiting, bot: /wait for a maintainer to triage/ },
    { group: 'approved', name: 'triager assigns bob in the UI after triage', run: () => assignment({ steps: [ui('tara', 'bob')] }), expect: none, bot: onlyMaintainers },
    { group: 'approved', name: 'triager assigns bob in the UI before triage', run: () => assignment({ labelled: true, steps: [ui('tara', 'bob')] }), expect: waiting, bot: onlyMaintainers },
    { group: 'approved', name: 'maintainer assigns bob in the UI before triage', run: () => assignment({ labelled: true, steps: [ui('maintainer', 'bob')] }), expect: waiting, bot: /wait for a maintainer to triage/ },
    { group: 'approved', name: 'maintainer assigns themselves in the UI after triage', run: () => assignment({ steps: [ui('maintainer', 'maintainer')] }), expect: none, bot: self },
    { group: 'approved', name: 'triager /unassign @bob', run: () => assignment({ assignees: ['bob'], steps: [command('tara', '/unassign @bob')] }), expect: { ...none, assignees: ['bob'] }, bot: onlyMaintainers },
    { group: 'approved', name: 'maintainer /assign @bob after triage', run: () => assignment({ steps: [command('maintainer', '/assign @bob')] }), expect: { ...none, assignees: ['bob'], assignedLabel: true, botAssigned: 1 }, bot: /^@bob, assigned\./ },
    { group: 'approved', name: 'maintainer /assign @alice, the issue author, after triage', run: () => assignment({ author: 'alice', steps: [command('maintainer', '/assign @alice')] }), expect: { ...none, assignees: ['alice'], assignedLabel: true, botAssigned: 1 }, bot: /^@alice, assigned\./ },
    { group: 'approved', name: 'maintainer assigns bob in the UI after triage', run: () => assignment({ steps: [ui('maintainer', 'bob')] }), expect: { ...none, assignees: ['bob'], assignedLabel: true }, bot: /^$/ },
    { group: 'approved', name: 'bob /unassign-me', run: () => assignment({ assignees: ['bob'], steps: [command('bob', '/unassign-me')] }), expect: none, bot: /^@bob, your assignment has been released\./ },
    { group: 'fix', name: 'maintainer /assign @alice, who holds 3 assignments', run: () => assignment({ held: 3, steps: [command('maintainer', '/assign @alice')] }), expect: none, bot: /^@maintainer, this would give alice more than 3 active issue assignments\./ },
    { group: 'fix', name: "maintainer's issue whose triage label cannot be removed: triager assigns bob in the UI", run: () => assignment({ author: 'owner', labelled: true, labelOutage: true, steps: [ui('tara', 'bob')] }), expect: { ...waiting, runFailed: true }, bot: /^@bob, only maintainers can assign contributors\./ },
    { group: 'fix', name: 'new issue whose triage label cannot be added: maintainer assigns bob in the UI', run: () => assignment({ queued: true, labelOutage: true, steps: [ui('maintainer', 'bob')] }), expect: { ...none, runFailed: true }, bot: /^@bob, the triage state of this issue could not be confirmed/ },
  ];
  const groups = { approved: 'approved rules', fix: 'assignment fixes' };
  const totals = { approved: [0, 0], fix: [0, 0] };
  for (const scenario of scenarios) {
    const { bot, ...result } = await scenario.run();
    totals[scenario.group][1]++;
    console.log(`[${scenario.group}] ${scenario.name}: ${JSON.stringify(result)}`);
    console.log(`bot: ${bot}`);
    try {
      assert.deepEqual(result, scenario.expect);
      assert.match(bot, scenario.bot);
      totals[scenario.group][0]++;
      console.log('PASS');
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      console.log(scenario.group === 'approved' ? 'FAIL: differs from the approved assignment rules' : 'FAIL: does not match the corrected behavior');
    }
  }
  for (const [group, [passed, count]] of Object.entries(totals)) console.log(`${groups[group]}: ${passed}/${count} passed`);
  if (Object.values(totals).some(([passed, count]) => passed !== count)) process.exitCode = 1;
}

// Closure scenarios: whatever fails around a bot closure, the PR gets no closing message while it
// is open, and once closed it is explained exactly once with the text it was closed with. The
// cleanup label stays until then. An author who responds while the closure is prepared keeps the
// PR open and the assignment. Text stored for an attempt that did not close never explains a later
// closure for another reason, even when its removal failed.
async function closureProof(policyRun) {
  const runAt = (f, day) => { f.at(epoch + day * DAY); return f.execute('schedule').then(() => '', e => e.message); };
  const has = (item, name) => item.labels.some(l => l.name === name);
  const closingMessages = f => (f.state.comments.get(10) ?? []).filter(c => c.user.type === 'Bot' && /^<!-- kubescape-policy:closure(?:-[\d-]+)? -->/.test(c.body)).map(c => c.body);
  const unavailable = () => Object.assign(new Error('Service Unavailable'), { status: 503 });
  // Alice's PR #10 fixes her issue #1. Changes were requested on day 1, so the PR is reminded on
  // day 8 and closed for inactivity on day 15.
  async function inactivePR() {
    const f = fixture({ day: 1, issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('alice')] })], prs: [pr(10)], policyRun });
    f.state.events.get(1).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
    f.state.reviews.set(10, [{ id: 1, user: user('maintainer'), state: 'CHANGES_REQUESTED', submitted_at: date(1), commit_id: f.state.prs.get(10).head.sha }]);
    await runAt(f, 8);
    return f;
  }
  const control = await inactivePR();
  await runAt(control, 15);
  const undisturbed = closingMessages(control); // the explanation when nothing fails
  // Runs each day after its setup. Notes whether the closed PR was ever left unexplained without the label.
  async function days(f, schedule) {
    let dropped = false;
    for (const [day, setup] of schedule) {
      setup?.();
      await runAt(f, day);
      const pull = f.state.prs.get(10);
      if (pull.state === 'closed' && !closingMessages(f).length && !has(pull, config.cleanupLabel)) dropped = true;
    }
    const pull = f.state.prs.get(10);
    return { pr: pull.state, explanations: closingMessages(f).length, sameTextAsUndisturbed: JSON.stringify(closingMessages(f)) === JSON.stringify(undisturbed),
      labelDroppedUnexplained: dropped, pendingLabel: has(pull, config.cleanupLabel) };
  }
  const explainedOnce = { pr: 'closed', explanations: 1, sameTextAsUndisturbed: true, labelDroppedUnexplained: false, pendingLabel: false };
  const storedText = /\n<!-- policy-closing /;
  // Forty minutes after the day-15 run, a maintainer marks issue #1 for triage again and the bot closes
  // #10 for that; every comment on #10 fails once it is closed. The check comment is then deleted and the
  // explanation is retried within the hour and on day 16. The inactivity reason, and the assignment
  // recovery it promises, must never explain this closure.
  async function closedLaterForAnotherReason(f) {
    const update = f.github.rest.pulls.update, create = f.github.rest.issues.createComment;
    let outage = false;
    f.github.rest.pulls.update = async a => { const r = await update(a); if (a.pull_number === 10 && r.data.state === 'closed') outage = true; return r; };
    f.github.rest.issues.createComment = async a => { if (outage && a.issue_number === 10) throw unavailable(); return create(a); };
    f.state.issues.get(1).labels.push(label(config.needsTriageLabel));
    f.at(epoch + 15 * DAY + 40 * 60e3);
    await f.execute('issues', { action: 'labeled', issue: structuredClone(f.state.issues.get(1)), label: label(config.needsTriageLabel), sender: user('maintainer') }).catch(() => {});
    f.state.comments.set(10, (f.state.comments.get(10) ?? []).filter(c => !c.body.startsWith('<!-- kubescape-policy:check -->')));
    Object.assign(f.github.rest.pulls, { update });
    Object.assign(f.github.rest.issues, { createComment: create });
    for (const at of [epoch + 15 * DAY + 50 * 60e3, epoch + 16 * DAY]) { f.at(at); await f.execute('schedule').catch(() => {}); }
    const messages = closingMessages(f);
    return { pr: f.state.prs.get(10).state, explanations: messages.length, inactivityReason: messages.some(m => /no response for/.test(m)),
      recoveryPromised: messages.some(m => /your assignment is restored automatically/.test(m)), pendingLabel: has(f.state.prs.get(10), config.cleanupLabel) };
  }
  const scenarios = [
    {
      name: 'day 15: the close request fails',
      run: async () => {
        const f = await inactivePR();
        f.github.rest.pulls.update = async () => { throw unavailable(); };
        await runAt(f, 15);
        return { pr: f.state.prs.get(10).state, closingMessages: closingMessages(f).length, assignees: f.state.issues.get(1).assignees.map(a => a.login) };
      },
      expect: { pr: 'open', closingMessages: 0, assignees: ['alice'] },
    },
    {
      name: 'day 15: the author replies while the closure is prepared',
      run: async () => {
        const f = await inactivePR();
        const addLabels = f.github.rest.issues.addLabels;
        f.github.rest.issues.addLabels = async a => {
          const result = await addLabels(a);
          if (a.issue_number === 10 && a.labels.includes(config.cleanupLabel)) f.state.comments.get(10).push({ id: 900, user: user('alice'), body: 'Still working on it', created_at: date(15) });
          return result;
        };
        await runAt(f, 15);
        return { pr: f.state.prs.get(10).state, closingMessages: closingMessages(f).length };
      },
      expect: { pr: 'open', closingMessages: 0 },
    },
    {
      name: 'day 15: explanation comments fail; day 16: the timeline lists no closed event; day 17: it does',
      run: async () => {
        const f = await inactivePR();
        const create = f.github.rest.issues.createComment, timeline = f.github.rest.issues.listEventsForTimeline;
        let outage = true, lag = false;
        f.github.rest.issues.createComment = async a => { if (outage && a.issue_number === 10 && /^<!-- kubescape-policy:closure/.test(a.body)) throw unavailable(); return create(a); };
        f.github.rest.issues.listEventsForTimeline = async a => { const r = await timeline(a); return lag && a.issue_number === 10 ? { data: r.data.filter(e => e.event !== 'closed') } : r; };
        return days(f, [[15], [16, () => { outage = false; lag = true; }], [17, () => { lag = false; }]]);
      },
      expect: explainedOnce,
    },
    {
      name: 'days 15-16: every comment on #10 fails once the close succeeds (explanation and record); day 17: comments work',
      run: async () => {
        const f = await inactivePR();
        const update = f.github.rest.pulls.update, create = f.github.rest.issues.createComment;
        let outage = false;
        f.github.rest.pulls.update = async a => { const r = await update(a); if (r.data.state === 'closed') outage = true; return r; };
        f.github.rest.issues.createComment = async a => { if (outage && a.issue_number === 10) throw unavailable(); return create(a); };
        return days(f, [[15], [16], [17, () => { outage = false; }]]);
      },
      expect: explainedOnce,
    },
    ...['replies', 'pushes'].map(change => ({
      name: `day 15: the author ${change} during the bot's last write before closing`,
      run: async () => {
        const f = await inactivePR();
        const addLabels = f.github.rest.issues.addLabels, create = f.github.rest.issues.createComment, edit = f.github.rest.issues.updateComment, update = f.github.rest.pulls.update;
        let preparing = false;
        let closeRequests = 0;
        // The first comment written on #10 once the closure is being prepared: the reminder update on
        // revisions that store the closing text there, the closing message on those that post it first.
        const respond = () => {
          if (!preparing) return;
          preparing = false;
          if (change === 'replies') f.state.comments.get(10).push({ id: 901, user: user('alice'), body: 'Pushing the fix tonight', created_at: date(15) });
          else f.state.prs.get(10).head.sha = 'b'.repeat(40);
        };
        f.github.rest.issues.addLabels = async a => { const r = await addLabels(a); if (a.issue_number === 10 && a.labels.includes(config.cleanupLabel)) preparing = true; return r; };
        f.github.rest.issues.createComment = async a => { if (a.issue_number === 10) respond(); return create(a); };
        f.github.rest.issues.updateComment = async a => { if ((f.state.comments.get(10) ?? []).some(c => c.id === a.comment_id)) respond(); return edit(a); };
        f.github.rest.pulls.update = async a => { if (a.state === 'closed') closeRequests++; return update(a); };
        await runAt(f, 15);
        const pull = f.state.prs.get(10);
        return { pr: pull.state, closeRequests, assignees: f.state.issues.get(1).assignees.map(a => a.login), closingMessages: closingMessages(f).length,
          storedText: (f.state.comments.get(10) ?? []).some(c => c.user.type === 'Bot' && c.body.includes('\n<!-- policy-closing ')), pendingLabel: has(pull, config.cleanupLabel) };
      },
      expect: { pr: 'open', closeRequests: 0, assignees: ['alice'], closingMessages: 0, storedText: false, pendingLabel: false },
    })),
    {
      name: 'day 15: the author replies during the bot\'s last write before closing and removing its text fails; +40 min: closed for another reason, explanation fails, check comment deleted; retried',
      run: async () => {
        const f = await inactivePR();
        const addLabels = f.github.rest.issues.addLabels, create = f.github.rest.issues.createComment, edit = f.github.rest.issues.updateComment;
        let preparing = false, armed = true, removalFails = true;
        // The reply arrives during the first comment written on #10 once the closure is being prepared, as above.
        const respond = () => {
          if (!preparing || !armed) return;
          armed = false;
          f.state.comments.get(10).push({ id: 902, user: user('alice'), body: 'Pushing the fix tonight', created_at: date(15) });
        };
        f.github.rest.issues.addLabels = async a => { const r = await addLabels(a); if (a.issue_number === 10 && a.labels.includes(config.cleanupLabel)) preparing = true; return r; };
        f.github.rest.issues.createComment = async a => { if (a.issue_number === 10) respond(); return create(a); };
        f.github.rest.issues.updateComment = async a => {
          const current = (f.state.comments.get(10) ?? []).find(c => c.id === a.comment_id);
          if (current) respond();
          if (removalFails && current && storedText.test(current.body) && !storedText.test(a.body)) throw unavailable();
          return edit(a);
        };
        await runAt(f, 15);
        removalFails = false;
        return closedLaterForAnotherReason(f);
      },
      expect: { pr: 'closed', explanations: 1, inactivityReason: false, recoveryPromised: false, pendingLabel: false },
    },
    {
      name: 'day 15: the close request fails after the text is stored; +40 min: closed for another reason, explanation fails, check comment deleted; retried',
      run: async () => {
        const f = await inactivePR();
        const update = f.github.rest.pulls.update;
        f.github.rest.pulls.update = async () => { throw unavailable(); };
        await runAt(f, 15);
        f.github.rest.pulls.update = update;
        return closedLaterForAnotherReason(f);
      },
      expect: { pr: 'closed', explanations: 1, inactivityReason: false, recoveryPromised: false, pendingLabel: false },
    },
  ];
  let passed = 0;
  for (const scenario of scenarios) {
    const result = await scenario.run();
    console.log(`[closure] ${scenario.name}: ${JSON.stringify(result)}`);
    try {
      assert.deepEqual(result, scenario.expect);
      passed++;
      console.log('PASS');
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      console.log(`FAIL: expected ${JSON.stringify(scenario.expect)}`);
    }
  }
  console.log(`closure scenarios: ${passed}/${scenarios.length} passed`);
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
  if (mode === '--fixes') {
    if (!installed) throw new Error('The --fixes proof requires a revision containing the policy action');
    return fixesProof(policyRun);
  }
  if (mode === '--assignment') {
    if (!installed) throw new Error('The --assignment proof requires a revision containing the policy action');
    return assignmentProof(policyRun);
  }
  if (mode === '--closure') {
    if (!installed) throw new Error('The --closure proof requires a revision containing the policy action');
    return closureProof(policyRun);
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
