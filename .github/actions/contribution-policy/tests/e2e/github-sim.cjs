'use strict';

// An in-memory GitHub for contribution policy tests. It models what GitHub does, never what
// the policy decides, so it accepts any assignment whoever makes it. Keep it that way: where
// policy.cjs differs from an agreed rule, mark the scenario test as a known gap instead of
// changing the simulator to make it pass.
//
//   const sim = createSim();
//   const repo = sim.repo('kubescape/kubevuln', { roles: { tara: 'triage' } });
//   repo.as('reporter').openIssue();               // a person acts: state, timeline, delivery
//   await repo.github().rest.issues.get({ ... });  // the workflow token calls the REST API
//
// Ordering is explicit. The clock only moves through advance(). Like GitHub's, timestamps have
// one-second resolution, so events in the same second are ordered by their increasing ids.

const BOT = 'github-actions[bot]';
const ROLES = ['none', 'read', 'triage', 'write', 'maintain', 'admin'];
const LEGACY_PERMISSION = { triage: 'read', maintain: 'write' };
const PASSING = ['success', 'neutral', 'skipped'];
// The event types the calling workflow subscribes to. Other changes only reach the timeline.
const TRIGGERS = {
  issues: ['opened', 'reopened', 'labeled', 'unlabeled', 'assigned', 'unassigned', 'closed'],
  pull_request_target: ['opened', 'reopened', 'edited', 'synchronize', 'closed', 'labeled', 'unlabeled'],
};
const CLOSING_LINK = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#([1-9]\d*)\b/gi;

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const httpError = (status, message) => Object.assign(new Error(message), { name: 'HttpError', status });

