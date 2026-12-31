'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, issueLinks, assignmentProblem, assignmentActivity, changesRequested } = require('../policy.cjs');
const config = require('../config.json');
const { fixture, DAY, epoch, date, user, label, issue, pr } = require('./fixture.cjs');

test('links accept closing variants and local URLs, excluding foreign repositories and examples', () => {
  const body = 'Resolved #1\nRefs #1\nCloses https://github.com/kubescape/kubescape/issues/2\nFixes kubescape/kubescape#3\nFixes other/repo#4\n<!-- Fixes #5 -->\n```sh\nFixes #6\n```\n> Fixes #7\n`Fixes #8`';
  assert.deepEqual(issueLinks(body, 'kubescape/kubescape'), [{ number: 1, closes: true }, { number: 2, closes: true }, { number: 3, closes: true }]);
  assert.deepEqual(issueLinks('Fixes #9abc; Refs #10', 'kubescape/kubescape'), [{ number: 10, closes: false }]);
});

test('third assignment is allowed, fourth is refused; closed issues and PRs do not consume slots', () => {
  const assigned = [1, 2, 3].map(n => issue(n, { assignees: [user('alice')] }));
  assert.equal(assignmentProblem(issue(9), 'alice', assigned.slice(0, 2)), '');
  assert.match(assignmentProblem(issue(9), 'alice', assigned), /3 active/);
  assigned[2].state = 'closed';
  assigned.push({ ...issue(4, { assignees: [user('alice')] }), pull_request: {} });
  assert.equal(assignmentProblem(issue(9), 'alice', assigned), '');
});

test('maintainer assignment still rejects untriaged or occupied issues', () => {
  for (const target of [issue(1, { labels: [label(config.needsTriageLabel)] }), issue(1, { assignees: [user('bob')] })]) {
    assert.notEqual(assignmentProblem(target, 'alice', []), '');
  }
  assert.equal(assignmentProblem(issue(1, { user: user('alice') }), 'alice', []), '');
});

test('beginner limits count open assignments with the same label', () => {
  const target = issue(9, { labels: [label('good first issue')] });
  const current = [1, 2].map(n => issue(n, { labels: [label('good first issue')], assignees: [user('alice')] }));
  assert.match(assignmentProblem(target, 'alice', current), /good first issue/);
  current[1].state = 'closed';
  assert.equal(assignmentProblem(target, 'alice', current), '');
});

test('dismissal and approval supersede requested changes; plain comments do not', () => {
  const reviews = [{ id: 1, user: user('r'), state: 'CHANGES_REQUESTED' }, { id: 2, user: user('r'), state: 'COMMENTED' }];
  assert.equal(changesRequested(reviews).length, 1);
  reviews[0].state = 'DISMISSED';
  assert.equal(changesRequested(reviews).length, 0);
});

test('reminder bot activity cannot extend an assignment', () => {
  const events = [{ event: 'assigned', assignee: user('alice'), created_at: date(1) }];
  assert.equal(assignmentActivity(events, [{ user: user('alice', 'Bot'), created_at: date(10) }], 'alice'), epoch + DAY);
  assert.equal(assignmentActivity(events, [{ user: user('alice'), updated_at: date(5) }], 'alice'), epoch + 5 * DAY);
});

test('queued commands use current issue labels instead of the event snapshot', async () => {
  const f = fixture({ issues: [issue(1)] });
  const comment = { id: 1, body: '/assign @alice', user: user('maintainer') };
  f.state.comments.set(1, [comment]);
  f.state.issues.get(1).labels.push(label(config.needsTriageLabel));
  await f.execute('issue_comment', { issue: issue(1), comment });
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('command retries do not duplicate assignment or confirmation; fake bot markers do not suppress commands', async () => {
  const f = fixture({ issues: [issue(1)] });
  const payload = await f.command(1, '/assign @alice', 'maintainer');
  await f.execute('issue_comment', payload);
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 1);
  assert.equal(f.state.comments.get(1).filter(c => c.user.type === 'Bot').length, 1);
  const g = fixture({ issues: [issue(1)] });
  g.state.comments.set(1, [{ id: 2, user: user('bob'), body: '<!-- kubescape-policy:command-100 -->' }]);
  await g.command(1, '/assign @alice', 'maintainer');
  assert.equal(g.state.issues.get(1).assignees[0].login, 'alice');
});

test('only maintainers can use manual assignment commands', async () => {
  const f = fixture({ issues: [issue(1)] });
  await f.command(1, '/assign @bob');
  assert.equal(f.state.issues.get(1).assignees.length, 0);
  await f.command(1, '/assign @bob', 'maintainer');
  assert.equal(f.state.issues.get(1).assignees[0].login, 'bob');
});

test('new issues get needs-triage even when created without a template', async () => {
  const f = fixture({ issues: [issue(1)] });
  f.state.events.set(1, []);
  await f.execute('issues', { action: 'opened', issue: issue(1) });
  assert.deepEqual(f.state.issues.get(1).labels, [label(config.needsTriageLabel)]);
});

test('PR with assigned triaged issue passes on the live head', async () => {
  const f = fixture({ prs: [pr()] });
  await f.execute('pull_request_target', { pull_request: pr(10, { head: { sha: 'old' } }) });
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
  assert.equal(f.state.checkWrites.at(-1).head_sha, 'a'.repeat(40));
});

test('fixing PR for an untriaged issue closes and releases only its own assignment', async () => {
  const f = fixture({ issues: [issue(1, { labels: [label(config.needsTriageLabel)], assignees: [user('alice'), user('bob')] })], prs: [pr()] });
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
  assert.deepEqual(f.state.issues.get(1).assignees, [user('bob')]);
});

test('Refs on an untriaged issue fails the check without closing', async () => {
  const f = fixture({ issues: [issue(1, { labels: [label(config.needsTriageLabel)], assignees: [user('alice')] })], prs: [pr(10, { body: 'Refs #1' })] });
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
});

test('missing links, foreign links, nonexistent issues and PR-as-issue fail without closing', async () => {
  for (const body of ['', 'Fixes other/repo#1', 'Fixes #999', 'Fixes #10']) {
    const f = fixture({ prs: [pr(10, { body })] });
    await f.execute('pull_request_target', { pull_request: pr() });
    assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure', body);
    assert.equal(f.state.prs.get(10).state, 'open');
  }
});

test('assignment refreshes a pinned failed PR check in the same run', async () => {
  const f = fixture({ issues: [issue(1)], prs: [pr(10, { labels: [label(config.pinnedLabel)] })] });
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
  await f.command(1, '/assign @alice', 'maintainer');
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
});

test('bot, maintainer and pre-rollout PRs remain exempt', async () => {
  for (const override of [{ user: user('dependabot[bot]', 'Bot') }, { user: user('maintainer') }, { created_at: date(-1) }]) {
    const f = fixture({ prs: [pr(10, { body: '', ...override })] });
    await f.execute('pull_request_target', { pull_request: pr() });
    assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
  }
});

test('closing one of two linked PRs does not release the active assignment', async () => {
  const f = fixture({ prs: [pr(10, { state: 'closed', closed_at: date(11) }), pr(11)] });
  f.state.events.set(10, [{ id: 50, event: 'closed', actor: user('alice'), created_at: date(11) }]);
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.deepEqual(f.state.issues.get(1).assignees, [user('alice')]);
});

test('old closure events cannot release a later reassignment', async () => {
  const f = fixture({ prs: [pr(10, { state: 'closed', closed_at: date(10) })] });
  f.state.events.set(10, [{ id: 50, event: 'closed', actor: user('alice'), created_at: date(10) }]);
  f.state.events.set(1, [{ event: 'assigned', assignee: user('alice'), created_at: date(11) }]);
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.issues.get(1).assignees.length, 1);
});

test('inactivity gives a reminder at day 7, then releases after day 14 and a full week of warning, ignoring bot activity', async () => {
  const f = fixture({ day: 8, issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('alice')] })] });
  f.state.events.get(1).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
  await f.execute('schedule');
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  assert.match(f.state.comments.get(1)[0].body, /reminder|share an update/);
  await f.execute('schedule', {}, { now: epoch + 14 * DAY });
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  await f.execute('schedule', {}, { now: epoch + 15 * DAY });
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('a linked draft PR or pinned issue protects its assignment from expiry', async () => {
  for (const pinned of [false, true]) {
    const f = fixture({ day: 30, issues: [issue(1, { labels: [label(config.assignedLabel), ...(pinned ? [label(config.pinnedLabel)] : [])], assignees: [user('alice')] })], prs: pinned ? [] : [pr(10, { draft: true })] });
    f.state.events.get(1).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
    await f.execute('schedule');
    assert.equal(f.state.issues.get(1).assignees.length, 1);
    assert.equal(f.state.comments.get(1)?.length ?? 0, 0);
  }
});

// A change request on day 2 against the PR head, a reminder on day 9 for that
// request, and no contributor response: closable from day 16.
function staleFixture() {
  const f = fixture({ day: 16, prs: [pr(10, { labels: [label(config.staleLabel)] })] });
  f.state.reviews.set(10, [{ id: 1, user: user('maintainer'), state: 'CHANGES_REQUESTED', submitted_at: date(2), commit_id: 'a'.repeat(40) }]);
  f.state.comments.set(10, [{ id: 50, user: user('github-actions[bot]', 'Bot'), created_at: date(9), body: `<!-- kubescape-policy:pr-reminder-1-${epoch + 2 * DAY} -->\nReminder` }]);
  return f;
}

test('stale requested changes close after fourteen days and a full week after the reminder, and release the issue', async () => {
  const f = staleFixture();
  await f.execute('schedule');
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('author reply, new head, dismissed request, or pin prevents stale closure', async () => {
  for (const change of ['reply', 'push', 'dismiss', 'pin']) {
    const f = staleFixture();
    if (change === 'reply') f.state.inline.set(10, [{ user: user('alice'), created_at: date(10) }]);
    if (change === 'push') f.state.prs.get(10).head.sha = 'b'.repeat(40);
    if (change === 'dismiss') f.state.reviews.get(10)[0].state = 'DISMISSED';
    if (change === 'pin') f.state.prs.get(10).labels.push(label(config.pinnedLabel));
    await f.execute('schedule');
    assert.equal(f.state.prs.get(10).state, 'open', change);
  }
});

test('outsider or bot requests cannot cause automatic closure', async () => {
  for (const reviewer of [user('outsider'), user('review-bot', 'Bot')]) {
    const f = staleFixture();
    f.state.reviews.get(10)[0].user = reviewer;
    await f.execute('schedule');
    assert.equal(f.state.prs.get(10).state, 'open');
  }
});

test('API failure cannot turn an unknown issue into an automatic closure', async () => {
  const f = fixture({ prs: [pr()] });
  f.github.rest.issues.get = async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); };
  await assert.rejects(f.execute('pull_request_target', { pull_request: pr() }), /unavailable/);
  assert.equal(f.state.prs.get(10).state, 'open');
});

test('invalid rollout timestamp stops before writes', async () => {
  const f = fixture({ prs: [pr()] });
  await assert.rejects(f.execute('schedule', {}, { start: 'yesterday' }), /ISO UTC/);
  assert.deepEqual(f.state.mutations, []);
  assert.deepEqual(f.state.checkWrites, []);
});


test('API failure replaces a previous passing check with failure', async () => {
  const f = fixture({ prs: [pr()] });
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
  f.github.rest.issues.get = async () => { throw new Error('outage'); };
  await assert.rejects(f.execute('pull_request_target', { pull_request: pr() }), /outage/);
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
});

test('queued opened event does not undo completed triage', async () => {
  const f = fixture({ issues: [issue(1)] });
  f.state.events.set(1, [{ event: 'unlabeled', label: label(config.needsTriageLabel), created_at: date(2) }]);
  await f.execute('issues', { action: 'opened', issue: issue(1) });
  assert.deepEqual(f.state.issues.get(1).labels, []);
});

test('triage completed during a check prevents automatic closure', async () => {
  const f = fixture({ issues: [issue(1, { labels: [label(config.needsTriageLabel)], assignees: [user('alice')] })], prs: [pr()] });
  const writeStatus = f.github.rest.checks.update;
  f.github.rest.checks.update = async a => {
    const result = await writeStatus(a);
    if (a.conclusion === 'failure' && a.output.title !== 'Policy revalidation incomplete') f.state.issues.get(1).labels = [];
    return result;
  };
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.prs.get(10).state, 'open');
});


test('a new round of requested changes cannot reuse an older stale warning', async () => {
  const f = staleFixture();
  f.state.reviews.get(10).push({ id: 2, user: user('maintainer'), state: 'CHANGES_REQUESTED', submitted_at: date(11), commit_id: 'a'.repeat(40) });
  await f.execute('schedule');
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.ok(!f.state.prs.get(10).labels.some(l => l.name === config.staleLabel));
});

test('an author review reply counts as activity', async () => {
  const f = staleFixture();
  f.state.reviews.get(10).push({ id: 2, user: user('alice'), state: 'COMMENTED', submitted_at: date(11) });
  await f.execute('schedule');
  assert.equal(f.state.prs.get(10).state, 'open');
});

test('pre-rollout assignments remain exempt even after a new progress comment', async () => {
  const f = fixture({ issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('alice')] })] });
  f.state.events.set(1, [{ event: 'assigned', assignee: user('alice'), created_at: date(-1) }]);
  f.state.comments.set(1, [{ user: user('alice'), created_at: date(1) }]);
  await f.execute('schedule');
  assert.equal(f.state.comments.get(1).length, 1);
  assert.equal(f.state.issues.get(1).assignees.length, 1);
});


test('angle-bracketed same-repository issue URLs are accepted', () => {
  assert.deepEqual(issueLinks('Fixes <https://github.com/kubescape/kubescape/issues/12>', 'kubescape/kubescape'), [{ number: 12, closes: true }]);
});

test('requested changes get a reminder at day 7; waiting for review does not', async () => {
  const request = [{ id: 1, user: user('maintainer'), state: 'CHANGES_REQUESTED', submitted_at: date(1), commit_id: 'a'.repeat(40) }];
  const early = fixture({ prs: [pr()], day: 7 }); // six days after the request
  early.state.reviews.set(10, request);
  await early.execute('schedule');
  assert.equal(early.state.comments.get(10)?.length ?? 0, 0);
  const f = fixture({ prs: [pr()], day: 8 });
  f.state.reviews.set(10, request);
  await f.execute('schedule');
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.ok(f.state.prs.get(10).labels.some(l => l.name === config.staleLabel));
  assert.match(f.state.comments.get(10).at(-1).body, /no response for 7 days/);
  const g = fixture({ prs: [pr()], day: 100 });
  await g.execute('schedule');
  assert.equal(g.state.prs.get(10).state, 'open');
  assert.equal(g.state.comments.get(10)?.length ?? 0, 0);
});


test('reply or approval arriving during stale processing prevents closure', async () => {
  for (const change of ['reply', 'approval']) {
    const f = staleFixture();
    const get = f.github.rest.pulls.get;
    let reads = 0;
    f.github.rest.pulls.get = async args => {
      reads++;
      if (reads === 3) { // The final close guard, after expiry read the old state.
        if (change === 'reply') f.state.comments.get(10).push({ id: 51, user: user('alice'), created_at: date(12), body: 'Working on this.' });
        else f.state.reviews.get(10).push({ id: 2, user: user('maintainer'), state: 'APPROVED', submitted_at: date(12) });
      }
      return get(args);
    };
    await f.execute('schedule');
    assert.equal(f.state.prs.get(10).state, 'open', change);
  }
});

test('progress or a pin arriving during assignment expiry prevents unassignment', async () => {
  for (const change of ['progress', 'pin']) {
    const f = fixture({ day: 15, issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('alice')] })] });
    f.state.events.get(1).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
    f.state.comments.set(1, [{ id: 1, user: user('github-actions[bot]', 'Bot'), created_at: date(5), body: `<!-- kubescape-policy:assignment-reminder-alice-${epoch + DAY} -->` }]);
    const getComments = f.github.rest.issues.listComments;
    let injected = false;
    f.github.rest.issues.listComments = async args => {
      const result = await getComments(args);
      if (!injected) {
        injected = true;
        if (change === 'pin') f.state.issues.get(1).labels.push(label(config.pinnedLabel));
        else f.state.comments.get(1).push({ id: 2, user: user('alice'), created_at: date(15), body: 'Progress update' });
      }
      return result;
    };
    await f.execute('schedule');
    assert.equal(f.state.issues.get(1).assignees.length, 1, change);
  }
});

test('deleted queued commands are ignored', async () => {
  const f = fixture({ issues: [issue(1)] });
  f.github.rest.issues.getComment = async () => { throw Object.assign(new Error('deleted'), { status: 404 }); };
  await f.execute('issue_comment', { issue: issue(1), comment: { id: 1, user: user('alice') } });
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('reopening an inactive PR starts a new warning window', async () => {
  const f = staleFixture();
  f.state.events.set(10, [{ id: 1, event: 'reopened', created_at: date(15) }]);
  await f.execute('pull_request_target', { action: 'reopened', pull_request: pr() });
  await f.execute('schedule');
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.ok(!f.state.prs.get(10).labels.some(l => l.name === config.staleLabel));
});


test('all self-assignment commands are rejected, including maintainer aliases', async () => {
  for (const [login, command] of [['alice', '/assign-me'], ['maintainer', '/assign-me'], ['maintainer', '/assign @maintainer']]) {
    const f = fixture({ issues: [issue(1)] });
    await f.command(1, command, login);
    assert.equal(f.state.issues.get(1).assignees.length, 0);
    assert.match(f.state.comments.get(1).at(-1).body, /Self-assignment is not allowed/);
  }
});

test('maintainer assignment cannot exceed three active assignments', async () => {
  const f = fixture({ issues: [issue(1), ...[2, 3, 4].map(n => issue(n, { assignees: [user('alice')] }))] });
  await f.command(1, '/assign @alice', 'maintainer');
  assert.equal(f.state.issues.get(1).assignees.length, 0);
  assert.match(f.state.comments.get(1).at(-1).body, /3 active issue assignments/);
});

test('self-assignment through GitHub UI is reversed; later maintainer assignment is preserved', async () => {
  for (const laterAssignment of [false, true]) {
    const f = fixture();
    f.state.events.set(1, [{ id: 1, event: 'assigned', assignee: user('alice'), actor: user('alice'), created_at: date(11) }]);
    if (laterAssignment) f.state.events.get(1).push({ id: 2, event: 'assigned', assignee: user('alice'), actor: user('maintainer'), created_at: date(12) });
    await f.execute('issues', { action: 'assigned', issue: issue(1), assignee: user('alice'), sender: user('alice') });
    assert.equal(f.state.issues.get(1).assignees.length, laterAssignment ? 1 : 0);
  }
});

test('contributors may still release their own assignment', async () => {
  const f = fixture();
  await f.command(1, '/unassign-me');
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});


test('the same policy works in another Kubescape repository', async () => {
  const f = fixture({ repository: 'kubescape/operator', prs: [pr(10, { body: 'Fixes https://github.com/kubescape/operator/issues/1' })] });
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
  assert.equal(f.state.checkWrites.at(-1).repo, 'operator');
  assert.equal(f.state.checkWrites.at(-1).details_url, 'https://github.com/kubescape/operator/pull/10');
});

test('repositories without issues skip issue requirements but retain stale review protection', async () => {
  const f = fixture({ repository: 'kubescape/example-fork', issues: [], prs: [pr(10, { body: '' })] });
  await f.execute('schedule', { repository: { has_issues: false } });
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
  assert.equal(f.state.prs.get(10).state, 'open');
});


test('only fixing non-assignee PRs close; Refs still reports the assignment failure', async () => {
  for (const body of ['Fixes #1', 'Refs #1']) {
    const f = fixture({ prs: [pr(10, { user: user('bob'), body })] });
    await f.execute('pull_request_target', { pull_request: pr() });
    assert.equal(f.state.prs.get(10).state, body.startsWith('Fixes') ? 'closed' : 'open');
    assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
    assert.deepEqual(f.state.issues.get(1).assignees, [user('alice')]);
    assert.match(f.state.comments.get(10).at(-1).body, /not assigned to issue #1/);
  }
});

test('a maintainer assignment arriving during validation prevents non-assignee closure', async () => {
  const f = fixture({ issues: [issue(1)], prs: [pr()] });
  const writeStatus = f.github.rest.checks.update;
  f.github.rest.checks.update = async args => {
    const result = await writeStatus(args);
    if (args.conclusion === 'failure' && args.output.title !== 'Policy revalidation incomplete') f.state.issues.get(1).assignees.push(user('alice'));
    return result;
  };
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.prs.get(10).state, 'open');
});

test('later duplicate PR closes and retains assignment protected by an earlier Fixes or Refs PR', async () => {
  for (const body of ['Fixes #1', 'Refs #1']) {
    const f = fixture({ prs: [pr(11), pr(10, { body, draft: true })] });
    await f.execute('pull_request_target', { pull_request: pr(11) });
    assert.equal(f.state.prs.get(11).state, 'closed');
    assert.equal(f.state.prs.get(10).state, 'open');
    assert.deepEqual(f.state.issues.get(1).assignees, [user('alice')]);
    assert.match(f.state.comments.get(11).at(-1).body, /open PR from a current assignee: #10/);
  }
});

test('duplicate selection keeps the earliest assignee PR regardless of API ordering', async () => {
  const f = fixture({ prs: [pr(12), pr(11), pr(10)] });
  await f.execute('schedule');
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(f.state.prs.get(11).state, 'closed');
  assert.equal(f.state.prs.get(12).state, 'closed');
  assert.deepEqual(f.state.issues.get(1).assignees, [user('alice')]);
});

test('closed, unrelated or non-assignee PRs do not block the assigned contributor', async () => {
  for (const older of [pr(9, { state: 'closed' }), pr(9, { body: 'Fixes #2' }), pr(9, { user: user('bob') })]) {
    const f = fixture({ prs: [older, pr()] });
    await f.execute('pull_request_target', { pull_request: pr() });
    assert.equal(f.state.prs.get(10).state, 'open');
    assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
  }
});

test('closing the earlier PR during validation prevents duplicate closure', async () => {
  const f = fixture({ prs: [pr(9), pr()] });
  const writeStatus = f.github.rest.checks.update;
  f.github.rest.checks.update = async args => {
    const result = await writeStatus(args);
    if (args.conclusion === 'failure' && args.output.title !== 'Policy revalidation incomplete') f.state.prs.get(9).state = 'closed';
    return result;
  };
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.prs.get(10).state, 'open');
});

test('pinned duplicates fail the check but stay open for maintainer coordination', async () => {
  const f = fixture({ prs: [pr(9), pr(10, { labels: [label(config.pinnedLabel)] })] });
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
});

test('assignment expires at 14 inactive days, not at 13 days', async () => {
  const f = fixture({ day: 14, issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('alice')] })] });
  f.state.events.get(1).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
  f.state.comments.set(1, [{ id: 1, user: user('github-actions[bot]', 'Bot'), created_at: date(5), body: `<!-- kubescape-policy:assignment-reminder-alice-${epoch + DAY} -->` }]);
  await f.execute('schedule');
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  await f.execute('schedule', {}, { now: epoch + 15 * DAY });
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('issue author cannot self-assign but can be assigned by a maintainer after triage', async () => {
  const f = fixture({ issues: [issue(1, { user: user('alice') })] });
  await f.command(1, '/assign-me');
  assert.equal(f.state.issues.get(1).assignees.length, 0);
  await f.command(1, '/assign @alice', 'maintainer');
  assert.deepEqual(f.state.issues.get(1).assignees, [user('alice')]);
});


test('duplicate lookup failure leaves the check failing without closing either PR', async () => {
  const f = fixture({ prs: [pr(9), pr()] });
  f.github.rest.pulls.list = async () => { throw new Error('unavailable'); };
  await assert.rejects(f.execute('pull_request_target', { pull_request: pr() }), /unavailable/);
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
  assert.equal(f.state.prs.get(9).state, 'open');
  assert.equal(f.state.prs.get(10).state, 'open');
});

test('duplicate from another current assignee closes without releasing the earlier author', async () => {
  const f = fixture({ issues: [issue(1, { assignees: [user('alice'), user('bob')] })], prs: [pr(9), pr(10, { user: user('bob') })] });
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(f.state.prs.get(9).state, 'open');
  assert.deepEqual(f.state.issues.get(1).assignees, [user('alice')]);
});

test('colon-form links are validated alongside ordinary links; indented examples are ignored', async () => {
  assert.deepEqual(issueLinks('    Fixes #99\n\tRefs #98\nFixes: #1\nRefs: #2', 'kubescape/kubescape'), [{ number: 1, closes: true }, { number: 2, closes: false }]);
  const f = fixture({ issues: [issue(1, { assignees: [user('alice')] }), issue(2)], prs: [pr(10, { body: 'Fixes #1\nFixes: #2' })] });
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.match(f.state.checkWrites.at(-1).output.summary, /not assigned to issue #2/);
});

test('rollout dates reject impossible calendar values and accept leap days', async () => {
  for (const start of ['2027-02-29T00:00:00Z', '2026-04-31T00:00:00Z', '2026-12-01T24:00:00Z', '2026-12-01T00:00Z']) {
    const f = fixture({ prs: [pr()] });
    await assert.rejects(f.execute('schedule', {}, { start }), /ISO UTC/);
    assert.deepEqual(f.state.mutations, []);
    assert.deepEqual(f.state.checkWrites, []);
  }
  await fixture().execute('schedule', {}, { start: '2028-02-29T00:00:00Z' });
  await fixture().execute('schedule', {}, { start: '2028-02-29T00:00:00.123Z' });
});

test('assignment and release retries repair labels without repeating the assignment write', async () => {
  const f = fixture({ issues: [issue(1)] });
  const add = f.github.rest.issues.addLabels;
  f.github.rest.issues.addLabels = async () => { throw new Error('label outage'); };
  await assert.rejects(f.command(1, '/assign @alice', 'maintainer'), /label outage/);
  f.github.rest.issues.addLabels = add;
  await f.execute('issue_comment', { issue: issue(1), comment: f.state.comments.get(1)[0] });
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 1);
  assert.ok(f.state.issues.get(1).labels.some(l => l.name === config.assignedLabel));
  const remove = f.github.rest.issues.removeLabel;
  f.github.rest.issues.removeLabel = async () => { throw new Error('label outage'); };
  await assert.rejects(f.command(1, '/unassign-me'), /label outage/);
  const command = f.state.comments.get(1).find(c => c.body === '/unassign-me');
  f.github.rest.issues.removeLabel = remove;
  await f.execute('issue_comment', { issue: issue(1), comment: command });
  assert.equal(f.state.issues.get(1).assignees.length, 0);
  assert.ok(!f.state.issues.get(1).labels.some(l => l.name === config.assignedLabel));
});

test('pre-rollout or unknown assignments survive post-rollout PR closure', async () => {
  for (const timeline of [[], [{ id: 1, event: 'assigned', assignee: user('alice'), created_at: date(-1) }]]) {
    const f = fixture({ prs: [pr(10, { state: 'closed', closed_at: date(11) })] });
    f.state.events.set(1, timeline);
    f.state.events.set(10, [{ id: 50, event: 'closed', actor: user('alice'), created_at: date(11) }]);
    await f.execute('pull_request_target', { pull_request: pr() });
    assert.equal(f.state.issues.get(1).assignees.length, 1);
  }
});

test('pre-rollout queued assignment events do not reverse existing assignments', async () => {
  const f = fixture({ issues: [issue(1, { created_at: date(-2), assignees: [user('alice')] })] });
  f.state.events.set(1, [{ id: 1, event: 'assigned', actor: user('alice'), assignee: user('alice'), created_at: date(-1) }]);
  await f.execute('issues', { action: 'assigned', issue: issue(1), assignee: user('alice'), sender: user('alice') });
  assert.equal(f.state.issues.get(1).assignees.length, 1);
});

