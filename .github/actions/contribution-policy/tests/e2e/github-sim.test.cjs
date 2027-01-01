'use strict';

// Tests of the simulator itself. What the policy decides is tested elsewhere.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createSim, BOT } = require('./github-sim.cjs');

const KUBEVULN = 'kubescape/kubevuln';
const KUBESCAPE = 'kubescape/kubescape';
const TRIAGE = 'status: needs-triage';
const CHECK = 'Contribution policy';

const logins = item => item.assignees.map(a => a.login);
const labels = item => item.labels.map(l => l.name);
const actions = repo => repo.deliveries.map(d => `${d.eventName}.${d.payload.action}`);
// Timeline entries as "event:actor>subject".
const history = (repo, number) => repo.timeline(number)
  .map(e => `${e.event}:${e.actor?.login ?? ''}>${e.assignee?.login ?? e.label?.name ?? ''}`);

// One repository with its API bound to it, as in policy.cjs.
function setup(options, fullName = KUBEVULN) {
  const sim = createSim();
  const repo = sim.repo(fullName, options);
  const [owner, name] = fullName.split('/');
  const github = repo.github();
  const args = extra => ({ owner, repo: name, ...extra });
  return { sim, repo, github, args, issues: github.rest.issues };
}

test('repositories keep independent issues, labels, permissions, timelines, deliveries and faults', async () => {
  const sim = createSim();
  const a = sim.repo(KUBEVULN, { roles: { tara: 'triage' } });
  const b = sim.repo(KUBESCAPE);
  for (const repo of [a, b]) repo.as('reporter').openIssue({ title: repo.fullName });
  const untouched = { issue: b.issue(1), timeline: b.timeline(1), deliveries: structuredClone(b.deliveries) };

  a.as('maintainer').addLabel(1, TRIAGE);
  a.as('maintainer').assign(1, 'alice');
  a.as('alice').comment(1, 'On it');
  a.inject('issues.get', { error: 503 });

  assert.deepEqual({ issue: b.issue(1), timeline: b.timeline(1), deliveries: b.deliveries }, untouched);
  assert.deepEqual(b.labels(), []);
  const get = { owner: 'kubescape', repo: 'kubescape', issue_number: 1 };
  assert.equal((await b.github().rest.issues.get(get)).data.title, KUBESCAPE);
  const role = repo => repo.github().rest.repos.getCollaboratorPermissionLevel({ owner: 'kubescape', repo: repo.fullName.split('/')[1], username: 'tara' });
  assert.equal((await role(a)).data.role_name, 'triage');
  assert.equal((await role(b)).data.role_name, 'read');
});

test('a workflow token cannot write to another repository', async () => {
  const sim = createSim();
  const a = sim.repo(KUBEVULN);
  const b = sim.repo(KUBESCAPE);
  b.as('reporter').openIssue();
  const before = b.issue(1);
  const other = { owner: 'kubescape', repo: 'kubescape', issue_number: 1 };
  const { issues } = a.github().rest;
  await assert.rejects(issues.addAssignees({ ...other, assignees: ['alice'] }), { status: 403 });
  await assert.rejects(issues.createComment({ ...other, body: 'Hi' }), { status: 403 });
  assert.deepEqual(b.issue(1), before);
  assert.deepEqual(b.calls, []);
  assert.equal((await issues.get(other)).data.number, 1, 'public repositories stay readable');
  await assert.rejects(issues.get({ ...other, repo: 'missing' }), { status: 404 });
  await assert.rejects(issues.get({ issue_number: 1 }), /without owner and repo/);
});

test('returned issues, PRs, timelines and responses are copies', async () => {
  const { repo, issues, args } = setup();
  repo.as('reporter').openIssue({ assignees: ['alice'] });
  repo.issue(1).assignees.pop();
  repo.timeline(1)[0].actor.login = 'mallory';
  (await issues.get(args({ issue_number: 1 }))).data.labels.push({ name: 'x' });
  repo.deliveries[0].payload.issue.assignees.pop();
  assert.deepEqual([logins(repo.issue(1)), labels(repo.issue(1))], [['alice'], []]);
  assert.deepEqual(history(repo, 1), ['assigned:reporter>alice']);
});

