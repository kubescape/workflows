# Contribution policy sandbox trial

Use this runbook to try the contribution policy in a disposable repository before
enabling it in a production one. The rules themselves are described in
[Issue triage and contribution policy](contribution-policy.md); this page only
covers how to test them.

Steps marked **(admin)** need an owner of the sandbox organization or an
administrator of the sandbox repository.

The expected results were checked offline against `policy.cjs` at commit
`67783bb0d4d170dfd3e4e49703d76dda44e39ca1`, with a mocked GitHub API. They are
predictions for your trial, not results from a live sandbox. If you test another
commit, read its changes first.

## 1. Purpose and scope

The policy assigns and unassigns people, edits labels, comments, and closes PRs.
A wrong pin, label or permission would do that to real contributors' work, and
GitHub keeps the notifications and timeline entries even after a fix. Do the first
test where nobody is affected.

**The trial verifies** what the offline tests cannot: that GitHub delivers the
events, that the workflow token has the right permissions, and that the default
rules behave as documented on real issues and PRs.

**The trial does not prove:**

- **The assignment pilot.** `policy.cjs` enables it only in `kubescape/kubevuln`
  and `kubescape/kubescape`. Elsewhere `assignment-pilot: 'true'` has no effect and
  the default rules apply, without an error. See [Pilot rules](#pilot-rules).
- **Inactivity handling**, unless the sandbox runs for more than 14 days. Reminders
  need 7 days without activity, and releases and closures need 14.
- **Production settings**, such as the organization's event policy and rulesets.
- **Behavior under load.** GitHub queues at most 100 pending runs.

| Kind of behavior | Where it stands |
| --- | --- |
| Implemented, testable here | The default rules: triage label, maintainer-only assignment, three-issue limit, PR checks and closures |
| Implemented, not testable here | The assignment pilot |
| Current behavior that may surprise you | [Known gaps](#known-gaps) |
| Set by an administrator, not by this code | Event policy, collaborators, required checks |
| Needs a maintainer decision | [Questions for maintainers](#questions-for-maintainers) |

## 2. Prerequisites

### Accounts

Use a separate organization that you own, not `kubescape`. An organization is needed
because repositories of personal accounts have no Triage role. Each role must be a
different person using their own account: GitHub allows one free account per person.
Ask for their consent first, because they will receive notifications.

| Role | Access to the sandbox | Used for |
| --- | --- | --- |
| `maintainer` | Admin | Setup, triage, assignment |
| `contributor-a` | None | Opening issues and PRs, commands |
| `contributor-b` | None | Being assigned by others, multiple assignees |
| `triager` (optional) | Triage | Showing that triage does not grant assignment |

Contributors must not be collaborators or members of the organization. PRs by anyone
with write, maintain or admin permission are exempt, so they would not test the PR rules.

### Tools

- `git` and the [GitHub CLI](https://cli.github.com/), signed in as `maintainer`
  with the `repo` and `workflow` scopes (`gh auth status` shows them).
- A clone of `kubescape/workflows`.

### Configuration

| Item | Value |
| --- | --- |
| Action pin | A full 40-character commit SHA on `kubescape/workflows` `main`, the one you intend to use in production |
| Repository variable | `CONTRIBUTION_POLICY_START`, a UTC time such as `2027-01-01T00:00:00Z` |
| Secrets | None. The action uses the workflow's own `GITHUB_TOKEN` |
| Job permissions | `contents: read`, `issues: write`, `pull-requests: write`, `checks: write`, already in the template |
| Events | `issues`, `issue_comment`, `pull_request_target`, `schedule`, `workflow_dispatch` |
| Labels | `status: needs-triage`, `📍 Assigned`, `📌 Pinned`, `status: stale`, `status: policy-release-pending`, `good first issue`, `good second issue` |

Never commit a token, paste one into an issue or a log, or add one to the sandbox.
If a step seems to need a token, stop: something is misconfigured.

### The `pull_request_target` restriction

The policy uses `pull_request_target` so that it can comment on and close PRs from
forks. GitHub
[blocks this event in public repositories by default](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target).
While it is blocked, issue events work but every PR event ends in a startup failure
with no job and no log. An administrator has to allow it; see
[step 5](#step-5-allow-the-events-admin).

The event gives the job a write token, so it must never run a contributor's code.
This workflow has no checkout step. Do not add one.

## 3. Sandbox setup

Use one terminal for the whole trial. The commands use `${SANDBOX:?}`, which
stops with an error if the variable is missing. Without that, `gh` could fall back to
the repository of the current folder.

### Step 1: Set the variables

Replace the four example values. `EVIDENCE` is a local folder outside any Git repository.

```sh
OWNER=example-policy-sandbox
WORKFLOWS="$HOME/src/workflows"
SHA=67783bb0d4d170dfd3e4e49703d76dda44e39ca1
EVIDENCE="$HOME/contribution-policy-trial"

SANDBOX="$OWNER/contribution-policy-sandbox"
mkdir -p "$EVIDENCE"
case "$(printf '%s' "$OWNER" | tr '[:upper:]' '[:lower:]')" in
  kubescape) unset SANDBOX; echo 'STOP: this is the production organization' ;;
  *) echo "Sandbox: $SANDBOX" ;;
esac
```

Continue only if it prints `Sandbox:` and the repository you expect.

### Step 2: Verify the pin

```sh
gh api "repos/kubescape/workflows/compare/${SHA:?}...main" --jq .status
gh api "repos/kubescape/workflows/contents/.github/actions/contribution-policy?ref=${SHA:?}" --jq '.[].name'
```

The first command must print `identical` or `ahead`. Anything else means that the
commit is not on `main`. The second must list `action.yaml`, `config.json` and
`policy.cjs`.

### Step 3: Create the repository and labels (admin)

```sh
gh repo create "${SANDBOX:?}" --public --add-readme \
  --description 'Disposable contribution policy trial. Not a Kubescape project.'

gh label list --repo "${SANDBOX:?}" --limit 200 --json name --jq '.[].name' | sort > "$EVIDENCE/labels-before.txt"
gh variable list --repo "${SANDBOX:?}" --json name,value > "$EVIDENCE/variables-before.json"
```

The repository is public because the event restriction applies only to public
repositories. The two files record the original state for cleanup.

Create the labels. Names must match exactly, including the emoji; colors and
descriptions are free.

```sh
gh label create 'status: needs-triage' --repo "${SANDBOX:?}" --color D876E3
gh label create '📍 Assigned' --repo "${SANDBOX:?}" --color 0E8A16
gh label create '📌 Pinned' --repo "${SANDBOX:?}" --color 5319E7
gh label create 'status: stale' --repo "${SANDBOX:?}" --color EEEEEE
gh label create 'status: policy-release-pending' --repo "${SANDBOX:?}" --color FBCA04
gh label create 'good second issue' --repo "${SANDBOX:?}" --color 8B75FF
gh label list --repo "${SANDBOX:?}" --limit 200
```

GitHub normally creates `good first issue` itself. Create it too if the list lacks it.
If you use a `triager`, invite them with the Triage role under **Settings →
Collaborators and teams**.

### Step 4: Add the pinned workflow

`scripts/contribution-policy-rollout.py` accepts only `kubescape/*` repositories, so
generate the sandbox workflow from the template instead:

```sh
git -C "${WORKFLOWS:?}" fetch https://github.com/kubescape/workflows main
git -C "${WORKFLOWS:?}" show "${SHA:?}:templates/contribution-policy.yaml" > "$EVIDENCE/template.yaml"
sed -e "s/POLICY_COMMIT_SHA/${SHA:?}/" \
  -e "s/github.repository_owner == 'kubescape'/github.repository_owner == '${OWNER:?}'/" \
  "$EVIDENCE/template.yaml" > "$EVIDENCE/contribution-policy.yaml"
diff "$EVIDENCE/template.yaml" "$EVIDENCE/contribution-policy.yaml"
```

Exactly two lines must differ: the owner check and the pin. With the values above:

```text
26c26
<       github.repository_owner == 'kubescape' &&
---
>       github.repository_owner == 'example-policy-sandbox' &&
39c39
<       - uses: kubescape/workflows/.github/actions/contribution-policy@POLICY_COMMIT_SHA
---
>       - uses: kubescape/workflows/.github/actions/contribution-policy@67783bb0d4d170dfd3e4e49703d76dda44e39ca1
```

The owner check is changed only for the sandbox. Never copy this file to production.

```sh
gh repo clone "${SANDBOX:?}" "$EVIDENCE/sandbox"
mkdir -p "$EVIDENCE/sandbox/.github/workflows"
cp "$EVIDENCE/contribution-policy.yaml" "$EVIDENCE/sandbox/.github/workflows/"
git -C "$EVIDENCE/sandbox" add .github/workflows/contribution-policy.yaml
git -C "$EVIDENCE/sandbox" commit -m 'ci: add contribution policy trial'
git -C "$EVIDENCE/sandbox" push
```

The policy is still off, because `CONTRIBUTION_POLICY_START` is not set.

### Step 5: Allow the events (admin)

In the sandbox repository, open **Settings → Actions → Policies** and create a policy
that targets only `.github/workflows/contribution-policy.yaml`. Under **Restrict
events**, allow all five events from the [configuration table](#configuration). The
list is an allowlist, so allowing only `pull_request_target` would block the others.

Policies from an organization or enterprise also apply. If one blocks the event, its
owner has to change it. See GitHub's
[guide to workflow execution policies](https://docs.github.com/en/actions/how-tos/administer/control-workflow-execution).

### Step 6: Confirm that the policy is off

```sh
gh workflow run contribution-policy.yaml --repo "${SANDBOX:?}"
sleep 15
gh run list --repo "${SANDBOX:?}" --workflow contribution-policy.yaml --limit 5
```

The `workflow_dispatch` run must be **skipped**. If it ran, an organization variable
probably sets `CONTRIBUTION_POLICY_START`. Stop and find out.

### Step 7: Activate and verify (admin)

```sh
gh variable set CONTRIBUTION_POLICY_START --repo "${SANDBOX:?}" --body "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
gh variable list --repo "${SANDBOX:?}"
gh workflow run contribution-policy.yaml --repo "${SANDBOX:?}"
sleep 60
gh run list --repo "${SANDBOX:?}" --workflow contribution-policy.yaml --limit 5
```

Set the variable once and do not move it during the trial: PRs opened before it are
exempt. A time in the future gives green runs that do nothing.

Open the newest run's log with its ID from the list, here `123456789`:

```sh
gh run view 123456789 --repo "${SANDBOX:?}" --log
```

Check that:

- `GITHUB_TOKEN Permissions` shows write access for checks, issues and pull requests;
- `Download action repository` shows your pinned SHA;
- `POLICY_START` is the time you set;
- the log ends with `Contribution policy processing completed.`

Then, as `maintainer`, open a PR that changes only the README. The
`pull_request_target` run must succeed, and the **Contribution policy** check must pass
because maintainers are exempt. A startup failure means step 5 is not complete. Close the
PR, and start the scenarios only when all of this holds.

### Pilot rules

There is no supported way to run the assignment pilot in a sandbox. Leave
`assignment-pilot` out of the sandbox workflow so that nobody mistakes default-rule
results for pilot results. To check the pilot rules offline, run this in the
`kubescape/workflows` clone at the pinned commit:

```sh
node --test --test-name-pattern='assignment pilot' .github/actions/contribution-policy/tests/policy.test.cjs
```

It must report `fail 0`. Changing the repository list in a fork would test a commit
that nobody reviewed, so agree on that with maintainers first.

## 4. Test scenarios

- Run the scenarios in order, one at a time, and wait for each run to finish.
- Use a new issue for each scenario unless the table says otherwise.
- GitHub only lets you assign someone without repository access after they have
  commented on the issue. Have the assignee comment first.
- A "triaged issue" is one from which `maintainer` removed `status: needs-triage`.
- Before each limit scenario, check what the contributor already holds and release the rest.
- Do not mention people outside the trial or link Kubescape issues or PRs: both
  leave traces there.

"State" evidence means the issue or PR's labels, assignees and bot comments, collected
with the commands in [section 6](#6-evidence-collection). Record the run URL every time.

| ID | Scenario | Actor | Action | Expected result | Evidence |
| --- | --- | --- | --- | --- | --- |
| T1 | Issue without triage | `contributor-a` | Open an issue | The bot adds `status: needs-triage`. No comment | State |
| T2 | Assignment before triage | `maintainer` | Comment `/assign @contributor-a` on the T1 issue | Refused: "please wait for a maintainer to triage this issue". Label stays | State |
| T3 | Triage | `maintainer` | Remove `status: needs-triage` from the T1 issue | The label stays off. Nobody is assigned | Timeline |
| A1 | Self-assignment | `contributor-a` | Comment `/assign-me` on a triaged issue | Refused: "Self-assignment is not allowed" | State |
| A2 | Contributor assigns someone else | `contributor-a` | Comment `/assign @contributor-b` on a triaged issue | Refused: "Only maintainers can assign or unassign other contributors." | State |
| A3 | Triager assigns (optional) | `triager` | Assign `contributor-b` in the sidebar of a triaged issue | Reversed: "only maintainers can assign contributors" | State, timeline |
| A4 | Maintainer assigns | `maintainer` | Comment `/assign @contributor-a` on a triaged issue | Assigned, `📍 Assigned` added, confirmation posted | State |
| A5 | Assignment without consent | `maintainer` | As A4, for `contributor-b`, who commented but never asked for the issue | Assigned. **Known gap G1:** consent is not checked | State |
| M1 | Second assignee by command | `maintainer` | Comment `/assign @contributor-b` on the A4 issue | Refused: "this issue already has an assignee" | State |
| M2 | Multiple assignees in the UI | `maintainer` | Select both contributors in the sidebar of a triaged issue | Both stay assigned. **Known gap G2** | State, timeline |
| L1 | Assignment limit | `maintainer` | With `contributor-a` holding three open issues, comment `/assign @contributor-a` on a fourth | Refused: "this would give contributor-a more than 3 active issue assignments" | State, list of held issues |
| L2 | Beginner limit | `maintainer` | With `contributor-a` holding two `good first issue` issues and no others, assign a third one | Refused: limit of 2 for that label | State, list of held issues |
| R1 | Issue closed | `maintainer` | Close one of three issues held by `contributor-a`, then assign another | The closed issue keeps its assignee but no longer counts. The new assignment succeeds | State of both |
| R2 | Issue reopened | `maintainer` | Reopen the R1 issue, so that `contributor-a` holds four | All four assignments stay. **Known gap G3** | State, list of held issues |
| P1 | PR without an issue | `contributor-a` | Open a PR without an issue link | Check fails: "Link the issue with". The PR stays open | State, check |
| P2 | PR linked to an assigned issue | `contributor-a` | Open a PR with `Fixes #N` for a triaged issue assigned to them | Check passes. The PR stays open | State, check |
| P3 | Duplicate PR | `contributor-a` | Open a second PR with the same `Fixes #N`, from another branch | The second PR is closed with a link to the first | State of both |
| P4 | Release after closure | `contributor-a` | Close the P2 PR without merging | Assignment and `📍 Assigned` removed, with a comment on the issue | State of both |
| P5 | `Fixes` without assignment | `contributor-a` | Open a PR with `Fixes #N` for a triaged, unassigned issue | Check fails and the PR is closed with the reason | State, check |
| P6 | `Refs` without assignment | `contributor-a` | As P5, with `Refs #N` | Check fails. The PR stays open | State, check |
| E1 | Repeated run | `maintainer` | Re-run the finished A4 run once | The assignment is unchanged. No second confirmation | Comment count before and after |
| E2 | Repeated PR check | `maintainer` | With a passing PR open, start `workflow_dispatch` twice, one after the other | Still one **Contribution policy** check on the commit. No new comments | Check list |
| F1 | Failure and recovery | `maintainer` | Follow [the failure drill](#failure-drill) | The run fails without changing anything, and recovers | Both run URLs, state |

Replace role names in commands with the real account names. Messages are shortened;
where the bot mentions someone, the comment starts with their name.

### Known gaps

The pinned commit behaves as follows. These are not sandbox failures, but decide whether
they are acceptable before production. `main` has no tests marked as TODO for them.

- **G1: no consent check.** A maintainer can assign someone who never asked. Under the
  pilot rules anyone can do so on a triaged, free issue.
- **G2: multiple assignees.** The default rules keep every assignee that a maintainer
  selects in the UI, but the command refuses a second one. The pilot rules reverse an
  assignment that finds another assignee already there.
- **G3: reopened issues.** Under the default rules, reopening can put someone over the
  limit. Only the pilot rules release the extra assignment.
- **G4: late timeline.** If GitHub's timeline does not yet show a UI assignment when
  the run reads it, the assignment is kept unchecked. The run is green and the daily run
  does not repair it. Always check the final state, not only the run result.
- **G5: lost explanation.** If an assignment is released but the comment about it fails,
  a re-run does not post that comment.
- **G6: missed new issues.** If the run for a new issue never succeeds, the daily run
  does not add `status: needs-triage`. It is added when someone uses an assignment
  command, or you can add it by hand.

## 5. Failure and recovery

### Find the problem

```sh
gh run list --repo "${SANDBOX:?}" --workflow contribution-policy.yaml --limit 50 \
  --json databaseId,event,conclusion,createdAt,url \
  --jq '.[] | select(.conclusion != "success" and .conclusion != "skipped")'
gh run view 123456789 --repo "${SANDBOX:?}" --log-failed
```

GitHub masks the workflow token in logs. Still read a log before sharing it, share only
the relevant lines, and do not turn on debug logging for logs you plan to share.

| What you see | Meaning | What to do |
| --- | --- | --- |
| Green run, **Contribution policy** check failed | The policy worked and rejected the PR | Read the check summary or the bot's comment |
| Green run, bot refused a command | The policy worked | Nothing to repair |
| Startup failure, no job, on `pull_request_target` | The event is blocked | [Step 5](#step-5-allow-the-events-admin) |
| Skipped run | The start variable is empty, the owner check does not match, or a bot wrote the comment | [Step 4](#step-4-add-the-pinned-workflow) and [step 7](#step-7-activate-and-verify-admin) |
| Green run that changed nothing | Start time in the future, or G4 | Check `POLICY_START` in the log, then the issue timeline |
| `Resource not accessible by integration` | The token lacks a permission | Compare the job's `permissions` with the template |
| `POLICY_START must be a valid ISO UTC timestamp` | Wrong variable format | Correct the variable |
| Check titled `Policy revalidation incomplete` | A run stopped before finishing the check | Read that run's log |

### Before you re-run anything

A failed run may have done part of its work. Do not re-run it until you have:

1. read the whole error, because one run can report several;
2. recorded the current labels, assignees, comments and timeline
   ([section 6](#6-evidence-collection));
3. compared them with the expected result to see which steps already happened;
4. checked that nobody has changed the issue or PR since.

If someone has changed it, **do not re-run**. For example, if `/assign` succeeded but its
reply failed, and a maintainer then removed the assignee, a re-run assigns that person again.

A PR labeled `status: policy-release-pending` has an unfinished closure. Leave the label
on; the next scheduled or `workflow_dispatch` run retries the missing steps.

### Recover

1. Fix the cause first.
2. Choose how to retry:
   - **Workflow file was wrong:** do not re-run. GitHub re-runs use the original commit,
     and so the old file. Trigger a new event.
   - **Command failed and changed nothing:** post the command again.
   - **PR check or cleanup failed:** start one `workflow_dispatch` run. It checks all
     open PRs and also does everything the daily run does.
   - **Temporary GitHub error, nothing changed since:** re-run once with
     `gh run rerun 123456789 --repo "${SANDBOX:?}"`.
3. Compare the state again. There must be one reply per command, one **Contribution
   policy** check per commit, and no unexpected assignment, label or closure.
4. If it fails again the same way, stop and [report it](#8-rollback-and-escalation).

### Failure drill

This scenario (F1) uses an invalid start time because the policy rejects it before it
reads or changes anything.

1. Prepare a triaged issue on which `contributor-a` has commented. Record its state.
2. Note the current start time, then break it:

   ```sh
   START=$(gh variable list --repo "${SANDBOX:?}" --json name,value --jq '.[] | select(.name == "CONTRIBUTION_POLICY_START").value')
   echo "$START"
   gh variable set CONTRIBUTION_POLICY_START --repo "${SANDBOX:?}" --body not-a-timestamp
   ```

3. Comment `/assign @contributor-a`. The run must fail with
   `POLICY_START must be a valid ISO UTC timestamp`. The issue must be unchanged.
4. Restore the original value:

   ```sh
   gh variable set CONTRIBUTION_POLICY_START --repo "${SANDBOX:?}" --body "${START:?}"
   ```

5. Post the command again. `contributor-a` must be assigned, with one confirmation.

Do not re-run the failed run as well: both attempts would act on the same issue.

## 6. Evidence collection

Keep one record per scenario:

```text
Scenario:            A4
Repository:          example-policy-sandbox/contribution-policy-sandbox
Action commit SHA:   67783bb0d4d170dfd3e4e49703d76dda44e39ca1
Issue or PR:         #4
Workflow run URL:
Actor (role):        maintainer
Initial state:       open, no labels, no assignees
Action performed:    /assign @contributor-a
Expected result:     assigned, label added, one confirmation
Actual result:
Final state:
Match (yes/no):
Relevant log lines:
```

These commands only read. They show the labels and assignees, then the bot's comments,
then who did what and when. Set `N` to the issue or PR number:

```sh
N=4
gh api "repos/${SANDBOX:?}/issues/${N:?}" \
  --jq '{number, state, labels: [.labels[].name], assignees: [.assignees[].login]}'
gh api --paginate "repos/${SANDBOX:?}/issues/${N:?}/comments" \
  --jq '.[] | select(.user.login == "github-actions[bot]") | {created_at, body}'
gh api --paginate "repos/${SANDBOX:?}/issues/${N:?}/timeline" \
  --jq '.[] | select(.event | IN("assigned", "unassigned", "labeled", "unlabeled", "closed", "reopened")) | {created_at, event, actor: .actor.login, assignee: .assignee.login, label: .label.name}'
```

For a PR, also record the check:

```sh
HEAD_SHA=$(gh api "repos/${SANDBOX:?}/pulls/${N:?}" --jq .head.sha)
gh api "repos/${SANDBOX:?}/commits/${HEAD_SHA:?}/check-runs" \
  --jq '.check_runs[] | select(.name == "Contribution policy") | {id, conclusion, title: .output.title, summary: .output.summary}'
```

Use role names instead of account names in anything you share. Do not record email
addresses, tokens, `gh auth` output or screenshots of account settings.

## 7. Cleanup

Save your evidence first. Deleting the repository removes the runs and logs.

1. **Close test PRs** while the policy is still on, then wait for the runs to finish:

   ```sh
   gh pr list --repo "${SANDBOX:?}" --state open --limit 200 --json number --jq '.[].number' |
     while read -r n; do gh pr close "$n" --repo "${SANDBOX:?}" </dev/null; done
   gh run list --repo "${SANDBOX:?}" --limit 20
   ```

2. **Disable the policy (admin)**, as described in [Disable the trial](#disable-the-trial).
3. **Remove assignments and close issues:**

   ```sh
   gh issue list --repo "${SANDBOX:?}" --state all --limit 500 --json number,assignees \
     --jq '.[] | .number as $n | .assignees[] | "\($n) \(.login)"' |
     while read -r n login; do gh issue edit "$n" --repo "${SANDBOX:?}" --remove-assignee "$login" </dev/null; done
   gh issue list --repo "${SANDBOX:?}" --state open --limit 500 --json number --jq '.[].number' |
     while read -r n; do gh issue close "$n" --repo "${SANDBOX:?}" --reason 'not planned' </dev/null; done
   ```

4. **Revoke access (admin).** Remove the `triager` and any pending invitation under
   **Settings → Collaborators and teams**. Delete the Actions policy from step 5.
5. **Delete the repository (admin).** This is the cleanest end. Use **Settings → Danger
   Zone → Delete this repository**, and check the name before confirming. Delete the
   organization too if you created it only for this trial. Contributors can delete their forks.

**If you keep the repository,** remove the temporary files and labels instead:

```sh
git -C "$EVIDENCE/sandbox" pull
git -C "$EVIDENCE/sandbox" rm .github/workflows/contribution-policy.yaml
git -C "$EVIDENCE/sandbox" commit -m 'ci: remove contribution policy trial'
git -C "$EVIDENCE/sandbox" push

for label in 'status: needs-triage' '📍 Assigned' '📌 Pinned' 'status: stale' \
  'status: policy-release-pending' 'good second issue'; do
  gh label delete "$label" --repo "${SANDBOX:?}" --yes
done
```

Confirm the original state. Both `diff` commands must print nothing, and both lists must be empty:

```sh
gh label list --repo "${SANDBOX:?}" --limit 200 --json name --jq '.[].name' | sort | diff "$EVIDENCE/labels-before.txt" -
gh variable list --repo "${SANDBOX:?}" --json name,value | diff "$EVIDENCE/variables-before.json" -
gh pr list --repo "${SANDBOX:?}" --state open
gh issue list --repo "${SANDBOX:?}" --state open
```

Closed issues, PRs, comments and timelines remain. Only deleting the repository removes them.

## 8. Rollback and escalation

### Disable the trial

```sh
gh variable delete CONTRIBUTION_POLICY_START --repo "${SANDBOX:?}"
gh workflow disable contribution-policy.yaml --repo "${SANDBOX:?}"
gh run list --repo "${SANDBOX:?}" --workflow contribution-policy.yaml --all --limit 20
```

Let a run that is already in progress finish, because cancelling it can leave partial
changes. Then check what it changed. Disabling does not undo earlier assignments, labels
or closures. If you made the check required in a ruleset, remove that requirement at the
same time, or PRs will wait for a check that never runs.

### Restore an earlier pin or configuration

Each workflow change is a commit in the sandbox, so revert it. This example reverts the
latest commit; check first that it is the one you mean:

```sh
git -C "$EVIDENCE/sandbox" pull
git -C "$EVIDENCE/sandbox" log --oneline -5 -- .github/workflows/contribution-policy.yaml
git -C "$EVIDENCE/sandbox" revert --no-edit HEAD
git -C "$EVIDENCE/sandbox" push
```

If you enable the policy again, set the **original** start time, run
`gh workflow enable contribution-policy.yaml --repo "${SANDBOX:?}"`, and repeat
[step 7](#step-7-activate-and-verify-admin) without setting a new time.

### Stop testing when

- anything outside the sandbox changes;
- a token or other credential appears in a log, comment or commit. Revoke it first;
- the policy assigns, unassigns or closes something that no scenario explains;
- the same failure returns after one careful recovery;
- the log shows an action commit other than the one you pinned.

Disable the trial, keep the repository as it is, and report.

### Report a defect

Send maintainers the scenario record from section 6, the run URL, the relevant log
lines, the issue timeline, the workflow file, and whether it happened again on a new
issue. Delete the sandbox only after they confirm that they have what they need.
Report a security problem privately, as described in
[SECURITY.md](../SECURITY.md), not in a public issue.

## 9. Production-readiness checklist

The trial covers the default rules only. Installing the policy in production is described in
[Organization rollout](contribution-policy.md#organization-rollout).

- [ ] **Pin:** production uses the tested SHA, and it is on `kubescape/workflows` `main`.
- [ ] **Workflow:** generated from the template with the original `kubescape` owner check.
- [ ] **Permissions:** the log showed the expected token permissions, and no secret was added.
- [ ] **Events:** an administrator allowed `pull_request_target` for this workflow file,
      and a test PR started a run.
- [ ] **Labels:** all seven exist in the target repository with the exact names.
- [ ] **Configuration:** the start time is agreed, in UTC, and not in the past by mistake.
- [ ] **Scenarios:** every required scenario has a record, and each difference is explained.
- [ ] **Recovery:** the failure drill passed, and someone knows how to disable the policy.
- [ ] **Known gaps:** maintainers reviewed G1 to G6 and accepted them or opened issues.
- [ ] **Not covered:** maintainers know that the pilot and, in a short trial, inactivity
      handling were not tested live.
- [ ] **Required check:** not enabled until two PRs sharing one commit, one of them from a
      fork, were tested. One invalid PR blocks the other.
- [ ] **Cleanup:** the sandbox is deleted or restored, and temporary access is revoked.
- [ ] **Approval:** a maintainer approved the rollout, with a link to the evidence.

### Questions for maintainers

Settle these before production:

1. Which commit SHA is the release candidate?
2. Who may approve the `pull_request_target` policy for the target repository?
3. Is assignment without the assignee's consent acceptable (G1)?
4. Should several assignees be kept, and should commands allow them too (G2)?
5. How should the pilot rules be tested live, given that they run only in
   `kubescape/kubevuln` and `kubescape/kubescape`?