test('a maintainer replacement during enforcement is not reversed', async () => {
  const f = fixture();
  f.state.events.get(1).push({ id: 10, event: 'assigned', actor: user('alice'), assignee: user('alice'), created_at: date(11) });
  const events = f.github.rest.issues.listEventsForTimeline;
  let reads = 0;
  f.github.rest.issues.listEventsForTimeline = async args => {
    const response = await events(args);
    // ensureTriage reads first; the enforcement snapshot reads second.
    if (++reads === 2) f.state.events.get(1).push({ id: 11, event: 'assigned', actor: user('maintainer'), assignee: user('alice'), created_at: date(12) });
    return response;
  };
  await f.execute('issues', { action: 'assigned', issue: issue(1), assignee: user('alice'), sender: user('alice') });
  assert.equal(f.state.issues.get(1).assignees.length, 1);
});

test('author reply or pin while the closure is prepared prevents closure', async () => {
  for (const change of ['reply', 'pin']) {
    const f = staleFixture();
    const addLabels = f.github.rest.issues.addLabels;
    f.github.rest.issues.addLabels = async args => {
      const result = await addLabels(args);
      if (args.issue_number === 10 && args.labels.includes(config.cleanupLabel)) {
        if (change === 'reply') f.state.comments.get(10).push({ id: 999, user: user('alice'), body: 'Working on it', created_at: date(12) });
        else f.state.prs.get(10).labels.push(label(config.pinnedLabel));
      }
      return result;
    };
    await f.execute('schedule');
    assert.equal(f.state.prs.get(10).state, 'open', change);
    assert.equal(f.state.issues.get(1).assignees.length, 1, change);
  }
});

test('the final expiry read honors a new pin; explicit release still works', async () => {
  const f = fixture({ day: 15, issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('alice')] })] });
  f.state.comments.set(1, [{ id: 1, user: user('github-actions[bot]', 'Bot'), created_at: date(5), body: `<!-- kubescape-policy:assignment-reminder-alice-${epoch + DAY} -->` }]);
  const list = f.github.rest.pulls.list;
  let reads = 0;
  f.github.rest.pulls.list = async args => {
    const response = await list(args);
    if (++reads === 2) f.state.issues.get(1).labels.push(label(config.pinnedLabel));
    return response;
  };
  await f.execute('schedule');
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  await f.command(1, '/unassign-me');
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('final PR listing protects a linked draft and concurrent assignment activity', async () => {
  for (const change of ['draft', 'pin', 'progress']) {
    const f = assignmentFixture();
    await runAt(f, ms(8)); // Send the reminder; expiry is due on day 15.
    const list = f.github.rest.pulls.list;
    let listings = 0;
    f.github.rest.pulls.list = async args => {
      // The scheduled run reads its initial snapshot, refreshes before expiry,
      // and lists once more for this assignment immediately before release.
      if (++listings === 3) {
        if (change === 'draft') f.state.prs.set(10, pr(10, { draft: true, created_at: date(15) }));
        if (change === 'pin') f.state.issues.get(1).labels.push(label(config.pinnedLabel));
        if (change === 'progress') f.state.comments.get(1).push({ id: 102, user: user('alice'), created_at: date(15), body: 'Progress update' });
      }
      return list(args);
    };
    await runAt(f, ms(15));
    assert.ok(listings >= 3, change);
    assert.deepEqual(f.state.issues.get(1).assignees, [user('alice')], change);
    if (change === 'draft') {
      await f.execute('pull_request_target', { action: 'opened', pull_request: f.state.prs.get(10) });
      assert.equal(f.state.prs.get(10).state, 'open');
      assert.equal(f.state.checkWrites.at(-1)?.conclusion, 'success');
    }
  }
});

test('a scheduled run retries cleanup after closing succeeded but release failed', async () => {
  const f = fixture({ issues: [issue(1, { labels: [label(config.needsTriageLabel), label(config.assignedLabel)], assignees: [user('alice')] })], prs: [pr()] });
  const remove = f.github.rest.issues.removeAssignees;
  f.github.rest.issues.removeAssignees = async () => { throw new Error('release outage'); };
  await assert.rejects(f.execute('pull_request_target', { pull_request: pr() }), /release outage/);
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.ok(f.state.prs.get(10).labels.some(l => l.name === config.cleanupLabel));
  f.github.rest.issues.removeAssignees = remove;
  await f.execute('schedule');
  assert.equal(f.state.issues.get(1).assignees.length, 0);
  assert.ok(!f.state.prs.get(10).labels.some(l => l.name === config.cleanupLabel));
});

test('a shared head cannot receive success from a valid or exempt sibling', async () => {
  for (const exempt of [false, true]) {
    const f = fixture({ prs: [pr(10, { labels: [label(config.pinnedLabel)], body: 'Refs #2' }), pr(11, { head: { sha: 'a'.repeat(40) }, ...(exempt ? { user: user('maintainer') } : {}) })] });
    await f.execute('pull_request_target', { pull_request: pr(11) });
    assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
    assert.match(f.state.checkWrites.at(-1).output.summary, /#10:.*does not exist/);
    assert.match(f.state.checkWrites.at(-1).output.summary, /#11: Passed/);
  }
});

test('revalidation updates one check across more than 500 unchanged evaluations', async () => {
  const f = fixture({ prs: [pr()] });
  for (let i = 0; i < 501; i++) await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.checks.size, 1);
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
});

test('one failing PR does not prevent another check or assignment reminder', async () => {
  const f = fixture({ prs: [pr(10), pr(11, { user: user('maintainer') })], issues: [issue(1, { assignees: [user('alice')] }), issue(2, { labels: [label(config.assignedLabel)], assignees: [user('bob')] })] });
  const get = f.github.rest.issues.get;
  f.github.rest.issues.get = async args => { if (args.issue_number === 1) throw new Error('issue outage'); return get(args); };
  await assert.rejects(f.execute('schedule'), /issue outage/);
  assert.ok([...f.state.checks.values()].some(c => c.head_sha === pr(11).head.sha && c.conclusion === 'success'));
  assert.match(f.state.comments.get(2)[0].body, /share an update/);
});

test('assignments processed before opened still require explicit triage', async () => {
  const f = fixture({ prs: [pr(10, { labels: [label(config.pinnedLabel)] })] });
  f.state.events.set(1, [{ id: 1, event: 'assigned', actor: user('maintainer'), assignee: user('alice'), created_at: date(11) }]);
  await f.execute('issues', { action: 'assigned', issue: issue(1), assignee: user('alice'), sender: user('maintainer') });
  assert.equal(f.state.issues.get(1).assignees.length, 0);
  assert.ok(f.state.issues.get(1).labels.some(l => l.name === config.needsTriageLabel));
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
  await f.execute('issues', { action: 'opened', issue: issue(1) });
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
});

test('maintainer-opened issues skip triage even when a template supplies the label', async () => {
  for (const permission of ['write', 'maintain', 'admin']) {
    for (const labelled of [false, true]) {
      const target = issue(1, { user: user('owner'), labels: labelled ? [label(config.needsTriageLabel)] : [] });
      const f = fixture({ issues: [target] });
      f.state.permissions.set('owner', permission);
      f.state.events.set(1, []);
      await f.execute('issues', { action: 'opened', issue: target });
      assert.ok(!f.state.issues.get(1).labels.some(l => l.name === config.needsTriageLabel));
      await f.command(1, '/assign @alice', 'maintainer');
      assert.deepEqual(f.state.issues.get(1).assignees, [user('alice')]);
    }
  }
});

test('a maintainer opening someone else\'s queued issue event does not bypass triage', async () => {
  const target = issue(1);
  const f = fixture({ issues: [target] });
  f.state.events.set(1, []);
  await f.execute('issues', { action: 'opened', issue: target, sender: user('maintainer') });
  assert.ok(f.state.issues.get(1).labels.some(l => l.name === config.needsTriageLabel));
});

test('scheduled checks paginate PRs a constant number of times for 220 PRs', async () => {
  const issues = Array.from({ length: 220 }, (_, i) => issue(i + 1, { assignees: [user('alice')] }));
  const prs = issues.map(i => pr(i.number + 1000, { body: `Fixes #${i.number}` }));
  const f = fixture({ issues, prs });
  const list = f.github.rest.pulls.list;
  let listings = 0;
  f.github.rest.pulls.list = args => { listings++; return list(args); };
  await f.execute('schedule');
  assert.equal(listings, 2); // one check snapshot, one refresh before expiry
  assert.equal(f.state.checks.size, 220);
  assert.ok([...f.state.checks.values()].every(c => c.conclusion === 'success'));
});

test('a closure updates the snapshot before another PR releases its assignment', async () => {
  const f = fixture({ issues: [issue(1, { labels: [label(config.needsTriageLabel)], assignees: [user('alice')] })], prs: [pr(10), pr(11)] });
  await f.execute('schedule');
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(f.state.prs.get(11).state, 'closed');
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

// ---------------------------------------------------------------------------
// 7-day reminder / 14-day action policy, review turn tracking, reopening,
// duplicate eligibility and Assigned-label synchronisation.
// ---------------------------------------------------------------------------
const SHA = 'a'.repeat(40);
const ms = (day, extra = 0) => epoch + day * DAY + extra;
const isBot = c => c.user.type === 'Bot';
const botTexts = (f, n, pattern) => (f.state.comments.get(n) ?? []).filter(c => isBot(c) && pattern.test(c.body));
const assignmentReminders = (f, n = 1) => botTexts(f, n, /assignment-reminder/);
const prReminders = (f, n = 10) => botTexts(f, n, /pr-reminder/);
const hasLabelNamed = (item, name) => item.labels.some(l => l.name === name);
const runAt = (f, at, event = 'schedule', payload = {}) => { f.at(at); return f.execute(event, payload); };
const assigned = (login = 'alice', extra = {}) => issue(1, { labels: [label(config.assignedLabel)], assignees: [user(login)], ...extra });

// Issue assigned to alice on day 1: reminder from day 8, release from day 15.
function assignmentFixture(extra = {}) {
  const f = fixture({ day: 1, issues: [assigned()], ...extra });
  f.state.events.get(1).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
  return f;
}
const request = (f, { id = 1, at = 1, reviewer = 'maintainer', commit = SHA, state = 'CHANGES_REQUESTED', number = 10 } = {}) =>
  f.state.reviews.set(number, [...(f.state.reviews.get(number) ?? []), { id, user: user(reviewer), state, submitted_at: date(at), commit_id: commit }]);
const prFixture = (extra = {}) => {
  const f = fixture({ day: 1, prs: [pr(10)], ...extra });
  f.state.permissions.set('maintainer2', 'write');
  request(f);
  return f;
};

test('assignment timeline: no reminder before day 7, exactly one at day 7, none duplicated, no release before day 14 or without a full week of warning', async () => {
  const f = assignmentFixture();
  for (const at of [ms(7), ms(8, -1)]) { await runAt(f, at); assert.equal(assignmentReminders(f).length, 0, `reminder at ${at}`); }
  await runAt(f, ms(8));
  assert.equal(assignmentReminders(f).length, 1);
  await runAt(f, ms(8));
  await runAt(f, ms(9));
  assert.equal(assignmentReminders(f).length, 1);
  for (const at of [ms(14), ms(15, -1)]) { await runAt(f, at); assert.equal(f.state.issues.get(1).assignees.length, 1, `released at ${at}`); }
  await runAt(f, ms(15));
  assert.equal(f.state.issues.get(1).assignees.length, 0);
  assert.equal(hasLabelNamed(f.state.issues.get(1), config.assignedLabel), false);
  assert.equal(assignmentReminders(f).length, 1);
});

test('a late assignment reminder postpones release by a full week after the reminder actually went out', async () => {
  const f = assignmentFixture();
  await runAt(f, ms(20)); // the scheduled runs before this were missed
  assert.equal(assignmentReminders(f).length, 1);
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  await runAt(f, ms(27, -1));
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  await runAt(f, ms(27));
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('an assignment is never released when the reminder could not be sent', async () => {
  const f = assignmentFixture();
  const create = f.github.rest.issues.createComment;
  f.github.rest.issues.createComment = async () => { throw new Error('comment outage'); };
  f.at(ms(30));
  await assert.rejects(f.execute('schedule'), /comment outage/);
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  f.github.rest.issues.createComment = create;
  await runAt(f, ms(31));
  assert.equal(f.state.issues.get(1).assignees.length, 1); // reminder first, nothing destructive in the same run
  await runAt(f, ms(37, -1));
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  await runAt(f, ms(38));
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('assignee activity after a reminder starts a new cycle with its own single reminder', async () => {
  const f = assignmentFixture();
  await runAt(f, ms(8));
  f.state.comments.get(1).push({ id: 500, user: user('alice'), body: 'Working on it', created_at: date(12), updated_at: date(12) });
  await runAt(f, ms(15));
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  await runAt(f, ms(18)); // only six days after the activity on day 12
  assert.equal(assignmentReminders(f).length, 1);
  await runAt(f, ms(19));
  assert.equal(assignmentReminders(f).length, 2);
  await runAt(f, ms(25, DAY - 1));
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  await runAt(f, ms(26));
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('assignee activity immediately before the release prevents it', async () => {
  const f = assignmentFixture();
  await runAt(f, ms(8));
  f.state.comments.get(1).push({ id: 501, user: user('alice'), body: 'Still here', created_at: new Date(ms(15, -1000)).toISOString(), updated_at: new Date(ms(15, -1000)).toISOString() });
  await runAt(f, ms(15));
  assert.equal(f.state.issues.get(1).assignees.length, 1);
});

test('bot, other-user and automated comments never extend an assignment', async () => {
  const f = assignmentFixture();
  await runAt(f, ms(8));
  for (let day = 2; day <= 14; day += 2) {
    f.state.comments.get(1).push({ id: 600 + day, user: user('github-actions[bot]', 'Bot'), body: 'automated status', created_at: date(day), updated_at: date(day) },
      { id: 700 + day, user: user('bob'), body: 'any update?', created_at: date(day), updated_at: date(day) });
  }
  await runAt(f, ms(15));
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('a linked PR opened while the release is being confirmed keeps the assignment', async () => {
  const f = assignmentFixture();
  await runAt(f, ms(8));
  const draft = pr(10, { draft: true, created_at: date(15), updated_at: date(15) });
  const list = f.github.rest.pulls.list;
  let reads = 0;
  f.github.rest.pulls.list = async args => {
    if (++reads === 3) f.state.prs.set(10, draft); // the read immediately before the release
    return list(args);
  };
  await runAt(f, ms(15));
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  assert.equal(f.state.issues.get(1).labels.some(l => l.name === config.assignedLabel), true);
});

test('malformed or missing assignment timestamps never cause a release', async () => {
  const noStart = fixture({ day: 40, issues: [assigned()] });
  noStart.state.events.set(1, []);
  await noStart.execute('schedule');
  assert.equal(noStart.state.issues.get(1).assignees.length, 1);
  assert.equal(noStart.state.comments.get(1)?.length ?? 0, 0);
  const f = assignmentFixture();
  await runAt(f, ms(8));
  f.state.comments.get(1).find(isBot).created_at = 'not a date';
  await runAt(f, ms(40));
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  const g = assignmentFixture();
  await runAt(g, ms(8));
  g.state.comments.get(1).find(isBot).created_at = undefined;
  await runAt(g, ms(40));
  assert.equal(g.state.issues.get(1).assignees.length, 1);
});

test('PR timeline: no reminder before day 7, one at day 7, no duplicate, no closure before day 14 or a week after the reminder', async () => {
  const f = prFixture();
  for (const at of [ms(7), ms(8, -1)]) { await runAt(f, at); assert.equal(prReminders(f).length, 0, `reminder at ${at}`); }
  await runAt(f, ms(8));
  assert.equal(prReminders(f).length, 1);
  assert.equal(hasLabelNamed(f.state.prs.get(10), config.staleLabel), true);
  await runAt(f, ms(8));
  await runAt(f, ms(9));
  assert.equal(prReminders(f).length, 1);
  for (const at of [ms(14), ms(15, -1)]) { await runAt(f, at); assert.equal(f.state.prs.get(10).state, 'open', `closed at ${at}`); }
  await runAt(f, ms(15));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(prReminders(f).length, 1);
  assert.match(botTexts(f, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/).at(-1).body, /reopen this PR\. If the linked issue is still open, triaged and unassigned.*restored automatically.*Otherwise you will be told why/s);
  assert.equal(f.state.issues.get(1).assignees.length, 0);
});

test('a late PR reminder postpones closure by a full week after the reminder', async () => {
  const f = prFixture();
  await runAt(f, ms(20));
  assert.equal(prReminders(f).length, 1);
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(27, -1));
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(27));
  assert.equal(f.state.prs.get(10).state, 'closed');
});

test('a PR is never closed when its reminder could not be sent', async () => {
  const f = prFixture();
  const create = f.github.rest.issues.createComment;
  f.github.rest.issues.createComment = async () => { throw new Error('comment outage'); };
  f.at(ms(30));
  await assert.rejects(f.execute('schedule'), /comment outage/);
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(hasLabelNamed(f.state.prs.get(10), config.staleLabel), false);
  f.github.rest.issues.createComment = create;
  await runAt(f, ms(31));
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(37, -1));
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(38));
  assert.equal(f.state.prs.get(10).state, 'closed');
});

test('a push or reply moves the PR to waiting-for-review and it stays open for 30+ days', async () => {
  for (const response of ['push', 'comment', 'inline', 'review']) {
    const f = prFixture();
    await runAt(f, ms(8));
    assert.equal(prReminders(f).length, 1);
    if (response === 'push') f.state.prs.get(10).head.sha = 'b'.repeat(40);
    if (response === 'comment') f.state.comments.get(10).push({ id: 800, user: user('alice'), body: 'Addressed', created_at: date(9), updated_at: date(9) });
    if (response === 'inline') f.state.inline.set(10, [{ id: 801, user: user('alice'), created_at: date(9), body: 'Done' }]);
    if (response === 'review') f.state.reviews.get(10).push({ id: 2, user: user('alice'), state: 'COMMENTED', submitted_at: date(9) });
    await runAt(f, ms(40));
    assert.equal(f.state.prs.get(10).state, 'open', response);
    assert.equal(hasLabelNamed(f.state.prs.get(10), config.staleLabel), false, response);
    assert.equal(prReminders(f).length, 1, response);
  }
});

test('a push before any reminder also means the reviewer is next, so no reminder is sent', async () => {
  const f = prFixture();
  f.state.prs.get(10).head.sha = 'c'.repeat(40);
  await runAt(f, ms(30));
  assert.equal(prReminders(f).length, 0);
  assert.equal(f.state.prs.get(10).state, 'open');
});

test('contributor response immediately before closure prevents it', async () => {
  const f = prFixture();
  await runAt(f, ms(8));
  f.state.comments.get(10).push({ id: 810, user: user('alice'), body: 'On it', created_at: new Date(ms(15, -1000)).toISOString() });
  await runAt(f, ms(15));
  assert.equal(f.state.prs.get(10).state, 'open');
});

test('a new change request starts a fresh response window with its own reminder', async () => {
  const f = prFixture();
  f.state.prs.get(10).head.sha = 'b'.repeat(40); // contributor pushed: waiting for review
  await runAt(f, ms(8));
  assert.equal(prReminders(f).length, 0);
  request(f, { id: 2, at: 10, commit: 'b'.repeat(40) }); // the reviewer asks again on the new head
  await runAt(f, ms(16));
  assert.equal(prReminders(f).length, 0);
  await runAt(f, ms(17));
  assert.equal(prReminders(f).length, 1);
  await runAt(f, ms(23));
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(24));
  assert.equal(f.state.prs.get(10).state, 'closed');
});

test('with several reviewers only the latest valid request defines the window', async () => {
  const f = prFixture();
  request(f, { id: 2, at: 5, reviewer: 'maintainer2' });
  await runAt(f, ms(11));
  assert.equal(prReminders(f).length, 0); // day 1's request does not shorten day 5's window
  await runAt(f, ms(12));
  assert.equal(prReminders(f).length, 1);
  await runAt(f, ms(18));
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(19));
  assert.equal(f.state.prs.get(10).state, 'closed');
  const g = prFixture();
  request(g, { id: 2, at: 5, reviewer: 'maintainer2' });
  g.state.comments.set(10, [{ id: 820, user: user('alice'), body: 'Done', created_at: date(6) }]);
  g.state.reviews.get(10).find(r => r.id === 1).state = 'APPROVED'; // the first reviewer later approves
  await runAt(g, ms(60));
  assert.equal(g.state.prs.get(10).state, 'open');
  assert.equal(prReminders(g).length, 0);
});

test('approval or dismissal clears the stale state', async () => {
  for (const state of ['APPROVED', 'DISMISSED']) {
    const f = prFixture();
    await runAt(f, ms(8));
    assert.equal(hasLabelNamed(f.state.prs.get(10), config.staleLabel), true);
    f.state.reviews.get(10)[0].state = state;
    await runAt(f, ms(60));
    assert.equal(f.state.prs.get(10).state, 'open', state);
    assert.equal(hasLabelNamed(f.state.prs.get(10), config.staleLabel), false, state);
  }
});

test('unrelated comments, bot comments, label changes and metadata updates never reset or end the response window', async () => {
  const f = prFixture();
  for (let day = 2; day < 15; day += 2) {
    f.state.comments.set(10, [...(f.state.comments.get(10) ?? []), { id: 900 + day, user: user('github-actions[bot]', 'Bot'), body: 'build status', created_at: date(day) },
      { id: 950 + day, user: user('bob'), body: 'ping', created_at: date(day) }]);
  }
  f.state.inline.set(10, [{ id: 990, user: user('maintainer'), created_at: date(13), body: 'nit' }]);
  f.state.reviews.get(10).push({ id: 5, user: user('maintainer'), state: 'COMMENTED', submitted_at: date(13) });
  f.state.prs.get(10).updated_at = date(14);
  f.state.prs.get(10).title = 'renamed';
  await runAt(f, ms(8));
  assert.equal(prReminders(f).length, 1);
  await runAt(f, ms(15));
  assert.equal(f.state.prs.get(10).state, 'closed');
});

test('malformed review state fails safe', async () => {
  const noTime = prFixture();
  delete noTime.state.reviews.get(10)[0].submitted_at;
  await runAt(noTime, ms(60));
  assert.equal(noTime.state.prs.get(10).state, 'open');
  assert.equal(prReminders(noTime).length, 0);
  const noCommit = prFixture();
  delete noCommit.state.reviews.get(10)[0].commit_id;
  await runAt(noCommit, ms(8)); // a reminder is harmless
  await runAt(noCommit, ms(60)); // a push cannot be ruled out, so never close
  assert.equal(noCommit.state.prs.get(10).state, 'open');
  const badReminder = prFixture();
  await runAt(badReminder, ms(8));
  badReminder.state.comments.get(10).find(isBot).created_at = 'garbage';
  await runAt(badReminder, ms(60));
  assert.equal(badReminder.state.prs.get(10).state, 'open');
});

test('closure rechecks the latest state: a reply, new request or pin arriving mid-run prevents it', async () => {
  for (const change of ['reply', 'push', 'request', 'pin']) {
    const f = prFixture();
    await runAt(f, ms(8));
    const update = f.github.rest.pulls.update;
    const addLabels = f.github.rest.issues.addLabels;
    f.github.rest.issues.addLabels = async args => {
      const result = await addLabels(args);
      if (args.issue_number === 10 && args.labels.includes(config.cleanupLabel)) {
        if (change === 'reply') f.state.comments.get(10).push({ id: 830, user: user('alice'), body: 'back', created_at: date(15) });
        if (change === 'push') f.state.prs.get(10).head.sha = 'd'.repeat(40);
        if (change === 'request') request(f, { id: 3, at: 15 });
        if (change === 'pin') f.state.prs.get(10).labels.push(label(config.pinnedLabel));
      }
      return result;
    };
    f.github.rest.pulls.update = update;
    await runAt(f, ms(15));
    assert.equal(f.state.prs.get(10).state, 'open', change);
  }
});

test('long comment and review histories are read completely', async () => {
  const f = prFixture();
  await runAt(f, ms(8));
  const noise = Array.from({ length: 250 }, (_, n) => ({ id: 2000 + n, user: user('github-actions[bot]', 'Bot'), body: 'noise', created_at: date(2) }));
  f.state.comments.set(10, [...noise, ...f.state.comments.get(10), { id: 3000, user: user('alice'), body: 'late reply', created_at: date(14) }]);
  await runAt(f, ms(15));
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(prReminders(f).length, 1);
});

test('permission lookup failure leaves PRs and assignments untouched', async () => {
  const f = prFixture();
  await runAt(f, ms(8));
  f.github.rest.repos.getCollaboratorPermissionLevel = async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); };
  f.at(ms(40));
  await assert.rejects(f.execute('schedule'), /forbidden/);
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(f.state.issues.get(1).assignees.length, 1);
});

test('repeated delivery and reruns of the same scheduled run are idempotent', async () => {
  const f = assignmentFixture({ prs: [pr(11, { user: user('carol'), body: 'Fixes #99', head: { sha: 'e'.repeat(40) } })] });
  for (let n = 0; n < 3; n++) await runAt(f, ms(8));
  assert.equal(assignmentReminders(f).length, 1);
  const g = prFixture();
  for (let n = 0; n < 3; n++) await runAt(g, ms(8));
  assert.equal(prReminders(g).length, 1);
  for (let n = 0; n < 2; n++) await runAt(g, ms(15));
  assert.equal(g.state.prs.get(10).state, 'closed');
  assert.equal(botTexts(g, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/).length, 1);
});

test('simultaneously delivered runs never act before the policy allows', async () => {
  const f = assignmentFixture({ prs: [] });
  f.at(ms(8));
  await Promise.all([f.execute('schedule'), f.execute('schedule'), f.execute('schedule')].map(p => p.catch(() => {})));
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  assert.ok(assignmentReminders(f).length >= 1);
  const g = prFixture();
  g.at(ms(8));
  await Promise.all([g.execute('schedule'), g.execute('schedule')].map(p => p.catch(() => {})));
  assert.equal(g.state.prs.get(10).state, 'open');
});

test('a stale PR listing that omits a new author reply cannot cause a closure', async () => {
  const f = prFixture();
  await runAt(f, ms(8));
  const getComments = f.github.rest.issues.listComments;
  let stale = true;
  f.github.rest.issues.listComments = async args => {
    const response = await getComments(args);
    if (args.issue_number === 10 && stale) { stale = false; f.state.comments.get(10).push({ id: 840, user: user('alice'), body: 'reply', created_at: date(14) }); }
    return response; // the first read predates the reply
  };
  await runAt(f, ms(15));
  assert.equal(f.state.prs.get(10).state, 'open');
});

// -- Reopening ---------------------------------------------------------------

function staleClosedFixture(overrides = {}) {
  const f = prFixture({ issues: [assigned(), issue(2), issue(3), issue(4)], ...overrides });
  f.state.events.get(1).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
  return f;
}
async function closeAsStale(f) {
  await runAt(f, ms(8));
  await runAt(f, ms(15));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(f.state.issues.get(1).assignees.length, 0, 'closing a PR releases its author');
}
const reopen = async (f, at, number = 10, actor = 'alice') => {
  f.state.prs.get(number).state = 'open';
  f.state.events.set(number, [...(f.state.events.get(number) ?? []), { id: 1000 + (f.state.events.get(number)?.length ?? 0), event: 'reopened', actor: user(actor), created_at: new Date(at).toISOString() }]);
  await runAt(f, at, 'pull_request_target', { action: 'reopened', pull_request: f.state.prs.get(number) });
};

test('an authorized reassignment makes reopening work and starts a fresh response window', async () => {
  const f = staleClosedFixture();
  await closeAsStale(f);
  await f.command(1, '/assign @alice', 'maintainer');
  assert.deepEqual(f.state.issues.get(1).assignees.map(a => a.login), ['alice']);
  await reopen(f, ms(17));
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
  await runAt(f, ms(23)); // six days after the reopening
  assert.equal(prReminders(f).length, 1); // only the original reminder
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(24));
  assert.equal(prReminders(f).length, 2);
  await runAt(f, ms(30, -1));
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(31));
  assert.equal(f.state.prs.get(10).state, 'closed');
});

// -- Controlled assignment recovery -------------------------------------------

const restoredNotes = f => botTexts(f, 10, /has been restored/);
const refusals = f => botTexts(f, 10, /could not be restored automatically/);
const assigneeNames = (f, n = 1) => f.state.issues.get(n).assignees.map(a => a.login);
const assignEvents = (f, login = 'alice') => f.state.events.get(1).filter(e => e.event === 'assigned' && e.assignee.login === login);
async function staleClosedAt(overrides) { const f = staleClosedFixture(overrides); await closeAsStale(f); return f; }

test('recovery: a stale-closed PR reopened by its author restores the assignment, label and a fresh window', async () => {
  const f = await staleClosedAt();
  assert.ok(botTexts(f, 10, /kubescape-policy:stale-closure-/).length === 1, 'the bot wrote a closure record');
  await reopen(f, ms(17, 9 * 3600e3));
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.deepEqual(assigneeNames(f), ['alice']);
  assert.equal(hasLabelNamed(f.state.issues.get(1), config.assignedLabel), true);
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
  assert.equal(restoredNotes(f).length, 1);
  assert.match(restoredNotes(f)[0].body, /@alice, your assignment to #1 has been restored.*duplicate PR detection, still apply/s);
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 1);
  assert.equal(Date.parse(assignEvents(f).at(-1).created_at), ms(17, 9 * 3600e3), 'assignment timer restarts at the restoration');
  // The reminder from before the closure is ignored and the window restarts from the reopening.
  const stage = f.state.comments.get(10).filter(isBot).length;
  for (const day of [18, 23]) { await runAt(f, ms(day, 7 * 3600e3)); assert.equal(f.state.prs.get(10).state, 'open', `day ${day}`); }
  assert.equal(prReminders(f).length, 1, 'no new reminder inside the first seven days');
  await runAt(f, ms(24, 10 * 3600e3));
  assert.equal(prReminders(f).length, 2);
  await runAt(f, ms(30, 12 * 3600e3));
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(31, 12 * 3600e3));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.ok(stage > 0);
});