test('issues and PRs are stored apart, share numbers and differ where GitHub does', async () => {
  const { repo, github, issues, args } = setup();
  assert.equal(repo.as('reporter').openIssue(), 1);
  assert.equal(repo.as('alice').openPR({ draft: true }), 2);

  assert.throws(() => repo.pr(1), { status: 404 });
  assert.throws(() => repo.issue(2), /no issue #2/);
  await assert.rejects(github.rest.pulls.get(args({ pull_number: 1 })), { status: 404 });
  const numbers = async list => (await list).data.map(i => i.number);
  assert.deepEqual(await numbers(issues.listForRepo(args({ state: 'open' }))), [2, 1], 'the issues API lists PRs too');
  assert.deepEqual(await numbers(github.rest.pulls.list(args({ state: 'open' }))), [2]);

  assert.equal((await issues.get(args({ issue_number: 1 }))).data.pull_request, undefined);
  assert.ok((await issues.get(args({ issue_number: 2 }))).data.pull_request);
  const pr = (await github.rest.pulls.get(args({ pull_number: 2 }))).data;
  assert.deepEqual([pr.draft, pr.merged, pr.state], [true, false, 'open']);
  assert.match(pr.head.sha, /^[0-9a-f]{40}$/);
  assert.equal('merged' in (await github.rest.pulls.list(args())).data[0], false, 'listed PRs carry no merged field');
});

test('issue listings filter by state, label and assignee', async () => {
  const { repo, issues, args } = setup();
  const as = repo.as('maintainer');
  as.openIssue({ labels: [TRIAGE, 'bug'], assignees: ['alice'] });
  as.openIssue({ labels: ['bug'] });
  as.openIssue({ assignees: ['bob'] });
  as.close(3);
  const list = async filter => (await issues.listForRepo(args({ direction: 'asc', ...filter }))).data.map(i => i.number);
  assert.deepEqual(await list(), [1, 2], 'open by default');
  assert.deepEqual(await list({ state: 'all' }), [1, 2, 3]);
  assert.deepEqual(await list({ labels: `bug,${TRIAGE}` }), [1]);
  assert.deepEqual(await list({ assignee: 'ALICE' }), [1], 'logins are case-insensitive');
  assert.deepEqual(await list({ state: 'all', assignee: '*' }), [1, 3]);
});

test('assignment and unassignment update the state and the timeline, once', async () => {
  const { repo, issues, args } = setup();
  repo.as('reporter').openIssue();
  repo.as('maintainer').assign(1, 'alice');
  await issues.addAssignees(args({ issue_number: 1, assignees: ['Alice', 'bob'] }));
  assert.deepEqual(logins(repo.issue(1)), ['alice', 'bob'], 'an existing assignee is not added twice');
  repo.as('alice').unassign(1, 'alice');
  repo.as('alice').unassign(1, 'alice');
  const { data } = await issues.removeAssignees(args({ issue_number: 1, assignees: ['bob'] }));
  assert.deepEqual(logins(data), []);
  assert.deepEqual(logins(repo.issue(1)), []);
  assert.deepEqual(history(repo, 1), ['assigned:maintainer>alice', `assigned:${BOT}>bob`, 'unassigned:alice>alice', `unassigned:${BOT}>bob`]);
});

test('an assignee GitHub does not accept is dropped without an error', async () => {
  const { repo, issues, args } = setup({ unassignable: ['ghost'] });
  repo.as('reporter').openIssue();
  const { data } = await issues.addAssignees(args({ issue_number: 1, assignees: ['ghost', 'alice'] }));
  assert.deepEqual(logins(data), ['alice']);
  assert.deepEqual(history(repo, 1), [`assigned:${BOT}>alice`]);
});

test('label changes update the state and the timeline, once', async () => {
  const { repo, issues, args } = setup({ labels: ['bug'] });
  repo.as('reporter').openIssue({ labels: [TRIAGE] });
  repo.as('maintainer').removeLabel(1, TRIAGE);
  repo.as('maintainer').removeLabel(1, TRIAGE);
  repo.as('maintainer').addLabel(1, TRIAGE);
  const { data } = await issues.addLabels(args({ issue_number: 1, labels: [TRIAGE, 'new label'] }));
  assert.deepEqual(data.map(l => l.name), [TRIAGE, 'new label']);
  await issues.removeLabel(args({ issue_number: 1, name: TRIAGE }));
  await assert.rejects(issues.removeLabel(args({ issue_number: 1, name: TRIAGE })), { status: 404 });
  assert.deepEqual(labels(repo.issue(1)), ['new label']);
  assert.deepEqual(repo.labels(), ['bug', TRIAGE, 'new label'], 'labelling creates a missing label');
  assert.deepEqual(history(repo, 1), [
    `labeled:reporter>${TRIAGE}`, `unlabeled:maintainer>${TRIAGE}`, `labeled:maintainer>${TRIAGE}`,
    `labeled:${BOT}>new label`, `unlabeled:${BOT}>${TRIAGE}`,
  ]);
});

test('closing and reopening update the state, the timeline and closed_at', async () => {
  const { sim, repo, github, args } = setup();
  repo.as('reporter').openIssue({ assignees: ['alice'] });
  repo.as('alice').openPR();
  sim.advance({ days: 1 });
  repo.as('maintainer').close(1);
  assert.deepEqual([repo.issue(1).state, repo.issue(1).closed_at], ['closed', '2026-12-11T00:00:00Z']);
  assert.throws(() => repo.as('maintainer').close(1), /kubescape\/kubevuln#1 is already closed/);
  repo.as('alice').reopen(1);
  assert.deepEqual([repo.issue(1).state, repo.issue(1).closed_at], ['open', null]);
  assert.deepEqual(logins(repo.issue(1)), ['alice'], 'assignees survive a closure');
  assert.deepEqual(history(repo, 1).slice(1), ['closed:maintainer>', 'reopened:alice>']);

  const { data } = await github.rest.pulls.update(args({ pull_number: 2, state: 'closed' }));
  assert.deepEqual([data.state, data.merged], ['closed', false]);
  repo.as('alice').reopen(2);
  assert.deepEqual(history(repo, 2), [`closed:${BOT}>`, 'reopened:alice>']);
  await assert.rejects(github.rest.pulls.update(args({ pull_number: 2, title: 'x' })), /only simulates state changes/);
});

test('one selection of two assignees keeps both, with the actor and both events', () => {
  const { repo } = setup();
  repo.as('reporter').openIssue();
  repo.as('maintainer').assign(1, 'alice', 'bob');
  assert.deepEqual(logins(repo.issue(1)), ['alice', 'bob']);
  assert.deepEqual(history(repo, 1), ['assigned:maintainer>alice', 'assigned:maintainer>bob']);
  const assigned = repo.deliveries.slice(1).map(d => d.payload);
  assert.deepEqual(assigned.map(p => [p.sender.login, p.assignee.login, logins(p.issue)]),
    [['maintainer', 'alice', ['alice', 'bob']], ['maintainer', 'bob', ['alice', 'bob']]]);
});

test('timeline order is explicit: ids order events within a second, and the clock only moves when told', () => {
  const { sim, repo } = setup();
  repo.as('reporter').openIssue();
  repo.as('maintainer').assign(1, 'alice', 'bob');
  sim.advance({ seconds: 1 });
  repo.as('maintainer').addLabel(1, TRIAGE);
  const events = repo.timeline(1);
  assert.deepEqual(events.map(e => e.created_at), ['2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-10T00:00:01Z']);
  assert.ok(events.every((e, i) => i === 0 || e.id > events[i - 1].id));
  for (const step of [{}, { days: -1 }]) assert.throws(() => sim.advance(step), /only moves forward/);
});

test('a label re-added after a Fixes PR was opened stays ordered after it', () => {
  const { sim, repo } = setup();
  repo.as('reporter').openIssue({ labels: [TRIAGE] });
  repo.as('maintainer').removeLabel(1, TRIAGE);
  sim.advance({ hours: 1 });
  repo.as('alice').openPR({ body: 'Fixes #1' });
  sim.advance({ hours: 1 });
  repo.as('maintainer').addLabel(1, TRIAGE);
  assert.ok(repo.timeline(1).at(-1).created_at > repo.pr(2).created_at);
  assert.deepEqual(actions(repo), ['issues.opened', 'issues.labeled', 'issues.unlabeled', 'pull_request_target.opened', 'issues.labeled']);
  assert.deepEqual([repo.pr(2).state, labels(repo.issue(1))], ['open', [TRIAGE]]);
});

test('pagination returns every event once and in order', async () => {
  const { repo, github, issues, args } = setup();
  repo.as('reporter').openIssue();
  for (let n = 0; n < 125; n++) repo.as('maintainer')[n % 2 ? 'removeLabel' : 'addLabel'](1, TRIAGE);
  for (const [per_page, pages] of [[100, 2], [50, 3], [25, 5], [125, 2]]) {
    repo.calls.length = 0;
    assert.deepEqual(await github.paginate(issues.listEventsForTimeline, args({ issue_number: 1, per_page })), repo.timeline(1));
    assert.equal(repo.calls.length, pages, `${per_page} per page, at most 100`);
  }
  const first = await issues.listEventsForTimeline(args({ issue_number: 1 }));
  assert.equal(first.data.length, 30, 'thirty per page by default');
  assert.match(first.headers.link, /page=2>; rel="next", .*page=5>; rel="last"/);
  const last = await issues.listEventsForTimeline(args({ issue_number: 1, page: 5 }));
  assert.deepEqual([last.data.length, last.headers.link], [5, undefined]);
});

test('comments can be read, updated and listed, with ids unrelated to event ids', async () => {
  const { sim, repo, github, issues, args } = setup();
  repo.as('reporter').openIssue({ labels: [TRIAGE] });
  const id = repo.as('alice').comment(1, '/assign-me');
  const { data: reply } = await issues.createComment(args({ issue_number: 1, body: 'Hello' }));
  sim.advance({ seconds: 5 });
  await issues.updateComment(args({ comment_id: reply.id, body: 'Edited' }));
  assert.equal((await issues.getComment(args({ comment_id: id }))).data.body, '/assign-me');
  const listed = await github.paginate(issues.listComments, args({ issue_number: 1 }));
  assert.deepEqual(listed.map(c => [c.user.login, c.user.type, c.body]), [['alice', 'User', '/assign-me'], [BOT, 'Bot', 'Edited']]);
  assert.ok(listed[1].updated_at > listed[1].created_at);
  const [labeled, ...commented] = repo.timeline(1);
  assert.deepEqual(commented.map(e => [e.event, e.body]), [['commented', '/assign-me'], ['commented', 'Edited']]);
  assert.ok(commented.every(e => e.id < labeled.id));
  await assert.rejects(issues.getComment(args({ comment_id: 99 })), { status: 404 });
});

test('a delivery is a snapshot, and can be delivered again unchanged', async () => {
  const { repo, issues, args } = setup();
  repo.as('reporter').openIssue();
  repo.as('maintainer').assign(1, 'alice');
  const delivery = repo.deliveries.at(-1);
  repo.as('maintainer').unassign(1, 'alice');
  repo.redeliver(delivery);
  assert.deepEqual(actions(repo), ['issues.opened', 'issues.assigned', 'issues.unassigned', 'issues.assigned']);
  assert.deepEqual(repo.deliveries.at(-1), delivery);
  assert.deepEqual(logins(repo.deliveries.at(-1).payload.issue), ['alice'], 'it still describes the past');
  assert.deepEqual(logins(repo.issue(1)), [], 'delivering it again changes nothing');
  assert.equal(repo.timeline(1).length, 2);
  repo.deliveries.at(-1).payload.action = 'changed';
  assert.equal(delivery.payload.action, 'assigned', 'each delivery is a separate copy');

  const id = repo.as('alice').comment(1, '/assign-me');
  await issues.updateComment(args({ comment_id: id, body: 'Never mind' }));
  assert.equal(repo.deliveries.at(-1).payload.comment.body, '/assign-me');
});

test('changes made with the workflow token start no runs', async () => {
  const { repo, github, issues, args } = setup();
  repo.as('reporter').openIssue();
  repo.as('alice').openPR();
  repo.deliveries.length = 0;
  await issues.addLabels(args({ issue_number: 1, labels: [TRIAGE] }));
  await issues.addAssignees(args({ issue_number: 1, assignees: ['alice'] }));
  await issues.createComment(args({ issue_number: 1, body: 'Hi' }));
  await github.rest.pulls.update(args({ pull_number: 2, state: 'closed' }));
  assert.deepEqual(repo.deliveries, []);
});

test('a second assignment can land before the first one has completed, the same way every time', async () => {
  const play = async () => {
    const { repo, issues, args } = setup();
    repo.as('reporter').openIssue();
    const assign = login => issues.addAssignees(args({ issue_number: 1, assignees: [login] }));
    let reached, release;
    const waiting = new Promise(resolve => { reached = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    // Alice's request is held before it takes effect.
    repo.inject('issues.addAssignees', { where: a => a.assignees.includes('alice'), run: () => { reached(); return gate; } });
    const first = assign('alice');
    await waiting;
    const second = (await assign('bob')).data;
    assert.deepEqual(logins(second), ['bob']);
    release();
    assert.deepEqual(logins((await first).data), ['bob', 'alice']);
    return { issue: repo.issue(1), timeline: repo.timeline(1), calls: repo.calls };
  };
  const result = await play();
  assert.deepEqual(result.timeline.map(e => e.assignee.login), ['bob', 'alice']);
  assert.deepEqual(await play(), result);
});

test('simultaneous calls apply in call order, and identical ones only once', async () => {
  const { repo, issues, args } = setup();
  repo.as('reporter').openIssue();
  await Promise.all(['alice', 'bob', 'alice'].map(login => issues.addAssignees(args({ issue_number: 1, assignees: [login] }))));
  assert.deepEqual(logins(repo.issue(1)), ['alice', 'bob']);
  assert.deepEqual(history(repo, 1), [`assigned:${BOT}>alice`, `assigned:${BOT}>bob`]);
});

test('someone else can act between a write and its response', async () => {
  const { repo, issues, args } = setup();
  repo.as('reporter').openIssue();
  repo.inject('issues.addAssignees', { after: true, run: () => repo.as('maintainer').addLabel(1, TRIAGE) });
  const { data } = await issues.addAssignees(args({ issue_number: 1, assignees: ['alice'] }));
  assert.deepEqual(labels(data), [], 'the response predates the label');
  assert.deepEqual(history(repo, 1), [`assigned:${BOT}>alice`, `labeled:maintainer>${TRIAGE}`]);
});

test('the acting user is recorded apart from the assignee, for oneself and for others', () => {
  const { repo } = setup();
  repo.as('reporter').openIssue();
  repo.as('alice').assign(1, 'alice');
  repo.as('mallory').assign(1, 'bob');
  const pairs = [['alice', 'alice'], ['mallory', 'bob']];
  assert.deepEqual(repo.timeline(1).map(e => [e.actor.login, e.assignee.login]), pairs);
  assert.deepEqual(repo.deliveries.slice(1).map(d => [d.payload.sender.login, d.payload.assignee.login]), pairs);
});

test('permission levels use the legacy permission and the exact role, and can change', async () => {
  const roles = { none: 'none', read: 'read', triage: 'read', write: 'write', maintain: 'write', admin: 'admin' };
  const { repo, github, args } = setup({ roles: Object.fromEntries(Object.keys(roles).map(role => [`${role}-user`, role])) });
  const level = async username => {
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel(args({ username }));
    return [data.permission, data.role_name];
  };
  for (const [role, permission] of Object.entries(roles)) assert.deepEqual(await level(`${role}-user`), [permission, role]);
  assert.deepEqual(await level('stranger'), ['read', 'read']);
  repo.setRole('stranger', 'write');
  assert.deepEqual(await level('Stranger'), ['write', 'write']);
  assert.throws(() => repo.setRole('alice', 'owner'), /Unknown role "owner" for alice/);
});

test('closing keywords link a PR to issues of its repository, and merging closes them', () => {
  const { repo } = setup();
  for (let n = 1; n <= 4; n++) repo.as('reporter').openIssue();
  const number = repo.as('alice').openPR({ body: 'Fixes #1, closes: #2, refs #3, fixes other/repo#4, resolves #99' });
  assert.deepEqual(repo.closingIssues(number), [1, 2]);
  repo.as('alice').editPR(number, 'Resolves #2');
  assert.deepEqual(repo.closingIssues(number), [2]);

  repo.deliveries.length = 0;
  repo.as('maintainer').merge(number);
  const { state, merged, merged_at } = repo.pr(number);
  assert.deepEqual([state, merged, merged_at], ['closed', true, '2026-12-10T00:00:00Z']);
  assert.deepEqual([1, 2, 3, 4].map(n => repo.issue(n).state), ['open', 'closed', 'open', 'open']);
  assert.deepEqual(history(repo, number), ['merged:maintainer>', 'closed:maintainer>']);
  assert.deepEqual(actions(repo), ['pull_request_target.closed', 'issues.closed']);
  assert.throws(() => repo.as('alice').reopen(number), /merged and cannot be reopened/);
});

test('opening and updating a PR deliver their payloads', () => {
  const { repo } = setup();
  const number = repo.as('alice').openPR({ body: 'Fixes #1', draft: true });
  const before = repo.pr(number).head.sha;
  repo.as('alice').push(number);
  const after = repo.pr(number).head.sha;
  repo.as('maintainer').editPR(number, 'Fixes #2');
  assert.notEqual(after, before);

  const [opened, synchronize, edited] = repo.deliveries.map(d => repo.context(d));
  assert.deepEqual(opened.repo, { owner: 'kubescape', repo: 'kubevuln' });
  for (const [context, action, sender] of [[opened, 'opened', 'alice'], [synchronize, 'synchronize', 'alice'], [edited, 'edited', 'maintainer']]) {
    assert.equal(context.eventName, 'pull_request_target');
    assert.deepEqual([context.payload.action, context.payload.number, context.payload.sender.login], [action, number, sender]);
    assert.equal(context.payload.repository.full_name, KUBEVULN);
    assert.equal(context.payload.pull_request.user.login, 'alice');
  }
  assert.deepEqual([opened.payload.pull_request.head.sha, opened.payload.pull_request.draft], [before, true]);
  assert.deepEqual([synchronize.payload.before, synchronize.payload.after, synchronize.payload.pull_request.head.sha], [before, after, after]);
  assert.deepEqual(edited.payload.changes, { body: { from: 'Fixes #1' } });
  assert.deepEqual(repo.timeline(number), [{ event: 'committed', sha: after }]);
});

test('opening with labels and assignees delivers opened first; comments say whether they are on a PR', () => {
  const { repo } = setup({ hasIssues: false });
  repo.as('reporter').openIssue({ labels: [TRIAGE], assignees: ['alice'] });
  const number = repo.as('alice').openPR({ assignees: ['alice'] });
  repo.as('bob').comment(1, 'One');
  repo.as('bob').comment(number, 'Two');
  assert.deepEqual(actions(repo), ['issues.opened', 'issues.labeled', 'issues.assigned', 'pull_request_target.opened',
    'issue_comment.created', 'issue_comment.created'], 'the workflow does not subscribe to PR assignments');
  assert.deepEqual(labels(repo.deliveries[0].payload.issue), [TRIAGE]);
  const [onIssue, onPR] = repo.deliveries.slice(-2).map(d => d.payload);
  assert.deepEqual([onIssue.comment.body, Boolean(onIssue.issue.pull_request)], ['One', false]);
  assert.deepEqual([onPR.comment.body, Boolean(onPR.issue.pull_request)], ['Two', true]);
  assert.equal(onPR.repository.has_issues, false);
});

test('reviews record the reviewed commit', async () => {
  const { repo, github, args } = setup();
  const number = repo.as('alice').openPR();
  const reviewed = repo.pr(number).head.sha;
  repo.as('maintainer').review(number, 'CHANGES_REQUESTED');
  repo.as('alice').push(number);
  const { data: [review] } = await github.rest.pulls.listReviews(args({ pull_number: number }));
  assert.deepEqual([review.user.login, review.state, review.commit_id], ['maintainer', 'CHANGES_REQUESTED', reviewed]);
  assert.deepEqual(repo.timeline(number).map(e => e.event), ['reviewed', 'committed']);
});

test('a failing required check blocks merging and leaves the PR open', async () => {
  const { repo, github, args } = setup({ requiredChecks: [CHECK] });
  const { checks } = github.rest;
  const number = repo.as('alice').openPR();
  const head_sha = repo.pr(number).head.sha;
  const result = () => repo.requiredCheckResults(number).map(c => c.conclusion);
  const merge = () => repo.as('maintainer').merge(number);

  assert.deepEqual(result(), ['missing']);
  assert.throws(merge, /cannot be merged: Contribution policy is missing/);
  await checks.create(args({ name: 'Unrelated', head_sha, status: 'completed', conclusion: 'success' }));
  const { data: run } = await checks.create(args({ name: CHECK, head_sha, status: 'in_progress' }));
  assert.deepEqual(result(), ['in_progress']);
  await checks.update(args({ check_run_id: run.id, status: 'completed', conclusion: 'failure' }));
  assert.throws(merge, /cannot be merged: Contribution policy is failure/);
  assert.equal(repo.pr(number).state, 'open');

  await checks.update(args({ check_run_id: run.id, conclusion: 'success' }));
  repo.as('alice').push(number);
  assert.deepEqual(result(), ['missing'], 'a result belongs to one commit');
  await checks.create(args({ name: CHECK, head_sha: repo.pr(number).head.sha, status: 'completed', conclusion: 'success' }));
  merge();
  assert.equal(repo.pr(number).merged, true);
  await assert.rejects(checks.update(args({ check_run_id: 99 })), { status: 404 });
});

test('without required checks a failing check is only advisory', async () => {
  const { repo, github, args } = setup();
  const number = repo.as('alice').openPR();
  await github.rest.checks.create(args({ name: CHECK, head_sha: repo.pr(number).head.sha, status: 'completed', conclusion: 'failure' }));
  repo.as('maintainer').merge(number);
  assert.equal(repo.pr(number).merged, true);
});

test('check runs are listed per commit and name, newest first, and PRs can share a commit', async () => {
  const { repo, github, args } = setup({ requiredChecks: [CHECK] });
  const sha = 'a'.repeat(40);
  const numbers = ['alice', 'bob'].map(login => repo.as(login).openPR({ sha }));
  for (const conclusion of ['failure', 'success']) {
    await github.rest.checks.create(args({ name: CHECK, head_sha: sha, external_id: 'v2', status: 'completed', conclusion }));
  }
  const list = async filter => (await github.paginate(github.rest.checks.listForRef, args({ ref: sha, check_name: CHECK, filter })));
  assert.deepEqual((await list('all')).map(c => c.conclusion), ['success', 'failure']);
  const [latest, ...older] = await list('latest');
  assert.deepEqual([latest.conclusion, latest.external_id, latest.app.slug, older.length], ['success', 'v2', 'github-actions', 0]);
  for (const number of numbers) assert.deepEqual(repo.requiredCheckResults(number), [{ name: CHECK, conclusion: 'success' }]);
});

test('an injected failure reaches the caller and leaves the state alone, for every kind of call', async () => {
  const { repo, github, issues, args } = setup({ labels: [TRIAGE] });
  repo.as('reporter').openIssue({ labels: [TRIAGE], assignees: ['alice'] });
  const number = repo.as('alice').openPR();
  const on = extra => args({ issue_number: 1, ...extra });
  const snapshot = () => structuredClone([repo.issue(1), repo.pr(number), repo.timeline(1), repo.comments(1), repo.checkRuns()]);
  const before = snapshot();
  const requests = {
    'issues.get': () => issues.get(on()),
    'issues.createComment': () => issues.createComment(on({ body: 'Hi' })),
    'issues.addLabels': () => issues.addLabels(on({ labels: ['bug'] })),
    'issues.removeLabel': () => issues.removeLabel(on({ name: TRIAGE })),
    'issues.addAssignees': () => issues.addAssignees(on({ assignees: ['bob'] })),
    'issues.removeAssignees': () => issues.removeAssignees(on({ assignees: ['alice'] })),
    'issues.listEventsForTimeline': () => github.paginate(issues.listEventsForTimeline, on()),
    'pulls.update': () => github.rest.pulls.update(args({ pull_number: number, state: 'closed' })),
    'checks.create': () => github.rest.checks.create(args({ name: CHECK, head_sha: 'a'.repeat(40) })),
  };
  for (const [operation, request] of Object.entries(requests)) {
    repo.inject(operation, { error: 503 });
    await assert.rejects(request(), { name: 'HttpError', status: 503, message: `Simulated failure of ${operation}` });
  }
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(repo.unusedFaults(), []);
  const failure = new Error('socket hang up');
  repo.inject('issues.get', { error: failure });
  await assert.rejects(issues.get(on()), error => error === failure);
});

test('a lost response fails the call after it took effect', async () => {
  const { repo, issues, args } = setup();
  repo.as('reporter').openIssue();
  repo.inject('issues.addAssignees', { error: 502, after: true });
  await assert.rejects(issues.addAssignees(args({ issue_number: 1, assignees: ['alice'] })), { status: 502 });
  assert.deepEqual(logins(repo.issue(1)), ['alice']);
  assert.deepEqual(history(repo, 1), [`assigned:${BOT}>alice`]);
});

test('failures hit exactly the configured calls, so a retry succeeds or fails as configured', async () => {
  const attempts = async fault => {
    const { repo, issues, args } = setup();
    repo.as('reporter').openIssue();
    repo.inject('issues.get', { error: 503, ...fault });
    const outcomes = [];
    for (let n = 0; n < 4; n++) outcomes.push(await issues.get(args({ issue_number: 1 })).then(() => 'ok', e => e.status));
    return outcomes;
  };
  assert.deepEqual(await attempts({}), [503, 'ok', 'ok', 'ok']);
  assert.deepEqual(await attempts({ times: 2 }), [503, 503, 'ok', 'ok']);
  assert.deepEqual(await attempts({ skip: 1 }), ['ok', 503, 'ok', 'ok']);
  assert.deepEqual(await attempts({ times: Infinity }), [503, 503, 503, 503]);
});

test('a failure can target one page, and an outdated timeline can be served once', async () => {
  const { repo, github, issues, args } = setup();
  repo.as('reporter').openIssue();
  repo.as('alice').assign(1, 'alice');
  const timeline = per_page => github.paginate(issues.listEventsForTimeline, args({ issue_number: 1, per_page }));
  repo.inject('issues.listEventsForTimeline', { respond: events => events.filter(e => e.event !== 'assigned') });
  assert.deepEqual(await timeline(100), []);
  assert.deepEqual(await timeline(100), repo.timeline(1));

  repo.as('bob').assign(1, 'bob');
  repo.inject('issues.listEventsForTimeline', { error: 503, where: a => a.page === 2 });
  assert.equal((await issues.listEventsForTimeline(args({ issue_number: 1, per_page: 1, page: 1 }))).data.length, 1);
  await assert.rejects(timeline(1), { status: 503 });
  assert.equal((await timeline(1)).length, 2);
});

test('faults that cannot work or never fire are reported', () => {
  const { repo } = setup();
  assert.throws(() => repo.inject('issues.addAssignee', { error: 503 }), /Unknown operation "issues.addAssignee"/);
  assert.throws(() => repo.inject('issues.get', { times: 2 }), /does nothing/);
  repo.inject('issues.get', { error: 503, times: 2 });
  repo.inject('pulls.get', { error: 503, times: Infinity });
  assert.deepEqual(repo.unusedFaults(), ['issues.get', 'pulls.get']);
});

test('the client provides every REST method policy.cjs calls', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../policy.cjs'), 'utf8');
  const called = [...source.matchAll(/\bapi\.(\w+)\.(\w+)/g)].map(([, group, method]) => [group, method]);
  const { rest } = setup().github;
  assert.ok(called.length > 0);
  assert.deepEqual(called.filter(([group, method]) => !rest[group]?.[method]).map(names => names.join('.')), []);
});