function createSim({ now = '2026-12-10T00:00:00Z' } = {}) {
  let clock = Date.parse(now);
  if (Number.isNaN(clock)) throw new Error(`Invalid start time: ${now}`);
  const repositories = new Map();
  const users = new Map();
  // Comments have their own id sequence, so their ids cannot be compared with event ids.
  const ids = { event: 1000, comment: 1, review: 1, check: 1, delivery: 1, commit: 1 };
  const stamp = () => new Date(clock).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const sha = () => (ids.commit++).toString(16).padStart(40, '0');

  // Logins are case-insensitive and keep the spelling they were first used with.
  function user(login, type = login.endsWith('[bot]') ? 'Bot' : 'User') {
    const key = login.toLowerCase();
    if (!users.has(key)) users.set(key, { login, type });
    return users.get(key);
  }

  function createRepo(fullName, { roles = {}, labels = [], requiredChecks = [], unassignable = [], hasIssues = true } = {}) {
    const [owner, name] = fullName.split('/');
    const issues = new Map();
    const pulls = new Map();
    const checks = [];
    const faults = [];
    const calls = [];
    const deliveries = [];
    const permissions = new Map();
    const labelNames = new Set(labels);
    let nextNumber = 1;

    function setRole(login, role) {
      if (!ROLES.includes(role)) throw new Error(`Unknown role "${role}" for ${login}`);
      permissions.set(login.toLowerCase(), role);
    }
    for (const [login, role] of Object.entries(roles)) setRole(login, role);

    // -- State --------------------------------------------------------------------------
    // Issues and PRs are stored apart but share one number sequence and the issues API.
    const find = number => {
      const item = issues.get(number) ?? pulls.get(number);
      if (!item) throw httpError(404, `Not Found: ${fullName}#${number}`);
      return item;
    };
    const findPR = number => {
      if (!pulls.has(number)) throw httpError(404, `Not Found: ${fullName} has no PR #${number}`);
      return pulls.get(number);
    };
    const isPR = item => pulls.has(item.number);
    const closingLinks = pr => [...new Set([...pr.body.matchAll(CLOSING_LINK)].map(m => Number(m[1])))].filter(n => issues.has(n));

    const common = item => ({
      number: item.number, title: item.title, body: item.body, state: item.state, user: item.user,
      labels: item.labels.map(label => ({ name: label })), assignees: item.assignees,
      html_url: `https://github.com/${fullName}/${isPR(item) ? 'pull' : 'issues'}/${item.number}`,
      created_at: item.created_at, updated_at: item.updated_at, closed_at: item.closed_at,
    });
    const asIssue = item => structuredClone({ ...common(item), ...(isPR(item) ? { draft: item.draft, pull_request: { merged_at: item.merged_at } } : {}) });
    // GitHub omits `merged` from listed PRs.
    const asListedPR = pr => structuredClone({ ...common(pr), draft: pr.draft, merged_at: pr.merged_at, head: { sha: pr.sha }, base: { ref: 'main' } });
    const asPR = pr => ({ ...asListedPR(pr), merged: Boolean(pr.merged_at) });

    function record(item, event, actor, fields = {}) {
      item.updated_at = stamp();
      item.timeline.push({ id: ids.event++, event, actor: user(actor), created_at: stamp(), ...fields });
    }
    // Every change below is made once for people and the API alike. Each returns whether, or
    // for whom, something changed: repeating a change records nothing, as on GitHub.
    function addAssignees(item, logins, actor) {
      const added = logins.map(login => user(login)).filter((target, i, all) => all.indexOf(target) === i &&
        !item.assignees.includes(target) && !unassignable.some(login => same(login, target.login)));
      item.assignees.push(...added);
      for (const assignee of added) record(item, 'assigned', actor, { assignee });
      return added;
    }
    function removeAssignees(item, logins, actor) {
      const removed = item.assignees.filter(a => logins.some(login => same(login, a.login)));
      item.assignees = item.assignees.filter(a => !removed.includes(a));
      for (const assignee of removed) record(item, 'unassigned', actor, { assignee });
      return removed;
    }
    function addLabels(item, names, actor) {
      const added = [...new Set(names)].filter(label => !item.labels.includes(label));
      for (const label of added) {
        labelNames.add(label); // Labelling with an unknown name creates the label.
        item.labels.push(label);
        record(item, 'labeled', actor, { label: { name: label } });
      }
      return added;
    }
    function removeLabel(item, label, actor) {
      if (!item.labels.includes(label)) return false;
      item.labels = item.labels.filter(l => l !== label);
      record(item, 'unlabeled', actor, { label: { name: label } });
      return true;
    }
    function setState(item, state, actor) {
      if (item.state === state) return false;
      if (item.merged_at) throw httpError(422, `${fullName}#${item.number} is merged and cannot be reopened`);
      item.state = state;
      item.closed_at = state === 'closed' ? stamp() : null;
      record(item, state === 'closed' ? 'closed' : 'reopened', actor);
      return true;
    }
    function addComment(item, body, actor) {
      const comment = { id: ids.comment++, user: user(actor), body, created_at: stamp(), updated_at: stamp() };
      item.comments.push(comment);
      item.updated_at = stamp();
      item.timeline.push({ event: 'commented', actor: comment.user, ...comment });
      return comment;
    }
    function findComment(id) {
      for (const item of [...issues.values(), ...pulls.values()]) {
        const comment = item.comments.find(c => c.id === id);
        if (comment) return { item, comment };
      }
      throw httpError(404, `Not Found: ${fullName} comment ${id}`);
    }

    // -- Deliveries ---------------------------------------------------------------------
    // Payloads are snapshots, so a queued delivery keeps describing the past.
    function deliver(eventName, actor, payload) {
      deliveries.push(structuredClone({
        id: ids.delivery++, eventName,
        payload: { ...payload, repository: { name, full_name: fullName, owner: { login: owner }, has_issues: hasIssues, default_branch: 'main' }, sender: user(actor) },
      }));
    }
    function notify(item, action, actor, fields = {}) {
      const eventName = isPR(item) ? 'pull_request_target' : 'issues';
      if (!TRIGGERS[eventName].includes(action)) return;
      deliver(eventName, actor, { action, ...(isPR(item) ? { number: item.number, pull_request: asPR(item) } : { issue: asIssue(item) }), ...fields });
    }

    // -- People -------------------------------------------------------------------------
    // Actions by a person, in the UI or with their own token. They are synchronous and start
    // workflow runs. GitHub limits who may do what. That is left to the test.
    function as(actor) {
      user(actor);
      function open(store, { title = 'Title', body = '', labels: names = [], assignees = [], ...extra }) {
        const item = { number: nextNumber++, title, body, state: 'open', user: user(actor), labels: [], assignees: [],
          created_at: stamp(), updated_at: stamp(), closed_at: null, comments: [], timeline: [], ...extra };
        store.set(item.number, item);
        const added = addLabels(item, names, actor);
        const assigned = addAssignees(item, assignees, actor);
        notify(item, 'opened', actor);
        for (const label of added) notify(item, 'labeled', actor, { label: { name: label } });
        for (const assignee of assigned) notify(item, 'assigned', actor, { assignee });
        return item.number;
      }
      function change(number, state, action) {
        const item = find(number);
        if (!setState(item, state, actor)) throw new Error(`${fullName}#${number} is already ${state}`);
        notify(item, action, actor);
      }
      return {
        openIssue: (options = {}) => open(issues, options),
        // `sha` lets two PRs share a head commit.
        openPR: ({ draft = false, sha: head = sha(), ...options } = {}) =>
          open(pulls, { ...options, draft, sha: head, merged_at: null, reviews: [] }),
        // Several logins are one selection: every delivery already shows all of them.
        assign(number, ...logins) {
          const item = find(number);
          for (const assignee of addAssignees(item, logins, actor)) notify(item, 'assigned', actor, { assignee });
        },
        unassign(number, ...logins) {
          const item = find(number);
          for (const assignee of removeAssignees(item, logins, actor)) notify(item, 'unassigned', actor, { assignee });
        },
        addLabel(number, label) {
          const item = find(number);
          if (addLabels(item, [label], actor).length) notify(item, 'labeled', actor, { label: { name: label } });
        },
        removeLabel(number, label) {
          const item = find(number);
          if (removeLabel(item, label, actor)) notify(item, 'unlabeled', actor, { label: { name: label } });
        },
        close: number => change(number, 'closed', 'closed'),
        reopen: number => change(number, 'open', 'reopened'),
        editPR(number, body) {
          const pr = findPR(number);
          const from = pr.body;
          pr.body = body;
          pr.updated_at = stamp();
          notify(pr, 'edited', actor, { changes: { body: { from } } });
        },
        push(number, after = sha()) {
          const pr = findPR(number);
          const before = pr.sha;
          pr.sha = after;
          pr.updated_at = stamp();
          pr.timeline.push({ event: 'committed', sha: after }); // GitHub gives commits no id, actor or created_at.
          notify(pr, 'synchronize', actor, { before, after });
        },
        // Merging needs every required check to pass and closes the issues the PR fixes.
        merge(number) {
          const pr = findPR(number);
          if (pr.state !== 'open') throw new Error(`${fullName}#${number} is not open`);
          const blocking = requiredCheckResults(number).filter(c => !PASSING.includes(c.conclusion));
          if (blocking.length) throw new Error(`${fullName}#${number} cannot be merged: ${blocking.map(c => `${c.name} is ${c.conclusion}`).join(', ')}`);
          record(pr, 'merged', actor);
          setState(pr, 'closed', actor);
          pr.merged_at = pr.closed_at;
          notify(pr, 'closed', actor);
          for (const issue of closingLinks(pr).map(find)) {
            if (setState(issue, 'closed', actor)) notify(issue, 'closed', actor);
          }
        },
        comment(number, body) {
          const item = find(number);
          const comment = addComment(item, body, actor);
          deliver('issue_comment', actor, { action: 'created', issue: asIssue(item), comment });
          return comment.id;
        },
        // Reviews do not start the workflow.
        review(number, state, body = '') {
          const pr = findPR(number);
          const review = { id: ids.review++, user: user(actor), state, body, commit_id: pr.sha, submitted_at: stamp() };
          pr.reviews.push(review);
          pr.updated_at = stamp();
          pr.timeline.push({ event: 'reviewed', ...review });
          return review.id;
        },
      };
    }

    // -- Checks -------------------------------------------------------------------------
    // The newest run of each required check on the PR's head commit decides.
    function requiredCheckResults(number) {
      const { sha: head } = findPR(number);
      return requiredChecks.map(check => {
        const run = checks.findLast(c => c.name === check && c.head_sha === head);
        return { name: check, conclusion: run ? run.conclusion ?? run.status : 'missing' };
      });
    }

    // -- REST API -----------------------------------------------------------------------
    // Only the methods policy.cjs calls. Lists return every match and are paged by the client.
    const byCreation = (items, direction) => items.sort((a, b) => (direction === 'asc' ? 1 : -1) * (a.number - b.number));
    const hasState = (item, state = 'open') => state === 'all' || item.state === state;
    const reads = {
      'issues.get': a => asIssue(find(a.issue_number)),
      'issues.getComment': a => findComment(a.comment_id).comment,
      'pulls.get': a => asPR(findPR(a.pull_number)),
      'repos.getCollaboratorPermissionLevel': a => {
        const role = permissions.get(a.username.toLowerCase()) ?? 'read';
        return { permission: LEGACY_PERMISSION[role] ?? role, role_name: role, user: user(a.username) };
      },
    };
    const lists = {
      'issues.listForRepo': a => byCreation([...issues.values(), ...pulls.values()], a.direction).filter(item => hasState(item, a.state) &&
        (!a.labels || a.labels.split(',').every(label => item.labels.includes(label))) &&
        (!a.assignee || (a.assignee === '*' ? item.assignees.length > 0 : item.assignees.some(u => same(u.login, a.assignee))))).map(asIssue),
      'issues.listComments': a => find(a.issue_number).comments,
      'issues.listEventsForTimeline': a => find(a.issue_number).timeline,
      'pulls.list': a => byCreation([...pulls.values()], a.direction).filter(pr => hasState(pr, a.state)).map(asListedPR),
      'pulls.listReviews': a => findPR(a.pull_number).reviews,
      // Inline review comments are not simulated yet, so there are never any.
      'pulls.listReviewComments': a => { findPR(a.pull_number); return []; },
      'checks.listForRef': a => checks.filter((c, i) => c.head_sha === a.ref && (!a.check_name || c.name === a.check_name) &&
        (a.filter === 'all' || !checks.slice(i + 1).some(newer => newer.head_sha === c.head_sha && newer.name === c.name))).reverse(),
    };
    const writes = {
      'issues.addAssignees': (a, actor) => { const item = find(a.issue_number); addAssignees(item, a.assignees, actor); return asIssue(item); },
      'issues.removeAssignees': (a, actor) => { const item = find(a.issue_number); removeAssignees(item, a.assignees, actor); return asIssue(item); },
      'issues.addLabels': (a, actor) => { const item = find(a.issue_number); addLabels(item, a.labels, actor); return asIssue(item).labels; },
      'issues.removeLabel': (a, actor) => {
        const item = find(a.issue_number);
        if (!removeLabel(item, a.name, actor)) throw httpError(404, `Label does not exist: ${a.name}`);
        return asIssue(item).labels;
      },
      'issues.createComment': (a, actor) => addComment(find(a.issue_number), a.body, actor),
      'issues.updateComment': a => {
        const { item, comment } = findComment(a.comment_id);
        const changes = { body: a.body, updated_at: stamp() };
        Object.assign(item.timeline.find(e => e.event === 'commented' && e.id === comment.id), changes);
        item.updated_at = changes.updated_at;
        return Object.assign(comment, changes);
      },
      'pulls.update': (a, actor) => {
        const unsupported = Object.keys(a).filter(key => !['owner', 'repo', 'pull_number', 'state'].includes(key));
        if (unsupported.length || !['open', 'closed'].includes(a.state)) throw new Error(`pulls.update only simulates state changes, got ${JSON.stringify(a)}`);
        const pr = findPR(a.pull_number);
        setState(pr, a.state, actor);
        return asPR(pr);
      },
      'checks.create': ({ owner: _owner, repo: _repo, ...fields }) => {
        const run = { status: 'queued', conclusion: null, ...fields, id: ids.check++, app: { slug: 'github-actions' } };
        checks.push(run);
        return run;
      },
      'checks.update': ({ owner: _owner, repo: _repo, check_run_id: id, ...fields }) => {
        const run = checks.find(c => c.id === id);
        if (!run) throw httpError(404, `Not Found: ${fullName} check run ${id}`);
        return Object.assign(run, fields);
      },
    };
    const operations = { ...reads, ...lists, ...writes };

    // Interferes with matching API calls, after letting `skip` of them through, for `times` calls:
    //   error    status code, or an Error, to fail with
    //   after    act once the call has taken effect: with `error`, the response is lost
    //   run      callback, awaited at that moment, to change state or hold the call
    //   respond  replaces the response data, for example to serve an outdated timeline
    //   where    only count calls whose arguments match
    // The first registered fault that matches applies. A retry is a further call, and so is
    // each page of a list. `respond` receives the whole list, before it is paged.
    function inject(operation, { error, after = false, run, respond, where = () => true, skip = 0, times = 1 } = {}) {
      if (!operations[operation]) throw new Error(`Unknown operation "${operation}". Use one of: ${Object.keys(operations).join(', ')}`);
      if (error === undefined && !run && !respond) throw new Error(`The fault for ${operation} does nothing: set error, run or respond`);
      faults.push({ operation, error, after, run, respond, where, skip, left: times, fired: false });
    }
    function takeFault(operation, args) {
      for (const fault of faults) {
        if (fault.operation !== operation || fault.left <= 0 || !fault.where(args)) continue;
        if (fault.skip > 0) { fault.skip--; continue; }
        fault.left--;
        fault.fired = true;
        return fault;
      }
    }
    async function trigger(operation, fault) {
      await fault.run?.();
      if (fault.error === undefined) return;
      throw fault.error instanceof Error ? fault.error : httpError(fault.error, `Simulated failure of ${operation}`);
    }
    async function call(operation, args, actor) {
      calls.push(structuredClone({ operation, args }));
      const fault = takeFault(operation, args);
      if (fault && !fault.after) await trigger(operation, fault);
      let data = structuredClone(operations[operation](args, actor));
      if (fault?.after) await trigger(operation, fault);
      if (fault?.respond) data = fault.respond(data);
      if (!lists[operation]) return { status: 200, headers: {}, data };
      const { page = 1, per_page: requested = 30 } = args;
      const size = Math.min(requested, 100);
      const last = Math.max(1, Math.ceil(data.length / size));
      const items = data.slice((page - 1) * size, page * size);
      const url = n => `<https://api.github.com/repos/${fullName}/${operation}?per_page=${size}&page=${n}>`;
      return {
        status: 200,
        headers: page < last ? { link: `${url(page + 1)}; rel="next", ${url(last)}; rel="last"` } : {},
        data: operation === 'checks.listForRef' ? { total_count: data.length, check_runs: items } : items,
      };
    }

    // The client a workflow run gets. As with GITHUB_TOKEN, its changes start no further runs
    // and it cannot write to another repository.
    function github() {
      const rest = {};
      for (const operation of Object.keys(operations)) {
        const [group, method] = operation.split('.');
        (rest[group] ??= {})[method] = async (args = {}) => {
          if (!args.owner || !args.repo) throw new Error(`${operation} was called without owner and repo`);
          const target = repositories.get(`${args.owner}/${args.repo}`.toLowerCase());
          if (!target) throw httpError(404, `Not Found: ${args.owner}/${args.repo}`);
          if (target.call !== call && writes[operation]) throw httpError(403, `Resource not accessible by integration: ${operation} on ${args.owner}/${args.repo} from ${fullName}`);
          return target.call(operation, args, BOT);
        };
      }
      async function paginate(method, args) {
        const all = [];
        for (let page = 1; ; page++) {
          const { data, headers } = await method({ ...args, page });
          all.push(...(Array.isArray(data) ? data : data.check_runs));
          if (!headers.link?.includes('rel="next"')) return all;
        }
      }
      return { rest, paginate };
    }

    const api = {
      fullName, as, setRole, inject, github, requiredCheckResults,
      // Copies, so a test can only change state through as() or the API.
      issue: number => {
        if (!issues.has(number)) throw new Error(`${fullName} has no issue #${number}`);
        return asIssue(issues.get(number));
      },
      pr: number => asPR(findPR(number)),
      timeline: number => structuredClone(find(number).timeline),
      comments: number => structuredClone(find(number).comments),
      checkRuns: () => structuredClone(checks),
      closingIssues: number => closingLinks(findPR(number)),
      labels: () => [...labelNames],
      // Deliveries waiting for the test to run them, oldest first, and every API call made.
      deliveries, calls,
      redeliver: delivery => { deliveries.push(structuredClone(delivery)); },
      // The `context` github-script would pass for a delivery.
      context: delivery => ({ repo: { owner, repo: name }, eventName: delivery.eventName, payload: structuredClone(delivery.payload) }),
      // Faults that did not fire as often as configured, so a test can prove it hit them.
      unusedFaults: () => faults.filter(f => (f.left === Infinity ? !f.fired : f.left > 0)).map(f => f.operation),
    };
    return { api, call };
  }

  return {
    now: () => clock,
    advance({ days = 0, hours = 0, seconds = 0 }) {
      const ms = ((days * 24 + hours) * 3600 + seconds) * 1000;
      if (!(ms > 0)) throw new Error('The clock only moves forward');
      clock += ms;
    },
    user: (login, type) => structuredClone(user(login, type)),
    repo(fullName, options) {
      if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) throw new Error(`Expected owner/name, got "${fullName}"`);
      const key = fullName.toLowerCase();
      if (repositories.has(key)) throw new Error(`${fullName} already exists`);
      const repository = createRepo(fullName, options);
      repositories.set(key, repository);
      return repository.api;
    },
  };
}

module.exports = { createSim, BOT };