test('recovery: repeated or redelivered reopen events restore once and never override a later maintainer decision', async () => {
  const f = await staleClosedAt();
  await reopen(f, ms(17));
  for (let n = 0; n < 3; n++) await f.execute('pull_request_target', { action: 'reopened', pull_request: f.state.prs.get(10) });
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 1);
  assert.equal(restoredNotes(f).length, 1);
  // A maintainer later removes the assignment; a redelivered event must not undo that.
  f.state.issues.get(1).assignees = [];
  await f.execute('pull_request_target', { action: 'reopened', pull_request: f.state.prs.get(10) });
  assert.deepEqual(assigneeNames(f), []);
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 1);
});

test('recovery is refused, with the reason and next step, when its conditions fail', async () => {
  const cases = {
    'another contributor holds the issue': { mutate: f => { f.state.issues.get(1).assignees = [user('bob')]; }, reason: /already has an assignee/, keeps: ['bob'] },
    'the issue is closed': { mutate: f => { f.state.issues.get(1).state = 'closed'; }, reason: /closed/, keeps: [] },
    'the issue needs triage again': { mutate: f => { f.state.issues.get(1).labels.push(label(config.needsTriageLabel)); }, reason: /triage/, keeps: [] },
    'the contributor is at the assignment limit': { mutate: f => { for (const n of [2, 3, 4]) { f.state.issues.get(n).assignees.push(user('alice')); f.state.issues.get(n).labels.push(label(config.pinnedLabel)); } }, reason: /3 active issue assignments/, keeps: [] },
    'the beginner-label limit is reached': { mutate: f => { const good = label('good first issue'); f.state.issues.get(1).labels.push(good); for (const n of [2, 3]) { f.state.issues.get(n).assignees.push(user('alice')); f.state.issues.get(n).labels.push(good, label(config.pinnedLabel)); } }, reason: /good first issue/, keeps: [] },
    'the PR also links a nonexistent issue': { mutate: f => { f.state.prs.get(10).body = 'Fixes #1\nRefs #99'; }, reason: /#99 does not exist/, keeps: [] },
  };
  for (const [name, c] of Object.entries(cases)) {
    const f = await staleClosedAt();
    c.mutate(f);
    await reopen(f, ms(17));
    assert.equal(f.state.prs.get(10).state, 'closed', name);
    assert.deepEqual(assigneeNames(f), c.keeps, `${name}: nobody is assigned or displaced`);
    assert.equal(refusals(f).length, 1, name);
    assert.match(refusals(f)[0].body, c.reason, name);
    assert.match(refusals(f)[0].body, /ask a maintainer to assign you, then reopen this PR/, name);
    assert.equal(restoredNotes(f).length, 0, name);
    assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 0, name);
  }
});

test('recovery never bypasses duplicate validation: an eligible competing PR appearing mid-recovery blocks it', async () => {
  const f = await staleClosedAt();
  const list = f.github.rest.issues.listForRepo;
  let reads = 0;
  f.github.rest.issues.listForRepo = async args => {
    // The read immediately before the write: bob gets the issue and an eligible PR meanwhile.
    if (args.assignee === 'alice' && ++reads === 2) {
      f.state.issues.get(1).assignees.push(user('bob'));
      f.state.prs.set(9, bobPR(9, { created_at: date(0) }));
    }
    return list(args);
  };
  await reopen(f, ms(17));
  assert.deepEqual(assigneeNames(f), ['bob']);
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(f.state.prs.get(9).state, 'open');
  assert.equal(restoredNotes(f).length, 0);
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 0);
});

test('recovery is not blocked by an earlier PR that is not eligible, and duplicates are still enforced afterwards', async () => {
  const f = await staleClosedAt({ prs: [pr(10), pr(9, { user: user('carol'), head: { sha: '9'.repeat(40) } })] });
  await reopen(f, ms(17));
  assert.equal(f.state.prs.get(10).state, 'open'); // carol is not assigned: her PR is ineligible
  assert.deepEqual(assigneeNames(f), ['alice']);
});

test('ordinary closed PRs cannot use recovery, whoever closed them and whatever the comments say', async () => {
  const forged = { id: 7000, user: user('alice'), created_at: date(14), updated_at: date(14),
    body: `<!-- kubescape-policy:stale-closure-1-1 -->\n<!-- policy-data ${JSON.stringify({ user: 'alice', issues: [1], closed: date(15) })} -->\nRecord` };
  const cases = {
    'closed by the contributor': { closer: user('alice'), forge: true },
    'closed by a maintainer': { closer: user('maintainer'), forge: true },
    'forged record by a user named like the bot': { closer: user('alice'), forge: 'impersonation' },
  };
  for (const [name, c] of Object.entries(cases)) {
    const f = prFixture({ issues: [assigned()], prs: [pr(10)] });
    f.state.events.set(10, [{ id: 1, event: 'closed', actor: c.closer, created_at: date(15) }]);
    f.state.prs.get(10).state = 'closed'; f.state.prs.get(10).closed_at = date(15);
    f.state.issues.get(1).assignees = []; // released when it was closed
    f.state.comments.set(10, [c.forge === 'impersonation' ? { ...forged, user: user('github-actions[bot]', 'User') } : forged]);
    await reopen(f, ms(16));
    assert.equal(f.state.prs.get(10).state, 'closed', name);
    assert.deepEqual(assigneeNames(f), [], name);
    assert.equal(restoredNotes(f).length + refusals(f).length, 0, `${name}: not even attempted`);
  }
});

test('recovery is one-shot: a later non-inactivity closure by the bot cannot reuse the old record', async () => {
  const f = await staleClosedAt();
  await reopen(f, ms(17));
  assert.deepEqual(assigneeNames(f), ['alice']);
  f.state.issues.get(1).assignees = []; // a maintainer unassigns alice in the UI
  f.at(ms(18));
  await f.execute('issues', { action: 'unassigned', issue: f.state.issues.get(1), assignee: user('alice'), sender: user('maintainer') });
  assert.equal(f.state.prs.get(10).state, 'closed', 'closed by the bot for the missing assignment');
  await reopen(f, ms(19));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.deepEqual(assigneeNames(f), []);
  assert.equal(restoredNotes(f).length, 1);
});

test('recovery requires the author to have reopened the PR', async () => {
  const f = await staleClosedAt();
  await reopen(f, ms(17), 10, 'maintainer');
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.deepEqual(assigneeNames(f), []);
  assert.equal(restoredNotes(f).length + refusals(f).length, 0);
});

test('recovery needs the record to be tied to the closure: a failed record write leaves recovery unavailable and reported', async () => {
  const f = prFixture({ issues: [assigned(), issue(2), issue(3), issue(4)] });
  const create = f.github.rest.issues.createComment;
  f.github.rest.issues.createComment = async a => { if (/stale-closure-/.test(a.body)) throw new Error('comment update outage'); return create(a); };
  await runAt(f, ms(8));
  f.at(ms(15));
  await assert.rejects(f.execute('schedule'), /comment update outage/);
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.deepEqual(assigneeNames(f), []); // the release still happened
  f.github.rest.issues.createComment = create;
  await reopen(f, ms(17));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.deepEqual(assigneeNames(f), []);
  assert.equal(restoredNotes(f).length, 0);
});

test('recovery API failures never close the PR, assign twice or leave a half-restored state; a retry completes it', async () => {
  const f = await staleClosedAt();
  const add = f.github.rest.issues.addAssignees;
  f.github.rest.issues.addAssignees = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
  f.state.prs.get(10).state = 'open';
  f.state.events.set(10, [...f.state.events.get(10), { id: 4000, event: 'reopened', actor: user('alice'), created_at: date(17) }]);
  f.at(ms(17));
  await assert.rejects(f.execute('pull_request_target', { action: 'reopened', pull_request: f.state.prs.get(10) }), /Service Unavailable/);
  assert.equal(f.state.prs.get(10).state, 'open', 'a failed recovery does not close the PR');
  assert.deepEqual(assigneeNames(f), []);
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
  assert.equal(refusals(f).length + restoredNotes(f).length, 0, 'no outcome recorded, so a retry is allowed');
  f.github.rest.issues.addAssignees = add;
  await runAt(f, ms(18)); // the next scheduled run retries
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.deepEqual(assigneeNames(f), ['alice']);
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 1);
  assert.equal(restoredNotes(f).length, 1);
});

test('recovery does not claim an assignment GitHub silently dropped', async () => {
  const f = await staleClosedAt();
  f.github.rest.issues.addAssignees = async a => ({ data: structuredClone(f.state.issues.get(a.issue_number)) });
  await reopen(f, ms(17));
  assert.deepEqual(assigneeNames(f), []);
  assert.equal(hasLabelNamed(f.state.issues.get(1), config.assignedLabel), false);
  assert.equal(restoredNotes(f).length, 0);
  assert.match(refusals(f)[0].body, /GitHub did not assign you to #1/);
  assert.equal(f.state.prs.get(10).state, 'closed');
});

test('recovery that cannot restore every linked issue restores none', async () => {
  const f = prFixture({ issues: [assigned(), assigned('alice', { number: 2 }), issue(3), issue(4)], prs: [pr(10, { body: 'Fixes #1\nFixes #2' })] });
  f.state.events.get(2).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
  await closeAsStale(f);
  assert.deepEqual([assigneeNames(f, 1), assigneeNames(f, 2)], [[], []]);
  f.state.issues.get(2).assignees = [user('bob')]; // #2 goes to someone else
  await reopen(f, ms(17));
  assert.deepEqual([assigneeNames(f, 1), assigneeNames(f, 2)], [[], ['bob']]);
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 0);
});

// Multi-issue recovery is all-or-nothing, whichever operation fails part-way.
async function threeIssueClosure() {
  const f = prFixture({ issues: [assigned(), assigned('alice', { number: 2 }), assigned('alice', { number: 3 }), issue(4)], prs: [pr(10, { body: 'Fixes #1\nFixes #2\nFixes #3' })] });
  for (const n of [2, 3]) f.state.events.get(n).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
  await closeAsStale(f);
  assert.deepEqual([1, 2, 3].map(n => assigneeNames(f, n)), [[], [], []]);
  return f;
}
const holders = f => [1, 2, 3].map(n => assigneeNames(f, n).join('+') || '-').join(' ');
const net = f => f.state.mutations.filter(m => m[0] === 'assign').length - f.state.mutations.filter(m => m[0] === 'unassign').length;
const labelled = f => [1, 2, 3].map(n => hasLabelNamed(f.state.issues.get(n), config.assignedLabel));
const reopenAt = async (f, day) => {
  f.state.prs.get(10).state = 'open';
  f.state.events.set(10, [...f.state.events.get(10), { id: 4000 + day, event: 'reopened', actor: user('alice'), created_at: date(day) }]);
  f.at(ms(day));
  return f.execute('pull_request_target', { action: 'reopened', pull_request: f.state.prs.get(10) });
};
const failNth = (f, method, nth, error) => {
  const original = f.github.rest.issues[method];
  let calls = 0;
  f.github.rest.issues[method] = async args => { if (++calls === nth) throw error; return original(args); };
  return () => { f.github.rest.issues[method] = original; };
};

test('recovery: an API failure on any later issue releases the earlier ones and the retry completes all of them', async () => {
  for (const nth of [1, 2, 3]) {
    const f = await threeIssueClosure();
    const base = net(f);
    const heal = failNth(f, 'addAssignees', nth, Object.assign(new Error('Service Unavailable'), { status: 503 }));
    await assert.rejects(reopenAt(f, 17), /Service Unavailable/);
    assert.equal(holders(f), '- - -', `failure on write ${nth}: no partial assignment left`);
    assert.deepEqual(labelled(f), [false, false, false], `failure on write ${nth}: no stray labels`);
    assert.equal(f.state.prs.get(10).state, 'open', 'a failed recovery never closes the PR');
    assert.equal(refusals(f).length + restoredNotes(f).length, 0, 'no outcome recorded, so a retry is allowed');
    heal();
    await runAt(f, ms(18));
    assert.equal(holders(f), 'alice alice alice', `retry after failure on write ${nth}`);
    assert.deepEqual(labelled(f), [true, true, true]);
    assert.equal(restoredNotes(f).length, 1);
    assert.equal(net(f) - base, 3, 'net assignments equal the three issues: nothing leaked, nothing duplicated');
    assert.equal(f.state.prs.get(10).state, 'open');
  }
});

test('recovery: when the rollback itself fails the state is reported and the retry converges without duplicates', async () => {
  const f = await threeIssueClosure();
  const base = net(f);
  const healWrite = failNth(f, 'addAssignees', 3, new Error('write outage'));
  const healRollback = failNth(f, 'removeAssignees', 1, new Error('rollback outage')); // releasing #1 fails
  await assert.rejects(reopenAt(f, 17), error => /write outage/.test(error.message) || /rollback outage/.test(error.message));
  // #2 was released despite #1's release failing: each rollback step is independent.
  assert.equal(holders(f), 'alice - -');
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(refusals(f).length + restoredNotes(f).length, 0);
  healWrite(); healRollback();
  await runAt(f, ms(18));
  assert.equal(holders(f), 'alice alice alice');
  assert.equal(net(f) - base, 3);
  assert.deepEqual([1, 2, 3].map(n => assigneeNames(f, n).length), [1, 1, 1], 'no duplicate assignee entries');
  assert.equal(restoredNotes(f).length, 1);
});

test('recovery: a refusal, a dropped assignee or a failed recheck part-way releases everything already restored', async () => {
  const injections = {
    'another contributor takes the last issue': f => { const list = f.github.rest.issues.listForRepo; let n = 0; f.github.rest.issues.listForRepo = async a => { if (a.assignee === 'alice' && ++n === 6) f.state.issues.get(3).assignees.push(user('bob')); return list(a); }; },
    'GitHub drops the second assignee': f => { const add = f.github.rest.issues.addAssignees; let n = 0; f.github.rest.issues.addAssignees = async a => { if (++n === 2) return { data: structuredClone(f.state.issues.get(a.issue_number)) }; return add(a); }; },
    'the recheck read fails for the second issue': f => failNth(f, 'listForRepo', 5, new Error('list outage')),
  };
  for (const [name, inject] of Object.entries(injections)) {
    const f = await threeIssueClosure();
    inject(f);
    await reopenAt(f, 17).catch(() => {});
    assert.ok(!['alice', 'alice alice', 'alice alice -'].includes(holders(f)) && !/alice/.test(holders(f).replace(/bob/g, '')), `${name}: ${holders(f)}`);
    assert.deepEqual(labelled(f).slice(0, 2), [false, false], name);
    assert.equal(restoredNotes(f).length, 0, name);
  }
});

test('recovery of an issue the author was not assigned to at closure is refused', async () => {
  const f = await staleClosedAt();
  f.state.prs.get(10).body = 'Fixes #1\nFixes #2'; // the contributor edits the closed PR to claim another free issue
  await reopen(f, ms(17));
  assert.deepEqual([assigneeNames(f, 1), assigneeNames(f, 2)], [[], []]);
  assert.match(refusals(f)[0].body, /not assigned to #2 when this PR was closed/);
  assert.equal(f.state.prs.get(10).state, 'closed');
});

test('reopening is refused when another contributor now holds the issue', async () => {
  const f = staleClosedFixture();
  await closeAsStale(f);
  f.state.issues.get(1).assignees.push(user('bob'));
  await reopen(f, ms(16));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.deepEqual(f.state.issues.get(1).assignees.map(a => a.login), ['bob']);
});

test('reopening is refused when another valid PR already covers the issue', async () => {
  const f = staleClosedFixture();
  await closeAsStale(f);
  f.state.issues.get(1).assignees.push(user('alice'), user('bob'));
  f.state.prs.set(9, pr(9, { user: user('bob'), head: { sha: '9'.repeat(40) } }));
  f.state.prs.get(9).created_at = date(0.5);
  await reopen(f, ms(16));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.match(botTexts(f, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/).at(-1).body, /open PR from a current assignee: #9/);
  assert.equal(f.state.prs.get(9).state, 'open');
});

test('an assignee already at the three-assignment limit cannot be reassigned, so the PR stays closed', async () => {
  const f = staleClosedFixture();
  await closeAsStale(f);
  for (const n of [2, 3, 4]) f.state.issues.get(n).assignees.push(user('alice'));
  await f.command(1, '/assign @alice', 'maintainer');
  assert.deepEqual(f.state.issues.get(1).assignees, []);
  assert.match(botTexts(f, 1, /3 active issue assignments|already have 3/).at(-1).body, /3 active issue assignments/);
  await reopen(f, ms(16));
  assert.equal(f.state.prs.get(10).state, 'closed');
});

test('a closed or untriaged issue keeps a reopened PR closed', async () => {
  const closed = staleClosedFixture();
  await closeAsStale(closed);
  closed.state.issues.get(1).state = 'closed';
  await reopen(closed, ms(16));
  assert.equal(closed.state.prs.get(10).state, 'closed');
  const untriaged = staleClosedFixture();
  await closeAsStale(untriaged);
  untriaged.state.issues.get(1).labels.push(label(config.needsTriageLabel));
  untriaged.state.issues.get(1).assignees.push(user('alice'));
  await reopen(untriaged, ms(16));
  assert.equal(untriaged.state.prs.get(10).state, 'closed');
  assert.match(botTexts(untriaged, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/).at(-1).body, /needs maintainer triage/);
});

test('a PR closed for a different policy violation gets that violation, not the inactivity wording', async () => {
  const f = fixture({ day: 2, issues: [issue(1, { labels: [label(config.needsTriageLabel)], assignees: [user('alice')] })], prs: [pr()] });
  await f.execute('pull_request_target', { pull_request: pr() });
  assert.equal(f.state.prs.get(10).state, 'closed');
  const first = botTexts(f, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/).at(-1).body;
  assert.match(first, /needs maintainer triage/);
  assert.doesNotMatch(first, /no response|inactiv/i);
  f.state.issues.get(1).labels = [label(config.assignedLabel)];
  f.state.issues.get(1).assignees = [user('alice')];
  await reopen(f, ms(3));
  assert.equal(f.state.prs.get(10).state, 'open');
});

// -- Duplicate PR eligibility ------------------------------------------------

const both = () => issue(1, { labels: [label(config.assignedLabel)], assignees: [user('alice'), user('bob')] });
const bobPR = (number = 11, overrides = {}) => pr(number, { user: user('bob'), head: { sha: String(number).repeat(40).slice(0, 40) }, ...overrides });
const openedEvent = (f, n) => f.execute('pull_request_target', { action: 'opened', pull_request: f.state.prs.get(n) });

test('duplicates: two assigned contributors with valid PRs keep exactly the earliest one', async () => {
  const f = fixture({ issues: [both()], prs: [pr(10), bobPR(11)] });
  await openedEvent(f, 11);
  assert.deepEqual([...f.state.prs.values()].map(p => p.state), ['open', 'closed']);
  assert.equal(f.state.checkWrites.filter(w => w.head_sha === SHA).at(-1).conclusion, 'success');
});

test('duplicates: an invalid earlier PR does not block a valid later PR, whatever invalidates it', async () => {
  const cases = {
    'nonexistent issue': { issues: [both()], body: 'Fixes #1, Fixes #99' },
    'untriaged linked issue': { issues: [both(), issue(2, { labels: [label(config.needsTriageLabel)], assignees: [user('alice')] })], body: 'Fixes #1\nRefs #2' },
    'closed linked issue': { issues: [both(), issue(2, { state: 'closed', assignees: [user('alice')] })], body: 'Fixes #1\nRefs #2' },
    'pull request as issue': { issues: [both()], body: 'Fixes #1\nRefs #11', extraPR: pr(11) },
  };
  for (const [name, c] of Object.entries(cases)) {
    const f = fixture({ issues: c.issues, prs: [pr(10, { body: c.body }), bobPR(12)] });
    if (c.extraPR) f.state.prs.set(11, { ...c.extraPR, user: user('carol'), body: 'unrelated' });
    await openedEvent(f, 12);
    assert.equal(f.state.prs.get(12).state, 'open', name);
    assert.equal(f.state.checkWrites.filter(w => w.head_sha === f.state.prs.get(12).head.sha).at(-1).conclusion, 'success', name);
    assert.equal(f.state.prs.get(10).state, 'open', name); // invalid, but not closed: it only fails its check
  }
});

test('duplicates: an earlier PR by someone who is no longer assigned does not block', async () => {
  const f = fixture({ issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('bob')] })], prs: [pr(10), bobPR(11)] });
  await openedEvent(f, 11);
  assert.equal(f.state.prs.get(11).state, 'open');
});

test('duplicates: reopening an eligible earlier PR revalidates the later one; an ineligible one does not', async () => {
  const f = fixture({ issues: [both()], prs: [pr(10, { state: 'closed' }), bobPR(11)] });
  await openedEvent(f, 11);
  assert.equal(f.state.prs.get(11).state, 'open');
  await reopen(f, ms(13), 10);
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(f.state.prs.get(11).state, 'closed');
  const g = fixture({ issues: [both()], prs: [pr(10, { state: 'closed', body: 'Fixes #1, Fixes #99' }), bobPR(11)] });
  await openedEvent(g, 11);
  await reopen(g, ms(13), 10);
  assert.equal(g.state.prs.get(11).state, 'open');
});

test('duplicates: closing or editing the earlier PR revalidates the later one', async () => {
  const f = fixture({ issues: [both()], prs: [pr(10), bobPR(11, { labels: [label(config.pinnedLabel)] })] });
  await f.execute('pull_request_target', { action: 'opened', pull_request: f.state.prs.get(11) });
  assert.equal(f.state.checkWrites.filter(w => w.head_sha === f.state.prs.get(11).head.sha).at(-1).conclusion, 'failure'); // pinned: fails but stays open
  Object.assign(f.state.prs.get(10), { state: 'closed', closed_at: date(12) });
  f.state.events.set(10, [{ id: 50, event: 'closed', actor: user('alice'), created_at: date(12) }]);
  await f.execute('pull_request_target', { action: 'closed', pull_request: f.state.prs.get(10) });
  assert.equal(f.state.checkWrites.filter(w => w.head_sha === f.state.prs.get(11).head.sha).at(-1).conclusion, 'success');
  const g = fixture({ issues: [both()], prs: [pr(10), bobPR(11, { labels: [label(config.pinnedLabel)] })] });
  await g.execute('pull_request_target', { action: 'opened', pull_request: g.state.prs.get(11) });
  const oldBody = g.state.prs.get(10).body;
  g.state.prs.get(10).body = 'Fixes #99'; // the earlier PR no longer targets the issue
  await g.execute('pull_request_target', { action: 'edited', pull_request: g.state.prs.get(10), changes: { body: { from: oldBody } } });
  assert.equal(g.state.checkWrites.filter(w => w.head_sha === g.state.prs.get(11).head.sha).at(-1).conclusion, 'success');
});

test('duplicates: an earlier PR becoming ineligible frees a later PR on the next issue event', async () => {
  const f = fixture({ issues: [both()], prs: [pr(10), bobPR(11, { labels: [label(config.pinnedLabel)] })] });
  await f.execute('pull_request_target', { action: 'opened', pull_request: f.state.prs.get(11) });
  f.state.issues.get(1).assignees = [user('bob')];
  await f.execute('issues', { action: 'unassigned', issue: f.state.issues.get(1), assignee: user('alice'), sender: user('maintainer') });
  assert.equal(f.state.checkWrites.filter(w => w.head_sha === f.state.prs.get(11).head.sha).at(-1).conclusion, 'success');
});

test('duplicates: an issue event revalidates PRs that share an issue with an affected PR, in both directions', async () => {
  const pinned = label(config.pinnedLabel);
  const two = () => issue(2, { labels: [label(config.assignedLabel)], assignees: [user('alice')] });
  // The earlier PR becomes ineligible through its OTHER issue: the later PR (linking only #1) is freed.
  const freed = fixture({ issues: [both(), two()], prs: [pr(10, { body: 'Fixes #1\nRefs #2' }), bobPR(11, { labels: [pinned] })] });
  await openedEvent(freed, 11);
  assert.equal(freed.state.checkWrites.filter(w => w.head_sha === freed.state.prs.get(11).head.sha).at(-1).conclusion, 'failure');
  freed.state.issues.get(2).state = 'closed';
  await freed.execute('issues', { action: 'closed', issue: freed.state.issues.get(2), sender: user('maintainer') });
  assert.equal(freed.state.checkWrites.filter(w => w.head_sha === freed.state.prs.get(11).head.sha).at(-1).conclusion, 'success');
  // The earlier PR becomes eligible through its OTHER issue: the later PR is now a duplicate.
  const blocked = fixture({ issues: [both(), issue(2, { labels: [label(config.needsTriageLabel)], assignees: [user('alice')] })], prs: [pr(10, { body: 'Fixes #1\nRefs #2' }), bobPR(11)] });
  await openedEvent(blocked, 11);
  assert.equal(blocked.state.prs.get(11).state, 'open');
  blocked.state.issues.get(2).labels = [];
  await blocked.execute('issues', { action: 'unlabeled', issue: blocked.state.issues.get(2), label: label(config.needsTriageLabel), sender: user('maintainer') });
  assert.equal(blocked.state.prs.get(11).state, 'closed');
});

test('duplicates: simultaneous PRs resolve to the same survivor in any event order', async () => {
  for (const order of [[11, 12], [12, 11], [12, 12, 11]]) {
    const f = fixture({ issues: [both()], prs: [pr(10, { body: 'Fixes #99' }), bobPR(11), pr(12, { user: user('alice'), head: { sha: 'c'.repeat(40) } })] });
    for (const n of order) await openedEvent(f, n);
    assert.deepEqual([11, 12].map(n => f.state.prs.get(n).state), ['open', 'closed'], order.join());
    assert.equal(f.state.prs.get(10).state, 'open');
  }
});

