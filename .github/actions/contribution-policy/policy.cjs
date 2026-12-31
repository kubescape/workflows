'use strict';

const config = require('./config.json');
const DAY = 86_400_000;
const TEMPLATE_LABEL_DELAY_MS = 2_000;
const BOT = 'github-actions[bot]';
const CHECK = 'Contribution policy';
const sameUser = (a, b) => a?.toLowerCase() === b?.toLowerCase();
const hasLabel = (item, name) => item.labels.some(label => (label.name ?? label) === name);
const assignedTo = (issue, user) => issue.assignees.some(a => sameUser(a.login, user));
const time = value => Date.parse(value) || 0;

// Only explicit references to this repository count. Ignore template examples,
// comments, code fences and quoted text, including shell commands in PR bodies.
function issueLinks(body, repository) {
  const visible = (body ?? '').replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '')
    .replace(/`[^`\n]*`/g, '').replace(/^(?: {4}|\t|\s*>).*$/gm, '');
  const pattern = /\b(fix(?:es|ed)?|close[sd]?|resolve[sd]?|refs):?\s+<?(?:#([1-9]\d*)|(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:\/issues\/|#)([1-9]\d*))(?=$|[\s,.;)>])/gi;
  const links = new Map();
  for (const match of visible.matchAll(pattern)) {
    if (match[3] && match[3].toLowerCase() !== repository.toLowerCase()) continue;
    const number = Number(match[2] ?? match[4]);
    if (!Number.isSafeInteger(number)) continue;
    const closes = match[1].toLowerCase() !== 'refs';
    links.set(number, { number, closes: closes || links.get(number)?.closes || false });
  }
  return [...links.values()];
}

function assignmentProblem(issue, user, assignments, policy = config, { toAssignee = true, canTriage = false } = {}) {
  if (issue.state !== 'open') return 'This issue is closed.';
  if (!canTriage && hasLabel(issue, policy.needsTriageLabel)) return policy.allowSelfAssignment
    ? 'Please wait for triage, then use `/assign-me` or `/assign @user`.'
    : 'Please wait for a maintainer to triage this issue.';
  if (issue.assignees.length) return 'This issue already has an assignee. Please coordinate with them first.';
  return assignmentLimit(issue, user, assignments, policy, toAssignee);
}
function assignmentLimit(issue, user, assignments, policy, toAssignee = true) {
  const active = assignments.filter(i => !i.pull_request && i.state === 'open' && assignedTo(i, user));
  if (active.length >= policy.maxAssignments) {
    return toAssignee ? `You already have ${policy.maxAssignments} active issue assignments. Finish or release one first.`
      : `This would give ${user} more than ${policy.maxAssignments} active issue assignments. They need to finish or release one first.`;
  }
  for (const label of policy.beginnerLabels) {
    if (hasLabel(issue, label) && active.filter(i => hasLabel(i, label)).length >= policy.maxBeginnerAssignmentsPerLabel) {
      return toAssignee ? `Please finish or release an existing "${label}" assignment first (limit: ${policy.maxBeginnerAssignmentsPerLabel}).`
        : `This would give ${user} more than ${policy.maxBeginnerAssignmentsPerLabel} "${label}" assignments. They need to finish or release one first.`;
    }
  }
  return '';
}
// A reply that addresses a user continues in lower case: "@alice, please wait…".
const addressed = (login, text) => `@${login}, ${text.charAt(0).toLowerCase()}${text.slice(1)}`;

function changesRequested(reviews) {
  const latest = new Map();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) {
      latest.set(review.user.login.toLowerCase(), review);
    }
  }
  return [...latest.values()].filter(r => r.state === 'CHANGES_REQUESTED');
}

function assignmentActivity(events, comments, user) {
  const assignments = events.filter(e => e.event === 'assigned' && sameUser(e.assignee?.login, user));
  const assignedAt = Math.max(0, ...assignments.map(e => time(e.created_at)));
  // Do not expire assignments whose starting time could not be established.
  if (!assignedAt) return 0;
  return Math.max(assignedAt, ...comments.filter(c => sameUser(c.user.login, user) && c.user.type !== 'Bot')
    .map(c => time(c.updated_at ?? c.created_at)));
}

async function run({ github, context, core, start, now = Date.now(), assignmentPilot = false }) {
  const startsAt = time(start);
  if (!startsAt || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(start) ||
    new Date(startsAt).toISOString() !== start.replace(/(?<!\.\d{3})Z$/, '.000Z')) {
    throw new Error('POLICY_START must be a valid ISO UTC timestamp, e.g. 2026-12-01T00:00:00Z');
  }
  if (now < startsAt) return;
  const repo = context.repo;
  const repository = `${repo.owner}/${repo.repo}`;
  const pilot = assignmentPilot && ['kubescape/kubevuln', 'kubescape/kubescape'].includes(repository.toLowerCase());
  const policy = pilot ? { ...config, ...config.assignmentPilot, allowSelfAssignment: true } : config;
  const url = `https://github.com/${repository}`;
  const api = github.rest;
  const issuesEnabled = context.payload.repository?.has_issues !== false;
  const list = (endpoint, args) => github.paginate(endpoint, { ...repo, per_page: 100, ...args });
  const getIssue = async number => (await api.issues.get({ ...repo, issue_number: number })).data;
  const getPR = async number => (await api.pulls.get({ ...repo, pull_number: number })).data;
  const comments = number => list(api.issues.listComments, { issue_number: number });
  const events = number => list(api.issues.listEventsForTimeline, { issue_number: number });
  let openPRSnapshot;
  const openPRs = async (refresh = false) => {
    if (refresh || !openPRSnapshot) {
      openPRSnapshot = await list(api.pulls.list, { state: 'open', sort: 'created', direction: 'asc' });
    }
    return openPRSnapshot;
  };
  const countedPRs = (prs, user) => prs.filter(p => sameUser(p.user.login, user) && time(p.created_at) >= startsAt);
  async function overPRLimit(pr) {
    if (!pilot || !issuesEnabled || time(pr.created_at) < startsAt || pr.user.type === 'Bot' || await maintainer(pr.user.login)) return false;
    // Count drafts too. PR numbers give reopened PRs their original place.
    return countedPRs(await openPRs(), pr.user.login).filter(p => p.number < pr.number).length >= policy.maxOpenPRs;
  }
  const latestAssignmentIn = (timeline, user) => timeline
    .filter(e => ['assigned', 'unassigned'].includes(e.event) && sameUser(e.assignee?.login, user))
    .sort((a, b) => b.id - a.id)[0];
  const latestAssignment = async (number, user) => latestAssignmentIn(await events(number), user);
  const triageAddedAfter = (timeline, assignment) => timeline.some(e => e.id > assignment.id &&
    e.event === 'labeled' && e.label?.name === config.needsTriageLabel && e.actor?.login !== BOT);
  const errors = [];
  function reportErrors() {
    if (errors.length) throw new AggregateError(errors, errors.map(e => e.message).join('\n'));
  }
  // Reports a failure at the end of the run instead of stopping it; returns whether `work` succeeded.
  async function attempt(description, work) {
    try { await work(); return true; } catch (error) { errors.push(new Error(`${description}: ${error.message}`, { cause: error })); return false; }
  }
  const permissionCache = new Map();
  async function permission(login) {
    if (!permissionCache.has(login)) {
      const { data } = await api.repos.getCollaboratorPermissionLevel({ ...repo, username: login });
      permissionCache.set(login, data);
    }
    return permissionCache.get(login);
  }
  const maintainer = async login => ['admin', 'maintain', 'write'].includes((await permission(login)).permission);
  // GitHub reports triage as read in the legacy permission field. This role
  // can complete triage by assigning, without gaining other maintainer rights.
  async function canTriageOnAssignment(issue, actor) {
    return pilot && hasLabel(issue, config.needsTriageLabel) &&
      (await maintainer(actor) || (await permission(actor)).role_name === 'triage');
  }
  const botComment = (comment, marker) => comment.user.login === BOT && comment.user.type === 'Bot' && comment.body?.startsWith(marker);
  async function say(number, key, text) {
    const marker = `<!-- kubescape-policy:${key} -->`;
    const previous = (await comments(number)).find(c => botComment(c, marker));
    const body = `${marker}\n${text}`;
    if (previous) {
      if (previous.body !== body) await api.issues.updateComment({ ...repo, comment_id: previous.id, body });
    } else {
      await api.issues.createComment({ ...repo, issue_number: number, body });
    }
  }
  async function addLabel(number, label) {
    if (!hasLabel(await getIssue(number), label)) await api.issues.addLabels({ ...repo, issue_number: number, labels: [label] });
  }
  async function removeLabel(number, label, issue) {
    if (!hasLabel(issue ?? await getIssue(number), label)) return;
    try { await api.issues.removeLabel({ ...repo, issue_number: number, name: label }); } catch (error) {
      if (error.status !== 404) throw error; // Already removed by someone else.
    }
  }
  // The Assigned label mirrors the live assignee list. Always read the issue:
  // an event payload may describe an assignment that has since changed.
  // Whether the issue's current assignment belongs to the policy: the issue was
  // created after rollout, or someone was assigned after it. Issues untouched
  // since rollout are never labelled, so the backlog is not mutated.
  async function assignedSinceRollout(issue) {
    if (time(issue.created_at) >= startsAt) return true;
    if (issue.updated_at && time(issue.updated_at) < startsAt) return false;
    return (await events(issue.number)).some(e => e.event === 'assigned' && time(e.created_at) >= startsAt &&
      issue.assignees.some(a => sameUser(a.login, e.assignee?.login)));
  }
  async function syncAssignedLabel(number) {
    const current = await getIssue(number);
    // Closed issues are left alone: a maintainer's label edit there must stand.
    if (current.pull_request || current.state !== 'open') return;
    if (!current.assignees.length) await removeLabel(number, config.assignedLabel);
    else if (hasLabel(current, config.assignedLabel) || await assignedSinceRollout(current)) await addLabel(number, config.assignedLabel);
  }
  async function ensureTriage(number, openedIssue) {
    const issue = await getIssue(number);
    if (issue.pull_request || issue.state !== 'open' || time(issue.created_at) < startsAt) return issue;
    const labeled = hasLabel(issue, config.needsTriageLabel);
    if (pilot && labeled && (!openedIssue || !hasLabel(openedIssue, config.needsTriageLabel))) return issue;
    if (await maintainer(issue.user.login)) {
      // An opened event may be delayed or replayed. Only remove the original
      // template label, never a later decision to reopen triage.
      if (pilot) {
        if (!labeled) return issue;
        // GitHub can stamp a template label a second or two after creation.
        const cutoff = time(issue.created_at) + TEMPLATE_LABEL_DELAY_MS;
        const changed = (await events(number)).some(e => e.label?.name === config.needsTriageLabel &&
          (e.event === 'unlabeled' || (e.event === 'labeled' && time(e.created_at) > cutoff)));
        if (changed) return issue;
      }
      await removeLabel(number, config.needsTriageLabel);
      return getIssue(number);
    }
    if (labeled) return issue;
    // Label absence alone is not triage: the opened event may still be queued.
    if (!(await events(number)).some(e => e.event === 'unlabeled' && e.label?.name === config.needsTriageLabel)) {
      await addLabel(number, config.needsTriageLabel);
    }
    return getIssue(number);
  }
  async function unassign(number, user, guard = async () => true, finalGuard = async () => true) {
    if (!await guard()) return false;
    const issue = await getIssue(number);
    if (!await finalGuard(issue)) return false;
    if (assignedTo(issue, user)) await api.issues.removeAssignees({ ...repo, issue_number: number, assignees: [user] });
    // The release already happened. A label failure is reported at the end of the
    // run and repaired by the scheduled reconciliation; it must not hide the release.
    await attempt(`Assigned label sync for #${number}`, () => syncAssignedLabel(number));
    return true;
  }
  // Assigns and confirms the result: GitHub silently drops assignees it will not
  // accept, so the response and, if needed, the live issue must show the user.
  async function assign(number, user) {
    const { data } = await api.issues.addAssignees({ ...repo, issue_number: number, assignees: [user] });
    return assignedTo(data, user) || assignedTo(await getIssue(number), user);
  }
  // Only complete the assignment we observed. A later request for triage wins
  // even when the assignee hasn't changed.
  async function completeTriage(number, user, { comment, assignmentId }) {
    const issue = await getIssue(number);
    if (!assignedTo(issue, user) || issue.state !== 'open') return false;
    if (!hasLabel(issue, config.needsTriageLabel)) return true;
    const timeline = await events(number);
    const assignment = latestAssignmentIn(timeline, user);
    if (assignment?.event !== 'assigned') throw new Error(`Could not confirm assignment on #${number}`);
    const matches = comment
      ? assignment.actor?.login === BOT && time(assignment.created_at) >= time(comment.created_at)
      : assignment.id === assignmentId;
    if (!matches || triageAddedAfter(timeline, assignment)) return true;
    try {
      await removeLabel(number, config.needsTriageLabel, issue);
      if (hasLabel(await getIssue(number), config.needsTriageLabel) && !triageAddedAfter(await events(number), assignment)) {
        throw new Error(`Triage label still present on #${number}`);
      }
    } catch (error) {
      // The removal may have succeeded before its response or verification failed.
      await attempt(`Restore triage on #${number}`, () => addLabel(number, config.needsTriageLabel));
      if (!comment) throw error; // The UI handler owns its rollback.
      await attempt(`Roll back assignment on #${number}`, () =>
        unassign(number, user, async () => (await latestAssignment(number, user))?.id === assignment.id));
      errors.unshift(error);
      reportErrors();
    }
    return true;
  }
  async function handleCommand(payload) {
    if (payload.issue.pull_request || payload.comment.user.type === 'Bot') return;
    // Read the current comment: queued runs must not execute an edited-away command.
    let comment;
    try { ({ data: comment } = await api.issues.getComment({ ...repo, comment_id: payload.comment.id })); } catch (error) {
      if (error.status === 404) return; // The author deleted a queued command.
      throw error;
    }
    const match = comment.body.trim().match(/^\/(assign-me|unassign-me|assign\s+@([\w-]+)|unassign\s+@([\w-]+))$/);
    if (!match) return;
    const number = payload.issue.number;
    const key = `command-${comment.id}`;
    if ((await comments(number)).some(c => botComment(c, `<!-- kubescape-policy:${key} -->`))) {
      // A rerun after a partial failure must still repair the label for a release
      // that was already confirmed.
      await syncAssignedLabel(number);
      return;
    }
    const actor = comment.user.login;
    const manual = Boolean(match[2] || match[3]);
    if (manual && (!pilot || match[3]) && !await maintainer(actor)) {
      await say(number, key, pilot ? 'Only maintainers can unassign other contributors.' : 'Only maintainers can assign or unassign other contributors.');
      return;
    }
    const user = match[2] ?? match[3] ?? actor;
    if (!pilot && (match[1] === 'assign-me' || (match[2] && sameUser(user, actor)))) {
      await say(number, key, 'Self-assignment is not allowed. Please ask another maintainer to assign you after triage.');
      return;
    }
    if (match[1].startsWith('unassign')) {
      const wasAssigned = assignedTo(await getIssue(number), user);
      if (wasAssigned) await unassign(number, user);
      else await attempt(`Assigned label sync for #${number}`, () => syncAssignedLabel(number));
      // Never claim a release (or ping the user) when there was nothing to release.
      await say(number, key, wasAssigned ? `@${user}, your assignment has been released.`
        : `@${actor}, ${sameUser(user, actor) ? 'you are' : `${user} is`} not assigned to this issue.`);
      return;
    }
    const issue = await ensureTriage(number);
    if (assignedTo(issue, user)) {
      // A lost addAssignees response leaves no command reply. Only resume
      // triage if this command started with the user unassigned.
      if (!assignedTo(payload.issue, user) && await canTriageOnAssignment(issue, actor) &&
          !await completeTriage(number, user, { comment })) return;
      await addLabel(number, config.assignedLabel);
      await say(number, key, `@${user}, you are already assigned.`);
      return;
    }
    const assignments = await list(api.issues.listForRepo, { state: 'open', assignee: user });
    // Listing assignments can span pages. A maintainer may have reopened
    // triage or given the issue to someone else in the meantime.
    const current = pilot ? await getIssue(number) : issue;
    const canTriage = await canTriageOnAssignment(current, actor);
    const problem = assignmentProblem(current, user, assignments, policy, { toAssignee: sameUser(actor, user), canTriage });
    if (problem) {
      await say(number, key, addressed(actor, problem));
      return;
    }
    if (!await assign(number, user)) {
      await attempt(`Assigned label sync for #${number}`, () => syncAssignedLabel(number));
      await say(number, key, `@${actor}, GitHub did not assign ${user}. Check that the username is correct and that the user can be assigned in this repository. Nothing was changed.`);
      return;
    }
    if (canTriage && !await completeTriage(number, user, { comment })) return;
    await attempt(`Assigned label for #${number}`, () => addLabel(number, config.assignedLabel));
    await say(number, key, `@${user}, assigned. Please share progress or open a linked draft PR. Without progress you will get a reminder after ${config.inactivityReminderDays} days, and the assignment may be released after ${config.inactivityExpiryDays} days, at least ${config.reminderToActionDays} days after that reminder. Use /unassign-me if you cannot continue.`);
  }
  const selfAssignment = 'After triage, use `/assign-me` on the issue if it is open and unassigned.';
  const reopenAdvice = `${selfAssignment} Reopen this PR once you are assigned.`;
  async function releaseClosedPR(pr) {
    if (pr.state !== 'closed' || pr.merged || time(pr.created_at) < startsAt || pr.user.type === 'Bot' || await maintainer(pr.user.login)) return;
    const others = await openPRs();
    for (const { number, closes } of issueLinks(pr.body, repository)) {
      if (!closes || others.some(p => sameUser(p.user.login, pr.user.login) && issueLinks(p.body, repository).some(l => l.number === number))) continue;
      let issue;
      try { issue = await getIssue(number); } catch (error) {
        if (error.status === 404) continue;
        throw error;
      }
      if (issue.pull_request || issue.state !== 'open') continue;
      if (!assignedTo(issue, pr.user.login)) {
        if (!issue.assignees.length) await removeLabel(number, config.assignedLabel);
        continue;
      }
      const assignment = await latestAssignment(number, pr.user.login);
      if (!assignment || assignment.event !== 'assigned' || time(assignment.created_at) < startsAt || time(assignment.created_at) > time(pr.closed_at)) continue;
      if (!await unassign(number, pr.user.login, async () => (await latestAssignment(number, pr.user.login))?.id === assignment.id)) continue;
      await say(number, `closed-${pr.number}`, `@${pr.user.login}, your assignment was released because #${pr.number} closed without merging. ${pilot ? selfAssignment : 'Ask a maintainer if you want to resume.'}`);
    }
  }
  // A bot-written record of one inactivity closure. It is what later proves that
  // the bot, not a person, closed the PR and which fixing issues were assigned to
  // its author at that moment. Contributors cannot write or edit bot comments.
  const recordPrefix = '<!-- kubescape-policy:stale-closure-';
  const recordText = data => `<!-- policy-data ${JSON.stringify(data)} -->\nRecord for @${data.user}: closed by the policy bot for inactivity.`;
  const byTime = (a, b) => time(a.created_at) - time(b.created_at) || (a.id ?? 0) - (b.id ?? 0);
  // The latest closure on the PR's timeline, whoever made it.
  const lastClosure = timeline => timeline.filter(e => e.event === 'closed').sort(byTime).at(-1);
  const byBot = event => event?.actor?.login === BOT && event.actor.type === 'Bot';
  // The PR's latest closure, if the bot made it.
  const botClosure = timeline => {
    const closed = lastClosure(timeline);
    return byBot(closed) ? closed : undefined;
  };
  // GitHub stamps a closure's closed_at and its timeline event together; records allow the same 5 seconds.
  const sameClosure = (event, closedAt) => Math.abs(time(event.created_at) - time(closedAt)) <= 5000;
  // Whether that same closure still stands. GitHub cannot make a comment conditional on the PR's
  // state, so this is read immediately before writing; a reopening in between goes unnoticed.
  const stillClosed = (number, closedAt) => async () => {
    const current = await getPR(number);
    return current.state === 'closed' && !current.merged && time(current.closed_at) === time(closedAt);
  };
  // The bot's record of `closedEvent`: it must name the PR's author and that very closure.
  function closureRecord(discussion, user, closedEvent) {
    for (const comment of discussion) {
      const key = botComment(comment, recordPrefix) && comment.body.match(/^<!-- kubescape-policy:(stale-closure-[\d-]+) -->/)?.[1];
      if (!key) continue;
      let data;
      try { data = JSON.parse(comment.body.match(/<!-- policy-data (\{.*\}) -->/)?.[1]); } catch { continue; }
      if (data && sameUser(data.user, user) && Array.isArray(data.issues) && time(data.closed) > 0 &&
        sameClosure(closedEvent, data.closed)) return { ...data, key };
    }
  }
  const guide = '\n\nSee the [contribution guide](https://github.com/kubescape/project-governance/blob/main/CONTRIBUTING.md).';
  const recoveryAdvice = pilot ? `Otherwise you will be told why. ${selfAssignment} If someone else is assigned, coordinate with them.`
    : 'Otherwise you will be told why; ask a maintainer to assign you, or coordinate with the current assignee.';
  const inactivityReason = `Closing because the requested changes received no response for ${config.inactivityExpiryDays} days, including ${config.reminderToActionDays} days after the reminder.\n\nTo continue, reopen this PR. If the linked issue is still open, triaged and unassigned, you are under the assignment limit and no other eligible PR exists for it, your assignment is restored automatically and a new response window starts (reminder after ${config.inactivityReminderDays} days, closure after ${config.inactivityExpiryDays}). ${recoveryAdvice}`;
  // Hidden line on the check comment when its reasons close the PR, so a later run can
  // point to that comment instead of recomputing reasons from state that may have changed.
  const closingReasons = '<!-- kubescape-policy-closing-reasons -->';
  const explanation = /^<!-- kubescape-policy:closure(?:-[\d-]+)? -->/;
  // Immediately before an inactivity closure, its exact explanation is stored in a hidden last line
  // of that cycle's reminder, the bot comment every inactivity closure requires, so it survives the
  // failure of both comments written after the closure. The line names the attempt (the time of its
  // run), its cycle and the commit being closed; the reminder's last edit dates it.
  const reminderPrefix = '<!-- kubescape-policy:pr-reminder-';
  const closingLine = /\n<!-- policy-closing (\{.*\}) -->$/;
  const written = comment => time(comment.updated_at ?? comment.created_at);
  async function storeClosingText(number, cycle, sha, text) {
    const reminder = (await comments(number)).find(c => botComment(c, `${reminderPrefix}${cycle} -->`));
    if (!reminder) throw new Error(`the reminder of #${number} is missing`);
    const data = JSON.stringify({ attempt: new Date(now).toISOString(), cycle, sha, explanation: text });
    await api.issues.updateComment({ ...repo, comment_id: reminder.id, body: `${reminder.body.replace(closingLine, '')}\n<!-- policy-closing ${data} -->` });
  }
  // Removes every closing text stored on the PR's reminders, then reads them again: it throws unless
  // none is left. Text stored by an attempt that did not close is removed this way before any later
  // closure, so if its removal keeps failing, that closure is not made.
  async function clearClosingText(number) {
    const stored = async () => (await comments(number)).filter(c => botComment(c, reminderPrefix) && closingLine.test(c.body));
    const found = await stored();
    if (!found.length) return;
    for (const reminder of found) {
      try { await api.issues.updateComment({ ...repo, comment_id: reminder.id, body: reminder.body.replace(closingLine, '') }); } catch (error) {
        if (error.status !== 404) throw error; // A deleted reminder holds no text.
      }
    }
    if ((await stored()).length) throw new Error(`the closing text stored on #${number} is still there after its removal`);
  }
  // The text stored for this very closure, or nothing when that cannot be established. Every stored
  // text that `fits` the closure counts, and there must be exactly one. It must name the cycle of the
  // reminder holding it and the commit that was closed, and come from a run that started within the
  // hour before the closure. Its cycle must have had no response from the author before the closure:
  // otherwise no inactivity closure was possible. closePR removes any other stored text before every
  // closure; these checks hold even if a removal was lost.
  async function storedClosingText(pr, closedAt, discussion, fits) {
    const held = discussion.filter(c => botComment(c, reminderPrefix) && closingLine.test(c.body) && fits(c));
    if (held.length !== 1) return;
    const [comment] = held;
    const cycle = comment.body.match(/^<!-- kubescape-policy:pr-reminder-(\d+)-(\d+) -->/);
    let data;
    try { data = JSON.parse(comment.body.match(closingLine)[1]); } catch { return; }
    const attempt = time(data?.attempt);
    if (!cycle || data.cycle !== `${cycle[1]}-${cycle[2]}` || typeof data.sha !== 'string' || data.sha !== pr.head.sha ||
      typeof data.explanation !== 'string' || !data.explanation || !attempt || attempt > written(comment) || closedAt - attempt > DAY / 24) return;
    const windowStart = Number(cycle[2]);
    const answered = item => {
      const at = time(item.created_at ?? item.submitted_at);
      return sameUser(item.user?.login, pr.user.login) && at > windowStart && at <= closedAt;
    };
    if (discussion.some(answered) || (await list(api.pulls.listReviewComments, { pull_number: pr.number })).some(answered) ||
      (await list(api.pulls.listReviews, { pull_number: pr.number })).some(answered)) return;
    return { comment, cycle: data.cycle, text: data.explanation };
  }
  // Posts `text` under `key` unless it exists, and never edits it. The workflow's concurrency
  // group runs one policy run at a time, so no other run posts between this check and the write.
  // Returns whether the comment exists now: false if `stillValid` said not to post it.
  async function sayOnce(number, key, text, stillValid) {
    const marker = `<!-- kubescape-policy:${key} -->`;
    if ((await comments(number)).some(c => botComment(c, marker))) return true;
    if (!await stillValid()) return false;
    await api.issues.createComment({ ...repo, issue_number: number, body: `${marker}\n${text}` });
    return true;
  }
  // Explains the PR's current closure if the bot made it, no explanation of it exists and the
  // PR is still closed by it. An inactivity closure gets the exact explanation it was closed
  // with, from its record or, if that was lost too, from the text stored for it on its reminder.
  // Any other closure links the check comment written for it before closing; without that comment,
  // or when the stored text cannot be shown to belong to this closure, the explanation says the
  // reason could not be recovered.
  async function explainClosure(number) {
    const pr = await getPR(number);
    if (pr.state !== 'closed' || pr.merged) return; // Reopened or merged: nothing to explain.
    const timeline = await events(number);
    // Until the timeline shows this very closure, its actor is unknown: it is retried later, never
    // matched to an older closure, and never taken as a person's.
    const closedEvent = lastClosure(timeline);
    if (!closedEvent || !sameClosure(closedEvent, pr.closed_at)) throw new Error(`the timeline does not show the latest closure of #${number} yet`);
    if (!byBot(closedEvent)) return; // Closed by a person.
    const closedAt = time(closedEvent.created_at);
    const discussion = await comments(number);
    // This closure's cycle starts at the last reopening before it. An explanation written since
    // belongs to it, including one that earlier versions of this action posted just before closing.
    const since = Math.max(0, ...timeline.filter(e => e.event === 'reopened' && byTime(e, closedEvent) < 0).map(e => time(e.created_at)));
    if (discussion.some(c => c.user.login === BOT && c.user.type === 'Bot' && explanation.test(c.body ?? '') && written(c) >= since)) return;
    const record = closureRecord(discussion, pr.user.login, closedEvent);
    // What the bot wrote for this closure immediately before making it: last written in this cycle,
    // within the hour before the closure. Text left by an earlier cycle, or earlier than that hour, is ignored.
    const beforeClosure = c => written(c) >= since && written(c) <= closedAt && closedAt - written(c) <= DAY / 24;
    const check = discussion.find(c => botComment(c, '<!-- kubescape-policy:check -->') && c.body.includes(closingReasons) && beforeClosure(c));
    // If both are there, the later one is the attempt that closed the PR. A run attempts validation
    // closures before inactivity closures, so in a tie the stored inactivity text is the later one.
    const stored = !record && await storedClosingText(pr, closedAt, discussion, beforeClosure);
    const inactivity = stored && (!check || written(stored.comment) >= written(check));
    let key = `closure-${time(pr.closed_at)}`;
    let text;
    if (record) {
      key = record.key.replace('stale-', '');
      // Records written before records held the text get it from the current configuration.
      text = typeof record.explanation === 'string' ? record.explanation : `${inactivityReason}${guide}`;
    } else if (inactivity) {
      key = `closure-${stored.cycle}`;
      text = stored.text;
    } else {
      text = `${check ? `Closing because this PR does not meet the contribution policy. The reasons are in [the policy comment posted before the closure](${url}/pull/${number}#issuecomment-${check.id}).`
        : 'This PR was closed by the contribution policy, but the reason could not be recovered. Please ask a maintainer for it before reopening.'}${guide}`;
    }
    await sayOnce(number, key, text, stillClosed(number, pr.closed_at));
  }
  // PRs this run saw closed after requesting their closure. Their stored text is never removed by
  // this run, even if a later read of the PR is stale and still shows it open.
  const closedByThisRun = new Set();
  // A closed PR keeps the cleanup label until the bot's closure is explained and its author's
  // assignments are released. A PR still open keeps it until any closing text stored by an attempt
  // that did not close it is removed. Each step is retried independently by later runs.
  async function finishClosure(number) {
    let settled = false;
    await attempt(`Closing text removal for #${number}`, async () => {
      const open = (await getPR(number)).state === 'open';
      // Closed by this run but read as open: reopened since, or the read is stale. A later run decides.
      if (open && closedByThisRun.has(number)) return;
      if (open) await clearClosingText(number);
      settled = true;
    });
    const explained = await attempt(`Closure explanation for #${number}`, () => explainClosure(number));
    const released = await attempt(`Assignment cleanup for #${number}`, async () => releaseClosedPR(await getPR(number)));
    if (settled && explained && released) await attempt(`Cleanup label for #${number}`, () => removeLabel(number, config.cleanupLabel));
  }
  // `cycle`, `<request id>-<window start>`, marks an inactivity closure: it keys that cycle's
  // reminder, stale-closure record and explanation.
  async function closePR(pr, reason, stillValid = async () => true, cycle = '') {
    const canClose = async () => {
      const current = await getPR(pr.number);
      return current.state === 'open' && current.head.sha === pr.head.sha && current.body === pr.body && !hasLabel(current, config.pinnedLabel) && await stillValid(current);
    };
    if (!await canClose()) return;
    // Durable retry marker until the closure is explained and its assignments released:
    // token-authored closes do not start another run.
    await addLabel(pr.number, config.cleanupLabel);
    // Computed in memory: nothing about the closure is visible until the PR is closed.
    let record;
    if (cycle) {
      record = { user: pr.user.login, issues: [], closed: null };
      for (const { number, closes } of issueLinks(pr.body, repository)) {
        if (!closes) continue;
        try { if (assignedTo(await getIssue(number), pr.user.login)) record.issues.push(number); } catch (error) { if (error.status !== 404) throw error; }
      }
    }
    // Whatever the reason for this closure, no closing text stored by an earlier attempt may remain
    // to explain it: the attempt may have been called off, failed or been interrupted, and its removal
    // may have failed. If it cannot be removed now, the PR is not closed and keeps the label, so the
    // scheduled cleanup retries the removal.
    await clearClosingText(pr.number).catch(error => {
      throw new Error(`#${pr.number} was not closed: closing text stored by an earlier attempt could not be removed: ${error.message}`, { cause: error });
    });
    if (!await canClose()) { await removeLabel(pr.number, config.cleanupLabel); return; }
    const text = `${reason}${guide}`;
    if (cycle) {
      // Hidden on the reminder, so a cancelled closure leaves no visible trace. If it cannot be
      // stored the PR is not closed, and a later run tries again.
      await storeClosingText(pr.number, cycle, pr.head.sha, text);
      // The author may reply or push while the text is stored: check again immediately before
      // closing. A PR that no longer qualifies stays open and keeps its assignments. If the text
      // cannot be removed, the label stays until a later run removes it.
      if (!await canClose()) {
        await clearClosingText(pr.number).catch(error => {
          throw new Error(`the closure of #${pr.number} was called off, but its closing text could not be removed: ${error.message}`, { cause: error });
        });
        await removeLabel(pr.number, config.cleanupLabel);
        return;
      }
    }
    let closed;
    try { ({ data: closed } = await api.pulls.update({ ...repo, pull_number: pr.number, state: 'closed' })); } catch (error) {
      // The request may have closed the PR even though its response was lost.
      const current = await getPR(pr.number);
      if (current.state === 'closed') closedByThisRun.add(pr.number);
      const event = current.state === 'closed' && botClosure(await events(pr.number));
      if (!event || !sameClosure(event, current.closed_at)) throw error;
      closed = current;
    }
    if (closed.state !== 'closed') throw new Error(`#${pr.number} is still open after the closure request`);
    closedByThisRun.add(pr.number);
    // Explained only once GitHub confirms the closure, so a failed or cancelled closure leaves
    // no closing message on an open PR. An inactivity closure uses its cycle's key,
    // closure-<request id>-<window start>, matching its stale-closure record; any other closure
    // is keyed by its closing time. If this fails, or the PR no longer reads as closed by this
    // closure, the cleanup label stays and a later run explains the closure, or finds it replaced,
    // from fresh state (explainClosure).
    let explained = false;
    await attempt(`Closure explanation for #${pr.number}`, async () => {
      explained = await sayOnce(pr.number, cycle ? `closure-${cycle}` : `closure-${time(closed.closed_at)}`, text, stillClosed(pr.number, closed.closed_at));
    });
    // Written once, tied to this exact closure, with the explanation text. If this write fails,
    // assignment recovery is unavailable (reported, never unsafe); the explanation is still
    // recovered from the reminder.
    if (record) await attempt(`Closure record for #${pr.number}`, () => say(pr.number, `stale-closure-${cycle}`, recordText({ ...record, closed: closed.closed_at, explanation: text })));
    // Keep the cached list consistent before checking duplicates or releasing
    // assignments. Do not paginate the entire repository after each closure.
    if (openPRSnapshot) openPRSnapshot = openPRSnapshot.filter(p => p.number !== pr.number);
    await releaseClosedPR(await getPR(pr.number));
    if (explained) await removeLabel(pr.number, config.cleanupLabel);
  }
  // Assess a single link without duplicate detection. `fetchIssue` decides whether triage
  // may be completed (the PR under validation) or the issue is only read.
  async function assessLink(pr, link, fetchIssue) {
    const result = { failures: [], closures: [], issue: null, available: false, unassigned: false };
    let issue;
    try { issue = await fetchIssue(link.number); } catch (error) {
      if (error.status !== 404) throw error;
      result.failures.push(`Issue #${link.number} does not exist in this repository.`);
      return result;
    }
    result.issue = issue;
    if (issue.pull_request) { result.failures.push(`#${link.number} is a PR, not an issue.`); return result; }
    if (issue.state !== 'open') result.failures.push(`Issue #${link.number} is closed.`);
    if (hasLabel(issue, config.needsTriageLabel)) {
      const reason = `Issue #${link.number} needs ${pilot ? 'triage' : 'maintainer triage'}`;
      result.failures.push(`${reason}.`);
      if (link.closes) result.closures.push(pilot ? `${reason}. ${reopenAdvice}`
        : `${reason} before a fixing PR can be reviewed. Please wait for triage and assignment, then reopen this PR.`);
    }
    if (!assignedTo(issue, pr.user.login)) {
      const reason = pilot
        ? `You are not assigned to issue #${link.number}. ${selfAssignment}`
        : `You are not assigned to issue #${link.number}. Please ask a maintainer to assign you before this check can pass. Reopening does not assign you by itself: only a PR that the bot closed for inactivity can have its assignment restored automatically, and only when the issue is still free. Otherwise ask a maintainer to assign you.`;
      result.failures.push(reason);
      if (link.closes) { result.closures.push(reason); result.unassigned = true; }
    } else if (issue.state === 'open' && !hasLabel(issue, config.needsTriageLabel)) {
      result.available = true;
    }
    return result;
  }
  // A PR may block a later PR only if it would pass every non-duplicate check.
  async function eligible(pr) {
    if (pr.state !== 'open' || await overPRLimit(pr)) return false;
    const links = issueLinks(pr.body, repository);
    if (!links.length) return false;
    for (const link of links) {
      if ((await assessLink(pr, link, getIssue)).failures.length) return false;
    }
    return true;
  }
  async function assessLinks(pr) {
    const failures = [];
    const closures = [];
    const unassigned = [];
    if (await overPRLimit(pr)) {
      failures.push(`You already have ${policy.maxOpenPRs} open PRs ahead of this one in ${repository}. Finish or close an earlier PR to free a slot. Drafts count.`);
    }
    const links = issueLinks(pr.body, repository);
    if (!links.length) failures.push('Link the issue with `Fixes #number` (or `Refs #number` for partial work).');
    let candidates;
    for (const link of links) {
      const assessment = await assessLink(pr, link, ensureTriage);
      failures.push(...assessment.failures);
      closures.push(...assessment.closures);
      if (assessment.unassigned) unassigned.push(link.number);
      if (!assessment.available) continue;
      candidates ??= await openPRs();
      // Earlier open PRs by current assignees are only candidates. A candidate
      // blocks this PR when it is itself eligible; ordering by number keeps the
      // surviving PR deterministic whatever order events are processed in.
      const possibleDuplicates = candidates.filter(other => other.number < pr.number &&
        assignedTo(assessment.issue, other.user.login) &&
        issueLinks(other.body, repository).some(l => l.number === link.number))
        .sort((a, b) => a.number - b.number);
      let duplicate;
      for (const snapshot of possibleDuplicates) {
        const current = await getPR(snapshot.number);
        if (current.state === 'open' && assignedTo(assessment.issue, current.user.login) &&
            issueLinks(current.body, repository).some(l => l.number === link.number) && await eligible(current)) {
          duplicate = current;
          break;
        }
      }
      if (duplicate) {
        const reason = `Issue #${link.number} already has an open PR from a current assignee: #${duplicate.number}. Please continue there instead of opening a duplicate.`;
        failures.push(reason);
        closures.push(reason);
      }
    }
    return { failures, closures, unassigned };
  }
  // Controlled recovery for a PR the bot closed for inactivity and its author reopened.
  // Everything is decided from bot-written records and the live issue state, never
  // from contributor-controlled text. Returns true only when the assignment was restored.
  async function recoverAssignment(pr, targets) {
    const user = pr.user.login;
    const timeline = await events(pr.number);
    // The latest closure must be the bot's own, and the author must have reopened it afterwards.
    const closedEvent = botClosure(timeline);
    if (!closedEvent) return false;
    const reopened = timeline.filter(e => e.event === 'reopened' && time(e.created_at) >= time(closedEvent.created_at)).sort(byTime).at(-1);
    if (!reopened || !sameUser(reopened.actor?.login, user)) return false;
    const discussion = await comments(pr.number);
    // The record must name this author and this very closure (not an earlier cycle's).
    const record = closureRecord(discussion, user, closedEvent);
    if (!record) return false;
    const key = `stale-recovery-${time(closedEvent.created_at)}`;
    // One attempt per closure: a repeated event, or a later unassignment by a maintainer, is never overridden.
    if (discussion.some(c => botComment(c, `<!-- kubescape-policy:${key} -->`))) return false;
    const refuse = async reason => {
      const advice = pilot ? reopenAdvice
        : 'Once that is resolved, ask a maintainer to assign you, then reopen this PR.';
      await say(pr.number, key, `@${user}, your assignment could not be restored automatically: ${reason} ${advice}`);
      return false;
    };
    const unrecorded = targets.find(n => !record.issues.includes(n));
    if (unrecorded) return refuse(`you were not assigned to #${unrecorded} when this PR was closed.`);
    // Every condition is evaluated on the live state, and again immediately before each write.
    async function problem(number) {
      const assignments = await list(api.issues.listForRepo, { state: 'open', assignee: user });
      const current = await getPR(pr.number);
      if (current.state !== 'open' || current.head.sha !== pr.head.sha || current.body !== pr.body) return 'this PR changed while it was being checked.';
      const open = await openPRs(true);
      if (await overPRLimit(current)) return `you already have ${policy.maxOpenPRs} open PRs ahead of this one.`;
      for (const other of open) {
        if (other.number === pr.number || !issueLinks(other.body, repository).some(l => l.number === number)) continue;
        if (await eligible(await getPR(other.number))) return `#${other.number} is already an eligible PR for #${number}.`;
      }
      // The issue itself is read last, so the decision uses the freshest possible state.
      let issue;
      try { issue = await getIssue(number); } catch (error) {
        if (error.status === 404) return `#${number} does not exist.`;
        throw error;
      }
      if (issue.pull_request) return `#${number} is a PR, not an issue.`;
      const blocked = assignmentProblem(issue, user, assignments.filter(i => i.number !== number), policy);
      return blocked ? `#${number}: ${blocked}` : '';
    }
    // The PR must satisfy every other requirement once the assignment exists.
    const hypothetical = async n => {
      const issue = await getIssue(n);
      return targets.includes(n) ? { ...issue, assignees: [...issue.assignees, { login: user }] } : issue;
    };
    const links = issueLinks(pr.body, repository);
    if (!links.length) return refuse('this PR does not link an issue.');
    for (const link of links) {
      const result = await assessLink(pr, link, hypothetical);
      if (result.failures.length) return refuse(result.failures[0]);
    }
    for (const number of targets) {
      const blocked = await problem(number);
      if (blocked) return refuse(blocked);
    }
    // Capacity across the whole recovery, decided before anything is assigned: the
    // contributor's other open assignments plus every issue about to be restored.
    const held = (await list(api.issues.listForRepo, { state: 'open', assignee: user })).filter(i => !targets.includes(i.number));
    const planned = [];
    for (const number of targets) {
      const issue = await getIssue(number);
      const blocked = assignmentProblem(issue, user, [...held, ...planned], policy);
      if (blocked) return refuse(`#${number}: ${blocked}`);
      planned.push({ ...issue, assignees: [{ login: user }] });
    }
    const restored = [];
    // All or nothing: whatever fails part-way (a refusal, a dropped assignee or an API error),
    // every issue restored so far is released again. Each release is attempted independently,
    // so one failing call cannot stop the others; failures are reported at the end of the run.
    const rollback = async () => {
      for (const earlier of restored.splice(0)) {
        await attempt(`Rollback of the assignment to #${earlier}`, () => api.issues.removeAssignees({ ...repo, issue_number: earlier, assignees: [user] }));
        await attempt(`Assigned label sync for #${earlier}`, () => syncAssignedLabel(earlier));
      }
    };
    let failure = '';
    try {
      for (const number of targets) {
        const blocked = await problem(number); // immediately before the write
        if (blocked) { failure = blocked; break; }
        const { data } = await api.issues.addAssignees({ ...repo, issue_number: number, assignees: [user] });
        // GitHub silently drops assignees it will not accept.
        if (!assignedTo(data, user)) { failure = `GitHub did not assign you to #${number}.`; break; }
        restored.push(number);
      }
    } catch (error) {
      await rollback();
      throw error; // No outcome is recorded, so the next run retries from a clean or converging state.
    }
    if (failure) {
      await rollback();
      return refuse(failure);
    }
    for (const number of restored) await attempt(`Assigned label sync for #${number}`, () => syncAssignedLabel(number));
    await say(pr.number, key, `@${user}, your assignment to ${restored.map(n => `#${n}`).join(', ')} has been restored because the bot closed this PR for inactivity and you reopened it. Your response window starts again now (reminder after ${config.inactivityReminderDays} days, closure after ${config.inactivityExpiryDays}). All other policy checks, including duplicate PR detection, still apply.`);
    return true;
  }
  const checkedHeads = new Set();
  async function checkPR(number) {
    const pr = await getPR(number);
    if (pr.state !== 'open') {
      if (pr.merged || time(pr.created_at) < startsAt || pr.user.type === 'Bot' || await maintainer(pr.user.login)) return;
      await addLabel(pr.number, config.cleanupLabel);
      await finishClosure(pr.number);
      return;
    }
    if (checkedHeads.has(pr.head.sha)) return;
    checkedHeads.add(pr.head.sha);
    // Checks are commit-scoped too. Aggregate every open PR sharing this head;
    // an exempt or valid sibling must never overwrite an invalid PR's result.
    const externalId = 'kubescape-contribution-policy-v2';
    const runs = await list(api.checks.listForRef, { ref: pr.head.sha, check_name: CHECK, filter: 'all' });
    const existing = runs.filter(c => c.external_id === externalId && c.app?.slug === 'github-actions').sort((a, b) => b.id - a.id)[0];
    const pending = { status: 'completed', conclusion: 'failure', output: { title: 'Policy revalidation incomplete', summary: 'Checking every open PR sharing this commit. API failures leave this check failing.' } };
    const check = existing
      ? (await api.checks.update({ ...repo, check_run_id: existing.id, ...pending })).data
      : (await api.checks.create({ ...repo, name: CHECK, head_sha: pr.head.sha, external_id: externalId, details_url: `${url}/pull/${pr.number}`, ...pending })).data;
    const results = [];
    for (const snapshot of await openPRs()) {
      if (snapshot.head.sha !== pr.head.sha) continue;
      const current = await getPR(snapshot.number);
      if (current.state !== 'open' || current.head.sha !== pr.head.sha) continue;
      const exempt = !issuesEnabled || time(current.created_at) < startsAt || current.user.type === 'Bot' || await maintainer(current.user.login);
      let assessment = exempt ? { failures: [], closures: [], unassigned: [] } : await assessLinks(current);
      // About to close for a missing assignment: a PR the bot closed for inactivity may qualify for recovery.
      // An API failure here aborts the check (the PR stays open and failing) rather than closing it.
      if (assessment.unassigned.length && await recoverAssignment(current, assessment.unassigned)) assessment = await assessLinks(current);
      results.push({ pr: current, ...assessment });
    }
    const failed = results.some(r => r.failures.length);
    await api.checks.update({ ...repo, check_run_id: check.id, status: 'completed', conclusion: failed ? 'failure' : 'success',
      output: { title: failed ? 'Contribution policy needs attention' : 'Contribution policy passed',
        summary: results.map(r => `#${r.pr.number}: ${r.failures.length ? r.failures.join(' ') : 'Passed or exempt.'}`).join('\n\n').slice(0, 65000) || 'No open PRs remain on this commit.' } });
    for (const { pr: current, failures, closures } of results) {
      await attempt(`PR #${current.number} follow-up`, async () => {
        // Written before any closure; if the closing explanation later fails, its retry links here.
        if (failures.length) await say(current.number, 'check', `${failures.join('\n\n')}${closures.length ? `\n${closingReasons}` : ''}`);
        else if ((await comments(current.number)).some(c => botComment(c, '<!-- kubescape-policy:check -->'))) {
          await say(current.number, 'check', pilot ? 'The contribution policy checks now pass.' : 'The issue triage, assignment and duplicate PR checks now pass.');
        }
        if (closures.length) {
          const reason = closures[0];
          await closePR(current, reason, async fresh => {
            if (pilot) await openPRs(true);
            return (await assessLinks(fresh)).closures.includes(reason);
          });
        }
      });
    }
  }
  // Several queued events may already be visible. Closures can promote later
  // PRs into the first five. A displaced PR was in the first five, so at most
  // four other old PRs separate it from the last (re)open ahead of it.
  async function recheckCapacity(subject) {
    if (time(subject.created_at) < startsAt || subject.user.type === 'Bot' || await maintainer(subject.user.login)) return;
    const open = await openPRs();
    const ranked = countedPRs(open, subject.user.login).sort((a, b) => a.number - b.number);
    const rank = ranked.findIndex(p => p.number === subject.number);
    const changed = ranked.filter((p, i) => p.number > subject.number &&
      (subject.state === 'closed' ? i < policy.maxOpenPRs : i >= policy.maxOpenPRs && i <= rank + policy.maxOpenPRs));
    // Only later PRs can be blocked by a newly eligible duplicate.
    const linked = new Map();
    for (const pr of changed) {
      for (const { number } of issueLinks(pr.body, repository)) {
        if (!linked.has(number)) linked.set(number, pr.number);
      }
    }
    const affected = open.filter(p => p.number !== subject.number && (p.head.sha === subject.head.sha ||
      changed.includes(p) || issueLinks(p.body, repository).some(l => linked.get(l.number) < p.number)));
    // A bot closure may have followed a check on any of these heads.
    if (closedByThisRun.has(subject.number)) {
      for (const pr of affected) checkedHeads.delete(pr.head.sha);
    }
    for (const other of affected) {
      await attempt(`PR #${other.number} limit revalidation`, () => checkPR(other.number));
    }
  }
  async function recheckClosures() {
    if (!pilot) return;
    for (const number of closedByThisRun) {
      const closed = await getPR(number);
      if (closed.state === 'closed') await recheckCapacity(closed);
    }
  }
  // Keep the Assigned label equal to "has at least one assignee" for open issues.
  async function reconcileAssignedLabels() {
    const listed = [...await list(api.issues.listForRepo, { state: 'open', labels: config.assignedLabel }),
      ...await list(api.issues.listForRepo, { state: 'open', assignee: '*' })];
    // The listings only select candidates; syncAssignedLabel decides from live state.
    // Pre-rollout issues are skipped from the listing data alone (no extra calls).
    const wrong = new Set(listed.filter(i => !i.pull_request && (i.assignees.length > 0) !== hasLabel(i, config.assignedLabel) &&
      (!i.assignees.length || time(i.updated_at) >= startsAt || time(i.created_at) >= startsAt)).map(i => i.number));
    for (const number of wrong) await attempt(`Assigned label sync for #${number}`, () => syncAssignedLabel(number));
  }
  const reminderGate = (reminder, notBefore) => {
    // A reminder only counts when GitHub's own timestamp for it is valid and not
    // earlier than the cycle it belongs to. Anything else is unknown state.
    const sentAt = time(reminder?.created_at);
    return sentAt > 0 && sentAt >= notBefore ? sentAt : 0;
  };
  // A destructive action needs both the inactivity period and a full gap after
  // the reminder. A late reminder therefore postpones the action.
  const actionDue = (since, reminderAt) => now - since >= config.inactivityExpiryDays * DAY &&
    now - reminderAt >= config.reminderToActionDays * DAY;
  async function expireAssignments(prs) {
    const issues = await list(api.issues.listForRepo, { state: 'open', labels: config.assignedLabel });
    // An issue untouched since rollout cannot hold a post-rollout assignment; skip it
    // without fetching its details, timeline or comments.
    for (const snapshot of issues.filter(i => !i.pull_request && !(i.updated_at && time(i.updated_at) < startsAt))) {
      const issue = await getIssue(snapshot.number);
      if (hasLabel(issue, config.pinnedLabel)) continue;
      const timeline = await events(issue.number);
      const discussion = await comments(issue.number);
      for (const assignee of issue.assignees) {
        if (await maintainer(assignee.login)) continue;
        const hasLinkedPR = open => open.some(p => sameUser(p.user.login, assignee.login) &&
          issueLinks(p.body, repository).some(l => l.number === issue.number));
        if (hasLinkedPR(prs)) continue;
        const assignedAt = Math.max(0, ...timeline.filter(e => e.event === 'assigned' && sameUser(e.assignee?.login, assignee.login)).map(e => time(e.created_at)));
        if (assignedAt < startsAt) continue;
        const activity = assignmentActivity(timeline, discussion, assignee.login);
        if (!activity || activity < startsAt) continue;
        // The activity time identifies the cycle: qualifying activity starts a new
        // cycle with no reminder, so one cycle never produces two reminders.
        const key = `assignment-reminder-${assignee.login}-${activity}`;
        const reminder = discussion.find(c => botComment(c, `<!-- kubescape-policy:${key} -->`));
        if (!reminder) {
          if (now - activity >= config.inactivityReminderDays * DAY) {
            await say(issue.number, key, `@${assignee.login}, please share an update or open a linked draft PR. Without progress, this assignment may be released after ${config.inactivityExpiryDays} days of inactivity, at least ${config.reminderToActionDays} days after this reminder. Ask a maintainer to pin this issue if you need more time.`);
          }
          continue;
        }
        const reminderAt = reminderGate(reminder, activity);
        if (!reminderAt || !actionDue(activity, reminderAt)) continue;
        const stillIdle = async latest => latest.state === 'open' && !hasLabel(latest, config.pinnedLabel) && assignedTo(latest, assignee.login) &&
          assignmentActivity(await events(issue.number), await comments(issue.number), assignee.login) === activity;
        // Read the issue, its activity and the open PRs again immediately before
        // releasing: new progress, a pin or a linked PR may have arrived since the
        // run's snapshots were taken.
        const released = await unassign(issue.number, assignee.login, undefined,
          async latest => {
            if (!await stillIdle(latest) || hasLinkedPR(await openPRs(true))) return false;
            // Pagination may take long enough for the assignee to post or for a
            // maintainer to pin the issue. Check again before removing anyone.
            return stillIdle(await getIssue(issue.number));
          });
        if (!released) continue;
        const advice = pilot ? selfAssignment : 'If the issue is still open and unassigned, ask a maintainer to assign you again if you want to continue.';
        await say(issue.number, `expired-${assignee.login}-${activity}`, `@${assignee.login}, this assignment was released after ${config.inactivityExpiryDays} days of inactivity. ${advice}`);
      }
    }
  }
  // Who must act next on a PR with an outstanding change request: the contributor
  // (inside a response window) or the reviewer (waiting for review). Only the most
  // recent valid request matters; earlier ones do not extend or shorten its window.
  async function reviewState(pr) {
    const reviews = await list(api.pulls.listReviews, { pull_number: pr.number });
    const requests = [];
    for (const review of changesRequested(reviews)) {
      if (review.user.type !== 'Bot' && await maintainer(review.user.login)) requests.push(review);
    }
    if (!requests.length) return null;
    const request = requests.reduce((a, b) => (time(b.submitted_at) - time(a.submitted_at) || b.id - a.id) > 0 ? b : a);
    const requestedAt = time(request.submitted_at);
    const discussion = await comments(pr.number);
    const inline = await list(api.pulls.listReviewComments, { pull_number: pr.number });
    // Only the author's own comments, inline replies and reviews count. Bots, other
    // users, label changes and edits to PR metadata never answer a request.
    // A reopening restarts the window, so only what the author wrote after it counts.
    const reopenedAt = Math.max(0, ...(await events(pr.number)).filter(e => e.event === 'reopened').map(e => time(e.created_at)));
    const windowStart = Math.max(requestedAt, reopenedAt);
    const wrote = [...discussion, ...inline].some(c => sameUser(c.user?.login, pr.user.login) && time(c.created_at) > windowStart) ||
      reviews.some(r => sameUser(r.user?.login, pr.user.login) && time(r.submitted_at) > windowStart);
    // A push shows as a head commit different from the one that was reviewed.
    const pushed = Boolean(request.commit_id) && request.commit_id !== pr.head.sha;
    return { request, requestedAt, discussion, responded: wrote || pushed, known: Boolean(requestedAt && request.commit_id), windowStart };
  }
  async function expirePR(snapshot) {
    const pr = await getPR(snapshot.number);
    if (pr.state !== 'open' || time(pr.created_at) < startsAt || pr.user.type === 'Bot' || await maintainer(pr.user.login) || hasLabel(pr, config.pinnedLabel)) return;
    const state = await reviewState(pr);
    // No outstanding request, or the contributor has responded and the next move
    // is the reviewer's: nothing here may close the PR for contributor inactivity.
    if (!state || state.responded || !state.requestedAt) { await removeLabel(pr.number, config.staleLabel); return; }
    const key = `pr-reminder-${state.request.id}-${state.windowStart}`;
    const reminder = state.discussion.find(c => botComment(c, `<!-- kubescape-policy:${key} -->`));
    if (!reminder) {
      if (now - state.windowStart < config.inactivityReminderDays * DAY) {
        await removeLabel(pr.number, config.staleLabel); // Left over from an earlier cycle.
        return;
      }
      // The reminder must exist before the label or any later closure.
      await say(pr.number, key, `The requested changes have had no response for ${config.inactivityReminderDays} days. Please push an update or reply. Without a response this PR may be closed after ${config.inactivityExpiryDays} days of inactivity, at least ${config.reminderToActionDays} days after this reminder. A PR waiting for maintainer review is not closed.`);
      await addLabel(pr.number, config.staleLabel);
      return;
    }
    const reminderAt = reminderGate(reminder, state.windowStart);
    // The reminder exists, so the PR must be stale: repair a label that failed to
    // apply or was removed, and never close without it.
    if (reminderAt) await addLabel(pr.number, config.staleLabel);
    // Without a verifiable reviewed commit a push cannot be ruled out: do not close.
    if (!reminderAt || !state.known || !actionDue(state.windowStart, reminderAt)) return;
    await closePR(pr, inactivityReason, async current => {
      const latest = await reviewState(current);
      return Boolean(latest && !latest.responded && latest.known && latest.request.id === state.request.id &&
        latest.windowStart === state.windowStart && actionDue(latest.windowStart, reminderAt) &&
        latest.discussion.some(c => botComment(c, `<!-- kubescape-policy:${key} -->`)));
    }, `${state.request.id}-${state.windowStart}`);
  }

  // Reopening restores the issue to each assignee's active count without
  // emitting a new assignment event. Only reconsider the assignments it restored.
  async function checkReopenedIssue(issue) {
    const { number } = issue;
    const current = await getIssue(number);
    if (current.state !== 'open' || !current.assignees.length) return;
    const timeline = await events(number);
    const reopened = timeline.findLast(e => e.event === 'reopened');
    if (!reopened) throw new Error(`Could not confirm reopening of #${number}`);
    for (const { login } of issue.assignees) {
      if (!assignedTo(current, login)) continue;
      const assignment = latestAssignmentIn(timeline, login);
      if (assignment?.event !== 'assigned' || time(assignment.created_at) < startsAt || assignment.id > reopened.id) continue;
      const held = await list(api.issues.listForRepo, { state: 'open', assignee: login });
      const problem = assignmentLimit(current, login, held.filter(i => i.number !== number), policy);
      if (!problem) continue;
      const released = await unassign(number, login, async () => (await latestAssignment(number, login))?.id === assignment.id,
        live => live.state === 'open' && assignedTo(live, login));
      if (released) await say(number, `reopened-${assignment.id}`, `@${login}, reopening this issue exceeded your assignment limit, so it was released. ${problem}`);
    }
  }

  const { payload, eventName } = context;
  if (pilot && eventName === 'issues' && payload.action === 'reopened' && payload.issue.assignees.length) {
    await checkReopenedIssue(payload.issue);
  }
  if (eventName === 'issues' && payload.action === 'opened') {
    if (time(payload.issue.created_at) >= startsAt) {
      await ensureTriage(payload.issue.number, payload.issue);
    }
  }
  if (eventName === 'issue_comment') await handleCommand(payload);
  if (eventName === 'issues' && (payload.action === 'unassigned' ||
    (['labeled', 'unlabeled'].includes(payload.action) && payload.label?.name === config.assignedLabel))) {
    // UI unassignments and manual label edits must not leave the label wrong.
    // The live issue decides: a newer assignment keeps the label.
    await attempt(`Assigned label sync for #${payload.issue.number}`, () => syncAssignedLabel(payload.issue.number));
  }
  if (eventName === 'issues' && payload.action === 'assigned') {
    const number = payload.issue.number;
    const target = payload.assignee?.login;
    // If the triage label cannot be recorded, the assignment is still checked, and an
    // unconfirmed triage state never counts as triaged. The failure is reported at the end.
    let current, triageUnconfirmed = false;
    try { current = await ensureTriage(number); } catch (error) {
      errors.push(new Error(`Triage state of #${number}: ${error.message}`, { cause: error }));
      triageUnconfirmed = true;
      current = await getIssue(number);
    }
    if (target && assignedTo(current, target)) {
      let synced = false;
      const timeline = await events(number);
      const latest = latestAssignmentIn(timeline, target);
      if (latest?.event === 'assigned' && time(latest.created_at) >= startsAt && sameUser(latest.actor?.login, payload.sender?.login)) {
        const actor = latest.actor.login;
        let problem = '';
        if (!pilot && sameUser(actor, target)) problem = 'Self-assignment is not allowed. Please ask another maintainer to assign you.';
        else if (!pilot && actor !== BOT && !await maintainer(actor)) problem = 'Only maintainers can assign contributors.';
        else if (actor !== BOT && triageUnconfirmed) problem = 'The triage state of this issue could not be confirmed, so this assignment was reverted. ' +
          (pilot ? selfAssignment : 'A maintainer can assign you again once it is.');
        else if (actor !== BOT) {
          const assignments = await list(api.issues.listForRepo, { state: 'open', assignee: target });
          const assignees = pilot ? current.assignees.filter(a => !sameUser(a.login, target)) : [];
          const canTriage = await canTriageOnAssignment(current, actor);
          // A later triage decision does not invalidate an earlier assignment
          // or exempt it from capacity, beginner-label and occupancy checks.
          const relabeled = pilot && triageAddedAfter(timeline, latest);
          const triagedAtAssignment = relabeled && !hasLabel(payload.issue, config.needsTriageLabel);
          problem = assignmentProblem({ ...current, assignees }, target, assignments.filter(i => i.number !== number),
            policy, { canTriage: canTriage || triagedAtAssignment });
          if (!problem && canTriage && !relabeled) {
            if (!await attempt(`Triage of #${number}`, () => completeTriage(number, target, { assignmentId: latest.id }))) {
              problem = 'Triage could not be completed, so this assignment was reverted.';
            }
          }
        }
        if (problem && await unassign(number, target, async () => (await latestAssignment(number, target))?.id === latest.id)) {
          synced = true; // unassign() already synchronized the label.
          await say(number, `assignment-${latest.id}`, addressed(target, problem));
        }
      }
      if (!synced) await attempt(`Assigned label sync for #${number}`, () => syncAssignedLabel(number));
    }
  }
  if (eventName === 'pull_request_target') {
    // Reopening an inactive PR starts a new warning window. A queued event
    // must not edit a PR that has since been closed again.
    if (payload.action === 'reopened' && (await getPR(payload.pull_request.number)).state === 'open') {
      await removeLabel(payload.pull_request.number, config.staleLabel);
    }
    await checkPR(payload.pull_request.number);
    if (['opened', 'reopened', 'edited', 'closed'].includes(payload.action)) {
      // These events can change which PR is the eligible earliest one for an
      // issue, so every other open PR sharing a linked issue is validated again.
      const subject = await getPR(payload.pull_request.number);
      const linked = new Set([subject.body, payload.changes?.body?.from].flatMap(body => issueLinks(body, repository).map(l => l.number)));
      const open = await openPRs(true);
      if (pilot && payload.action !== 'edited' && !closedByThisRun.has(subject.number)) await recheckCapacity(subject);
      for (const other of open) {
        if (other.number !== subject.number && issueLinks(other.body, repository).some(l => linked.has(l.number))) {
          await attempt(`PR #${other.number} duplicate revalidation`, () => checkPR(other.number));
        }
      }
    }
    await recheckClosures();
    reportErrors();
    return;
  }
  const prs = await openPRs();
  const affectedIssue = payload.issue?.number;
  const linksOf = pr => issueLinks(pr.body, repository).map(l => l.number);
  // An issue event changes the eligibility of the PRs that link it, and eligibility
  // decides whether those PRs block others on their other issues. Revalidate PRs
  // sharing an issue with a directly affected PR as well.
  const direct = affectedIssue ? prs.filter(pr => linksOf(pr).includes(affectedIssue)) : prs;
  const related = new Set(direct.flatMap(linksOf));
  for (const pr of prs) {
    if (affectedIssue && !direct.includes(pr) && !linksOf(pr).some(number => related.has(number))) continue;
    await attempt(`PR #${pr.number}`, () => checkPR(pr.number));
  }
  if (eventName === 'schedule' || eventName === 'workflow_dispatch') {
    // Refresh once before expiry to include PRs opened during a long check run.
    // All checks share one listing; all expiry operations share this second one.
    const remaining = await openPRs(true);
    if (issuesEnabled) {
      await attempt('Assigned label reconciliation', reconcileAssignedLabels);
      await attempt('Assignment expiry', () => expireAssignments(remaining));
    }
    for (const pr of remaining) await attempt(`PR #${pr.number} expiry`, () => expirePR(pr));
    const cleanup = await list(api.issues.listForRepo, { state: 'all', labels: config.cleanupLabel });
    for (const item of cleanup.filter(i => i.pull_request)) await finishClosure(item.number);
  }
  await recheckClosures();
  reportErrors();
  core.info('Contribution policy processing completed.');
}

module.exports = { run, issueLinks, assignmentProblem, assignmentActivity, changesRequested };
