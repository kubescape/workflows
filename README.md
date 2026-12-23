# In-cluster component workflow docs


So you finished your work and want to create a PR from your branch into the “master” branch, how to use our CICD? what going to happen and how things will work behind the scene? 

I'm going to describe here all the steps.

### Open a new PR

In the first step, you need to decide if you want to run integration tests and create a release from your PR, you need to add the relevant label for that according to the following options:
* If you decided only to run integration tests, add the label “trigger-integration-test”
* If you decided to create a release, add the label “release”
* If you decided to run integration tests AND create a release, add both “trigger-integration-test” and “release” labels
* If you don’t want to run tests and don’t want to create a release, DO NOT add the labels mentioned above.

**You can add the labels before or after the PR creation.**

In the next step, after creating a PR from your branch to the "master" branch, the “pull_request_created” will run and scan your code for
* Scan for vulnerabilities.
* Scan for credentials.
* Scan for open-source licenses. 
* Run unit tests 
* Build your code
* Comment the results into your PR.

If you will push another commit while the “pull_request_created” workflow is running, a new workflow will launch, and the previous workflow that scans your old commit will be automatically canceled.

**Note: “pull_request_created” will run only when the target will be the “master” branch.**

### Merging the PR

When your PR will be merged into the “master” branch, the “build” workflow will run according to the labels that you added.

***The order of all steps and actions in each of them are arranged in chronological order, if one of the steps or actions fails, the entire workflow will stop and will not continue to the next step.***

### Step 1: Build (“trigger-integration-test” OR “release” labels added).

In step 1, the workflow will:
* Run unit tests.
* Build a docker image and tag it with the build number and ```-prerelease``` suffix. (Example: ```quay.io/kubescape/operator:v0.1.2-prerelease```)
* Push the docker image in the relevant “quay.io” docker repository.
* Sign the docker image with the “Cosign” tool.

### Step 2: integration tests (“trigger-integration-test” label added)

In step 2, the workflow runs the relevant systests for every component using the new image that built in the previous step.
The tests will be according to the list in the “pr-merged.yaml” workflow file that sits under the path: ```.github/workflows/pr-merged.yaml```.
All the tests will run as parallel jobs against our production environments, a JUnit report will be generated for every test with the final results.

### Step 3: Create a release (“release” label added).

In step 3, the workflow will:

* Retag the docker image for “latest” and create a new tag without the ```-prerelease``` suffix.
* Create a GitHub release.

### Step 4: Helm chart update (manual).

A release no longer updates the Helm chart. Component tags in [`kubescape/helm-charts`](https://github.com/kubescape/helm-charts) are bumped by hand in a PR that can move several components together, and the chart is released from there with the `03-Helm chart release` workflow.

### A draw of the flow:
![Workflow](./assets/incluster_component_flow.jpeg)

## Available Workflows

Here's the list of reusable workflows available from this repository:

| **Name**            | **Variables**                                                | **Description**                                              |
| ------------------- | ------------------------------------------------------------ | ------------------------------------------------------------ |
| `sanity-check.yaml` | - GH_RUNNER: define the runner to use on the workflow. Default: `ubuntu-latest`</br>- `SYSTEM_TESTS_BRANCH`: define alternative branch to clone for [system-tests](github.com/armosec/system-tests) repository. Default: `master`</br>- `BINARY_TESTS`: specify which tests are going to be executed by the workflow. | This workflow allow you to run **system-tests** in the **production** environment |

## Go test diagnostics and concurrency

`go-basic-tests.yaml` captures each unit-test and coverage run as a separate
`go-tests-<job>-<unique suffix>` artifact, retained for seven days. It contains:

- `tests.jsonl`: the complete `go test -json` event stream.
- `tests.log`: readable output reconstructed from those events.
- `test.stderr`, `list.stderr`, and `packages.txt`: compiler/tool diagnostics
  and the selected package list. Setup errors also produce `setup.stderr`.

The job summary lists failed tests and packages with bounded output excerpts.
Summary and artifact steps run after test failure. A nonzero `go test` or
`go list` exit still fails the job; there are no automatic retries. Tests use
`-count=1` so every run executes them. Existing race and coverage modes are
preserved, as is the exclusion of `/e2e` packages.

Set `REQUIRE_GO_LINT: true` when calling `go-basic-tests.yaml` to fail
`Basic-Test` if golangci-lint reports an error. Coverage and PR reporting
run before the job applies the lint result. The default is `false`.

Both `go-basic-tests.yaml` and `incluster-comp-pr-created.yaml` accept two
optional numeric inputs:

| Input | Meaning | Default |
| --- | --- | --- |
| `TEST_PARALLELISM` | Go `-parallel`: simultaneous parallel tests within each package | `0` (Go default) |
| `TEST_PACKAGE_PARALLELISM` | Go `-p`: concurrent package test/build processes | `0` (Go default) |

For example, a caller can reduce competition for CPU and disk:

```yaml
jobs:
  pr-created:
    uses: kubescape/workflows/.github/workflows/incluster-comp-pr-created.yaml@main
    with:
      GO_VERSION: "1.25"
      CGO_ENABLED: 0
      TEST_PARALLELISM: 4
      TEST_PACKAGE_PARALLELISM: 2
    secrets: inherit
```

Zero preserves Go's default; negative and fractional values fail validation.
These limits do not make wall-clock assertions deterministic. Tests of
concurrency correctness should synchronize on the events they need to observe;
strict latency checks need a separate performance test with controlled load.

The reporting regression harness uses Python's standard library and local Go
fixtures: `python3 -m unittest discover -s tests -v`.

`TEST_TIMEOUT_MINUTES` sets Go's per-package test timeout for both race and
coverage runs. It defaults to `10`, preserving Go's default budget; callers
with large migration or integration suites can set `30`. It must be a positive
integer. This limits test execution, not compilation or the whole workflow,
and does not change race detection or assertions inside tests.

## GitGuardian credential scan

`go-basic-tests.yaml` scans the commits in a push or pull request when the
caller passes the `GITGUARDIAN_API_KEY` secret. The job summary shows whether
the scan succeeded, failed or was skipped because the key was unavailable.
By default a failed scan produces a warning.

Set `REQUIRE_GITGUARDIAN_SCAN: true` to fail `Basic-Test` on a failed or
skipped scan after coverage and PR reporting. For workflows that also run on
fork or Dependabot pull requests, require the scan only on events where the
secret is expected. If GitGuardian rejects the key, a maintainer should
verify or replace the Actions secret and confirm a successful scan on a new
trusted run. Keep the key out of logs and PR comments.

## Contribution policy

The shared action at `.github/actions/contribution-policy` applies the same
maintainer-assigned contribution policy to Kubescape repositories. Each
repository uses a small caller workflow pinned to a full reviewed commit of this
repository. The three-assignment limit is **per repository**, not organization-wide.

The action rejects self-assignment, checks issue triage and PR ownership, and
handles inactivity reminders and automatic closure. Repositories with issues
disabled skip issue requirements but retain the stale requested-changes policy.
Nothing executes contributor code with write permissions.

See [installation and rollout](docs/contribution-policy.md). Shared behavior is
tested with `node --test .github/actions/contribution-policy/tests/policy.test.cjs`;
the rollout generator uses
`python3 -m unittest discover -s tests -p 'test_contribution_policy_rollout.py' -v`.