test('duplicates: with several linked issues each issue is evaluated independently', async () => {
  const f = fixture({ issues: [both(), issue(2, { labels: [label(config.assignedLabel)], assignees: [user('alice'), user('bob')] })], prs: [pr(10, { body: 'Fixes #1\nFixes #2' }), bobPR(11, { body: 'Fixes #2' })] });
  await openedEvent(f, 11);
  assert.equal(f.state.prs.get(11).state, 'closed');
  assert.match(botTexts(f, 11, /kubescape-policy:closure(?:-[\d-]+)? -->/).at(-1).body, /Issue #2 already has an open PR from a current assignee: #10/);
  const g = fixture({ issues: [both(), issue(2, { labels: [label(config.assignedLabel)], assignees: [user('alice'), user('bob')] })], prs: [pr(10, { body: 'Fixes #1\nFixes #99' }), bobPR(11, { body: 'Fixes #2' })] });
  await openedEvent(g, 11);
  assert.equal(g.state.prs.get(11).state, 'open');
});

test('duplicates: draft PRs block like any other eligible PR and a shared head aggregates one check', async () => {
  const f = fixture({ issues: [both()], prs: [pr(10, { draft: true }), bobPR(11, { head: { sha: SHA } })] });
  await openedEvent(f, 11);
  assert.equal(f.state.prs.get(11).state, 'closed');
  assert.equal(f.state.checks.size, 1);
  const check = f.state.checkWrites.at(-1);
  assert.equal(check.conclusion, 'failure');
  assert.match(check.output.summary, /#10: Passed/);
  assert.match(check.output.summary, /#11:.*already has an open PR/);
});

test('duplicates: an existing success is withdrawn when the PR stops being eligible', async () => {
  const f = fixture({ issues: [assigned()], prs: [pr(10, { labels: [label(config.pinnedLabel)] })] });
  await f.execute('pull_request_target', { pull_request: pr(10) });
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'success');
  f.state.issues.get(1).assignees = [];
  await f.execute('issues', { action: 'unassigned', issue: f.state.issues.get(1), assignee: user('alice'), sender: user('maintainer') });
  assert.equal(f.state.checkWrites.at(-1).conclusion, 'failure');
});

test('duplicates: after every relevant event two eligible duplicates never both pass', async () => {
  const f = fixture({ issues: [both()], prs: [pr(10, { state: 'closed' }), bobPR(11)] });
  await openedEvent(f, 11);
  await reopen(f, ms(13), 10);
  const open = [...f.state.prs.values()].filter(p => p.state === 'open');
  assert.equal(open.length, 1);
  assert.equal(open[0].number, 10);
});

// -- Assigned label ----------------------------------------------------------

const unassignedEvent = (f, login) => f.execute('issues', { action: 'unassigned', issue: structuredClone(f.state.issues.get(1)), assignee: user(login), sender: user('maintainer') });
const hasAssigned = f => hasLabelNamed(f.state.issues.get(1), config.assignedLabel);

test('label: manually removing the last assignee in the UI removes the Assigned label, using live state', async () => {
  const f = fixture({ issues: [assigned('bob')] });
  f.state.issues.get(1).assignees = [];
  await unassignedEvent(f, 'bob');
  assert.equal(hasAssigned(f), false);
  await unassignedEvent(f, 'bob'); // repeated delivery
  assert.equal(hasAssigned(f), false);
});

test('label: removing one of several assignees keeps the label, and a stale payload cannot strip it', async () => {
  const f = fixture({ issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('carol'), user('bob')] })] });
  f.state.issues.get(1).assignees = [user('carol')];
  await unassignedEvent(f, 'bob');
  assert.equal(hasAssigned(f), true);
  const g = fixture({ issues: [assigned('bob')] });
  await g.execute('issues', { action: 'unassigned', issue: issue(1), assignee: user('alice'), sender: user('maintainer') }); // payload claims nobody is assigned
  assert.equal(hasAssigned(g), true);
});

test('label: /unassign-me and /unassign release honestly, repeat safely and keep the label for remaining assignees', async () => {
  const f = fixture({ issues: [issue(1, { labels: [label(config.assignedLabel)], assignees: [user('bob'), user('carol')] })] });
  f.state.permissions.set('dave', 'read');
  const last = () => botTexts(f, 1, /command-/).at(-1).body.split('\n')[1];
  await f.command(1, '/unassign-me', 'bob');
  assert.equal(last(), '@bob, your assignment has been released.');
  assert.equal(hasAssigned(f), true); // carol remains
  await f.command(1, '/unassign-me', 'bob');
  assert.equal(last(), '@bob, you are not assigned to this issue.');
  await f.command(1, '/unassign-me', 'dave');
  assert.equal(last(), '@dave, you are not assigned to this issue.');
  await f.command(1, '/unassign @carol', 'maintainer');
  assert.equal(last(), '@carol, your assignment has been released.');
  assert.equal(hasAssigned(f), false);
  await f.command(1, '/unassign @carol', 'maintainer');
  assert.equal(last(), '@maintainer, carol is not assigned to this issue.');
  assert.equal(f.state.mutations.filter(m => m[0] === 'unassign').length, 2);
});

test('label: expiry, PR-closure release, self-assignment rollback and reassignment all keep the label accurate', async () => {
  const expiry = assignmentFixture();
  await runAt(expiry, ms(8));
  await runAt(expiry, ms(15));
  assert.equal(hasAssigned(expiry), false);
  const closure = fixture({ issues: [issue(1, { labels: [label(config.assignedLabel), label(config.needsTriageLabel)], assignees: [user('alice')] })], prs: [pr()] });
  await closure.execute('pull_request_target', { pull_request: pr() });
  assert.deepEqual(closure.state.issues.get(1).assignees, []);
  assert.equal(hasAssigned(closure), false);
  const rollback = fixture({ issues: [issue(1)] });
  rollback.state.issues.get(1).assignees = [user('alice')];
  rollback.state.events.set(1, [{ id: 50, event: 'assigned', actor: user('alice'), assignee: user('alice'), created_at: date(12) }]);
  await rollback.execute('issues', { action: 'assigned', issue: issue(1), assignee: user('alice'), sender: user('alice') });
  assert.deepEqual(rollback.state.issues.get(1).assignees, []);
  assert.equal(hasAssigned(rollback), false);
  const reassign = fixture({ issues: [issue(1)] });
  await reassign.command(1, '/assign @alice', 'maintainer');
  await reassign.command(1, '/unassign @alice', 'maintainer');
  assert.equal(hasAssigned(reassign), false);
  await reassign.command(1, '/assign @bob', 'maintainer');
  assert.equal(hasAssigned(reassign), true);
});

test('label: scheduled reconciliation repairs wrong labels in both directions and tolerates missing labels', async () => {
  const f = fixture({ day: 2, issues: [issue(1, { labels: [label(config.assignedLabel)] }), issue(2, { assignees: [user('alice')] }),
    issue(3, { labels: [label(config.assignedLabel)], assignees: [user('bob')] }), issue(4)] });
  await f.execute('schedule');
  assert.equal(hasLabelNamed(f.state.issues.get(1), config.assignedLabel), false);
  assert.equal(hasLabelNamed(f.state.issues.get(2), config.assignedLabel), true);
  assert.equal(hasLabelNamed(f.state.issues.get(3), config.assignedLabel), true);
  assert.equal(hasLabelNamed(f.state.issues.get(4), config.assignedLabel), false);
  const race = fixture({ day: 2, issues: [issue(1, { labels: [label(config.assignedLabel)] })] });
  race.github.rest.issues.removeLabel = async () => { throw Object.assign(new Error('Label does not exist'), { status: 404 }); };
  await race.execute('schedule'); // the label vanished between read and delete
});

test('label: a partial failure keeps the release, reports the error, and the next run repairs the label', async () => {
  const f = fixture({ issues: [assigned('bob')] });
  const remove = f.github.rest.issues.removeLabel;
  f.github.rest.issues.removeLabel = async () => { throw new Error('label outage'); };
  await assert.rejects(f.command(1, '/unassign-me', 'bob'), /label outage/);
  assert.deepEqual(f.state.issues.get(1).assignees, []);
  assert.match(botTexts(f, 1, /command-/).at(-1).body, /released/); // not "you are not assigned"
  f.github.rest.issues.removeLabel = remove;
  await f.execute('schedule');
  assert.equal(hasAssigned(f), false);
});

test('label: a permission failure on unassignment leaves assignment and label untouched and reports the error', async () => {
  const f = fixture({ issues: [assigned('bob')] });
  f.github.rest.issues.removeAssignees = async () => { throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 }); };
  await assert.rejects(f.command(1, '/unassign-me', 'bob'), /not accessible/);
  assert.deepEqual(f.state.issues.get(1).assignees.map(a => a.login), ['bob']);
  assert.equal(hasAssigned(f), true);
  assert.equal(botTexts(f, 1, /command-/).length, 0);
});

test('label: manual edits of the Assigned label are corrected from the live assignee list', async () => {
  const f = fixture({ issues: [assigned('bob')] });
  f.state.issues.get(1).labels = [];
  await f.execute('issues', { action: 'unlabeled', issue: f.state.issues.get(1), label: label(config.assignedLabel) });
  assert.equal(hasAssigned(f), true);
  const g = fixture({ issues: [issue(1, { labels: [label(config.assignedLabel)] })] });
  await g.execute('issues', { action: 'labeled', issue: g.state.issues.get(1), label: label(config.assignedLabel) });
  assert.equal(hasAssigned(g), false);
});

test('label: an assignment whose label write failed is repaired by the scheduled run and then expires normally', async () => {
  const f = fixture({ day: 5, issues: [issue(1)] });
  const add = f.github.rest.issues.addLabels;
  f.github.rest.issues.addLabels = async a => { if (a.labels.includes(config.assignedLabel)) throw Object.assign(new Error('Bad Gateway'), { status: 502 }); return add(a); };
  await assert.rejects(f.command(1, '/assign @bob', 'maintainer'), /Bad Gateway/);
  f.github.rest.issues.addLabels = add;
  f.state.events.get(1).push({ id: 60, event: 'assigned', assignee: user('bob'), actor: user('maintainer'), created_at: date(5) });
  await runAt(f, ms(5));
  assert.equal(hasAssigned(f), true); // reconciliation added the missing label
  await runAt(f, ms(12));
  assert.match(assignmentReminders(f).at(-1).body, /@bob/);
  await runAt(f, ms(19));
  assert.deepEqual(f.state.issues.get(1).assignees, []);
  assert.equal(hasAssigned(f), false);
});

test('thresholds come only from config and the old values are gone', () => {
  assert.deepEqual([config.inactivityReminderDays, config.inactivityExpiryDays, config.reminderToActionDays], [7, 14, 7]);
  for (const stale of ['assignmentReminderDays', 'assignmentExpiryDays', 'requestedChangesStaleDays', 'stalePRCloseDays']) assert.equal(stale in config, false);
  const source = require('node:fs').readFileSync(require.resolve('../policy.cjs'), 'utf8');
  assert.doesNotMatch(source, /\b\d+ \* DAY\b/); // no hardcoded day counts: only DAY multiplied by a config value
});

// -- Review follow-ups ---------------------------------------------------------

const spyIssueReads = (f, numbers) => {
  const calls = [];
  for (const method of ['get', 'listComments', 'listEventsForTimeline']) {
    const original = f.github.rest.issues[method];
    f.github.rest.issues[method] = async args => { if (numbers.includes(args.issue_number)) calls.push(`${method} #${args.issue_number}`); return original(args); };
  }
  return calls;
};
const quiet = promise => promise.catch(() => {});

test('pre-rollout assigned issues are neither labelled nor read by any scheduled run', async () => {
  const old = { created_at: date(-10), updated_at: date(-5) };
  const f = fixture({ day: 1, issues: [issue(5, { ...old, assignees: [user('alice')] }), issue(6, { ...old, assignees: [user('bob')], labels: [label(config.assignedLabel)] })] });
  for (const n of [5, 6]) f.state.events.set(n, [{ id: 1, event: 'assigned', actor: user('maintainer'), assignee: user('alice'), created_at: date(-9) }]);
  const calls = spyIssueReads(f, [5, 6]);
  for (const day of [10, 11, 30]) await runAt(f, ms(day));
  assert.equal(hasLabelNamed(f.state.issues.get(5), config.assignedLabel), false, 'backlog issue stays unlabelled');
  assert.deepEqual(f.state.mutations, [], 'nothing was written');
  assert.deepEqual(calls, [], 'no detail, timeline or comment reads for backlog issues');
  assert.deepEqual(f.state.issues.get(6).assignees.map(a => a.login), ['bob'], 'and nothing was released');
});

test('an assignment made after rollout on an older issue is still labelled, reminded and released', async () => {
  const f = fixture({ day: 1, issues: [issue(5, { created_at: date(-10), updated_at: date(3), assignees: [user('alice')] })] });
  f.state.events.set(5, [{ id: 1, event: 'assigned', actor: user('maintainer'), assignee: user('alice'), created_at: date(3) }]);
  await runAt(f, ms(5));
  assert.equal(hasLabelNamed(f.state.issues.get(5), config.assignedLabel), true);
  await runAt(f, ms(10));
  assert.equal(assignmentReminders(f, 5).length, 1);
  await runAt(f, ms(17));
  assert.deepEqual(f.state.issues.get(5).assignees, []);
});

test('closed issues never gain the Assigned label, including after a maintainer removes it', async () => {
  const f = fixture({ day: 5, issues: [issue(1, { state: 'closed', assignees: [user('alice')] })] });
  const closed = () => structuredClone(f.state.issues.get(1));
  for (const action of ['unlabeled', 'labeled', 'unassigned']) {
    await f.execute('issues', { action, issue: closed(), label: label(config.assignedLabel), assignee: user('alice'), sender: user('maintainer') });
  }
  await runAt(f, ms(6));
  assert.equal(hasLabelNamed(f.state.issues.get(1), config.assignedLabel), false);
  assert.deepEqual(f.state.mutations, []);
  // The same edit on an open issue is still corrected from the live assignee list.
  f.state.issues.get(1).state = 'open';
  await f.execute('issues', { action: 'unlabeled', issue: closed(), label: label(config.assignedLabel), sender: user('maintainer') });
  assert.equal(hasLabelNamed(f.state.issues.get(1), config.assignedLabel), true);
});

test('stale label: a failed label write after the reminder is repaired by the next run without a second reminder', async () => {
  const f = prFixture();
  const original = f.github.rest.issues.addLabels;
  f.github.rest.issues.addLabels = async a => { throw Object.assign(new Error('label outage'), { status: 503 }); };
  await quiet(runAt(f, ms(8)));
  assert.equal(prReminders(f).length, 1);
  assert.equal(hasLabelNamed(f.state.prs.get(10), config.staleLabel), false);
  f.github.rest.issues.addLabels = original;
  await runAt(f, ms(9));
  assert.equal(hasLabelNamed(f.state.prs.get(10), config.staleLabel), true);
  assert.equal(prReminders(f).length, 1);
});

test('stale label: a manually removed label is restored inside the window and the PR is never closed without it', async () => {
  const f = prFixture();
  await runAt(f, ms(8));
  const strip = () => { f.state.prs.get(10).labels = f.state.prs.get(10).labels.filter(l => l.name !== config.staleLabel); };
  strip();
  await runAt(f, ms(10));
  assert.equal(hasLabelNamed(f.state.prs.get(10), config.staleLabel), true);
  assert.equal(prReminders(f).length, 1);
  strip();
  const original = f.github.rest.issues.addLabels;
  f.github.rest.issues.addLabels = async () => { throw new Error('label outage'); };
  await quiet(runAt(f, ms(15)));
  assert.equal(f.state.prs.get(10).state, 'open', 'no closure while the label cannot be applied');
  f.github.rest.issues.addLabels = original;
  await runAt(f, ms(15, 1000));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(hasLabelNamed(f.state.prs.get(10), config.staleLabel), true);
});

test('an author comment written before the reopening does not answer the restarted window', async () => {
  const f = await staleClosedAt();
  f.state.comments.set(10, [...f.state.comments.get(10), { id: 7001, user: user('alice'), body: 'Sorry for the delay, reopening now', created_at: date(16), updated_at: date(16) }]);
  await reopen(f, ms(17));
  assert.equal(f.state.prs.get(10).state, 'open');
  await runAt(f, ms(23));
  assert.equal(prReminders(f).length, 1);
  await runAt(f, ms(24));
  assert.equal(prReminders(f).length, 2, 'the fresh window still produces its reminder');
  await runAt(f, ms(31));
  assert.equal(f.state.prs.get(10).state, 'closed', 'and its closure');
});

test('an author comment written after the reopening answers the restarted window', async () => {
  const f = await staleClosedAt();
  await reopen(f, ms(17));
  f.state.comments.set(10, [...f.state.comments.get(10), { id: 7002, user: user('alice'), body: 'Working on it', created_at: new Date(ms(17, 3600e3)).toISOString(), updated_at: date(17) }]);
  for (const day of [24, 31, 40]) await runAt(f, ms(day));
  assert.equal(prReminders(f).length, 1);
  assert.equal(f.state.prs.get(10).state, 'open');
});

test('closing: a failed close leaves no record and no false claim; a later close writes one record once', async () => {
  const f = prFixture();
  await runAt(f, ms(8));
  const update = f.github.rest.pulls.update;
  f.github.rest.pulls.update = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
  await quiet(runAt(f, ms(15)));
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(botTexts(f, 10, /Record for|stale-closure-/).length, 0, 'no record on an open PR');
  f.github.rest.pulls.update = update;
  await runAt(f, ms(16));
  assert.equal(f.state.prs.get(10).state, 'closed');
  await runAt(f, ms(17));
  const records = botTexts(f, 10, /stale-closure-/);
  assert.equal(records.length, 1, 'exactly one record');
  const data = JSON.parse(records[0].body.match(/<!-- policy-data (\{.*\}) -->/)[1]);
  assert.equal(data.closed, f.state.prs.get(10).closed_at, 'tied to the closure');
  assert.doesNotMatch(records[0].body.replace(/<!--[\s\S]*?-->/g, ''), /reopen/i, 'reopen instructions are only in the closure comment');
  assert.equal(botTexts(f, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/).length, 1);
});

// Aggregate limits: nothing is assigned, notified or rolled back when the whole recovery cannot fit.
async function twoIssueClosure({ held = [], labels = [] } = {}) {
  const heldIssues = held.map((n, i) => issue(n, { assignees: [user('alice')], labels: [label(config.pinnedLabel), ...(labels[i + 2] ? [label(labels[i + 2])] : [])] }));
  const f = prFixture({ issues: [assigned('alice', { labels: [label(config.assignedLabel), ...(labels[0] ? [label(labels[0])] : [])] }),
    assigned('alice', { number: 2, labels: [label(config.assignedLabel), ...(labels[1] ? [label(labels[1])] : [])] }), ...heldIssues], prs: [pr(10, { body: 'Fixes #1\nFixes #2' })] });
  f.state.events.get(2).push({ id: 9, event: 'assigned', assignee: user('alice'), created_at: date(1) });
  for (const n of held) f.state.events.set(n, [{ id: 1, event: 'assigned', actor: user('maintainer'), assignee: user('alice'), created_at: date(1) }]);
  await closeAsStale(f);
  return f;
}

test('recovery: a two-issue PR is refused as a whole when the combined count exceeds maxAssignments, with no assign or release churn', async () => {
  const f = await twoIssueClosure({ held: [5, 6] }); // 2 held + 2 restored > 3
  const before = f.state.mutations.length;
  await reopenAt(f, 17);
  assert.deepEqual([1, 2].map(n => assigneeNames(f, n)), [[], []]);
  assert.equal(f.state.mutations.slice(before).filter(m => ['assign', 'unassign'].includes(m[0])).length, 0, 'no assignment and no rollback');
  assert.equal(f.state.events.get(1).filter(e => e.event === 'assigned').length, 1, 'no assignment event was emitted');
  assert.equal(refusals(f).length, 1);
  assert.equal(restoredNotes(f).length, 0);
});

test('recovery: a two-issue PR that fits within maxAssignments is restored in full', async () => {
  const f = await twoIssueClosure({ held: [5] }); // 1 held + 2 restored = 3
  await reopenAt(f, 17);
  assert.deepEqual([1, 2].map(n => assigneeNames(f, n)), [['alice'], ['alice']]);
  assert.equal(restoredNotes(f).length, 1);
});

test('recovery: beginner-label capacity is checked across all targets before anything is assigned', async () => {
  const first = 'good first issue';
  const over = await twoIssueClosure({ held: [5], labels: [first, first, first] }); // 1 held + 2 restored > 2
  const before = over.state.mutations.length;
  await reopenAt(over, 17);
  assert.deepEqual([1, 2].map(n => assigneeNames(over, n)), [[], []]);
  assert.equal(over.state.mutations.slice(before).filter(m => ['assign', 'unassign'].includes(m[0])).length, 0);
  assert.equal(refusals(over).length, 1);
  const fits = await twoIssueClosure({ labels: [first, first] }); // 2 restored = 2
  await reopenAt(fits, 17);
  assert.deepEqual([1, 2].map(n => assigneeNames(fits, n)), [['alice'], ['alice']]);
});

test('recovery trusts a closing event only when its actor is a Bot account named like the policy bot', async () => {
  const f = await staleClosedAt();
  const closed = f.state.events.get(10).filter(e => e.event === 'closed').at(-1);
  closed.actor = user('github-actions[bot]', 'User');
  await reopen(f, ms(17));
  assert.deepEqual(assigneeNames(f), []);
  assert.equal(restoredNotes(f).length, 0);
});

test('a refused self-assignment synchronizes the label exactly once, inside the error handling', async () => {
  const f = fixture({ day: 1, issues: [issue(1, { assignees: [user('alice')], labels: [label(config.assignedLabel)] })] });
  f.state.events.get(1).push({ id: 9, event: 'assigned', actor: user('alice'), assignee: user('alice'), created_at: date(1) });
  let readsAfterRelease = 0, released = false;
  const remove = f.github.rest.issues.removeAssignees, get = f.github.rest.issues.get;
  f.github.rest.issues.removeAssignees = async a => { released = true; return remove(a); };
  f.github.rest.issues.get = async a => { if (released) readsAfterRelease++; return get(a); };
  await f.execute('issues', { action: 'assigned', issue: structuredClone(f.state.issues.get(1)), assignee: user('alice'), sender: user('alice') });
  assert.deepEqual(f.state.issues.get(1).assignees, []);
  assert.equal(hasLabelNamed(f.state.issues.get(1), config.assignedLabel), false);
  assert.equal(readsAfterRelease, 2, 'one read by the single synchronization (label removal check included), none by a second one');
});

// -- Verified assignment and repeated stale closures ---------------------------------

const hasNamed = (n, f, name) => hasLabelNamed(f.state.issues.get(n), name);
const lastNote = (f, n = 1) => f.state.comments.get(n).filter(isBot).at(-1)?.body ?? '';

test('maintainer status comes from the legacy permission field: triage reads as read, maintain as write', async () => {
  for (const [role, maintainer] of [['read', false], ['triage', false], ['write', true], ['maintain', true], ['admin', true]]) {
    const f = fixture({ issues: [issue(1)] });
    f.state.permissions.set('carol', role);
    await f.command(1, '/assign @bob', 'carol');
    assert.deepEqual(f.state.issues.get(1).assignees.map(a => a.login), maintainer ? ['bob'] : [], role);
    if (!maintainer) assert.match(lastNote(f), /Only maintainers can assign/, role);
  }
});

test('an assignee GitHub silently drops is neither reported assigned nor labelled', async () => {
  const f = fixture({ issues: [issue(1)] });
  f.github.rest.issues.addAssignees = async a => ({ data: structuredClone(f.state.issues.get(a.issue_number)) });
  await f.command(1, '/assign @ghost', 'maintainer');
  assert.deepEqual(f.state.issues.get(1).assignees, []);
  assert.equal(hasNamed(1, f, config.assignedLabel), false);
  assert.match(lastNote(f), /GitHub did not assign ghost.*username is correct.*Nothing was changed/s);
  assert.doesNotMatch(lastNote(f), /, assigned\./);
});

test('a stale assignment response is re-fetched, and a dropped assignee repairs a stale Assigned label', async () => {
  // The response lags behind the stored state: the live issue decides.
  const g = fixture({ issues: [issue(1)] });
  const add = g.github.rest.issues.addAssignees;
  g.github.rest.issues.addAssignees = async a => { await add(a); return { data: issue(1) }; };
  await g.command(1, '/assign @alice', 'maintainer');
  assert.deepEqual(g.state.issues.get(1).assignees, [user('alice')]);
  assert.match(lastNote(g), /alice, assigned\./);
  // A stale Assigned label on an issue nobody holds is repaired, never kept.
  const h = fixture({ issues: [issue(1, { labels: [label(config.assignedLabel)] })] });
  h.github.rest.issues.addAssignees = async () => ({ data: issue(1) });
  await h.command(1, '/assign @ghost', 'maintainer');
  assert.equal(hasNamed(1, h, config.assignedLabel), false);
});

test('an assignment API failure changes nothing and a retry of the same comment completes it', async () => {
  const f = fixture({ issues: [issue(1)] });
  const add = f.github.rest.issues.addAssignees;
  f.github.rest.issues.addAssignees = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
  await assert.rejects(f.command(1, '/assign @bob', 'maintainer'), /Service Unavailable/);
  assert.equal(f.state.issues.get(1).assignees.length, 0);
  assert.equal(hasNamed(1, f, config.assignedLabel), false);
  assert.equal(f.state.comments.get(1).filter(isBot).length, 0, 'no success is claimed');
  f.github.rest.issues.addAssignees = add;
  const comment = f.state.comments.get(1).find(c => c.body === '/assign @bob');
  await f.execute('issue_comment', { issue: issue(1), comment });
  assert.deepEqual(f.state.issues.get(1).assignees, [user('bob')]);
  assert.equal(hasNamed(1, f, config.assignedLabel), true);
});

test('a label failure after a confirmed assignment reports the real state and a rerun repairs the Assigned label', async () => {
  const f = fixture({ issues: [issue(1)] });
  const add = f.github.rest.issues.addLabels;
  f.github.rest.issues.addLabels = async () => { throw Object.assign(new Error('label outage'), { status: 500 }); };
  await assert.rejects(f.command(1, '/assign @alice', 'maintainer'), /label outage/);
  assert.deepEqual(f.state.issues.get(1).assignees, [user('alice')]);
  assert.equal(hasNamed(1, f, config.assignedLabel), false);
  assert.match(lastNote(f), /alice, assigned\./);
  f.github.rest.issues.addLabels = add;
  await f.execute('issue_comment', { issue: issue(1), comment: f.state.comments.get(1).find(c => c.body === '/assign @alice') });
  assert.equal(hasNamed(1, f, config.assignedLabel), true);
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 1);
});

test('repeated assignment commands assign once and answer honestly', async () => {
  const f = fixture({ issues: [issue(1)] });
  const payload = await f.command(1, '/assign @bob', 'maintainer');
  await f.execute('issue_comment', payload);
  await f.execute('issue_comment', payload);
  assert.equal(f.state.mutations.filter(m => m[0] === 'assign').length, 1);
  assert.equal(f.state.comments.get(1).filter(isBot).length, 1);
  await f.command(1, '/assign @bob', 'maintainer');
  assert.match(lastNote(f), /already assigned/);
  assert.deepEqual(f.state.issues.get(1).assignees, [user('bob')]);
  assert.equal(f.state.issues.get(1).labels.filter(l => l.name === config.assignedLabel).length, 1);
});

// Each pass: a reminder a week after the window starts, closure a week later, then the author reopens.
async function inactivityCycle(f, start) {
  await runAt(f, ms(start + 7));
  await runAt(f, ms(start + 14));
}

