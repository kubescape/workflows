# Issue triage and contribution policy

This shared policy is implemented for active repositories in the Kubescape organization. Automation remains disabled
until maintainers set the `CONTRIBUTION_POLICY_START` repository variable to an
ISO UTC timestamp. PRs opened before that timestamp are exempt. The rules below
apply after activation, including to draft PRs.

## Picking up work

The default rules follow the organization's approved
[triage and assignment policy](https://github.com/kubescape/project-governance/blob/main/CONTRIBUTING.md#triage-and-assignment).

### Assignment pilot

Only `kubescape/kubevuln` and `kubescape/kubescape` can opt in with
`assignment-pilot: 'true'` on the pinned action. The default is off.
Count assignments and PRs separately in each repository. The pilot
implements [the proposed assignment rules](https://github.com/kubescape/project-governance/pull/51).

- After triage anyone can use `/assign-me` or `/assign @user` on a free issue.
  While `status: needs-triage` is present, only triagers and maintainers can
  assign themselves or someone else. A confirmed assignment clears the label
  unless someone has since reopened triage.
  GitHub UI and API assignments follow the same rules.
- Each contributor can hold five active issue assignments. The limit of two per
  beginner label still applies. Reopening an issue releases an assignment
  made since rollout if it would exceed either limit. Only maintainers can
  unassign someone else.
- Separately, the first five open PRs per author by PR number can pass the
  check. Count drafts and PRs with failing checks from `CONTRIBUTION_POLICY_START`
  onward. Maintainer and bot PRs remain exempt. A sixth PR fails the check
  without being closed for that reason. Closing, merging or reopening an earlier
  PR triggers revalidation even if the two PRs link different issues.

### Default assignment rules

1. New issues receive `status: needs-triage`, except issues opened by a maintainer
   with write, maintain or admin permission. For other issues, a maintainer
   removes the label when it is ready for work. Issues opened before
   `CONTRIBUTION_POLICY_START` never received the label, and the bot does not add
   it; on those, the assigning maintainer decides that the issue is ready. If a
   maintainer adds the label to an older issue, it waits for triage like a new one.
2. Read the issue and its prerequisites, then ask a maintainer to assign you.
   **Self-assignment is not allowed**, including `/assign-me`, `/assign @yourself`,
   assigning yourself in GitHub's UI and a maintainer assigning themselves. Wait
   for another maintainer to assign you before starting. Creating an issue does not
   grant assignment rights; a maintainer may assign its author after triage.
   `/unassign-me` remains available to release your own assignment.
3. A contributor can hold at most **three open issue assignments per repository**, including
   manually assigned issues. There is no open-PR limit. At most two of those
   assignments can carry any one of `good first issue` or `good second issue`.
4. Only maintainers with write, maintain or admin permission can use `/assign @user`
   and `/unassign @user`. The triage role does not grant this: GitHub's legacy
   permission field reports it as read, and the policy leaves assignment to
   maintainers. Assignment requires completed triage and available capacity, and
   an assignment attempt does not complete triage. Issues already assigned
   to someone else require coordination. When an assignment would exceed a limit,
   the reply to the maintainer names the assignee. The bot confirms the assignment
   on the issue itself: when GitHub does not assign the user (for example an
   unknown or ineligible username) it says so and adds no `📍 Assigned` label.
5. The issue-assigned event applies the same rules to assignments made through
   GitHub's UI or API. Self-assignment, an assignment by someone without write,
   maintain or admin permission, and an assignment that waits for triage or exceeds
   a limit are reversed with an explanation. A valid assignment gets no reply.
   If the bot cannot record `status: needs-triage` at that moment (adding it to a
   new issue or removing it from a maintainer's), it still reverses the assignment,
   including a maintainer's, because an unconfirmed triage state never counts as
   triage. The run then fails so the label can be repaired.
   A queued event does not undo a later valid assignment by another maintainer.
   GitHub administrators retain control of repository settings; this workflow
   enforces the process while enabled, rather than removing their platform
   permissions.
6. GitHub keeps a reversed assignment on the issue timeline: the `assigned` event
   stays, followed by the bot's `unassigned` event. Assignment events, accepted or
   reversed, never count as triage. Triage is only the removal of
   `status: needs-triage`, so a reversed assignment neither makes an issue triaged
   nor lets anyone assign it later.

The `📍 Assigned` label always mirrors the live assignee list: it is removed when
the last assignee is removed (by `/unassign-me`, `/unassign @user`, the GitHub UI,
expiry, release after a PR closes, or reversal of a rejected assignment) and added when someone
is assigned. Removing one of several assignees keeps the label. The daily run
repairs a wrong label in either direction, and a manual label edit is corrected
from the current assignees. `/unassign-me` and `/unassign` say so when the user was not
assigned instead of reporting a release, and are safe to repeat. Closed issues are
never labelled, and issues that nobody has touched since rollout are left unchanged
and not read by the daily run.

### Assignment inactivity

- **Day 0:** the contributor is assigned, or comments on the issue (qualifying
  activity restarts the cycle).
- **Day 7 without activity:** the bot sends one reminder.
- **Day 14 without activity:** the assignment is released, provided the reminder
  was sent at least seven days earlier.

If a scheduled run misses day 7, the reminder goes out on the next run and the
release waits a further seven days after it. No assignment is released without a
reminder, and a failed reminder blocks the release. Only the assignee's own
comments count: bot comments and other users' comments do not. An open linked PR,
including a draft, protects that author's assignment, and the open-PR list is read
again immediately before a release. Maintainers can apply `📌 Pinned` for longer work.
Assignments begun before rollout, assignments with unknown start times, and
maintainer assignments are not expired automatically. Timestamps come from GitHub
and are compared in UTC; a reminder with a missing or malformed timestamp never
allows a release.

## Opening and updating a PR

Link each issue with `Fixes #number`, `Closes #number`, `Resolves #number` or
`Refs #number` for partial work. Colon forms such as `Fixes: #number` and
same-repository issue URLs also work. Examples
inside HTML comments, code blocks or quotations do not count. Links to other
repositories or PR numbers do not satisfy this check.

The **Contribution policy** check verifies that every referenced issue is open,
triaged and assigned to the author. A missing link fails the check. A PR linked
with a closing link to an issue that is not assigned to its author is automatically
closed with an explanation. A non-assignee `Refs` link fails the check but does
not trigger assignment-based closure. Opening a PR does not automatically assign
its author to an issue.

A fixing PR for an issue still labelled `status: needs-triage` is automatically
closed with an explanation. `Refs` alone does not cause closure for missing
triage or assignment, but these failures remain visible in the check. An assigned
`Refs` PR must not duplicate another PR.

Only one open linked PR per issue is allowed. A PR can block a later PR only if
it is itself eligible: its linked issues exist, are open and triaged, and its
author is assigned. In the pilot it must also be within the open PR limit.
An invalid earlier PR (for example one that also links a nonexistent issue) never blocks a
valid later one. Among eligible PRs the one with the lowest number is kept and
later PRs are closed with a link to it, whatever order events arrive in. Both `Fixes` and `Refs` count, including
draft PRs. Opening, reopening, editing or closing a PR, and issue events such as
unassignment, validate every other open PR that shares a linked issue again, so
two eligible duplicates never both keep a passing check. Split independent work into
separate issues. Assignment and duplicate state are checked again before closing.

A pinned PR is protected from automatic closure but must still pass the check to
merge. Event checks run when GitHub dispatches the workflow; closure is not
synchronous with submitting a PR.

**Reopening a closed PR.** A reopened PR is validated like a new one: it must link
issues that are open, triaged and assigned to its author, with no earlier eligible PR
for the same issue, or it is closed again with the reason. Reopening never takes an
issue from another contributor.

**Automatic recovery after an inactivity closure.** When the bot closes a PR for
inactivity it releases the author's assignment and writes a hidden record on the PR
(the author, the fixing issues assigned at that moment, and the exact closure time).
Every inactivity closure, including a second or third one after recoveries, gets its
own explanation; reruns of the same closure never repeat it.
If the **author** reopens that PR, the assignment is restored automatically, the
`📍 Assigned` label is added back, and a new response window starts (any earlier
reminder is ignored). This happens only when all of these hold, checked on the live
state and again immediately before each assignment:

- the latest closure of the PR was made by the bot and matches a bot-written record
  for this author (a closure by a person, or by the bot for any other reason, never
  qualifies, and neither does text typed by a contributor);
- the author was assigned to every fixing issue being restored when the PR was closed;
- each issue is still open and triaged, and nobody is assigned to it;
- the author's current assignments plus all issues being restored stay within the repository's assignment
  and beginner-label limits (checked for the whole PR before anything is assigned);
- no other eligible PR exists for the issue, and the PR still passes every other policy check.

If any condition fails, nothing is assigned, a comment explains why and what to do
(normally: ask a maintainer to assign you), and the PR is closed again by the normal
assignment check. A closure gets one recovery attempt: reopening again after that, a
repeated event, or an assignment later removed by a maintainer never triggers another.
If an API call fails the PR is not closed and no outcome is recorded, so the next
event or scheduled run retries. If the closure record could not be written,
recovery is unavailable and the author needs a new assignment. Recovery runs
inside the normal policy check, so duplicate PR detection still applies afterwards.

Closing an unmerged PR releases its author's linked fixing-issue assignments,
unless another open linked PR by that author still uses the issue or the issue
was reassigned after closure. Pre-rollout assignments and assignments with unknown
start times are also preserved. Other contributors' assignments are preserved.

A PR the bot closes keeps `status: policy-release-pending` until its assignments are
released and the closure is explained. The next scheduled run, or the next event on
that PR, retries whatever is missing. A PR the bot tried to close but that stays open
keeps the label until any closing text stored for that attempt is removed; the next
scheduled run retries the removal.

- **One explanation per closure.** It is never edited. The workflow's concurrency group
  runs one policy run at a time, so no other run can post an explanation in between.
- **Posted only while the bot's closure stands.** The PR has not been reopened,
  merged or closed again since.
  - GitHub cannot make a comment conditional on the PR's state. A reopening in the
    moment between the bot's last check and its comment still receives the
    explanation.
- **Only once the timeline shows the closure.** GitHub can report a PR as closed
  before its timeline lists that closure, and only the timeline says who closed it.
  Until the latest closed event matches the PR's closing time, the label stays and
  later runs try again. The closure is never matched to an earlier one, and never
  taken as a person's.
- **Inactivity closures** get the exact explanation they were closed with.
  Just before closing, the bot stores it in a hidden line of that cycle's
  reminder, with the time of the attempt's run, the cycle and the commit being
  closed; if that write fails, the PR is not closed. The state is checked again
  after that write: if the author replied or pushed meanwhile, the PR stays open,
  keeps its assignments, and the hidden line is removed. The closure record stores
  the text too, so the explanation survives even if both comments written after the
  closure fail.
- **Stored text never explains another closure.** An attempt can store its text and
  not close: it is called off, its close request fails, or the run stops. Before any
  closure, for any reason, the bot removes every hidden line on the PR's reminders
  and reads them again to confirm. If that fails, the PR is not closed, the error is
  reported, and the label stays until a later run removes the line.
  - A retried explanation uses a hidden line only if it is the only one written in
    the hour before the closure. It must name its reminder's cycle and the closed
    commit, and come from a run that started in that hour. The author must not have
    commented, replied inline or reviewed between the start of that cycle and the
    closure.
  - Otherwise the explanation says that the reason could not be recovered. It never
    guesses inactivity, and so never promises assignment recovery for another
    closure.
- **Other closures** link the policy comment written for them: after the last
  reopening and within the hour before the closure. Without such a comment, the
  explanation says that the reason could not be recovered.

PRs by bots and maintainers are exempt from the contribution checks and automatic
closure. Exemption uses GitHub account type and current repository permission,
not an editable title prefix or branch name.

## Requested changes and inactivity

The bot tracks whose turn it is on a PR with an outstanding change request from
a human maintainer. Only the most recent valid request defines the window.

- **Day 0:** a maintainer requests changes. The contributor's response window starts.
- **Day 7 without a response:** the bot sends one reminder and adds `status: stale`. A
  later run restores the label if it failed to apply or was removed, and no PR is closed
  without it.
- **Day 14 without a response:** the PR is closed, provided the reminder was sent at
  least seven days earlier. A late reminder postpones closure; no PR is closed
  without a reminder, and a failed reminder blocks closure.

A response is a push (the head commit differs from the commit that was reviewed), or
the author's own comment, inline reply or review after the request. A response does
not claim that the findings are fixed: it means the PR is **waiting for maintainer
review**, and a PR in that state is never closed for contributor inactivity, however long
the review takes. A new change request starts a fresh window and reminder. Approval or
dismissal of the request, and `📌 Pinned`, clear or prevent the stale state. Bot comments,
other users' comments, labels, titles and other metadata updates never reset the window
or count as a response, and `updated_at` is not used. Reopening a PR starts a new window; only responses written after the reopening count.
The state is rechecked immediately before closing. If the reviewed commit or the request
time cannot be established, the PR is not closed. The closing explanation is posted only
after GitHub confirms the closure, so a failed or cancelled closure leaves no closing message.

These checks run daily, so labels may take until the next scheduled run to update.
Only reviewers with repository write, maintain or admin permission can trigger this
lifecycle. Bot reviews and outside contributors' reviews do not.

## Organization rollout

Automatic reviews remain part of the normal maintainer routine. Address review
findings with code changes and reproducible evidence, and retain unresolved
findings until their prerequisites are met. Do not disable reviewers or add
repository/path exclusions to avoid review.

1. Review and merge `kubescape/project-governance#51`, then `kubescape/workflows#123`.
   The default limit is three active issue assignments per repository.
   See the [assignment pilot](#assignment-pilot) for the new limits.
   Validate the new rules in `kubescape/kubevuln` first. Once maintainers accept
   the results, enable them in `kubescape/kubescape` using the same verified pin.
   Keep the existing rollout timestamp in kubevuln and set a separate UTC start
   in kubescape. Leave the opt-in unset in all other callers.
2. Inventory every organization repository, including the `private` flag and
   current write permissions. Generate caller workflows with
   `scripts/contribution-policy-rollout.py --inventory INVENTORY.jsonl --sha FULL_SHA --output LOCAL_DIRECTORY`.
   Review the manifest locally: it may name private repositories and must not be
   attached to a public PR. The generator never modifies GitHub.
3. Open a PR adding the generated `.github/workflows/contribution-policy.yaml`
   to each active repository. Preserve existing workflows, local instructions,
   issue templates and repository-specific documentation. Archived, disabled,
   and non-writable repositories are reported as skipped, not silently enabled.
   Repositories without issues still get stale-PR handling; issue requirements
   are skipped there so every PR is not blocked on an impossible issue link.
4. Each caller pins the shared action to a full reviewed commit SHA. Before
   merging the rollout callers or activating the pilot, verify that commit is
   present on `kubescape/workflows` `main` and contains the action with the
   `assignment-pilot` input. Squash or rebase merging can change commit SHAs:
   select a commit from `main` after merge and update every caller if necessary,
   including the disabled caller bundled with the shared action itself.
   The action executes from its downloaded directory and never checks out the PR.
   No personal access token or cross-repository write token is required.
5. Create `status: needs-triage`, `📍 Assigned`, `📌 Pinned`, `status: stale`,
   and `status: policy-release-pending`
   in each target repository. Use an agreed rollout timestamp after installation
   so the existing backlog is exempt. Initially set the variable only for the
   `kubescape/kubevuln` pilot. Creating labels alone does not enable enforcement.
   After the pilot is accepted, an organization owner can distribute
   `CONTRIBUTION_POLICY_START` as an organization variable to the selected
   repositories, or repository maintainers can configure it individually.
6. Allow the caller workflow to use `pull_request_target` in the organization
   Actions event policy. Public-repository default blocking is scheduled to be
   enforced December 2, 2026. Scope the allowance to this workflow file.
7. After a pilot run verifies the status and permissions, an organization owner
   can require **Contribution policy** from GitHub Actions using an organization
   ruleset targeting the default branches of the selected repositories. Do not
   require the status before those repositories have the caller workflow.
   Merge queues require additional `merge_group` support before using this status.
8. Re-run the inventory and rollout for new repositories. A shared action or
   `.github` repository does **not** automatically install event workflows in
   existing or future repositories. Workflow templates are onboarding aids,
   not organization-wide enforcement.

### Preflight check

Before enabling the policy in a repository, or changing its pin or inputs, run
the preflight check from an up-to-date `kubescape/workflows` checkout:

```sh
gh api --paginate repos/kubescape/kubevuln/labels > labels.json
python3 scripts/contribution-policy-preflight.py --target ../kubevuln \
  --repository kubescape/kubevuln --labels labels.json --start 2026-12-01T00:00:00Z
```

The script only reads local files and Git objects. It makes no network requests
and changes nothing. Without `--target` it checks only the shared action, its
configuration and the caller template. Use `--main-ref upstream/main` if `origin`
is a fork, and `--json` for machine-readable output.

- `FAIL` is blocking and makes the exit code 1. Examples are a pin that is not a
  full SHA on `main`, an input that the pinned action would ignore, a missing or
  misspelled label, and a trigger or permission that differs from the template.
- `WARN` needs a decision but does not block: an older pin, a missing beginner
  label, a different schedule, or a check skipped because its option was not given.
- Exit code 2 means that the command was used incorrectly.

Inputs, settings and labels are checked against the action at the caller's pin,
because that is the version that runs. The script cannot check the `pull_request_target`
allowance, the stored value of the repository variable, token permissions or rulesets.

To disable automation, remove `CONTRIBUTION_POLICY_START` and remove the required
status from the ruleset together, so PRs are not left waiting for a disabled check.
Keep the original rollout timestamp when re-enabling to preserve exemptions.

Values live in `.github/actions/contribution-policy/config.json` in `kubescape/workflows`; `inactivityReminderDays` (7), `inactivityExpiryDays` (14) and `reminderToActionDays` (7) are the only source of the timing rules above. Reminder state is kept in marker comments written by the bot, so it survives independent runs. Commands are serialized across
the repository using a concurrency queue, and current state is fetched before
assignment. GitHub queues at most 100 pending runs; a command dropped because the
queue is full needs to be posted again. Scheduled runs reconcile PR checks, but
do not replay dropped assignment commands. Independent PRs continue to be processed
after an API error, and the workflow reports the errors at the end. A check being
revalidated fails until validation finishes, so an API error cannot preserve an
obsolete success after the check has been reset. If GitHub refuses the check write
itself, the workflow fails and maintainers must inspect the failed run.

The caller needs `checks: write`. It updates one check per head commit instead of
appending commit statuses, which have a per-context limit. GitHub checks are also
commit-scoped: all open PRs sharing a head must pass before that commit receives
success. A valid or maintainer-authored PR can therefore be blocked by an invalid
sibling until it is fixed or closed and the policy rechecks. This conservative
behavior prevents a sibling PR from overwriting a failure. During the Kubevuln
pilot, verify the required check on two PRs sharing one head, including a fork PR,
before enabling the ruleset. No merge-queue support is implied.

The automation deliberately does not infer AI authorship, maintain contributor
blacklists or incident counters, or automatically approve/merge PRs. Those are
separate moderation and review decisions.

## Validation

Run `node --test .github/actions/contribution-policy/tests/policy.test.cjs` and
`python3 -m unittest discover -s tests -p 'test_contribution_policy_rollout.py' -v`. The node tests use an in-memory GitHub API;
real token permissions, event delivery and rulesets must be verified during
activation. Normal unprivileged PR CI runs these tests. The privileged automation
runs the pinned shared action only and does not run a PR's tests or build scripts.

GitHub references:

- [Actions event policies and pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)
- [Concurrency queues](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
- [Required status checks](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)

Tooling note: actionlint v1.7.12 does not recognize GitHub's documented
`concurrency.queue` property. When using that version, exclude only its
`unexpected key "queue" for "concurrency" section` diagnostic. Keep the queue;
removing it causes pending assignment commands to replace each other.

## Reproducible review evidence

Run `node --test --test-name-pattern='assignment pilot' .github/actions/contribution-policy/tests/policy.test.cjs`
for the opt-in pilot. The historical proofs below exercise the default rules.

Run from the workflows checkout with Node.js and Git available:

```sh
node scripts/contribution-policy-proof.cjs df625673d52f8eac4a4619069e83b8b19cd61c8b
node scripts/contribution-policy-proof.cjs b65263209ccb370f0cb508f776cde7850ebfb6ee
node --test .github/actions/contribution-policy/tests/policy.test.cjs
python3 -m unittest discover -s tests -p 'test_contribution_policy_rollout.py' -v
```

The first two commands feed identical events through an in-memory GitHub API
fixture. The base revision has no policy action, so the baseline is explicitly
no policy execution. The second revision is the action currently pinned by the
caller PRs. No network requests or real issue/PR mutations occur.

| Same fixture input | Base: no policy | Pinned implementation |
| --- | --- | --- |
| Assigned, triaged PR | Open; no check | Open; success |
| Non-assignee PR | Open; no check | Closed; failure |
| `Fixes: #1` from non-assignee | Open; no check | Closed; failure |
| Invalid PR sharing a head with an exempt maintainer PR | Both open; no check | Both open; aggregate failure |

Repeating the same event updates one check run rather than creating additional
runs. The current shared suite passes 207 tests; the rollout generator passes four tests.
The proof script asserts the results and is also run in policy CI against HEAD.

This is offline behavior evidence, not a Kubevuln pilot. GitHub token permissions,
fork behavior, event delivery and required-check rules must still be validated
on Kubevuln after the proposal and workflow reviews. The same-head aggregate can
block a valid sibling PR; maintainer acceptance of that tradeoff remains required.

### Verified assignment and closure fixes

The `--fixes` proof runs the same commands, scheduled runs and mocked API responses
against the reviewed `main` revision and the selected revision:

```sh
node scripts/contribution-policy-proof.cjs b61b604ed57fe18a30a67f02a92e5a40f68ef920 --fixes
node scripts/contribution-policy-proof.cjs HEAD --fixes
```

| Scenario | Reviewed `main` | Fixed implementation |
| --- | --- | --- |
| Contributor uses `/assign-me` after triage | Self-assignment denied | Self-assignment denied (unchanged) |
| Triager uses `/assign @bob` after triage | Maintainer permission required | Maintainer permission required (unchanged) |
| Maintainer uses `/assign @bob` before triage | Asked to wait for triage | Asked to wait for triage (unchanged) |
| Maintainer uses `/assign @ghost`; GitHub drops the assignee | Reports assigned and adds `📍 Assigned` | Reports GitHub did not assign ghost; no label |
| Closure response still shows the PR open | Writes a closure record; no failure | No record; assignment kept; failure reported |
| Author reopens; the PR is closed for inactivity again | Second closure reuses the first explanation | Second closure gets its own explanation |

The first three rows are the approved assignment rules; they pass on both
revisions, so the fixes change no assignment policy. `main` reports
`policy checks: 3/3 passed` and `fix scenarios: 0/3 passed` (exit 1); the fixed
implementation reports `3/3` for both (exit 0). CI runs the proof against HEAD
and checks that the baseline fails only the fix scenarios.

These are offline fixtures, not live GitHub assignments or closures.

### Approved assignment rules

The `--assignment` proof runs the same commands and GitHub UI assignments against
`main` before this change (`285310c`) and the selected revision:

```sh
node scripts/contribution-policy-proof.cjs 285310cc3226d8235e36dcd9a8e943bf58fc4e96 --assignment
node scripts/contribution-policy-proof.cjs HEAD --assignment
```

Twenty scenarios check the approved rules, and each must hold on every revision:

- self-assignment by `/assign-me`, `/assign @yourself` or GitHub's UI, by a
  contributor, the issue's author or a maintainer, is refused;
- `/assign @user` and `/unassign @user` by a contributor or a triager are refused;
- assignment before triage, by a triager or a maintainer, by command or in the UI,
  is refused or reversed, and `status: needs-triage` stays;
- on an older issue, an assignment in the UI by someone without maintainer
  permission is reversed, and a later `/assign-me` or `/assign @bob` is still
  refused; when the issue carries `status: needs-triage`, a maintainer's later
  assignment still waits for triage;
- a maintainer can assign another contributor, including the issue's author,
  after triage, by command or in the UI, and a contributor can release their own
  assignment.

Three scenarios check the fixes in this change:

- When a maintainer assigns someone who already holds three assignments, the
  reply names the assignee ("this would give alice more than 3 active issue
  assignments"). `main` told the maintainer "You already have 3 active issue
  assignments".
- A triager assigns someone in GitHub's UI on a maintainer's issue whose
  `status: needs-triage` cannot be removed, or a maintainer does so on a new
  issue whose label cannot be added. The assignment is reversed with a reason and
  the run reports the failure. `main` left the assignment in place, without a
  reply, until the failed run was repeated.

`main` reports `approved rules: 20/20 passed` and `assignment fixes: 0/3 passed`
(exit 1). This change reports `20/20` and `3/3` (exit 0). CI runs the proof
against HEAD and checks both baseline results. These are offline fixtures, not
live GitHub assignments.

### Closure explanations

The `--closure` proof feeds the same inactive PR, scheduled runs and API failures to
each revision. Alice's PR is reminded on day 8 and closed for inactivity on day 15.

```sh
node scripts/contribution-policy-proof.cjs 1d4c93ad482cc9b6498286c74b2fae3574430fbc --closure
node scripts/contribution-policy-proof.cjs HEAD --closure
```

| Scenario | `main` (1d4c93a) | Fixed implementation |
| --- | --- | --- |
| Day 15: the close request fails | Closing message on the open PR | No closing message; assignment kept |
| Day 15: the author replies while the closure is prepared | Closing message on the open PR | No closing message |
| Day 15: the explanation fails; day 16: the timeline lists no closed event; day 17: it does | Explained once (posted before closing) | Label kept on day 16; explained once on day 17 |
| Days 15-16: the explanation and the record both fail after the close; day 17: comments work | Explained once (posted before closing) | Label kept; explained once on day 17 with the exact text |
| Day 15: the author replies during the bot's last write before closing | Closing message on the open PR | Stays open; no close request; assignment kept; no stored text |
| Day 15: the author pushes during the bot's last write before closing | Closing message on the open PR | Stays open; no close request; assignment kept; no stored text |
| Day 15: the author replies during the bot's last write before closing and removing its text fails; 40 minutes later the PR is closed for another reason, its explanation fails and its check comment is deleted | Two closing messages, one giving the inactivity reason | Explained once: the reason could not be recovered; no inactivity reason or recovery promise |
| Day 15: the close request fails after the text is stored; 40 minutes later the same closure for another reason, with the same failures | Two closing messages, one giving the inactivity reason | Explained once: the reason could not be recovered; no inactivity reason or recovery promise |

`main` reports `closure scenarios: 2/8 passed` (exit 1): it explains before closing,
so it fails every row except the third and fourth. The fixed implementation reports `8/8`
(exit 0). Rows three and four are failures that posting after the closure must survive;
the first version of this change (ac13e41) failed them. In rows five and six the bot's
last write before closing is the hidden closing text on the reminder, and the state is
checked again after it; 02b48f9 did not check again and closed the PR. In the last two
rows an attempt that did not close leaves its hidden text behind; aeb411e used that text
to explain the later closure as inactivity. CI runs the proof against HEAD and checks
that the baseline fails only the rows where it explains before closing.

### API usage during scheduled checks

PR checks share one paginated open-PR snapshot per run. Successful closures remove
the PR from that snapshot before duplicate checks and assignment cleanup. A single
refresh before expiry includes PRs opened during checking. Assignment expiry
refreshes the open-PR list again immediately before removing an inactive assignee.
Current PR, issue, assignment and pin state are still checked before a destructive
update.