test('every inactivity closure of a recovered PR gets its own explanation, once, and recovery keeps working', async () => {
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  await runAt(f, ms(15));
  const closures = () => botTexts(f, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/);
  const records = () => botTexts(f, 10, /kubescape-policy:stale-closure-/);
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(closures().length, 1);
  let reopened = 17;
  for (let cycle = 2; cycle <= 3; cycle++) {
    await reopen(f, ms(reopened));
    assert.equal(f.state.prs.get(10).state, 'open', `cycle ${cycle} reopened`);
    assert.deepEqual(assigneeNames(f), ['alice'], `cycle ${cycle} restored`);
    await inactivityCycle(f, reopened);
    assert.equal(f.state.prs.get(10).state, 'closed', `cycle ${cycle} closed`);
    assert.equal(closures().length, cycle, `cycle ${cycle} has a fresh explanation`);
    assert.equal(records().length, cycle);
    assert.deepEqual(assigneeNames(f), []);
    reopened += 16;
  }
  // Duplicate deliveries and reruns of the same closure add nothing.
  for (const day of [reopened - 1, reopened]) await runAt(f, ms(day));
  await f.execute('pull_request_target', { action: 'closed', pull_request: f.state.prs.get(10) });
  assert.equal(closures().length, 3);
  assert.equal(records().length, 3);
  assert.equal(new Set(closures().map(c => c.body.split('\n')[0])).size, 3, 'distinct markers');
  // The explanation marker is the record marker minus "stale-": closure-<request id>-<window start>.
  const marker = c => c.body.split('\n')[0].match(/kubescape-policy:([\w-]+) -->/)[1];
  assert.deepEqual(closures().map(marker), records().map(marker).map(key => key.replace('stale-', '')));
  for (const key of closures().map(marker)) assert.match(key, /^closure-\d+-\d+$/);
  await reopen(f, ms(reopened));
  assert.deepEqual(assigneeNames(f), ['alice'], 'recovery after the third closure');
});

test('a failed closure is not reported as complete and its retry does not repeat the explanation', async () => {
  const f = prFixture();
  await runAt(f, ms(8));
  const update = f.github.rest.pulls.update;
  f.github.rest.pulls.update = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
  await quiet(runAt(f, ms(15)));
  await quiet(runAt(f, ms(15, 3600e3)));
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(botTexts(f, 10, /Record for|stale-closure-/).length, 0);
  assert.equal(f.state.issues.get(1).assignees.length, 1, 'assignment is not released');
  // A response that does not show the PR closed is no closure either.
  f.github.rest.pulls.update = async a => ({ data: { ...f.state.prs.get(a.pull_number), state: 'open' } });
  await quiet(runAt(f, ms(15, 7200e3)));
  assert.equal(botTexts(f, 10, /Record for|stale-closure-/).length, 0);
  assert.equal(f.state.issues.get(1).assignees.length, 1);
  f.github.rest.pulls.update = update;
  await runAt(f, ms(16));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(botTexts(f, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/).length, 1);
  assert.equal(botTexts(f, 10, /stale-closure-/).length, 1);
});

test('a closure that fails or is cancelled leaves no closing explanation on the open PR', async () => {
  const explanations = f => botTexts(f, 10, /kubescape-policy:closure(?:-[\d-]+)? -->/);
  for (const failure of ['api error', 'open response', 'author reply before the final recheck']) {
    const f = prFixture();
    await runAt(f, ms(8));
    const update = f.github.rest.pulls.update;
    const addLabels = f.github.rest.issues.addLabels;
    if (failure === 'api error') f.github.rest.pulls.update = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
    if (failure === 'open response') f.github.rest.pulls.update = async a => ({ data: { ...f.state.prs.get(a.pull_number), state: 'open' } });
    if (failure === 'author reply before the final recheck') {
      f.github.rest.issues.addLabels = async args => {
        const result = await addLabels(args);
        if (args.issue_number === 10 && args.labels.includes(config.cleanupLabel)) f.state.comments.get(10).push({ id: 840, user: user('alice'), body: 'Still on it', created_at: date(15) });
        return result;
      };
    }
    await quiet(runAt(f, ms(15)));
    assert.equal(f.state.prs.get(10).state, 'open', failure);
    assert.equal(explanations(f).length, 0, `${failure}: no closing message on an open PR`);
    assert.equal(f.state.issues.get(1).assignees.length, 1, failure);
    if (failure === 'author reply before the final recheck') continue;
    // The retry that does close explains it once, after GitHub confirms the closure.
    f.github.rest.pulls.update = update;
    const order = [];
    const close = f.github.rest.pulls.update;
    f.github.rest.pulls.update = async args => { order.push('close'); return close(args); };
    const create = f.github.rest.issues.createComment;
    f.github.rest.issues.createComment = async args => {
      if (args.body.startsWith('<!-- kubescape-policy:closure')) order.push('explanation');
      return create(args);
    };
    await runAt(f, ms(16));
    assert.equal(f.state.prs.get(10).state, 'closed', failure);
    assert.equal(explanations(f).length, 1, failure);
    assert.deepEqual(order, ['close', 'explanation'], failure);
  }
});

// -- Closure explanations are posted after a confirmed closure and recovered if posting fails --
const explained = (f, n = 10) => botTexts(f, n, /^<!-- kubescape-policy:closure(?:-[\d-]+)? -->/);
const markerOf = c => c.body.match(/^<!-- kubescape-policy:([\w-]+) -->/)[1];
const time = value => Date.parse(value);
const pendingCleanup = (f, n = 10) => hasLabelNamed(f.state.prs.get(n), config.cleanupLabel);
const releaseNotices = f => botTexts(f, 1, /kubescape-policy:closed-10 -->/);
// Closure explanations fail while `outage.on`; with `written` GitHub stores the comment and only the response is lost.
function explanationOutage(f, { written = false } = {}) {
  const create = f.github.rest.issues.createComment;
  const outage = { on: true, written, failures: 0 };
  f.github.rest.issues.createComment = async args => {
    if (outage.on && /^<!-- kubescape-policy:closure/.test(args.body)) {
      outage.failures++;
      if (outage.written) await create(args);
      throw Object.assign(new Error(outage.written ? 'socket hang up' : 'Service Unavailable'), outage.written ? {} : { status: 503 });
    }
    return create(args);
  };
  return outage;
}
// Alice's inactive PR #10 is reminded on day 8; the day-15 run closes it while explanations fail.
async function closedUnexplained(f = staleClosedFixture()) {
  await runAt(f, ms(8));
  const outage = explanationOutage(f);
  f.at(ms(15));
  await assert.rejects(f.execute('schedule'), /Closure explanation for #10: Service Unavailable/);
  return outage;
}

test('closure API failure: nothing is explained, recorded or released, and the retry closes once', async () => {
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  const update = f.github.rest.pulls.update;
  f.github.rest.pulls.update = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
  await assert.rejects(runAt(f, ms(15)), /Service Unavailable/);
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.equal(explained(f).length + botTexts(f, 10, /stale-closure-/).length, 0);
  assert.deepEqual(assigneeNames(f), ['alice']);
  assert.ok(!pendingCleanup(f), 'the same run clears the label from the open PR');
  f.github.rest.pulls.update = update;
  await runAt(f, ms(16));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(explained(f).length, 1);
  assert.ok(!pendingCleanup(f));
});

test('a closure whose response is lost is still explained, recorded and released in the same run', async () => {
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  const update = f.github.rest.pulls.update;
  f.github.rest.pulls.update = async args => { await update(args); throw new Error('socket hang up'); };
  await runAt(f, ms(15));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(explained(f).length, 1);
  const records = botTexts(f, 10, /stale-closure-/);
  assert.equal(records.length, 1, 'recovery stays available');
  assert.equal(markerOf(explained(f)[0]), markerOf(records[0]).replace('stale-', ''));
  assert.deepEqual(assigneeNames(f), []);
  assert.ok(!pendingCleanup(f));
});

test('successful closure followed by a failed explanation keeps the cleanup label and reports it', async () => {
  const f = staleClosedFixture();
  await closedUnexplained(f);
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(explained(f).length, 0, 'nothing posted while the API fails');
  assert.equal(botTexts(f, 10, /stale-closure-/).length, 1, 'the record is still written');
  assert.deepEqual(assigneeNames(f), [], 'the assignment is still released');
  assert.equal(releaseNotices(f).length, 1);
  assert.ok(pendingCleanup(f), 'the label marks the missing explanation');
});

test('the next run recovers the exact inactivity explanation from the closure record', async () => {
  const control = staleClosedFixture();
  await runAt(control, ms(8));
  await runAt(control, ms(15));
  const f = staleClosedFixture();
  const outage = await closedUnexplained(f);
  outage.on = false;
  await runAt(f, ms(16));
  const [recovered] = explained(f);
  assert.equal(explained(f).length, 1);
  assert.equal(recovered.body, explained(control)[0].body, 'same key and text as an explanation posted at closing');
  assert.equal(markerOf(recovered), markerOf(botTexts(f, 10, /stale-closure-/)[0]).replace('stale-', ''));
  assert.ok(time(recovered.created_at) >= time(f.state.prs.get(10).closed_at), 'posted after the closure');
  assert.equal(releaseNotices(f).length, 1, 'the release is not repeated');
  assert.ok(!pendingCleanup(f));
});

test('repeated retries and lost responses never duplicate an explanation', async () => {
  const f = staleClosedFixture();
  const outage = await closedUnexplained(f);
  for (const day of [16, 17]) await assert.rejects(runAt(f, ms(day)), /Closure explanation for #10/);
  assert.equal(explained(f).length, 0);
  assert.ok(pendingCleanup(f));
  outage.on = false;
  for (const day of [18, 19, 20]) await runAt(f, ms(day));
  await f.execute('pull_request_target', { action: 'edited', pull_request: f.state.prs.get(10) });
  assert.equal(explained(f).length, 1);
  // GitHub stores the comment but the response is lost: the same run's cleanup finds it.
  const g = staleClosedFixture();
  await runAt(g, ms(8));
  const lost = explanationOutage(g, { written: true });
  await assert.rejects(runAt(g, ms(15)), /socket hang up/);
  lost.on = false;
  await runAt(g, ms(16));
  assert.equal(lost.failures, 1, 'not written twice');
  assert.equal(explained(g).length, 1);
  assert.ok(!pendingCleanup(g));
});

test('cleanup and closed-PR event runs queued together keep one explanation, in either order', async () => {
  // The workflow's concurrency group runs them one at a time; nothing is ever deleted.
  for (const order of [['schedule', 'pull_request_target'], ['pull_request_target', 'schedule']]) {
    const f = staleClosedFixture();
    const outage = await closedUnexplained(f);
    outage.on = false;
    f.at(ms(16));
    for (const event of order) await f.execute(event, event === 'schedule' ? {} : { action: 'edited', pull_request: f.state.prs.get(10) });
    assert.equal(explained(f).length, 1, order.join(' then '));
    assert.ok(!pendingCleanup(f));
    assert.equal(f.github.rest.issues.deleteComment, undefined, 'the fixture cannot delete comments, and the policy never tries');
  }
});

test('reopening before recovery: no closing message on the reopened PR, and recovery still restores the assignment', async () => {
  const f = staleClosedFixture();
  const outage = await closedUnexplained(f);
  outage.on = false;
  await reopen(f, ms(16));
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.deepEqual(assigneeNames(f), ['alice'], 'restored from the record');
  assert.equal(restoredNotes(f).length, 1);
  await runAt(f, ms(17));
  assert.equal(explained(f).length, 0, 'the earlier closure is not explained on an open PR');
  assert.ok(!pendingCleanup(f));
  // A person closing it afterwards needs no policy explanation either.
  f.state.prs.get(10).state = 'closed';
  f.state.prs.get(10).closed_at = date(18);
  f.state.events.get(10).push({ id: 5000, event: 'closed', actor: user('alice'), created_at: date(18) });
  await f.execute('pull_request_target', { action: 'closed', pull_request: f.state.prs.get(10) });
  await runAt(f, ms(19));
  assert.equal(explained(f).length, 0);
  assert.ok(!pendingCleanup(f));
});

test('multiple inactivity closure cycles: each closure is explained once, from its own record', async () => {
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  await runAt(f, ms(15));
  assert.equal(explained(f).length, 1);
  await reopen(f, ms(17));
  await runAt(f, ms(24));
  const outage = explanationOutage(f);
  await assert.rejects(runAt(f, ms(31)), /Closure explanation for #10/);
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(explained(f).length, 1, 'the first cycle explanation does not count for the second closure');
  outage.on = false;
  await runAt(f, ms(32));
  const records = botTexts(f, 10, /stale-closure-/);
  assert.equal(records.length, 2);
  assert.deepEqual(explained(f).map(markerOf), records.map(markerOf).map(key => key.replace('stale-', '')));
  for (const day of [33, 34]) await runAt(f, ms(day));
  assert.equal(explained(f).length, 2);
  await reopen(f, ms(35));
  assert.deepEqual(assigneeNames(f), ['alice'], 'recovery after the second closure');
});

test('a validation closure retry links the check comment written before closing, or says the reason is unavailable', async () => {
  for (const missing of [false, true]) {
    const f = fixture({ day: 2, issues: [issue(1, { assignees: [user('bob')] })], prs: [pr(10)] });
    const outage = explanationOutage(f);
    await assert.rejects(f.execute('pull_request_target', { action: 'opened', pull_request: f.state.prs.get(10) }), /Closure explanation for #10/);
    assert.equal(f.state.prs.get(10).state, 'closed');
    assert.equal(explained(f).length, 0);
    assert.ok(pendingCleanup(f));
    const [check] = botTexts(f, 10, /kubescape-policy:check -->/);
    assert.match(check.body, /You are not assigned to issue #1/);
    if (missing) f.state.comments.set(10, f.state.comments.get(10).filter(c => c.id !== check.id));
    // State changes after the closure must not change its explanation.
    f.state.issues.get(1).assignees = [user('alice')];
    outage.on = false;
    await runAt(f, ms(3));
    const [note] = explained(f);
    assert.equal(explained(f).length, 1, `missing=${missing}`);
    assert.equal(markerOf(note), `closure-${time(f.state.prs.get(10).closed_at)}`);
    assert.doesNotMatch(note.body, /not assigned/, 'no reason recomputed from the current state');
    if (missing) {
      assert.match(note.body, /reason could not be recovered/);
      assert.doesNotMatch(note.body, /issuecomment|restored automatically/);
    } else {
      assert.ok(note.body.includes(`https://github.com/kubescape/kubescape/pull/10#issuecomment-${check.id}`));
    }
    assert.ok(!pendingCleanup(f));
    await runAt(f, ms(4));
    assert.equal(explained(f).length, 1);
  }
  // Without a failure the original reason is posted, keyed by the closure time.
  const f = fixture({ day: 2, issues: [issue(1, { assignees: [user('bob')] })], prs: [pr(10)] });
  await f.execute('pull_request_target', { action: 'opened', pull_request: f.state.prs.get(10) });
  assert.match(explained(f)[0].body, /You are not assigned to issue #1/);
  assert.equal(markerOf(explained(f)[0]), `closure-${time(f.state.prs.get(10).closed_at)}`);
});

test('assignment cleanup and the explanation are retried independently', async () => {
  // The explanation fails while the release succeeds.
  const f = staleClosedFixture();
  const outage = await closedUnexplained(f);
  assert.deepEqual(assigneeNames(f), []);
  assert.ok(pendingCleanup(f));
  outage.on = false;
  await runAt(f, ms(16));
  assert.equal(explained(f).length, 1);
  assert.equal(releaseNotices(f).length, 1);
  assert.ok(!pendingCleanup(f));
  // The release fails while the explanation succeeds.
  const g = staleClosedFixture();
  await runAt(g, ms(8));
  const remove = g.github.rest.issues.removeAssignees;
  g.github.rest.issues.removeAssignees = async () => { throw new Error('release outage'); };
  await assert.rejects(runAt(g, ms(15)), /release outage/);
  assert.equal(g.state.prs.get(10).state, 'closed');
  assert.equal(explained(g).length, 1);
  assert.deepEqual(assigneeNames(g), ['alice']);
  assert.ok(pendingCleanup(g));
  g.github.rest.issues.removeAssignees = remove;
  await runAt(g, ms(16));
  assert.deepEqual(assigneeNames(g), []);
  assert.equal(explained(g).length, 1, 'not explained twice');
  assert.equal(releaseNotices(g).length, 1);
  assert.ok(!pendingCleanup(g));
});

test('pending cleanup left by earlier versions is completed without a second explanation', async () => {
  // Earlier versions explained before closing, then wrote the record; the release was interrupted.
  for (const legacy of ['validation', 'inactivity']) {
    const f = staleClosedFixture();
    const pull = f.state.prs.get(10);
    Object.assign(pull, { state: 'closed', closed_at: date(15), labels: [label(config.cleanupLabel)] });
    f.state.events.set(10, [{ id: 4000, event: 'closed', actor: user('github-actions[bot]', 'Bot'), created_at: date(15) }]);
    const bot = user('github-actions[bot]', 'Bot');
    const before = new Date(ms(15) - 60e3).toISOString();
    const key = legacy === 'validation' ? 'closure' : `closure-1-${ms(1)}`;
    f.state.comments.set(10, [{ id: 4001, user: bot, body: `<!-- kubescape-policy:${key} -->\nEarlier explanation`, created_at: before, updated_at: before }]);
    if (legacy === 'inactivity') f.state.comments.get(10).push({ id: 4002, user: bot, created_at: date(15), updated_at: date(15),
      body: `<!-- kubescape-policy:stale-${key} -->\n<!-- policy-data ${JSON.stringify({ user: 'alice', issues: [1], closed: date(15) })} -->\nRecord` });
    await runAt(f, ms(16));
    assert.equal(explained(f).length, 1, legacy);
    assert.deepEqual(assigneeNames(f), [], `${legacy}: the interrupted release completes`);
    assert.ok(!pendingCleanup(f), legacy);
    if (legacy === 'inactivity') {
      await reopen(f, ms(17));
      assert.deepEqual(assigneeNames(f), ['alice'], 'existing records still restore the assignment');
    }
  }
});

test('a retried inactivity explanation is the text the PR was closed with, even after a configuration change', async () => {
  // Control: the explanation posted at closing time.
  const control = staleClosedFixture();
  await runAt(control, ms(8));
  await runAt(control, ms(15));
  const original = explained(control).map(c => c.body);
  assert.match(original[0], new RegExp(`no response for ${config.inactivityExpiryDays} days`));
  // The explanation fails at closing, and the configuration changes before the retry.
  const f = staleClosedFixture();
  const outage = await closedUnexplained(f);
  outage.on = false;
  const saved = config.inactivityExpiryDays;
  config.inactivityExpiryDays = saved + 7;
  try { await runAt(f, ms(16)); } finally { config.inactivityExpiryDays = saved; }
  assert.deepEqual(explained(f).map(c => c.body), original);
  assert.ok(!pendingCleanup(f));
  // A record written before records held the text gets the current configuration's text.
  const g = staleClosedFixture();
  const legacy = await closedUnexplained(g);
  const [stored] = botTexts(g, 10, /stale-closure-/);
  const data = JSON.parse(stored.body.match(/<!-- policy-data (\{.*\}) -->/)[1]);
  delete data.explanation;
  stored.body = stored.body.replace(/<!-- policy-data \{.*\} -->/, `<!-- policy-data ${JSON.stringify(data)} -->`);
  legacy.on = false;
  await runAt(g, ms(16));
  assert.deepEqual(explained(g).map(c => c.body), original);
});

test('a check comment from an earlier cycle or an earlier attempt is never linked to a later closure', async () => {
  // The bot closed #10 on day 3 for validation, alice reopened it on day 4, and the bot closed it
  // again on day 20; that closure's record and explanation were both lost.
  for (const written of [ms(3) - 60e3, ms(5)]) {
    const f = staleClosedFixture();
    const bot = user('github-actions[bot]', 'Bot');
    Object.assign(f.state.prs.get(10), { state: 'closed', closed_at: date(20), labels: [label(config.cleanupLabel)] });
    f.state.events.set(10, [
      { id: 4000, event: 'closed', actor: bot, created_at: date(3) },
      { id: 4001, event: 'reopened', actor: user('alice'), created_at: date(4) },
      { id: 4002, event: 'closed', actor: bot, created_at: date(20) },
    ]);
    const stamp = new Date(written).toISOString();
    f.state.comments.set(10, [
      { id: 4003, user: bot, created_at: stamp, updated_at: stamp, body: '<!-- kubescape-policy:check -->\nYou are not assigned to issue #1.\n<!-- kubescape-policy-closing-reasons -->' },
      { id: 4004, user: bot, created_at: date(3), updated_at: date(3), body: `<!-- kubescape-policy:closure-${ms(3)} -->\nClosing because you are not assigned to issue #1.` },
    ]);
    await runAt(f, ms(21));
    const notes = explained(f).filter(c => c.id !== 4004);
    assert.equal(notes.length, 1, `check written ${stamp}`);
    assert.match(notes[0].body, /reason could not be recovered/);
    assert.doesNotMatch(notes[0].body, /issuecomment/);
    assert.equal(markerOf(notes[0]), `closure-${ms(20)}`);
    assert.ok(!pendingCleanup(f));
  }
});

test('a retry does not explain a closure that a person replaced while the retry was running', async () => {
  const f = staleClosedFixture();
  const outage = await closedUnexplained(f);
  outage.on = false;
  // Right after the retry reads the timeline, alice reopens the PR and closes it herself.
  const timeline = f.github.rest.issues.listEventsForTimeline;
  let replaced = false;
  f.github.rest.issues.listEventsForTimeline = async args => {
    const result = await timeline(args);
    if (args.issue_number === 10 && !replaced) {
      replaced = true;
      const later = new Date(ms(16) + 60e3).toISOString();
      f.state.events.get(10).push({ id: 5000, event: 'reopened', actor: user('alice'), created_at: later },
        { id: 5001, event: 'closed', actor: user('alice'), created_at: later });
      f.state.prs.get(10).closed_at = later;
    }
    return result;
  };
  await runAt(f, ms(16));
  assert.ok(replaced);
  assert.equal(explained(f).length, 0, 'the bot does not explain a closure it did not make');
  await runAt(f, ms(17));
  assert.equal(explained(f).length, 0);
  assert.ok(!pendingCleanup(f));
});

test('a timeline that still shows an earlier bot closure is retried, not matched to it', async () => {
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  await runAt(f, ms(15));
  await reopen(f, ms(17));
  await runAt(f, ms(24));
  const outage = explanationOutage(f);
  await assert.rejects(runAt(f, ms(31)), /Closure explanation for #10/);
  outage.on = false;
  // The timeline lags: the second closure is not listed yet.
  const timeline = f.github.rest.issues.listEventsForTimeline;
  f.github.rest.issues.listEventsForTimeline = async args => {
    const result = await timeline(args);
    if (args.issue_number !== 10) return result;
    const last = result.data.findLastIndex(e => e.event === 'closed');
    return { data: result.data.filter((_, i) => i !== last) };
  };
  await assert.rejects(runAt(f, ms(32)), /does not show the latest closure of #10 yet/);
  assert.equal(explained(f).length, 1, 'the first cycle explanation does not count for the second closure');
  assert.ok(pendingCleanup(f), 'retried later');
  f.github.rest.issues.listEventsForTimeline = timeline;
  await runAt(f, ms(33));
  const records = botTexts(f, 10, /stale-closure-/);
  assert.deepEqual(explained(f).map(markerOf), records.map(markerOf).map(key => key.replace('stale-', '')));
  assert.ok(!pendingCleanup(f));
});

// -- The timeline lags behind the closure, and both comments written after it fail --------
// Lists #10's timeline without the events `hide` drops while `lag.on`: GitHub already reports
// the PR closed, but its timeline does not show that closure yet.
function timelineLag(f, hide = events => events.filter(e => e.event !== 'closed')) {
  const timeline = f.github.rest.issues.listEventsForTimeline;
  const lag = { on: true };
  f.github.rest.issues.listEventsForTimeline = async args => {
    const result = await timeline(args);
    return lag.on && args.issue_number === 10 ? { data: hide(result.data) } : result;
  };
  return lag;
}
// From the moment GitHub confirms a closure of #10, every comment written on #10 fails while `outage.on`.
// Once `outage.over`, later closures no longer start it.
function commentOutageAfterClose(f) {
  const outage = { on: false, over: false, failed: [] };
  const update = f.github.rest.pulls.update;
  f.github.rest.pulls.update = async args => {
    const result = await update(args);
    if (args.pull_number === 10 && result.data.state === 'closed' && !outage.over) outage.on = true;
    return result;
  };
  const create = f.github.rest.issues.createComment;
  f.github.rest.issues.createComment = async args => {
    if (outage.on && args.issue_number === 10) {
      outage.failed.push(markerOf(args));
      throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    }
    return create(args);
  };
  return outage;
}
const closingData = comment => JSON.parse(comment.body.match(/\n<!-- policy-closing (\{.*\}) -->$/)[1]);

test('a closure the timeline does not list yet keeps the cleanup label, and is explained once it appears', async () => {
  const control = staleClosedFixture();
  await runAt(control, ms(8));
  await runAt(control, ms(15));
  const f = staleClosedFixture();
  const outage = await closedUnexplained(f);
  outage.on = false;
  // GitHub reports #10 closed, but its timeline lists no closed event yet: who closed it is unknown.
  const lag = timelineLag(f);
  for (const day of [16, 17]) await assert.rejects(runAt(f, ms(day)), /the timeline does not show the latest closure of #10 yet/);
  await assert.rejects(f.execute('pull_request_target', { action: 'edited', pull_request: f.state.prs.get(10) }), /does not show the latest closure of #10 yet/);
  assert.equal(explained(f).length, 0, 'not explained while the actor is unknown');
  assert.ok(pendingCleanup(f), 'the retry label stays');
  lag.on = false;
  await runAt(f, ms(18));
  assert.deepEqual(explained(f).map(c => c.body), explained(control).map(c => c.body), 'explained once, with the closing text');
  assert.ok(!pendingCleanup(f));
  await runAt(f, ms(19));
  assert.equal(explained(f).length, 1);
});

test('a timeline that still ends at an earlier closure by the author is retried, not read as her closing it', async () => {
  // Alice closed and reopened #10 on days 3 and 4; the bot closed it on day 20. Its explanation was
  // lost and the timeline still ends at Alice's closure.
  const f = staleClosedFixture();
  const bot = user('github-actions[bot]', 'Bot');
  const text = 'Closing because the requested changes received no response.';
  Object.assign(f.state.prs.get(10), { state: 'closed', closed_at: date(20), labels: [label(config.cleanupLabel)] });
  f.state.events.set(10, [
    { id: 4000, event: 'closed', actor: user('alice'), created_at: date(3) },
    { id: 4001, event: 'reopened', actor: user('alice'), created_at: date(4) },
    { id: 4002, event: 'closed', actor: bot, created_at: date(20) },
  ]);
  f.state.comments.set(10, [{ id: 4003, user: bot, created_at: date(20), updated_at: date(20),
    body: `<!-- kubescape-policy:stale-closure-1-${ms(4)} -->\n<!-- policy-data ${JSON.stringify({ user: 'alice', issues: [1], closed: date(20), explanation: text })} -->\nRecord for @alice: closed by the policy bot for inactivity.` }]);
  const lag = timelineLag(f, events => events.filter(e => e.id !== 4002));
  await assert.rejects(runAt(f, ms(21)), /the timeline does not show the latest closure of #10 yet/);
  assert.equal(explained(f).length, 0);
  assert.ok(pendingCleanup(f), 'the retry label stays');
  lag.on = false;
  await runAt(f, ms(22));
  assert.deepEqual(explained(f).map(c => c.body), [`<!-- kubescape-policy:closure-1-${ms(4)} -->\n${text}`]);
  assert.ok(!pendingCleanup(f));
});

test('an inactivity closure whose explanation and record both fail is explained later with its exact text', async () => {
  const control = staleClosedFixture();
  await runAt(control, ms(8));
  await runAt(control, ms(15));
  const original = explained(control).map(c => c.body);
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  const outage = commentOutageAfterClose(f);
  await assert.rejects(runAt(f, ms(15)), error => /Closure explanation for #10: Service Unavailable/.test(error.message) &&
    /Closure record for #10: Service Unavailable/.test(error.message));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.deepEqual(outage.failed.slice(0, 2), [`closure-1-${ms(1)}`, `stale-closure-1-${ms(1)}`], 'both comment writes failed');
  assert.equal(explained(f).length + botTexts(f, 10, /stale-closure-/).length, 0, 'neither comment exists');
  assert.ok(pendingCleanup(f));
  await assert.rejects(runAt(f, ms(16)), /Closure explanation for #10: Service Unavailable/);
  assert.ok(pendingCleanup(f), 'kept while the explanation is missing');
  const order = [];
  const create = f.github.rest.issues.createComment, edit = f.github.rest.issues.updateComment, remove = f.github.rest.issues.removeLabel;
  f.github.rest.issues.createComment = async a => { const r = await create(a); if (explanationText(a)) order.push('explanation'); return r; };
  f.github.rest.issues.updateComment = async a => { if (explanationText(a)) order.push('explanation edited'); return edit(a); };
  f.github.rest.issues.removeLabel = async a => { if (a.issue_number === 10 && a.name === config.cleanupLabel) order.push('label removed'); return remove(a); };
  outage.on = false;
  // The configuration changes before the retry; the PR was closed with the earlier text.
  const saved = config.inactivityExpiryDays;
  config.inactivityExpiryDays = saved + 7;
  try { await runAt(f, ms(17)); } finally { config.inactivityExpiryDays = saved; }
  assert.deepEqual(explained(f).map(c => c.body), original, 'the exact explanation the PR was closed with');
  assert.deepEqual(order, ['explanation', 'label removed'], 'the label goes only once everything is done');
  assert.deepEqual(assigneeNames(f), [], 'the assignment was released');
  await runAt(f, ms(18));
  assert.equal(explained(f).length, 1, 'one explanation per closure');
  assert.ok(!order.includes('explanation edited'), 'never edited');
});
const explanationText = args => args.issue_number === 10 && /^<!-- kubescape-policy:closure/.test(args.body);

test('the inactivity explanation is stored on the reminder before closing, and the PR is not closed without it', async () => {
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  const [reminder] = prReminders(f);
  const visible = reminder.body;
  const order = [];
  let failing = true;
  const edit = f.github.rest.issues.updateComment, update = f.github.rest.pulls.update;
  f.github.rest.issues.updateComment = async a => {
    if (failing) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    order.push(a.comment_id === reminder.id ? 'stored on the reminder' : 'other edit');
    return edit(a);
  };
  f.github.rest.pulls.update = async a => { order.push('close'); return update(a); };
  await assert.rejects(runAt(f, ms(15)), /PR #10 expiry: Service Unavailable/);
  assert.equal(f.state.prs.get(10).state, 'open', 'not closed without the stored text');
  assert.deepEqual(order, []);
  assert.equal(explained(f).length + botTexts(f, 10, /stale-closure-/).length, 0);
  assert.deepEqual(assigneeNames(f), ['alice']);
  assert.ok(!pendingCleanup(f), 'the same run clears the label from the open PR');
  failing = false;
  await runAt(f, ms(16));
  assert.deepEqual(order, ['stored on the reminder', 'close']);
  assert.equal(f.state.prs.get(10).state, 'closed');
  const [stored] = prReminders(f);
  assert.equal(prReminders(f).length, 1);
  assert.equal(stored.body.replace(/\n<!-- policy-closing \{.*\} -->$/, ''), visible, 'the visible reminder is unchanged');
  assert.equal(closingData(stored).explanation, explained(f)[0].body.replace(/^<!-- [^\n]* -->\n/, ''));
  assert.equal(closingData(stored).attempt, new Date(ms(16)).toISOString());
});

test('a stored inactivity text explains only the closure it was stored for', async () => {
  // The day-15 inactivity attempt stores its text but its close fails. Later that day a maintainer
  // unassigns Alice and the bot closes #10 for that instead; its own explanation fails.
  for (const later of [30 * 60e3, 2 * 3600e3]) {
    const f = staleClosedFixture();
    await runAt(f, ms(8));
    const update = f.github.rest.pulls.update, edit = f.github.rest.issues.updateComment;
    const stored = [];
    f.github.rest.issues.updateComment = async a => { if (/\n<!-- policy-closing /.test(a.body)) stored.push(closingData(a)); return edit(a); };
    f.github.rest.pulls.update = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
    await assert.rejects(runAt(f, ms(15)), /Service Unavailable/);
    assert.equal(typeof stored[0]?.explanation, 'string', 'the attempt stored its text');
    assert.doesNotMatch(prReminders(f)[0].body, /policy-closing/, 'the same run removes it from the open PR');
    assert.ok(!pendingCleanup(f));
    f.github.rest.pulls.update = update;
    const outage = commentOutageAfterClose(f);
    f.state.issues.get(1).assignees = [];
    f.at(ms(15, later));
    await assert.rejects(f.execute('issues', { action: 'unassigned', issue: f.state.issues.get(1), assignee: user('alice'), sender: user('maintainer') }), /Closure explanation for #10/);
    assert.equal(f.state.prs.get(10).state, 'closed', `closed ${later / 60e3} minutes later`);
    outage.on = false;
    await runAt(f, ms(16));
    const notes = explained(f);
    assert.equal(notes.length, 1);
    assert.match(notes[0].body, /does not meet the contribution policy/, `closed ${later / 60e3} minutes later`);
    assert.doesNotMatch(notes[0].body, /no response/);
  }
  // A later inactivity closure of the reopened PR uses the text stored in its own cycle.
  const g = staleClosedFixture();
  await runAt(g, ms(8));
  await runAt(g, ms(15));
  await reopen(g, ms(17));
  await runAt(g, ms(24));
  const outage = commentOutageAfterClose(g);
  await assert.rejects(runAt(g, ms(31)), /Closure record for #10: Service Unavailable/);
  outage.on = false;
  await runAt(g, ms(32));
  const notes = explained(g);
  assert.deepEqual(notes.map(markerOf), [`closure-1-${ms(1)}`, `closure-1-${ms(17)}`]);
  assert.equal(notes[1].body.replace(/^.*\n/, ''), notes[0].body.replace(/^.*\n/, ''));
  assert.ok(!pendingCleanup(g));
});

test('a close whose response is lost while the timeline lags is explained later with its exact text', async () => {
  const control = staleClosedFixture();
  await runAt(control, ms(8));
  await runAt(control, ms(15));
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  const update = f.github.rest.pulls.update;
  f.github.rest.pulls.update = async args => { await update(args); throw new Error('socket hang up'); };
  const lag = timelineLag(f);
  await assert.rejects(runAt(f, ms(15)), error => /PR #10 expiry: socket hang up/.test(error.message) &&
    /does not show the latest closure of #10 yet/.test(error.message));
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(explained(f).length + botTexts(f, 10, /stale-closure-/).length, 0, 'the closure cannot be confirmed yet');
  assert.ok(pendingCleanup(f));
  lag.on = false;
  await runAt(f, ms(16));
  assert.deepEqual(explained(f).map(c => c.body), explained(control).map(c => c.body));
  assert.deepEqual(assigneeNames(f), []);
  assert.equal(releaseNotices(f).length, 1);
  assert.ok(!pendingCleanup(f));
});

// -- The author replies or pushes while the closing text is being stored --------------------
// Alice's PR #10 is reminded on day 8. On day 15 she replies or pushes while the bot stores the
// closing text on that reminder. Close requests are counted.
async function changedWhileStoring(change) {
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  const [reminder] = prReminders(f);
  const closes = [];
  const update = f.github.rest.pulls.update, edit = f.github.rest.issues.updateComment;
  f.github.rest.pulls.update = async a => { closes.push(a.pull_number); return update(a); };
  const injected = { done: false };
  f.github.rest.issues.updateComment = async a => {
    if (!injected.done && a.comment_id === reminder.id && /\n<!-- policy-closing /.test(a.body)) {
      injected.done = true;
      if (change === 'reply') f.state.comments.get(10).push({ id: 990, user: user('alice'), body: 'Pushing the fix tonight', created_at: date(15) });
      else f.state.prs.get(10).head.sha = 'b'.repeat(40);
    }
    return edit(a);
  };
  return { f, reminder, visible: reminder.body, closes, injected };
}
const storedLine = /\n<!-- policy-closing (\{.*\}) -->$/;
// Removing closing text from #10's reminders fails while `removal.on`; other edits work.
function removalOutage(f) {
  const edit = f.github.rest.issues.updateComment;
  const removal = { on: true, failures: 0 };
  f.github.rest.issues.updateComment = async a => {
    const current = (f.state.comments.get(10) ?? []).find(c => c.id === a.comment_id);
    if (removal.on && current && storedLine.test(current.body) && !storedLine.test(a.body)) {
      removal.failures++;
      throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    }
    return edit(a);
  };
  return removal;
}
// Records, in order, the writes GitHub accepted on PR #10 and on issue #1. Install it before any
// failure injection, so a write that fails is not recorded.
function journal(f) {
  const log = [];
  const record = (group, name, describe) => {
    const original = f.github.rest[group][name];
    f.github.rest[group][name] = async a => {
      const before = describe(a);
      const result = await original(a);
      if (before) log.push(before);
      return result;
    };
  };
  const marker = body => body.match(/^<!-- kubescape-policy:([\w-]+) -->/)?.[1] ?? '?';
  record('issues', 'createComment', a => [10, 1].includes(a.issue_number) && `${a.issue_number === 1 ? '#1 ' : ''}comment ${marker(a.body)}`);
  record('issues', 'updateComment', a => {
    const current = (f.state.comments.get(10) ?? []).find(c => c.id === a.comment_id);
    if (!current) return '';
    if (storedLine.test(a.body)) return 'store text';
    if (storedLine.test(current.body)) return 'remove text';
    return `edit ${marker(a.body)}`;
  });
  record('pulls', 'update', a => a.pull_number === 10 && `${a.state === 'closed' ? 'close' : a.state}`);
  record('issues', 'removeAssignees', a => a.issue_number === 1 && 'release');
  record('issues', 'addAssignees', a => a.issue_number === 1 && 'assign');
  record('issues', 'addLabels', a => a.issue_number === 10 && a.labels.includes(config.cleanupLabel) && 'label +');
  record('issues', 'removeLabel', a => a.issue_number === 10 && a.name === config.cleanupLabel && 'label -');
  return log;
}

test('an author reply or push while the closing text is stored leaves the PR open with its assignments', async () => {
  for (const change of ['reply', 'push']) {
    const { f, visible, closes, injected } = await changedWhileStoring(change);
    await runAt(f, ms(15));
    assert.ok(injected.done, `${change} arrived during the reminder update`);
    assert.equal(f.state.prs.get(10).state, 'open', change);
    assert.deepEqual(closes, [], `${change}: no close request`);
    assert.deepEqual(assigneeNames(f), ['alice'], change);
    assert.equal(releaseNotices(f).length, 0, change);
    assert.ok(!pendingCleanup(f), `${change}: the cleanup label is removed`);
    assert.equal(prReminders(f)[0].body, visible, `${change}: the stored text is removed`);
    assert.equal(explained(f).length + botTexts(f, 10, /stale-closure-/).length, 0, change);
    // The PR now waits for review: later runs neither close it nor explain anything.
    await runAt(f, ms(16));
    await runAt(f, ms(30));
    assert.equal(f.state.prs.get(10).state, 'open', change);
    assert.deepEqual(closes, [], change);
    assert.deepEqual(assigneeNames(f), ['alice'], change);
    assert.equal(explained(f).length, 0, change);
  }
});

test('text stored for a closure that was called off never explains a later closure', async () => {
  // Called off on day 15 by Alice's reply or push. Thirty minutes later a maintainer unassigns her
  // and the bot closes #10 for that instead, but its explanation fails, and the check comment may
  // be lost too.
  for (const change of ['reply', 'push']) {
    for (const checkLost of [false, true]) {
      const name = `${change}, check comment ${checkLost ? 'lost' : 'kept'}`;
      const { f } = await changedWhileStoring(change);
      await runAt(f, ms(15));
      assert.equal(f.state.prs.get(10).state, 'open', name);
      const outage = commentOutageAfterClose(f);
      f.state.issues.get(1).assignees = [];
      f.at(ms(15, 30 * 60e3));
      await assert.rejects(f.execute('issues', { action: 'unassigned', issue: f.state.issues.get(1), assignee: user('alice'), sender: user('maintainer') }), /Closure explanation for #10/);
      assert.equal(f.state.prs.get(10).state, 'closed', name);
      if (checkLost) f.state.comments.set(10, f.state.comments.get(10).filter(c => !c.body.startsWith('<!-- kubescape-policy:check -->')));
      outage.on = false;
      await runAt(f, ms(16));
      const notes = explained(f);
      assert.equal(notes.length, 1, name);
      assert.doesNotMatch(notes[0].body, /no response/, name);
      assert.match(notes[0].body, checkLost ? /reason could not be recovered/ : /does not meet the contribution policy/, name);
      assert.ok(!pendingCleanup(f), name);
    }
  }
});

test('if the stored text cannot be removed, the PR stays open and keeps the cleanup label until a later run removes the text', async () => {
  const { f, reminder, visible, closes } = await changedWhileStoring('reply');
  const removal = removalOutage(f);
  await assert.rejects(runAt(f, ms(15)), error => /PR #10 expiry: the closure of #10 was called off, but its closing text could not be removed: Service Unavailable/.test(error.message) &&
    /Closing text removal for #10: Service Unavailable/.test(error.message));
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.deepEqual(closes, []);
  assert.deepEqual(assigneeNames(f), ['alice']);
  assert.equal(explained(f).length + botTexts(f, 10, /stale-closure-/).length, 0);
  assert.equal(removal.failures, 2, 'tried when the closure was called off, and again by the same run\'s cleanup');
  assert.equal(typeof closingData(prReminders(f)[0]).explanation, 'string', 'the text is still there');
  assert.ok(pendingCleanup(f), 'the label stays while the text is there');
  await assert.rejects(runAt(f, ms(16)), /Closing text removal for #10: Service Unavailable/);
  assert.ok(pendingCleanup(f));
  removal.on = false;
  await runAt(f, ms(17));
  assert.equal(prReminders(f)[0].body, visible, 'removed once the API works');
  assert.equal(prReminders(f)[0].id, reminder.id);
  assert.ok(!pendingCleanup(f), 'the label goes only after the text');
  assert.equal(f.state.prs.get(10).state, 'open');
  assert.deepEqual(closes, []);
  assert.deepEqual(assigneeNames(f), ['alice']);
});

// -- Closing text stored by an attempt that did not close never explains another closure ----------
const iso = t => new Date(t).toISOString();
const noted = c => c.body.replace(/^<!-- [^\n]* -->\n/, '');
// A maintainer marks issue #1 for triage again at `at`: PR #10 now fails validation and the bot
// closes it for that, a reason other than inactivity.
async function triageAgain(f, at) {
  if (!hasLabelNamed(f.state.issues.get(1), config.needsTriageLabel)) f.state.issues.get(1).labels.push(label(config.needsTriageLabel));
  f.at(at);
  return f.execute('issues', { action: 'labeled', issue: structuredClone(f.state.issues.get(1)), label: label(config.needsTriageLabel), sender: user('maintainer') });
}
const dropCheckComment = f => f.state.comments.set(10, f.state.comments.get(10).filter(c => !c.body.startsWith('<!-- kubescape-policy:check -->')));
// The exact explanation of an undisturbed inactivity closure of #10.
async function undisturbedInactivityText() {
  const control = staleClosedFixture();
  await runAt(control, ms(8));
  await runAt(control, ms(15));
  return noted(explained(control)[0]);
}

test('when removing a called-off closure\'s text fails, a closure for another reason within the hour is never explained as inactivity', async () => {
  for (const change of ['reply', 'push']) {
    const { f, visible, closes } = await changedWhileStoring(change);
    const writes = journal(f);
    const removal = removalOutage(f);
    const edited = [];
    const edit = f.github.rest.issues.updateComment;
    f.github.rest.issues.updateComment = async a => { if (/^<!-- kubescape-policy:closure/.test(a.body)) edited.push(a.comment_id); return edit(a); };
    // Day 15: the author responds during the reminder update, the recheck calls the closure off,
    // and removing the stored text fails, in the attempt and in the same run's cleanup.
    await assert.rejects(runAt(f, ms(15)), error => /PR #10 expiry: the closure of #10 was called off, but its closing text could not be removed: Service Unavailable/.test(error.message) &&
      /Closing text removal for #10: Service Unavailable/.test(error.message), change);
    assert.equal(f.state.prs.get(10).state, 'open', change);
    assert.deepEqual(closes, [], `${change}: no close request`);
    assert.deepEqual(assigneeNames(f), ['alice'], `${change}: assignment unchanged`);
    assert.equal(releaseNotices(f).length, 0, change);
    assert.equal(closingData(prReminders(f)[0]).explanation, await undisturbedInactivityText(), `${change}: the stale text is left`);
    assert.ok(pendingCleanup(f), `${change}: the label stays while the stale text is there`);
    assert.deepEqual(writes, ['label +', 'store text'], `${change}: nothing else was written`);
    // 30 minutes later the PR fails validation. While the stale text cannot be removed, it is not closed.
    await assert.rejects(triageAgain(f, ms(15, 30 * 60e3)), /PR #10 follow-up: #10 was not closed: closing text stored by an earlier attempt could not be removed: Service Unavailable/, change);
    assert.equal(f.state.prs.get(10).state, 'open', `${change}: not closed while the stale text remains`);
    assert.deepEqual(closes, [], change);
    assert.deepEqual(assigneeNames(f), ['alice'], change);
    assert.equal(removal.failures, 3, change);
    // 40 minutes later removal works again, but every comment on #10 fails once the PR is closed.
    removal.on = false;
    const outage = commentOutageAfterClose(f);
    await assert.rejects(triageAgain(f, ms(15, 40 * 60e3)), /Closure explanation for #10: Service Unavailable/, change);
    const pull = f.state.prs.get(10);
    assert.equal(pull.state, 'closed', change);
    assert.deepEqual(closes, [10], change);
    assert.ok(time(pull.closed_at) - ms(15) <= 3600e3, `${change}: closed within the hour of the stale text`);
    assert.equal(prReminders(f)[0].body, visible, `${change}: the stale text was removed before the closure`);
    const close = writes.indexOf('close');
    assert.deepEqual(writes.slice(2, close + 1), ['comment check', 'remove text', 'close'], `${change}: removed, then closed`);
    assert.ok(writes.indexOf('release') > close, `${change}: released only by the confirmed closure`);
    assert.deepEqual(assigneeNames(f), [], change);
    assert.ok(pendingCleanup(f), change);
    // The check comment is lost as well. Retries within the hour and on the next day.
    dropCheckComment(f);
    Object.assign(outage, { on: false, over: true });
    await runAt(f, ms(15, 50 * 60e3));
    await runAt(f, ms(16));
    const notes = explained(f);
    assert.equal(notes.length, 1, change);
    assert.equal(markerOf(notes[0]), `closure-${time(pull.closed_at)}`, `${change}: keyed by this closure, not by the inactivity cycle`);
    assert.match(notes[0].body, /reason could not be recovered/, change);
    assert.doesNotMatch(notes[0].body, /no response|restored automatically/, `${change}: no inactivity reason, no recovery promise`);
    assert.equal(botTexts(f, 10, /stale-closure-/).length, 0, `${change}: no inactivity record`);
    assert.deepEqual(edited, [], `${change}: no explanation is edited`);
    assert.ok(!pendingCleanup(f), change);
    assert.equal(writes.filter(w => w === 'release').length, 1, change);
    // Reopening restores nothing: the bot did not close this PR for inactivity.
    await reopen(f, ms(16, 3600e3));
    assert.equal(restoredNotes(f).length, 0, change);
    assert.deepEqual(assigneeNames(f), [], change);
  }
});

test('a called-off closure whose text is removed writes only the label and the text, then removes both', async () => {
  for (const change of ['reply', 'push']) {
    const { f, visible, closes } = await changedWhileStoring(change);
    const writes = journal(f);
    await runAt(f, ms(15));
    assert.deepEqual(writes, ['label +', 'store text', 'remove text', 'label -'], change);
    assert.deepEqual(closes, [], change);
    assert.equal(prReminders(f)[0].body, visible, change);
    assert.deepEqual(assigneeNames(f), ['alice'], change);
    // A closure for another reason within the hour, with its explanation and check comment lost.
    const outage = commentOutageAfterClose(f);
    await assert.rejects(triageAgain(f, ms(15, 20 * 60e3)), /Closure explanation for #10/, change);
    dropCheckComment(f);
    outage.on = false;
    await runAt(f, ms(15, 30 * 60e3));
    assert.deepEqual(explained(f).map(c => /reason could not be recovered/.test(c.body)), [true], change);
    assert.equal(writes.filter(w => w === 'remove text').length, 1, `${change}: nothing left to remove before that closure`);
    assert.ok(!pendingCleanup(f), change);
  }
});

test('a failed removal followed by a later inactivity closure explains that closure with its own cycle\'s text', async () => {
  const text = await undisturbedInactivityText();
  for (const failing of ['explanation', 'explanation and record']) {
    const { f, reminder, closes } = await changedWhileStoring('reply');
    const removal = removalOutage(f);
    await assert.rejects(runAt(f, ms(15)), /Closing text removal for #10/);
    // A maintainer requests changes again on day 16: a new cycle, reminded on day 23, due on day 30.
    request(f, { id: 2, at: 16 });
    await assert.rejects(runAt(f, ms(23)), /Closing text removal for #10/);
    assert.equal(prReminders(f).length, 2, 'the new cycle is reminded');
    await assert.rejects(runAt(f, ms(30)), /PR #10 expiry: #10 was not closed: closing text stored by an earlier attempt could not be removed: Service Unavailable/);
    assert.equal(f.state.prs.get(10).state, 'open', 'not closed while cycle 1\'s text cannot be removed');
    assert.deepEqual(closes, []);
    assert.deepEqual(assigneeNames(f), ['alice']);
    removal.on = false;
    const outage = failing === 'explanation' ? explanationOutage(f) : commentOutageAfterClose(f);
    await assert.rejects(runAt(f, ms(31)), /Closure explanation for #10/);
    assert.deepEqual(closes, [10]);
    const [first, second] = prReminders(f);
    assert.equal(first.id, reminder.id);
    assert.doesNotMatch(first.body, /policy-closing/, 'cycle 1\'s text was removed before the closure');
    assert.equal(closingData(second).cycle, `2-${ms(16)}`);
    assert.equal(closingData(second).sha, SHA);
    Object.assign(outage, { on: false, over: true });
    await runAt(f, ms(32));
    const notes = explained(f);
    assert.deepEqual(notes.map(markerOf), [`closure-2-${ms(16)}`], failing);
    assert.equal(noted(notes[0]), text, `${failing}: the exact text`);
    assert.deepEqual(assigneeNames(f), [], failing);
    assert.equal(releaseNotices(f).length, 1, failing);
    assert.ok(!pendingCleanup(f), failing);
    // Recovery needs this closure's record, as before.
    await reopen(f, ms(33));
    assert.deepEqual(assigneeNames(f), failing === 'explanation' ? ['alice'] : [], failing);
  }
});

// From `stop()` on every API call fails, as if the runner stopped; `resume()` brings it back.
function interruptible(f) {
  const run = { stopped: false };
  for (const group of Object.values(f.github.rest)) {
    for (const [name, method] of Object.entries(group)) group[name] = async args => { if (run.stopped) throw new Error('the runner stopped'); return method(args); };
  }
  return { stop: () => { run.stopped = true; }, resume: () => { run.stopped = false; } };
}

test('a run interrupted after storing the closing text: the next run closes with fresh text, or the text explains only its own closure', async () => {
  const text = await undisturbedInactivityText();
  // Stopped before the close request: the PR stays open, and the next run makes a fresh attempt.
  {
    const f = staleClosedFixture();
    await runAt(f, ms(8));
    const writes = journal(f);
    const runner = interruptible(f);
    const edit = f.github.rest.issues.updateComment;
    let armed = true;
    f.github.rest.issues.updateComment = async a => { const r = await edit(a); if (armed && storedLine.test(a.body)) { armed = false; runner.stop(); } return r; };
    await assert.rejects(runAt(f, ms(15)), /the runner stopped/);
    assert.equal(f.state.prs.get(10).state, 'open');
    assert.ok(pendingCleanup(f));
    assert.equal(closingData(prReminders(f)[0]).attempt, iso(ms(15)));
    runner.resume();
    await runAt(f, ms(16));
    assert.deepEqual(writes, ['label +', 'store text', 'remove text', 'store text', 'close', `comment closure-1-${ms(1)}`, `comment stale-closure-1-${ms(1)}`, 'release', '#1 comment closed-10', 'label -']);
    assert.equal(closingData(prReminders(f)[0]).attempt, iso(ms(16)), 'the closing attempt\'s own text');
    assert.deepEqual(explained(f).map(noted), [text]);
  }
  // Stopped right after the close request: the next run explains it with the stored text.
  {
    const f = staleClosedFixture();
    await runAt(f, ms(8));
    const runner = interruptible(f);
    const update = f.github.rest.pulls.update;
    let armed = true;
    f.github.rest.pulls.update = async a => { const r = await update(a); if (armed) { armed = false; runner.stop(); } return r; };
    await assert.rejects(runAt(f, ms(15)), /the runner stopped/);
    assert.equal(f.state.prs.get(10).state, 'closed');
    assert.equal(explained(f).length + botTexts(f, 10, /stale-closure-/).length, 0);
    assert.deepEqual(assigneeNames(f), ['alice'], 'not released yet');
    assert.ok(pendingCleanup(f));
    runner.resume();
    await runAt(f, ms(16));
    assert.deepEqual(explained(f).map(markerOf), [`closure-1-${ms(1)}`]);
    assert.deepEqual(explained(f).map(noted), [text]);
    assert.deepEqual(assigneeNames(f), []);
    assert.equal(releaseNotices(f).length, 1);
    assert.ok(!pendingCleanup(f));
  }
  // Stopped before the close request; the author then replies, and the PR is closed for another
  // reason with its explanation and check comment lost.
  {
    const f = staleClosedFixture();
    await runAt(f, ms(8));
    const runner = interruptible(f);
    const edit = f.github.rest.issues.updateComment;
    let armed = true;
    f.github.rest.issues.updateComment = async a => { const r = await edit(a); if (armed && storedLine.test(a.body)) { armed = false; runner.stop(); } return r; };
    await assert.rejects(runAt(f, ms(15)), /the runner stopped/);
    runner.resume();
    f.state.comments.get(10).push({ id: 991, user: user('alice'), body: 'Back on this', created_at: iso(ms(15, 10 * 60e3)) });
    const outage = commentOutageAfterClose(f);
    await assert.rejects(triageAgain(f, ms(15, 20 * 60e3)), /Closure explanation for #10/);
    assert.equal(f.state.prs.get(10).state, 'closed');
    assert.doesNotMatch(prReminders(f)[0].body, /policy-closing/, 'removed before the closure');
    dropCheckComment(f);
    outage.on = false;
    await runAt(f, ms(15, 30 * 60e3));
    assert.deepEqual(explained(f).map(c => /reason could not be recovered/.test(c.body) && !/no response/.test(c.body)), [true]);
    assert.ok(!pendingCleanup(f));
  }
});

test('a close request that fails after the text is stored: a later closure for another reason is never explained with that text', async () => {
  for (const checkLost of [false, true]) {
    const f = staleClosedFixture();
    await runAt(f, ms(8));
    const update = f.github.rest.pulls.update;
    f.github.rest.pulls.update = async () => { throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
    await assert.rejects(runAt(f, ms(15)), /PR #10 expiry: Service Unavailable/);
    assert.equal(f.state.prs.get(10).state, 'open');
    assert.doesNotMatch(prReminders(f)[0].body, /policy-closing/, 'the same run removes the text from the open PR');
    f.github.rest.pulls.update = update;
    const outage = commentOutageAfterClose(f);
    await assert.rejects(triageAgain(f, ms(15, 30 * 60e3)), /Closure explanation for #10/);
    if (checkLost) dropCheckComment(f);
    outage.on = false;
    await runAt(f, ms(16));
    const notes = explained(f);
    assert.equal(notes.length, 1);
    assert.match(notes[0].body, checkLost ? /reason could not be recovered/ : /does not meet the contribution policy/);
    assert.doesNotMatch(notes[0].body, /no response|restored automatically/);
  }
});

// The bot closed #10 at `closedAt` (day 15 + 40 minutes) and that closure's explanation, record and
// check comment are all lost. Cycle 1's reminder holds closing text `data`, written at `storedAt`.
const bot = user('github-actions[bot]', 'Bot');
const closedAt = ms(15, 40 * 60e3);
const reminderWith = (cycle, data, storedAt, id = 4001) => ({ id, user: bot, created_at: date(8), updated_at: iso(storedAt),
  body: `<!-- kubescape-policy:pr-reminder-${cycle} -->\nThe requested changes have had no response for 7 days.\n<!-- policy-closing ${typeof data === 'string' ? data : JSON.stringify(data)} -->` });
function closedWithStoredText(data, storedAt = ms(15)) {
  const f = staleClosedFixture();
  Object.assign(f.state.prs.get(10), { state: 'closed', closed_at: iso(closedAt), labels: [label(config.cleanupLabel)] });
  f.state.events.set(10, [{ id: 4000, event: 'closed', actor: bot, created_at: iso(closedAt) }]);
  f.state.comments.set(10, [reminderWith(`1-${ms(1)}`, data, storedAt)]);
  return f;
}

test('stored text is used only when its identity matches the closure, even if a removal was lost', async () => {
  const text = 'Closing because the requested changes received no response.';
  const valid = { attempt: iso(ms(15)), cycle: `1-${ms(1)}`, sha: SHA, explanation: text };
  const reply = at => f => f.state.comments.get(10).push({ id: 4100, user: user('alice'), body: 'On it', created_at: iso(at), updated_at: iso(at) });
  const rejected = [
    ['the author replied before the closure', valid, reply(ms(15))],
    ['the author reviewed before the closure', valid, f => f.state.reviews.get(10).push({ id: 7, user: user('alice'), state: 'COMMENTED', submitted_at: date(15), commit_id: SHA })],
    ['the author answered a review comment before the closure', valid, f => f.state.inline.set(10, [{ id: 8, user: user('alice'), body: 'Done', created_at: date(15) }])],
    ['the author pushed before the closure', valid, f => { f.state.prs.get(10).head = { sha: 'b'.repeat(40) }; }],
    ['no cycle or commit (an earlier format)', { attempt: valid.attempt, explanation: text }],
    ['no commit', { ...valid, sha: undefined }],
    ['another cycle than its reminder', { ...valid, cycle: `2-${ms(16)}` }],
    ['malformed', '{"attempt": not json}'],
    ['no text', { ...valid, explanation: '' }],
    ['no attempt time', { ...valid, attempt: 'soon' }],
    ['an attempt more than an hour before the closure', { ...valid, attempt: date(14) }],
    ['an attempt dated after the text was written', { ...valid, attempt: iso(ms(15, 60e3)) }],
    ['written more than an hour before the closure', { ...valid, attempt: iso(ms(15, -30 * 60e3)) }, f => { f.state.comments.get(10)[0].updated_at = iso(ms(15, -30 * 60e3)); }],
    ['written before the PR was last reopened', valid, f => f.state.events.get(10).unshift(
      { id: 3998, event: 'closed', actor: bot, created_at: iso(ms(15, 5 * 60e3)) }, { id: 3999, event: 'reopened', actor: user('alice'), created_at: iso(ms(15, 10 * 60e3)) })],
    ['two stored texts', valid, f => f.state.comments.get(10).push(reminderWith(`2-${ms(2)}`, { ...valid, cycle: `2-${ms(2)}` }, ms(15, 60e3), 4002))],
  ];
  for (const [name, data, setup] of rejected) {
    const f = closedWithStoredText(data);
    setup?.(f);
    await runAt(f, ms(16));
    const notes = explained(f);
    assert.equal(notes.length, 1, name);
    assert.equal(markerOf(notes[0]), `closure-${closedAt}`, name);
    assert.match(notes[0].body, /reason could not be recovered/, name);
    assert.doesNotMatch(notes[0].body, /no response|restored automatically/, name);
    assert.ok(!pendingCleanup(f), name);
  }
  const accepted = [
    ['a matching identity', valid],
    ['a matching identity; the author replied only after the closure', valid, reply(closedAt + 3600e3)],
  ];
  for (const [name, data, setup] of accepted) {
    const f = closedWithStoredText(data);
    setup?.(f);
    await runAt(f, ms(16));
    assert.deepEqual(explained(f).map(c => c.body), [`<!-- kubescape-policy:closure-1-${ms(1)} -->\n${text}`], name);
    assert.ok(!pendingCleanup(f), name);
  }
});

test('an undisturbed inactivity closure releases the assignment only after the closure is confirmed and explained', async () => {
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  const writes = journal(f);
  await runAt(f, ms(15));
  assert.deepEqual(writes, ['label +', 'store text', 'close', `comment closure-1-${ms(1)}`, `comment stale-closure-1-${ms(1)}`, 'release', '#1 comment closed-10', 'label -']);
  const [reminder] = prReminders(f);
  assert.deepEqual(Object.keys(closingData(reminder)), ['attempt', 'cycle', 'sha', 'explanation']);
  assert.deepEqual({ ...closingData(reminder), explanation: undefined }, { attempt: iso(ms(15)), cycle: `1-${ms(1)}`, sha: SHA, explanation: undefined });
  await reopen(f, ms(17));
  assert.deepEqual(assigneeNames(f), ['alice'], 'recovery from the record still works');
});

test('a PR that reads as open right after the bot closed it keeps the label, text and assignment for a later run', async () => {
  const text = await undisturbedInactivityText();
  // GitHub confirms the close, but reads of #10 during the rest of that run still show it open.
  const f = staleClosedFixture();
  await runAt(f, ms(8));
  const writes = journal(f);
  const get = f.github.rest.pulls.get, update = f.github.rest.pulls.update;
  const stale = { on: false };
  f.github.rest.pulls.update = async a => { const r = await update(a); stale.on = a.pull_number === 10; return r; };
  f.github.rest.pulls.get = async a => {
    const r = await get(a);
    return stale.on && a.pull_number === 10 ? { data: { ...r.data, state: 'open', closed_at: null } } : r;
  };
  const outage = commentOutageAfterClose(f); // the record and explanation fail too: only the stored text is left
  await assert.rejects(runAt(f, ms(15)), /Closure record for #10/);
  Object.assign(outage, { on: false, over: true });
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(explained(f).length, 0, 'not explained while the closure cannot be confirmed');
  assert.deepEqual(assigneeNames(f), ['alice'], 'not released on a read that shows the PR open');
  assert.ok(pendingCleanup(f), 'the label stays');
  assert.equal(closingData(prReminders(f)[0]).explanation, text, 'the stored text is kept');
  assert.ok(!writes.includes('remove text'));
  stale.on = false;
  await runAt(f, ms(16));
  assert.deepEqual(explained(f).map(noted), [text], 'explained with the exact text');
  assert.deepEqual(assigneeNames(f), []);
  assert.equal(releaseNotices(f).length, 1);
  assert.ok(!pendingCleanup(f));
  // A person who really reopens the PR between the close and its explanation gets no closing message.
  const g = staleClosedFixture();
  await runAt(g, ms(8));
  const close = g.github.rest.pulls.update;
  g.github.rest.pulls.update = async a => {
    const r = await close(a);
    Object.assign(g.state.prs.get(10), { state: 'open', closed_at: null });
    g.state.events.get(10).push({ id: 6000, event: 'reopened', actor: user('alice'), created_at: iso(ms(15)) });
    return r;
  };
  await runAt(g, ms(15));
  assert.equal(g.state.prs.get(10).state, 'open');
  assert.equal(explained(g).length, 0);
  assert.ok(pendingCleanup(g), 'a later run decides from fresh state');
  g.github.rest.pulls.update = close;
  await runAt(g, ms(16));
  assert.equal(explained(g).length, 0, 'never explained on the reopened PR');
  assert.doesNotMatch(prReminders(g)[0].body, /policy-closing/, 'the text of the replaced closure is removed');
  assert.ok(!pendingCleanup(g));
});

// -- Approved assignment rules and reversed assignments ---------------------------------
// The approved policy: no self-assignment on any path, and another maintainer assigns,
// only after triage. A reversed assignment stays on GitHub's timeline and must never
// count as triage.

const NEEDS = config.needsTriageLabel;
const BOT = 'github-actions[bot]';
let nextEvent = 500;
// An issue opened before the policy started: it never received the triage label.
const olderIssue = (extra = {}) => issue(1, { created_at: date(-30), updated_at: date(-30), ...extra });
// Records every successful write in order, fails the named calls while `outage` holds them,
// and records the bot's reversals on the timeline as GitHub does.
function rulesFixture(issues, { events } = {}) {
  const f = fixture({ issues });
  if (events) f.state.events.set(1, events);
  f.state.permissions.set('tara', 'triage');
  f.writes = [];
  f.outage = new Set();
  const writes = ['addAssignees', 'removeAssignees', 'addLabels', 'removeLabel', 'createComment', 'updateComment'];
  for (const name of [...writes, 'listEventsForTimeline']) {
    const call = f.github.rest.issues[name];
    f.github.rest.issues[name] = async a => {
      if (f.outage.has(name)) throw Object.assign(new Error(`${name}: Service Unavailable`), { status: 503 });
      const result = await call(a);
      if (writes.includes(name)) f.writes.push(`${name}:${a.assignees ?? a.labels ?? a.name ?? ''}`);
      if (name === 'removeAssignees') {
        for (const login of a.assignees) f.state.events.get(a.issue_number).push({ id: nextEvent++, event: 'unassigned', actor: user(BOT, 'Bot'), assignee: user(login), created_at: date(12) });
      }
      return result;
    };
  }
  return f;
}
// Snapshot the UI assignment so a test can delay delivery of issues.assigned.
function queueUiAssignment(f, actor, target, n = 1) {
  const event = { id: nextEvent++, event: 'assigned', actor: user(actor), assignee: user(target), created_at: date(12) };
  f.state.events.get(n).push(event);
  f.state.issues.get(n).assignees.push(user(target));
  f.lastAssigned = { action: 'assigned', issue: structuredClone(f.state.issues.get(n)), assignee: user(target), sender: user(actor) };
  return event;
}
async function uiAssign(f, actor, target, n = 1) {
  const event = queueUiAssignment(f, actor, target, n);
  await f.execute('issues', f.lastAssigned);
  return event;
}
// A maintainer triages: GitHub removes the label and records the removal.
function triageNow(f) {
  f.state.issues.get(1).labels = f.state.issues.get(1).labels.filter(l => l.name !== NEEDS);
  f.state.events.get(1).push({ id: nextEvent++, event: 'unlabeled', label: label(NEEDS), actor: user('maintainer'), created_at: date(12) });
}
const replies = (f, n = 1) => (f.state.comments.get(n) ?? []).filter(isBot).map(c => c.body.split('\n').slice(1).join('\n'));
const names = (f, n = 1) => f.state.issues.get(n).assignees.map(a => a.login);
const writesOf = (f, name) => f.writes.filter(w => w.startsWith(`${name}:`));
const SELF = 'Self-assignment is not allowed. Please ask another maintainer to assign you after triage.';
const MAINTAINERS_ONLY = 'Only maintainers can assign or unassign other contributors.';

test('a reversed UI assignment on an untriaged older issue never counts as triage for a later command', async () => {
  // Matthias's sequence: a rejected sidebar assignment, then /assign-me.
  for (const actor of ['mallory', 'tara']) {
    const f = rulesFixture([olderIssue()], { events: [] });
    const rejected = await uiAssign(f, actor, 'bob');
    assert.deepEqual(names(f), [], actor);
    assert.deepEqual(f.writes, ['removeAssignees:bob', 'createComment:'], `${actor}: reversed with a reason, nothing else`);
    // GitHub keeps the rejected assignment on the timeline, followed by the reversal.
    assert.deepEqual(f.state.events.get(1).map(e => [e.id === rejected.id, e.event]), [[true, 'assigned'], [false, 'unassigned']]);
    f.writes.length = 0;
    await f.command(1, '/assign-me', 'bob');
    assert.deepEqual(names(f), [], `${actor}: the reversed assignment did not triage the issue`);
    assert.deepEqual(f.writes, ['createComment:'], `${actor}: /assign-me only replies`);
    assert.equal(replies(f).at(-2), '@bob, only maintainers can assign contributors.');
    assert.equal(replies(f).at(-1), SELF);
    await f.command(1, '/assign @bob', 'mallory');
    assert.equal(replies(f).at(-1), MAINTAINERS_ONLY);
    await f.command(1, '/assign-me', actor);
    assert.equal(replies(f).at(-1), SELF);
    assert.deepEqual(f.writes, ['createComment:', 'createComment:', 'createComment:'], `${actor}: each command only replies`);
    assert.deepEqual(names(f), []);
    assert.equal(hasNamed(1, f, NEEDS), false, 'the backlog is never labelled');
    assert.equal(hasNamed(1, f, config.assignedLabel), false);
  }
});

test('after a reversed UI assignment an issue labelled for triage waits until a maintainer removes the label', async () => {
  for (const [kind, base] of [['older', olderIssue], ['new', extra => issue(1, extra)]]) {
    const f = rulesFixture([base({ labels: [label(NEEDS)] })], { events: [] });
    await uiAssign(f, 'tara', 'bob');
    assert.deepEqual(names(f), [], kind);
    assert.equal(replies(f).at(-1), '@bob, only maintainers can assign contributors.');
    f.writes.length = 0;
    await f.command(1, '/assign @bob', 'maintainer');
    assert.deepEqual(names(f), [], `${kind}: still waits for triage`);
    assert.equal(replies(f).at(-1), '@maintainer, please wait for a maintainer to triage this issue.');
    assert.deepEqual(f.writes, ['createComment:'], kind);
    assert.equal(hasNamed(1, f, NEEDS), true, `${kind}: an assignment attempt never removes the label`);
    // Legitimate triage follows. Self-assignment stays refused; another maintainer assigns.
    triageNow(f);
    f.writes.length = 0;
    await f.command(1, '/assign-me', 'bob');
    assert.equal(replies(f).at(-1), SELF);
    await f.command(1, '/assign @bob', 'maintainer');
    assert.deepEqual(names(f), ['bob'], kind);
    assert.deepEqual(f.writes, ['createComment:', 'addAssignees:bob', `addLabels:${config.assignedLabel}`, 'createComment:'], kind);
    assert.match(replies(f).at(-1), /^@bob, assigned\./);
  }
});

test('triage follows the label alone, whatever assignment events the timeline holds and in any order', async () => {
  const history = [
    { event: 'assigned', actor: user('maintainer'), assignee: user('carol') }, // accepted, later released
    { event: 'unassigned', actor: user('carol'), assignee: user('carol') },
    { event: 'assigned', actor: user('mallory'), assignee: user('bob') }, // rejected and reversed
    { event: 'unassigned', actor: user(BOT, 'Bot'), assignee: user('bob') },
    { event: 'assigned', actor: user('dave'), assignee: user('dave') }, // reversed self-assignment
    { event: 'unassigned', actor: user(BOT, 'Bot'), assignee: user('dave') },
    { event: 'assigned', actor: null, assignee: user('erin') }, // actor missing
    { event: 'unassigned', actor: null, assignee: user('erin') },
    { event: 'assigned', actor: user('mallory'), assignee: user('bob') }, // duplicate delivery
  ];
  const orders = [[0, 1, 2, 3, 4, 5, 6, 7, 8], [8, 7, 6, 5, 4, 3, 2, 1, 0], [2, 3, 8, 0, 1, 6, 7, 4, 5], [6, 4, 2, 0, 8, 7, 5, 3, 1]];
  for (const [o, order] of orders.entries()) {
    for (const [kind, base] of [['older', olderIssue], ['new', extra => issue(1, extra)]]) {
      for (const labelled of [true, false]) {
        const name = `order ${o}, ${kind} issue, ${labelled ? 'labelled' : 'label removed'}`;
        const events = order.map((i, at) => ({ id: 200 + at, created_at: date(5 + at / 10), ...history[i] }));
        if (!labelled && kind === 'new') events.push({ id: 300, event: 'unlabeled', label: label(NEEDS), actor: user('maintainer'), created_at: date(6) });
        const f = rulesFixture([base({ labels: labelled ? [label(NEEDS)] : [] })], { events });
        await f.command(1, '/assign-me', 'bob');
        await f.command(1, '/assign @bob', 'tara');
        assert.deepEqual(writesOf(f, 'addAssignees'), [], name);
        await f.command(1, '/assign @bob', 'maintainer');
        assert.deepEqual(names(f), labelled ? [] : ['bob'], name);
        assert.equal(hasNamed(1, f, NEEDS), labelled, name);
        assert.deepEqual(writesOf(f, 'removeLabel'), [], `${name}: no label is removed`);
        assert.deepEqual(replies(f).slice(0, 2), [SELF, MAINTAINERS_ONLY], name);
        if (labelled) assert.equal(replies(f).at(-1), '@maintainer, please wait for a maintainer to triage this issue.', name);
      }
    }
  }
});

test('a missing label removal or an unreadable timeline never lets an assignment through', async () => {
  // The label is gone but its removal is not on the timeline (yet): it is restored and
  // the assignment waits, by command and in the UI.
  const f = rulesFixture([issue(1)], { events: [] });
  await f.command(1, '/assign @bob', 'maintainer');
  assert.deepEqual(names(f), []);
  assert.deepEqual(f.writes, [`addLabels:${NEEDS}`, 'createComment:']);
  assert.equal(replies(f).at(-1), '@maintainer, please wait for a maintainer to triage this issue.');
  const g = rulesFixture([issue(1)], { events: [] });
  await uiAssign(g, 'maintainer', 'bob');
  assert.deepEqual(names(g), []);
  assert.equal(hasNamed(1, g, NEEDS), true);
  assert.equal(replies(g).at(-1), '@bob, please wait for a maintainer to triage this issue.');
  // The timeline cannot be read: nothing is written. A retry assigns once and replies once.
  const h = rulesFixture([issue(1)]);
  h.outage.add('listEventsForTimeline');
  await assert.rejects(h.command(1, '/assign @bob', 'maintainer'), /Service Unavailable/);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(names(h), []);
  h.outage.delete('listEventsForTimeline');
  const comment = h.state.comments.get(1).find(c => c.body === '/assign @bob');
  await h.execute('issue_comment', { issue: issue(1), comment });
  await h.execute('issue_comment', { issue: issue(1), comment });
  assert.deepEqual(names(h), ['bob']);
  assert.deepEqual(writesOf(h, 'addAssignees'), ['addAssignees:bob']);
  assert.equal(replies(h).length, 1);
});

test('a failed reversal of a rejected UI assignment is retried once, and never assigns or triages', async () => {
  const f = rulesFixture([olderIssue()], { events: [] });
  f.outage.add('removeAssignees');
  await assert.rejects(uiAssign(f, 'mallory', 'bob'), /Service Unavailable/);
  assert.deepEqual(names(f), ['bob'], 'not reversed yet');
  assert.deepEqual(replies(f), [], 'no reversal is claimed');
  await f.command(1, '/assign-me', 'carol');
  assert.equal(replies(f).at(-1), SELF);
  f.outage.delete('removeAssignees');
  f.writes.length = 0;
  await f.execute('issues', f.lastAssigned);
  await f.execute('issues', f.lastAssigned);
  assert.deepEqual(names(f), []);
  assert.deepEqual(f.writes, ['removeAssignees:bob', 'createComment:'], 'one reversal, one reason');
  await f.command(1, '/assign-me', 'bob');
  assert.deepEqual(names(f), []);
  assert.equal(replies(f).at(-1), SELF);
  // The reversal succeeded but its reason could not be posted: a retry of the event
  // neither restores the assignment nor treats the issue as triaged.
  const g = rulesFixture([olderIssue({ labels: [label(NEEDS)] })], { events: [] });
  g.outage.add('createComment');
  await assert.rejects(uiAssign(g, 'mallory', 'bob'), /Service Unavailable/);
  assert.deepEqual(names(g), []);
  g.outage.delete('createComment');
  await g.execute('issues', g.lastAssigned);
  await g.command(1, '/assign @bob', 'maintainer');
  assert.deepEqual(names(g), []);
  assert.deepEqual(writesOf(g, 'addAssignees'), []);
  assert.equal(hasNamed(1, g, NEEDS), true);
  assert.equal(replies(g).at(-1), '@maintainer, please wait for a maintainer to triage this issue.');
});

test('self-assignment is refused on every path, before and after triage, whoever asks', async () => {
  for (const labelled of [false, true]) {
    for (const [login, role] of [['alice', 'read'], ['tara', 'triage'], ['maintainer', 'write'], ['owner', 'admin']]) {
      const name = `${role} ${labelled ? 'before' : 'after'} triage`;
      // The issue's own author is refused too.
      for (const body of ['/assign-me', `/assign @${login}`]) {
        const f = rulesFixture([issue(1, { user: user(login), labels: labelled ? [label(NEEDS)] : [] })]);
        f.state.permissions.set(login, role);
        await f.command(1, body, login);
        assert.deepEqual(names(f), [], `${name}: ${body}`);
        assert.deepEqual(f.writes, ['createComment:'], `${name}: ${body} only replies`);
        assert.equal(replies(f).at(-1), body === '/assign-me' || ['write', 'admin'].includes(role) ? SELF : MAINTAINERS_ONLY, `${name}: ${body}`);
      }
      const g = rulesFixture([issue(1, { labels: labelled ? [label(NEEDS)] : [] })]);
      g.state.permissions.set(login, role);
      await uiAssign(g, login, login);
      assert.deepEqual(names(g), [], `${name}: UI`);
      assert.deepEqual(writesOf(g, 'removeAssignees'), [`removeAssignees:${login}`], `${name}: UI`);
      assert.deepEqual(writesOf(g, 'addAssignees'), [], `${name}: UI`);
      assert.equal(replies(g).at(-1), `@${login}, self-assignment is not allowed. Please ask another maintainer to assign you.`);
    }
  }
});

test('only another maintainer assigns, and only after triage, by command or in the UI', async () => {
  for (const role of ['none', 'read', 'triage', 'write', 'maintain', 'admin']) {
    for (const labelled of [false, true]) {
      const maintainer = ['write', 'maintain', 'admin'].includes(role);
      const allowed = maintainer && !labelled;
      const name = `${role} ${labelled ? 'before' : 'after'} triage`;
      const f = rulesFixture([issue(1, { labels: labelled ? [label(NEEDS)] : [] })]);
      f.state.permissions.set('carol', role);
      await f.command(1, '/assign @bob', 'carol');
      assert.deepEqual(names(f), allowed ? ['bob'] : [], `${name}: command`);
      assert.deepEqual(f.writes, allowed ? ['addAssignees:bob', `addLabels:${config.assignedLabel}`, 'createComment:'] : ['createComment:'], `${name}: command`);
      assert.equal(hasNamed(1, f, NEEDS), labelled, `${name}: triage stays with the maintainers`);
      if (!allowed) assert.equal(replies(f).at(-1), maintainer ? '@carol, please wait for a maintainer to triage this issue.' : MAINTAINERS_ONLY, name);
      const g = rulesFixture([issue(1, { labels: labelled ? [label(NEEDS)] : [] })]);
      g.state.permissions.set('carol', role);
      await uiAssign(g, 'carol', 'bob');
      assert.deepEqual(names(g), allowed ? ['bob'] : [], `${name}: UI`);
      assert.deepEqual(writesOf(g, 'removeAssignees'), allowed ? [] : ['removeAssignees:bob'], `${name}: UI`);
      assert.equal(hasNamed(1, g, NEEDS), labelled, `${name}: UI`);
      assert.equal(hasNamed(1, g, config.assignedLabel), allowed, `${name}: UI`);
      assert.deepEqual(replies(g), allowed ? [] : [maintainer ? '@bob, please wait for a maintainer to triage this issue.' : '@bob, only maintainers can assign contributors.'], `${name}: UI`);
    }
  }
});

test('only maintainers unassign someone else; anyone can release their own assignment', async () => {
  for (const [login, role] of [['alice', 'read'], ['tara', 'triage']]) {
    const f = rulesFixture([issue(1, { assignees: [user('bob')], labels: [label(config.assignedLabel)] })]);
    f.state.permissions.set(login, role);
    await f.command(1, '/unassign @bob', login);
    assert.deepEqual(names(f), ['bob'], role);
    assert.deepEqual(f.writes, ['createComment:'], role);
    assert.equal(replies(f).at(-1), MAINTAINERS_ONLY);
  }
  const f = rulesFixture([issue(1, { assignees: [user('bob')], labels: [label(config.assignedLabel)] })]);
  await f.command(1, '/unassign-me', 'bob');
  assert.deepEqual(names(f), []);
  assert.deepEqual(f.writes, ['removeAssignees:bob', `removeLabel:${config.assignedLabel}`, 'createComment:']);
});

test('a limit refusal names the assignee when a maintainer assigns them, and speaks to the assignee in the UI', async () => {
  const full = (labels = []) => [2, 3, 4].map(n => issue(n, { assignees: [user('alice')], labels }));
  const f = rulesFixture([issue(1), ...full()]);
  await f.command(1, '/assign @alice', 'maintainer');
  assert.deepEqual(names(f), []);
  assert.equal(replies(f).at(-1), '@maintainer, this would give alice more than 3 active issue assignments. They need to finish or release one first.');
  const g = rulesFixture([issue(1), ...full()]);
  await uiAssign(g, 'maintainer', 'alice');
  assert.deepEqual(names(g), []);
  assert.equal(replies(g).at(-1), '@alice, you already have 3 active issue assignments. Finish or release one first.');
  const beginner = [label('good first issue')];
  const h = rulesFixture([issue(1, { labels: beginner }), ...full(beginner).slice(0, 2)]);
  await h.command(1, '/assign @alice', 'maintainer');
  assert.equal(replies(h).at(-1), '@maintainer, this would give alice more than 2 "good first issue" assignments. They need to finish or release one first.');
  const k = rulesFixture([issue(1, { labels: beginner }), ...full(beginner).slice(0, 2)]);
  await uiAssign(k, 'maintainer', 'alice');
  assert.equal(replies(k).at(-1), '@alice, please finish or release an existing "good first issue" assignment first (limit: 2).');
  // Other refusals also continue in lower case after the address.
  const m = rulesFixture([issue(1, { assignees: [user('bob')] })]);
  await m.command(1, '/assign @carol', 'maintainer');
  assert.equal(replies(m).at(-1), '@maintainer, this issue already has an assignee. Please coordinate with them first.');
  for (const fixtureWith of [f, g, h, k, m]) assert.deepEqual(writesOf(fixtureWith, 'addAssignees'), []);
});

test('a failed or ineffective removal of the triage label never counts as triage', async () => {
  // A maintainer opened the issue, so the bot removes the template's label before assigning.
  const opened = () => {
    const f = rulesFixture([issue(1, { user: user('owner'), labels: [label(NEEDS)] })], { events: [] });
    f.state.permissions.set('owner', 'write');
    return f;
  };
  const f = opened();
  f.outage.add('removeLabel');
  await assert.rejects(f.command(1, '/assign @bob', 'maintainer'), /removeLabel: Service Unavailable/);
  assert.deepEqual(f.writes, [], 'nothing is assigned and nothing is claimed');
  assert.deepEqual(names(f), []);
  assert.equal(hasNamed(1, f, NEEDS), true);
  f.outage.delete('removeLabel');
  const comment = f.state.comments.get(1).find(c => c.body === '/assign @bob');
  await f.execute('issue_comment', { issue: issue(1), comment });
  await f.execute('issue_comment', { issue: issue(1), comment });
  assert.deepEqual(f.writes, [`removeLabel:${NEEDS}`, 'addAssignees:bob', `addLabels:${config.assignedLabel}`, 'createComment:'], 'the retry triages and assigns once');
  // GitHub answers 404 but the label is still there: the live issue decides, and it is untriaged.
  const g = opened();
  g.github.rest.issues.removeLabel = async () => { throw Object.assign(new Error('Label does not exist'), { status: 404 }); };
  await g.command(1, '/assign @bob', 'maintainer');
  assert.deepEqual(names(g), []);
  assert.deepEqual(g.writes, ['createComment:']);
  assert.equal(replies(g).at(-1), '@maintainer, please wait for a maintainer to triage this issue.');
});

test('when the triage label cannot be recorded, a UI assignment is still checked and never accepted', async () => {
  const cases = [
    // The bot must remove the template's label from a maintainer's issue, and that fails.
    { name: 'removal', failing: 'removeLabel', issue: () => issue(1, { user: user('owner'), labels: [label(NEEDS)] }), recorded: `removeLabel:${NEEDS}`, triaged: true },
    // The bot must add the label to a new issue whose opened event is still queued, and that fails.
    { name: 'addition', failing: 'addLabels', issue: () => issue(1), recorded: `addLabels:${NEEDS}`, triaged: false },
  ];
  const reasons = {
    'tara>bob': '@bob, only maintainers can assign contributors.',
    'tara>tara': '@tara, self-assignment is not allowed. Please ask another maintainer to assign you.',
    'maintainer>bob': '@bob, the triage state of this issue could not be confirmed, so this assignment was reverted. A maintainer can assign you again once it is.',
  };
  for (const c of cases) {
    for (const [pair, reason] of Object.entries(reasons)) {
      const [actor, target] = pair.split('>');
      const name = `${c.name} fails, ${actor} assigns ${target}`;
      const f = rulesFixture([c.issue()], { events: [] });
      f.state.permissions.set('owner', 'write');
      f.outage.add(c.failing);
      await assert.rejects(uiAssign(f, actor, target), /Triage state of #1: .*Service Unavailable/, name);
      assert.deepEqual(names(f), [], `${name}: reversed`);
      assert.deepEqual(f.writes, [`removeAssignees:${target}`, 'createComment:'], name);
      assert.equal(replies(f).at(-1), reason, name);
      // Once the label can be written, a rerun records triage and changes nothing else.
      f.outage.delete(c.failing);
      f.writes.length = 0;
      await f.execute('issues', f.lastAssigned);
      assert.deepEqual(f.writes, [c.recorded], `${name}: rerun`);
      assert.equal(hasNamed(1, f, NEEDS), !c.triaged, name);
      await f.command(1, '/assign @bob', 'maintainer');
      assert.deepEqual(names(f), c.triaged ? ['bob'] : [], `${name}: a later maintainer assignment follows the recorded triage`);
    }
  }
});

test('repeated triage and assignment events leave one consistent state', async () => {
  const f = rulesFixture([issue(1)], { events: [] });
  const opened = () => f.execute('issues', { action: 'opened', issue: structuredClone(f.state.issues.get(1)) });
  await opened();
  await opened();
  assert.deepEqual(f.writes, [`addLabels:${NEEDS}`], 'labelled once');
  triageNow(f);
  const unlabeled = { action: 'unlabeled', issue: structuredClone(f.state.issues.get(1)), label: label(NEEDS), sender: user('maintainer') };
  await f.execute('issues', unlabeled);
  await f.execute('issues', unlabeled);
  await opened();
  assert.equal(hasNamed(1, f, NEEDS), false, 'redelivered events do not undo triage');
  const payload = await f.command(1, '/assign @bob', 'maintainer');
  await f.execute('issue_comment', payload);
  // GitHub's assigned event for the bot's own assignment, delivered twice.
  const assignedByBot = { action: 'assigned', issue: structuredClone(f.state.issues.get(1)), assignee: user('bob'), sender: user(BOT, 'Bot') };
  await f.execute('issues', assignedByBot);
  await f.execute('issues', assignedByBot);
  assert.deepEqual(names(f), ['bob']);
  assert.deepEqual(f.writes, [`addLabels:${NEEDS}`, 'addAssignees:bob', `addLabels:${config.assignedLabel}`, 'createComment:']);
  assert.equal(replies(f).length, 1);
});

// Run the same assignment and PR scenarios independently in both pilot repositories.
const pilotRun = args => run({ ...args, assignmentPilot: true });
function pilotTest(name, check) {
  for (const repository of ['kubescape/kubevuln', 'kubescape/kubescape']) {
    test(`assignment pilot (${repository}) ${name}`, () => check(repository));
  }
}
const inactivePilotCases = repository => [
  { repository, policyRun: run },
  { repository: 'kubescape/other', policyRun: pilotRun },
  { repository: repository.replace('kubescape/', 'fork/'), policyRun: pilotRun },
];

function pilotFixture(repository, issues = [issue(1)]) {
  const f = fixture({ issues, repository, policyRun: pilotRun });
  f.state.permissions.set('tara', 'triage');
  if (hasNamed(1, f, NEEDS)) f.state.events.set(1, []);
  return f;
}

pilotTest('requires both the repository and the opt-in for assignment', async repository => {
  for (const options of inactivePilotCases(repository)) {
    const f = fixture({ issues: [issue(1)], ...options });
    await f.command(1, '/assign-me');
    assert.deepEqual(names(f), []);
    assert.equal(replies(f).at(-1), SELF);
  }
});

pilotTest('allows anyone to assign themselves or another contributor after triage', async repository => {
  for (const [command, target] of [['/assign-me', 'alice'], ['/assign @alice', 'alice'], ['/assign @bob', 'bob']]) {
    const f = pilotFixture(repository);
    await f.command(1, command);
    assert.deepEqual(names(f), [target], command);
    assert.ok(hasNamed(1, f, config.assignedLabel));
  }
  for (const target of ['alice', 'bob']) {
    const f = pilotFixture(repository);
    await uiAssign(f, 'alice', target);
    assert.deepEqual(names(f), [target]);
    assert.ok(hasNamed(1, f, config.assignedLabel));
  }
});

pilotTest('only lets triagers and maintainers clear needs-triage by assigning', async repository => {
  for (const actor of ['alice', 'tara', 'maintainer']) {
    const allowed = actor !== 'alice';
    for (const target of [actor, 'bob']) {
      for (const path of ['command', 'UI']) {
        const f = pilotFixture(repository, [issue(1, { labels: [label(NEEDS)] })]);
        if (path === 'UI') await uiAssign(f, actor, target);
        else await f.command(1, actor === target ? '/assign-me' : '/assign @bob', actor);
        const name = `${path}: ${actor} assigns ${target}`;
        assert.deepEqual(names(f), allowed ? [target] : [], name);
        assert.equal(hasNamed(1, f, NEEDS), !allowed, name);
        assert.equal(hasNamed(1, f, config.assignedLabel), allowed, name);
      }
    }
  }
});

pilotTest('applies the five-issue and two-per-beginner-label limits before clearing triage', async repository => {
  for (const [count, labels, allowed] of [[4, [], true], [5, [], false], [2, [label('good first issue')], false]]) {
    const held = Array.from({ length: count }, (_, i) => issue(i + 2, { assignees: [user('bob')], labels }));
    for (const path of ['command', 'UI']) {
      const f = pilotFixture(repository, [issue(1, { labels: [label(NEEDS), ...labels] }), ...held]);
      if (path === 'UI') await uiAssign(f, 'tara', 'bob');
      else await f.command(1, '/assign @bob', 'tara');
      assert.deepEqual(names(f), allowed ? ['bob'] : [], `${path}: ${count} held`);
      assert.equal(hasNamed(1, f, NEEDS), !allowed);
    }
  }
});

pilotTest('rolls back a UI assignment if removing needs-triage fails', async repository => {
  const f = pilotFixture(repository, [issue(1, { labels: [label(NEEDS)] })]);
  f.github.rest.issues.removeLabel = async () => { throw new Error('Service Unavailable'); };
  await assert.rejects(uiAssign(f, 'tara', 'bob'), /Service Unavailable/);
  assert.deepEqual(names(f), []);
  assert.ok(hasNamed(1, f, NEEDS));
  assert.ok(!hasNamed(1, f, config.assignedLabel));
});

pilotTest('still requires a maintainer to unassign another contributor', async repository => {
  const f = pilotFixture(repository, [issue(1, { assignees: [user('bob')] })]);
  for (const actor of ['alice', 'tara']) {
    await f.command(1, '/unassign @bob', actor);
    assert.deepEqual(names(f), ['bob']);
  }
  await f.command(1, '/unassign @bob', 'maintainer');
  assert.deepEqual(names(f), []);
});

// Return PRs newest first. Even drafts and PRs missing a link occupy a slot.
function pilotPRFixture(repository, options = {}) {
  const prs = [
    pr(15), pr(14, { body: 'Refs #2' }), pr(13, { body: '' }), pr(12, { body: '' }),
    pr(11, { body: '', draft: true }), pr(10, { body: 'Refs #3', created_at: date(0) }),
  ];
  const issues = [both(), ...[2, 3].map(n => issue(n, { assignees: [user('alice')] }))];
  return fixture({ repository, policyRun: pilotRun, prs, issues, ...options });
}
const latestCheck = (f, n) => f.state.checkWrites.findLast(w => w.head_sha === f.state.prs.get(n).head.sha);

pilotTest('counts the five oldest open PRs per author since rollout and leaves the sixth open', async repository => {
  const f = pilotPRFixture(repository);
  f.state.prs.set(9, pr(9, { body: '', created_at: date(-1) }));
  f.state.prs.set(8, bobPR(8, { body: '' }));
  await openedEvent(f, 15);
  await openedEvent(f, 14);
  assert.equal(latestCheck(f, 14).conclusion, 'success');
  assert.equal(latestCheck(f, 15).conclusion, 'failure');
  assert.match(latestCheck(f, 15).output.summary, /5 open PRs/);
  assert.equal(f.state.prs.get(15).state, 'open');
});

pilotTest('rechecks the sixth PR when an unrelated PR closes, merges or reopens', async repository => {
  for (const merged of [false, true]) {
    const f = pilotPRFixture(repository);
    await openedEvent(f, 15);
    assert.equal(latestCheck(f, 15).conclusion, 'failure');
    const earlier = Object.assign(f.state.prs.get(10), { state: 'closed', closed_at: date(12), merged });
    f.state.events.set(10, [{ id: 1, event: 'closed', actor: user('alice'), created_at: earlier.closed_at }]);
    await f.execute('pull_request_target', { action: 'closed', pull_request: earlier });
    assert.equal(latestCheck(f, 15).conclusion, 'success');
    assert.match(lastNote(f, 15), /now pass/);
    if (!merged) {
      await reopen(f, ms(13), 10);
      assert.equal(latestCheck(f, 15).conclusion, 'failure');
    }
  }
});

pilotTest('skips unrelated PRs that stay over the limit on close and reopen', async repository => {
  const f = pilotPRFixture(repository);
  for (let n = 16; n <= 115; n++) f.state.prs.set(n, pr(n, { body: '' }));
  const get = f.github.rest.pulls.get;
  const reads = [];
  f.github.rest.pulls.get = args => {
    reads.push(args.pull_number);
    return get(args);
  };
  const earlier = Object.assign(f.state.prs.get(10), { state: 'closed', closed_at: date(12) });
  f.state.events.set(10, [{ id: 1, event: 'closed', actor: user('alice'), created_at: earlier.closed_at }]);
  await f.execute('pull_request_target', { action: 'closed', pull_request: earlier });
  assert.equal(latestCheck(f, 15).conclusion, 'success');
  await reopen(f, ms(13), 10);
  assert.equal(latestCheck(f, 15).conclusion, 'failure');
  assert.deepEqual(reads.filter(n => n > 15), []);
});

pilotTest('rechecks both PRs displaced by two queued reopens and reports API errors', async repository => {
  const issues = [1, 2, 3, 4].map(n => issue(n, { assignees: [user('alice')] }));
  const f = pilotPRFixture(repository, { issues });
  f.state.prs.set(16, pr(16, { body: 'Refs #4' }));
  for (const n of [10, 11]) f.state.prs.get(n).state = 'closed';
  for (const n of [15, 16]) {
    await openedEvent(f, n);
    assert.equal(latestCheck(f, n).conclusion, 'success');
  }
  // Both are already open when the first queued event runs.
  f.state.prs.get(11).state = 'open';
  await reopen(f, ms(13), 10);
  const get = f.github.rest.pulls.get;
  f.github.rest.pulls.get = args => {
    if (args.pull_number === 15) throw new Error('Service Unavailable');
    return get(args);
  };
  await assert.rejects(reopen(f, ms(13), 11), /PR #15 limit revalidation: Service Unavailable/);
  for (const n of [15, 16]) assert.match(latestCheck(f, n).output.summary, /5 open PRs/);
});

pilotTest('rechecks both PRs promoted by two inactivity closures', async repository => {
  const issues = [1, 2, 3, 4].map(n => issue(n, { assignees: [user('alice')] }));
  const f = pilotPRFixture(repository, { issues });
  f.state.prs.set(16, pr(16, { body: 'Refs #4' }));
  request(f);
  request(f, { number: 11, commit: f.state.prs.get(11).head.sha });
  await runAt(f, ms(8));
  for (const n of [15, 16]) assert.equal(latestCheck(f, n).conclusion, 'failure');
  await runAt(f, ms(15));
  for (const n of [15, 16]) assert.equal(latestCheck(f, n).conclusion, 'success');
});

pilotTest('gives self-assignment instructions after release and failed recovery', async repository => {
  const waiting = pilotPRFixture(repository, { prs: [pr(10)], issues: [issue(1, { labels: [label(NEEDS)] })] });
  await openedEvent(waiting, 10);
  assert.match(lastNote(waiting, 10), /needs triage.*\/assign-me/);

  const f = await staleClosedAt({ repository, policyRun: pilotRun });
  assert.match(lastNote(f), /\/assign-me/);
  assert.match(lastNote(f, 10), /\/assign-me/);
  for (let n = 20; n < 25; n++) f.state.issues.set(n, issue(n, { assignees: [user('alice')] }));
  await reopen(f, ms(17));
  assert.match(refusals(f)[0].body, /\/assign-me/);

  const idle = assignmentFixture({ repository, policyRun: pilotRun });
  await runAt(idle, ms(8));
  await runAt(idle, ms(15));
  assert.match(lastNote(idle), /\/assign-me/);
});

pilotTest('limits PRs only for contributors in opted-in repositories', async repository => {
  for (const options of inactivePilotCases(repository)) {
    const f = pilotPRFixture(repository, options);
    await openedEvent(f, 15);
    assert.equal(latestCheck(f, 15).conclusion, 'success');
  }
  for (const author of [user('maintainer'), user('bot', 'Bot')]) {
    const f = pilotPRFixture(repository);
    for (const pull of f.state.prs.values()) pull.user = author;
    await openedEvent(f, 15);
    assert.equal(latestCheck(f, 15).conclusion, 'success', author.login);
  }
});

pilotTest('prevents over-limit PRs from blocking another assignee until a slot opens', async repository => {
  const f = pilotPRFixture(repository);
  f.state.prs.set(16, bobPR(16));
  await openedEvent(f, 16);
  assert.equal(f.state.prs.get(16).state, 'open');
  assert.equal(latestCheck(f, 16).conclusion, 'success');
  const earlier = Object.assign(f.state.prs.get(10), { state: 'closed', closed_at: date(12), merged: true });
  await f.execute('pull_request_target', { action: 'closed', pull_request: earlier });
  assert.equal(latestCheck(f, 15).conclusion, 'success');
  assert.equal(f.state.prs.get(16).state, 'closed');
});

pilotTest('keeps triage when the assignment fails or the label cannot be cleared', async repository => {
  for (const failure of ['dropped', 'label']) {
    const f = pilotFixture(repository, [issue(1, { labels: [label(NEEDS)] })]);
    if (failure === 'dropped') {
      f.github.rest.issues.addAssignees = async () => ({ data: issue(1) });
      await f.command(1, '/assign @bob', 'tara');
      assert.match(lastNote(f), /GitHub did not assign/);
    } else {
      f.github.rest.issues.removeLabel = async () => ({ data: [] });
      await assert.rejects(f.command(1, '/assign-me', 'tara'), /Triage label/);
    }
    assert.deepEqual(names(f), []);
    assert.ok(hasNamed(1, f, NEEDS));
    assert.ok(!hasNamed(1, f, config.assignedLabel));
  }
});

pilotTest('does not displace an existing assignee or clear triage for a second assignee', async repository => {
  const f = pilotFixture(repository, [issue(1, { assignees: [user('alice')], labels: [label(NEEDS)] })]);
  await uiAssign(f, 'tara', 'bob');
  assert.deepEqual(names(f), ['alice']);
  assert.ok(hasNamed(1, f, NEEDS));
});

pilotTest('rechecks capacity immediately after the bot closes an earlier PR', async repository => {
  const f = pilotPRFixture(repository);
  await openedEvent(f, 15);
  assert.equal(latestCheck(f, 15).conclusion, 'failure');
  f.state.issues.get(3).assignees = [];
  f.state.prs.get(10).body = 'Fixes #3';
  await f.execute('issues', { action: 'unassigned', issue: f.state.issues.get(3) });
  assert.equal(f.state.prs.get(10).state, 'closed');
  assert.equal(latestCheck(f, 15).conclusion, 'success');
});

pilotTest('rechecks previously validated duplicates after one or more inactivity closures', async repository => {
  for (const count of [1, 2]) {
    const f = pilotPRFixture(repository);
    f.state.prs.set(16, bobPR(16));
    request(f);
    if (count === 2) request(f, { number: 11, commit: f.state.prs.get(11).head.sha });
    await runAt(f, ms(8));
    await runAt(f, ms(15));
    assert.equal(latestCheck(f, 15).conclusion, 'success');
    assert.equal(f.state.prs.get(16).state, 'closed');
  }
});

function reopenTriage(f) {
  f.state.issues.get(1).labels.push(label(NEEDS));
  f.state.events.get(1).push({ id: nextEvent++, event: 'labeled', label: label(NEEDS), actor: user('maintainer'), created_at: date(12) });
}

pilotTest('keeps a later triage decision after a command assigns someone', async repository => {
  const f = pilotFixture(repository, [issue(1, { labels: [label(NEEDS)] })]);
  const add = f.github.rest.issues.addAssignees;
  f.github.rest.issues.addAssignees = async args => {
    const result = await add(args);
    triageNow(f);
    reopenTriage(f);
    return result;
  };
  await f.command(1, '/assign @bob', 'tara');
  assert.deepEqual(names(f), ['bob']);
  assert.ok(hasNamed(1, f, NEEDS));
  assert.ok(hasNamed(1, f, config.assignedLabel));
});

pilotTest('finishes a command after losing the assignment response unless triage reopened', async repository => {
  for (const reopened of [false, true]) {
    const original = issue(1, { labels: [label(NEEDS)] });
    const f = pilotFixture(repository, [original]);
    const add = f.github.rest.issues.addAssignees;
    f.github.rest.issues.addAssignees = async args => {
      await add(args);
      throw new Error('Lost response');
    };
    await assert.rejects(f.command(1, '/assign @bob', 'tara'), /Lost response/);
    if (reopened) {
      triageNow(f);
      reopenTriage(f);
    }
    const payload = { issue: original, comment: f.state.comments.get(1)[0] };
    await f.execute('issue_comment', payload);
    await f.execute('issue_comment', payload);
    assert.deepEqual(names(f), ['bob']);
    assert.equal(hasNamed(1, f, NEEDS), reopened);
    assert.ok(hasNamed(1, f, config.assignedLabel));
    assert.equal(replies(f).length, 1);
  }
});

pilotTest('does not treat an existing assignment as a command retry', async repository => {
  const f = pilotFixture(repository, [issue(1, { labels: [label(NEEDS)] })]);
  await f.github.rest.issues.addAssignees({ issue_number: 1, assignees: ['bob'] });
  await f.command(1, '/assign @bob', 'tara');
  assert.ok(hasNamed(1, f, NEEDS));
  assert.deepEqual(names(f), ['bob']);
});

pilotTest('restores triage when verification fails after removing the label', async repository => {
  for (const path of ['command', 'UI']) {
    const f = pilotFixture(repository, [issue(1, { labels: [label(NEEDS)] })]);
    const api = f.github.rest.issues;
    const remove = api.removeLabel;
    api.removeLabel = async args => {
      const result = await remove(args);
      const get = api.get;
      api.get = async () => {
        api.get = get;
        throw new Error('Verification failed');
      };
      return result;
    };
    await assert.rejects(path === 'command' ? f.command(1, '/assign @bob', 'tara') : uiAssign(f, 'tara', 'bob'),
      /Verification failed/);
    assert.deepEqual(names(f), []);
    assert.ok(hasNamed(1, f, NEEDS));
    assert.ok(!hasNamed(1, f, config.assignedLabel));
  }
});

pilotTest('still rolls back the command and reports both errors if label restoration fails', async repository => {
  const f = pilotFixture(repository, [issue(1, { labels: [label(NEEDS)] })]);
  const api = f.github.rest.issues;
  const remove = api.removeLabel;
  api.removeLabel = async args => {
    await remove(args);
    throw new Error('Lost response');
  };
  api.addLabels = async () => { throw new Error('Cannot restore label'); };
  await assert.rejects(f.command(1, '/assign @bob', 'tara'), /Lost response[\s\S]*Cannot restore label/);
  assert.deepEqual(names(f), []);
  assert.deepEqual(replies(f), []);
});

pilotTest('tolerates a delayed template label but preserves an immediate retriage', async repository => {
  for (const [seconds, reapplied, keep] of [[1, false, false], [2, false, false], [3, false, true], [1, true, true]]) {
    const original = issue(1, { user: user('maintainer'), labels: [label(NEEDS)] });
    const f = pilotFixture(repository, [original]);
    const created_at = new Date(Date.parse(original.created_at) + seconds * 1000).toISOString();
    const labeled = { id: nextEvent++, event: 'labeled', label: label(NEEDS), created_at };
    f.state.events.get(1).push(labeled);
    if (reapplied) f.state.events.get(1).push({ ...labeled, id: nextEvent++, event: 'unlabeled' }, { ...labeled, id: nextEvent++ });
    await f.execute('issues', { action: 'opened', issue: original });
    assert.equal(hasNamed(1, f, NEEDS), keep);
  }
});

pilotTest('only releases over-limit assignments when an issue reopens', async repository => {
  for (const [count, labels, release] of [[4, [], false], [5, [], true], [2, [label('good second issue')], true]]) {
    const held = Array.from({ length: count }, (_, i) => issue(i + 2, { assignees: [user('bob')], labels }));
    const original = issue(1, { assignees: [user('bob')], labels: [label(config.assignedLabel), ...labels] });
    const f = pilotFixture(repository, [original, ...held]);
    f.state.events.get(1).push({ id: nextEvent++, event: 'reopened', created_at: date(12) });
    await f.execute('issues', { action: 'reopened', issue: original });
    assert.deepEqual(names(f), release ? [] : ['bob']);
    assert.equal(hasNamed(1, f, config.assignedLabel), !release);
    assert.equal(replies(f).length, release ? 1 : 0);
    for (const item of held) assert.deepEqual(names(f, item.number), ['bob']);
  }
});

pilotTest('never releases a replacement assignment on a delayed reopen', async repository => {
  const held = Array.from({ length: 5 }, (_, i) => issue(i + 2, { assignees: [user('bob')] }));
  const original = issue(1, { assignees: [user('bob')] });
  const f = pilotFixture(repository, [original, ...held]);
  const payload = { action: 'reopened', issue: original };
  await assert.rejects(f.execute('issues', payload), /Could not confirm reopening/);
  f.state.events.get(1).push({ id: nextEvent++, event: 'reopened', created_at: date(12) });
  f.state.issues.get(1).assignees = [];
  queueUiAssignment(f, 'maintainer', 'bob');
  await f.execute('issues', payload);
  assert.deepEqual(names(f), ['bob']);
  assert.deepEqual(replies(f), []);
});

pilotTest('checks queued UI assignments against limits and existing assignees after relabeling', async repository => {
  const beginner = [label('good first issue')];
  for (const [count, labels, assignees, reason] of [
    [5, [], [], /5 active issue assignments/],
    [2, beginner, [], /good first issue/],
    [0, [], [user('alice')], /already has an assignee/],
  ]) {
    const held = Array.from({ length: count }, (_, i) => issue(i + 2, { assignees: [user('bob')], labels }));
    const f = pilotFixture(repository, [issue(1, { labels, assignees }), ...held]);
    queueUiAssignment(f, 'tara', 'bob');
    reopenTriage(f);
    await f.execute('issues', f.lastAssigned);
    assert.deepEqual(names(f), assignees.map(a => a.login));
    assert.match(lastNote(f), reason);
    assert.ok(hasNamed(1, f, NEEDS));
    assert.equal(hasNamed(1, f, config.assignedLabel), assignees.length > 0);
  }
});

pilotTest('clears only the original template label on a delayed opening event', async repository => {
  for (const initial of [false, true]) {
    const original = issue(1, { user: user('maintainer'), labels: initial ? [label(NEEDS)] : [] });
    const f = pilotFixture(repository, [original]);
    f.state.events.set(1, []);
    const opened = { action: 'opened', issue: original };
    if (initial) {
      f.state.events.get(1).push({ id: nextEvent++, event: 'labeled', label: label(NEEDS), created_at: original.created_at });
      await f.execute('issues', opened);
      assert.ok(!hasNamed(1, f, NEEDS));
      triageNow(f);
    }
    reopenTriage(f);
    await f.execute('issues', opened);
    assert.ok(hasNamed(1, f, NEEDS));
    await f.command(1, '/assign-me');
    assert.deepEqual(names(f), []);
  }
});

pilotTest('preserves triage reapplied while a UI assignment is being checked', async repository => {
  const f = pilotFixture(repository, [issue(1, { labels: [label(NEEDS)] })]);
  const list = f.github.rest.issues.listForRepo;
  f.github.rest.issues.listForRepo = async args => {
    triageNow(f);
    reopenTriage(f);
    return list(args);
  };
  await uiAssign(f, 'tara', 'bob');
  assert.deepEqual(names(f), ['bob']);
  assert.ok(hasNamed(1, f, NEEDS));
});

pilotTest('respects triage reopened during a command or after a UI assignment', async repository => {
  const f = pilotFixture(repository);
  const list = f.github.rest.issues.listForRepo;
  f.github.rest.issues.listForRepo = async args => {
    f.state.issues.get(1).labels.push(label(NEEDS));
    return list(args);
  };
  await f.command(1, '/assign-me');
  assert.deepEqual(names(f), []);
  assert.ok(hasNamed(1, f, NEEDS));

  for (const actor of ['alice', 'tara']) {
    const g = pilotFixture(repository);
    await uiAssign(g, actor, 'bob');
    reopenTriage(g);
    await g.execute('issues', g.lastAssigned);
    assert.deepEqual(names(g), ['bob']);
    assert.ok(hasNamed(1, g, NEEDS));
  }
});

pilotTest('respects both limits when restoring an assignment', async repository => {
  for (const [held, earlier, restored] of [[4, 4, true], [5, 4, false], [4, 5, false]]) {
    const f = await staleClosedAt({ repository, policyRun: pilotRun });
    for (let i = 0; i < held; i++) f.state.issues.set(20 + i, issue(20 + i, { assignees: [user('alice')] }));
    for (let i = 0; i < earlier; i++) f.state.prs.set(5 + i, pr(5 + i, { body: '' }));
    await reopen(f, ms(17));
    assert.deepEqual(names(f), restored ? ['alice'] : []);
    assert.equal(f.state.prs.get(10).state, restored ? 'open' : 'closed');
  }
});
