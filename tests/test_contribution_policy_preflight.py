import contextlib
import hashlib
import importlib.util
import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/contribution-policy-preflight.py"
spec = importlib.util.spec_from_file_location("preflight", SCRIPT)
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)

ACTION, CONFIG, POLICY = preflight.ACTION, preflight.CONFIG, preflight.POLICY
TEMPLATE, CALLER = preflight.TEMPLATE, preflight.CALLER
START = "2026-12-01T00:00:00Z"
START_INPUT = "start: ${{ vars.CONTRIBUTION_POLICY_START }}"


class PreflightTests(unittest.TestCase):
    """Every test works on temporary copies of the real action, configuration and template."""

    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        cls.original = Path(directory.name) / "workflows"
        for path in (ACTION, CONFIG, POLICY, TEMPLATE):
            (cls.original / path).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, cls.original / path)
        cls.git_in(cls.original, "init", "-q")
        cls.sha = cls.commit_in(cls.original)
        cls.git_in(cls.original, "branch", "released")

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.shared, self.target = self.directory / "workflows", self.directory / "caller"
        shutil.copytree(self.original, self.shared)
        (self.target / CALLER).parent.mkdir(parents=True)
        self.write_caller(self.sha)
        self.labels = self.directory / "labels.json"
        self.label_names = [label for _, label in preflight.configured_labels(json.loads((self.shared / CONFIG).read_text()))]
        self.write_labels(self.label_names)

    @classmethod
    def git_in(cls, root, *args):
        command = ["git", "-C", str(root), "-c", "user.name=test", "-c", "user.email=test@example.com",
                   "-c", "commit.gpgsign=false", *args]
        return subprocess.run(command, check=True, capture_output=True, text=True).stdout.strip()

    @classmethod
    def commit_in(cls, root):
        cls.git_in(root, "add", "-A")
        cls.git_in(root, "commit", "-q", "--allow-empty", "-m", "change")
        return cls.git_in(root, "rev-parse", "HEAD")

    def git(self, *args):
        return self.git_in(self.shared, *args)

    def commit(self):
        return self.commit_in(self.shared)

    def write_caller(self, pin):
        (self.target / CALLER).write_text((ROOT / TEMPLATE).read_text().replace("POLICY_COMMIT_SHA", pin))

    def write_labels(self, names):
        self.labels.write_text(json.dumps([{"name": name} for name in names]))

    def edit(self, root, path, old, new):
        text = (root / path).read_text()
        self.assertEqual(text.count(old), 1, old)
        (root / path).write_text(text.replace(old, new))

    def line(self, root, path, text):
        return next(n for n, line in enumerate((root / path).read_text().splitlines(), 1) if text in line)

    def set_config(self, change):
        config = json.loads((self.shared / CONFIG).read_text())
        change(config)
        (self.shared / CONFIG).write_text(json.dumps(config, indent=2))

    def run_main(self, *args):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = preflight.main(["--shared", str(self.shared), *args])
        return code, output.getvalue()

    def check_shared(self):
        code, output = self.run_main("--json")
        return code, json.loads(output)["findings"]

    def check(self, repository="kubescape/kubevuln", main_ref="released", labels=True, start=START):
        args = ["--json", "--main-ref", main_ref, "--target", str(self.target), "--repository", repository]
        args += ["--labels", str(self.labels)] if labels else []
        args += ["--start", start] if start is not None else []
        code, output = self.run_main(*args)
        return code, json.loads(output)["findings"]

    def assert_finding(self, findings, level, check, message, **expected):
        for finding in findings:
            if (finding["level"], finding["check"]) == (level, check) and message in finding["message"] and \
                    all(finding[k] == v for k, v in expected.items()):
                return
        self.fail(f"No {level} {check} finding with {message!r} and {expected} in:\n{json.dumps(findings, indent=1)}")

    def problems(self, findings):
        return [f for f in findings if f["level"] != "PASS"]

    # Valid input, exit codes and output

    def test_repository_files_pass(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = preflight.main([])
        self.assertEqual(code, 0, output.getvalue())
        self.assertIn("4 passed, 0 warnings, 0 blocking", output.getvalue())

    def test_valid_rollout_passes_every_check(self):
        code, findings = self.check()
        self.assertEqual((code, self.problems(findings)), (0, []))
        self.assertEqual([f["check"] for f in findings if f["scope"] == "repository"], ["inputs", "pin", "workflow", "labels", "start"])

    def test_command_line_exit_codes_and_text_output(self):
        def run(*args):
            return subprocess.run([sys.executable, str(SCRIPT), "--shared", str(self.shared), *args], capture_output=True, text=True, check=False)
        target = ("--main-ref", "released", "--target", str(self.target), "--repository", "kubescape/kubevuln")
        valid = run(*target, "--labels", str(self.labels), "--start", START)
        self.assertEqual((valid.returncode, valid.stderr), (0, ""))
        self.assertIn("PASS [repository/pin]", valid.stdout)
        warned = run(*target)
        self.assertEqual(warned.returncode, 0)
        self.assertIn("WARN [repository/labels] Not checked", warned.stdout)
        self.write_caller("main")
        line = self.line(self.target, CALLER, "- uses:")
        failed = run(*target)
        self.assertEqual((failed.returncode, failed.stderr), (1, ""))
        self.assertIn(f"FAIL [repository/pin] {CALLER}:{line} (uses): 'main' is a mutable", failed.stdout)
        for usage in (("--target", str(self.target)), ("--start", START), ("--labels", "x"), (*target[:-3], str(self.directory / "none"), *target[-2:])):
            with self.subTest(usage=usage):
                self.assertEqual(run(*usage).returncode, 2)

    def test_json_output(self):
        self.write_caller("v1")
        code, output = self.run_main("--json", "--target", str(self.target), "--repository", "kubescape/kubevuln", "--main-ref", "released")
        result = json.loads(output)
        self.assertEqual(code, 1)
        self.assertEqual(set(result), {"ok", "passed", "warnings", "blocking", "findings"})
        self.assertFalse(result["ok"])
        for name, level in (("passed", "PASS"), ("warnings", "WARN"), ("blocking", "FAIL")):
            self.assertEqual(result[name], sum(f["level"] == level for f in result["findings"]))
        for finding in result["findings"]:
            self.assertEqual(set(finding), {"level", "scope", "check", "file", "line", "key", "message"})

    def test_file_content_cannot_inject_terminal_output(self):
        self.write_labels([*self.label_names[1:], "Status:\x1b\nneeds-triage"])
        _, output = self.run_main("--target", str(self.target), "--repository", "kubescape/kubevuln", "--main-ref", "released", "--labels", str(self.labels))
        self.assertIn("Misconfigured label", output)
        self.assertNotIn("\x1b", output)
        self.assertEqual(preflight.printable("a\x1b[2J\nPASS"), "a\\x1b[2J\\nPASS")

    def test_multiple_errors_are_reported_together(self):
        self.write_caller("main")
        self.edit(self.target, CALLER, START_INPUT, "begin: now")
        self.edit(self.target, CALLER, "checks: write", "checks: read")
        self.write_labels(self.label_names[1:])
        self.set_config(lambda c: c.update(maxAssignments=0))
        code, findings = self.check(start="soon")
        self.assertEqual(code, 1)
        self.assertEqual({f["check"] for f in findings if f["level"] == "FAIL"}, {"config", "pin", "inputs", "workflow", "labels", "start"})

    def test_nothing_is_written_and_only_git_queries_run(self):
        def snapshot():
            return {p: (p.stat().st_mtime_ns, hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else None)
                    for p in self.directory.rglob("*")}
        (self.shared / POLICY).write_text((self.shared / POLICY).read_text() + "\n")
        before, commands, run = snapshot(), [], subprocess.run

        def record(command, **kwargs):
            self.assertEqual(kwargs["env"]["GIT_NO_LAZY_FETCH"], "1")
            commands.append(command)
            return run(command, **kwargs)
        with mock.patch.object(preflight.subprocess, "run", record), \
                mock.patch("socket.socket", side_effect=AssertionError("network access")):
            self.check()
        self.assertEqual(snapshot(), before)
        self.assertEqual({c[0] for c in commands}, {"git"})
        self.assertEqual({c[3] for c in commands}, {"cat-file", "rev-parse", "merge-base", "show"})

    # Workflow pin

    def test_invalid_pins(self):
        line = self.line(self.target, CALLER, "- uses:")
        for pin, message in {
            "main": "mutable", "v1.2": "mutable", "g" * 40: "mutable or malformed", self.sha + "0": "not a full",
            self.sha[:12]: "not a full", "A" * 40: "not a full lowercase", "POLICY_COMMIT_SHA": "was not replaced",
            "f" * 40: "not in the shared checkout",
        }.items():
            with self.subTest(pin=pin):
                self.write_caller(pin)
                before = (self.target / CALLER).read_bytes()
                code, findings = self.check()
                self.assertEqual(code, 1)
                self.assert_finding(findings, "FAIL", "pin", message, file=CALLER, line=line, key="uses", scope="repository")
                self.assertEqual((self.target / CALLER).read_bytes(), before)
        self.write_caller("")
        self.edit(self.target, CALLER, "contribution-policy@", "contribution-policy")
        self.assert_finding(self.check()[1], "FAIL", "pin", "No commit given", line=line)

    def test_pin_must_be_on_the_shared_main_branch(self):
        self.write_caller(self.commit())
        code, findings = self.check()
        self.assertEqual(code, 1)
        self.assert_finding(findings, "FAIL", "pin", "is not on released")
        for ref in ("missing", "--all"):
            with self.subTest(ref=ref):
                report = preflight.Report()
                preflight.check_pin(report, self.shared, ref, preflight.Node(f"{preflight.ACTION_REF}@{self.sha}", 1), CALLER)
                self.assert_finding(report.findings, "FAIL", "pin", f"Cannot resolve '{ref}'")

    def test_outdated_pin_is_a_warning(self):
        self.set_config(lambda c: c.update(maxAssignments=4))
        self.commit()
        self.git("branch", "-f", "released")
        code, findings = self.check()
        self.assertEqual(code, 0)
        self.assert_finding(findings, "WARN", "pin", "released has a different version", file=CALLER)

    def test_missing_workflow_reference(self):
        self.edit(self.target, CALLER, preflight.ACTION_REF, "someone/else/action")
        code, findings = self.check()
        self.assertEqual(code, 1)
        self.assert_finding(findings, "FAIL", "workflow", "No step uses", file=CALLER)
        self.assertFalse([f for f in findings if f["check"] == "pin"])

    def test_misspelled_reference(self):
        self.edit(self.target, CALLER, "kubescape/workflows/", "Kubescape/workflows/")
        self.assert_finding(self.check()[1], "FAIL", "pin", "must be written as", key="uses")

    def test_second_caller_is_reported_with_its_pin(self):
        other = ".github/workflows/triage.yml"
        (self.target / other).write_text(f"jobs:\n  x:\n    steps:\n      - uses: '{preflight.ACTION_REF}@main' # old\n")
        code, findings = self.check()
        self.assertEqual(code, 1)
        self.assert_finding(findings, "WARN", "workflow", "Also runs the policy", file=other, line=4)
        self.assert_finding(findings, "FAIL", "pin", "'main' is a mutable", file=other, line=4)

    # Inputs

    def test_invalid_inputs(self):
        pilot = "assignment-pilot: "
        for given, level, key, message in (
            ("{}", "FAIL", "start", "Missing required input"),
            ("start:", "FAIL", "start", "Empty or malformed"),
            ("start: ''", "FAIL", "start", "Empty or malformed"),
            ("start: [a]", "FAIL", "start", "Empty or malformed"),
            ("start: tomorrow", "FAIL", "start", "valid ISO UTC timestamp"),
            ("start: ${{ vars.OTHER }}", "FAIL", "start", "not the variable that enables the job"),
            (f"start: '{START}'", "WARN", "start", "Fixed timestamp"),
            (pilot + "yes", "FAIL", "assignment-pilot", "silently selects the default rules"),
            (pilot + "'True'", "FAIL", "assignment-pilot", "silently selects the default rules"),
            (pilot + "''", "FAIL", "assignment-pilot", "Empty or malformed"),
            (pilot + "${{ vars.PILOT }}", "WARN", "assignment-pilot", "Cannot verify an expression"),
            ("pilot: 'true'", "FAIL", "pilot", "does not support this input"),
            ("github-token: ${{ secrets.ADMIN }}", "WARN", "github-token", "Not the workflow token"),
            ("github-token: abc123", "FAIL", "github-token", "never a literal token"),
        ):
            with self.subTest(given=given):
                self.write_caller(self.sha)
                if given == "{}":
                    self.edit(self.target, CALLER, "with:\n          " + START_INPUT, "with: {}")
                else:
                    self.edit(self.target, CALLER, START_INPUT, given if key == "start" else f"{START_INPUT}\n          {given}")
                code, findings = self.check()
                self.assertEqual(code, 1 if level == "FAIL" else 0)
                self.assert_finding(findings, level, "inputs", message, key=f"with.{key}", file=CALLER)
                self.assertEqual(len(self.problems(findings)), 1)
                self.assertNotIn("abc123", json.dumps(findings))

    def test_inputs_must_be_a_mapping(self):
        self.edit(self.target, CALLER, "with:\n          " + START_INPUT, "with: all")
        self.assert_finding(self.check()[1], "FAIL", "inputs", "Must be a mapping", key="with")

    def enable_pilot(self):
        self.edit(self.target, CALLER, START_INPUT, START_INPUT + "\n          assignment-pilot: 'true'")

    def test_pilot_is_only_valid_where_the_action_offers_it(self):
        self.enable_pilot()
        for repository in ("kubescape/kubevuln", "kubescape/kubescape", "Kubescape/Kubevuln"):
            with self.subTest(repository=repository):
                code, findings = self.check(repository)
                self.assertEqual((code, self.problems(findings)), (0, []))
        code, findings = self.check("kubescape/operator")
        self.assertEqual(code, 1)
        self.assert_finding(findings, "FAIL", "inputs", "does not offer the pilot to kubescape/operator", key="with.assignment-pilot")

    def test_inputs_are_checked_against_the_pinned_action_not_the_checkout(self):
        current = {path: (self.shared / path).read_text() for path in (ACTION, CONFIG, POLICY)}
        action = current[ACTION]
        begin, end = action.index("  assignment-pilot:"), action.index("  github-token:")
        action = (action[:begin] + action[end:]).replace("        ASSIGNMENT_PILOT: ${{ inputs.assignment-pilot }}\n", "")
        (self.shared / ACTION).write_text(action)
        old = self.commit()
        for path, text in current.items():
            (self.shared / path).write_text(text)
        self.commit()
        self.git("branch", "-f", "released")
        self.write_caller(old)
        self.assertEqual(self.check()[0], 0)
        self.enable_pilot()
        code, findings = self.check()
        self.assertEqual(code, 1)
        self.assert_finding(findings, "FAIL", "inputs", "does not support this input", key="with.assignment-pilot")

    def test_start_value(self):
        for value in ("", "2026-12-01", "2026-12-01T00:00:00", "2026-12-01T00:00:00+00:00", "2026-02-30T00:00:00Z",
                      "2026-12-01T24:00:00Z", "2026-12-01T00:00:60Z", "2026-12-01T00:00:00.1Z", "1970-01-01T00:00:00Z", START + "\n"):
            with self.subTest(value=value):
                code, findings = self.check(start=value)
                self.assertEqual(code, 1)
                self.assert_finding(findings, "FAIL", "start", "valid ISO UTC timestamp", key="CONTRIBUTION_POLICY_START")
        code, findings = self.check(start="2999-01-01T00:00:00.000Z")
        self.assertEqual(code, 0)
        self.assert_finding(findings, "WARN", "start", "in the future")
        self.assert_finding(self.check(start=None)[1], "WARN", "start", "Not checked")

    @unittest.skipUnless(shutil.which("node"), "needs Node.js")
    def test_start_rule_agrees_with_policy_code(self):
        values = [START, "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.1Z", "2026-12-01", "2026-02-30T00:00:00Z",
                  "2024-02-29T00:00:00Z", "2026-12-01T24:00:00Z", "2026-12-01T00:00:60Z", "1970-01-01T00:00:00Z",
                  "2026-12-01T00:00:00+00:00", "2026-12-01t00:00:00z", "", START + "\n"]
        # run() returns before using GitHub while `now` is earlier than the start.
        code = "const { run } = require(process.argv[1]); Promise.all(JSON.parse(process.argv[2]).map(start => " \
               "run({ start, now: -Infinity }).then(() => true, () => false))).then(r => console.log(JSON.stringify(r)))"
        result = subprocess.run(["node", "-e", code, str(ROOT / POLICY), json.dumps(values)], capture_output=True, text=True, check=True)
        self.assertEqual([preflight.start_problem(v) is None for v in values], json.loads(result.stdout))

    # Labels

    def test_missing_and_misconfigured_labels_are_distinguished(self):
        for name, message in ((None, "Missing label 'status: needs-triage'"), ("Status: Needs-Triage", "Misconfigured label: found 'Status: Needs-Triage'"),
                              ("status needs triage", "Misconfigured label")):
            with self.subTest(name=name):
                self.write_labels([n for n in [name, *self.label_names] if n and n != "status: needs-triage"])
                code, findings = self.check()
                self.assertEqual(code, 1)
                self.assert_finding(findings, "FAIL", "labels", message, key="needsTriageLabel")
                self.assertEqual(len(self.problems(findings)), 1)

    def test_every_automation_label_is_required_and_beginner_labels_are_not(self):
        config = json.loads((self.shared / CONFIG).read_text())
        self.write_labels(["bug"])
        code, findings = self.check()
        self.assertEqual(code, 1)
        found = [f for f in findings if f["check"] == "labels"]
        self.assertEqual({f["key"] for f in found if f["level"] == "FAIL"}, {k for k in config if k.endswith("Label") and not k.startswith("max")})
        self.assertEqual([f["key"] for f in found if f["level"] == "WARN"], ["beginnerLabels"] * 2)
        self.write_labels([n for n in self.label_names if n not in config["beginnerLabels"]])
        self.assertEqual(self.check()[0], 0)

    def test_label_list_formats(self):
        half = len(self.label_names) // 2
        pages = [[{"name": n} for n in names] for names in (self.label_names[:half], self.label_names[half:])]
        self.labels.write_text("".join(map(json.dumps, pages)))
        self.assertEqual(self.check()[0], 0)
        self.labels.write_text("\n".join(json.dumps(label) for page in pages for label in page))
        self.assertEqual(self.check()[0], 0)
        for text in ("", "[", '{"message": "Not Found"}', '["bug"]'):
            with self.subTest(text=text):
                self.labels.write_text(text)
                self.assert_finding(self.check()[1], "FAIL", "labels", "Cannot read the label list")
        self.labels.unlink()
        self.assert_finding(self.check()[1], "FAIL", "labels", "Cannot read the label list")
        code, findings = self.check(labels=False)
        self.assertEqual(code, 0)
        self.assert_finding(findings, "WARN", "labels", "Not checked")

    # Configuration

    def test_unsupported_configuration_values(self):
        original = (self.shared / CONFIG).read_text()
        for key, value, message in (
            ("maxAssignments", 0, "positive whole number"), ("maxAssignments", "3", "positive whole number"),
            ("maxAssignments", True, "positive whole number"), ("inactivityExpiryDays", 1.5, "positive whole number"),
            ("staleLabel", "", "without surrounding spaces"), ("staleLabel", " stale", "without surrounding spaces"),
            ("staleLabel", None, "must be a label name"), ("staleLabel", "a,b", "comma"), ("staleLabel", "x" * 51, "50-character"),
            ("staleLabel", "STATUS: needs-triage", "already used by needsTriageLabel"),
            ("beginnerLabels", "good first issue", "list of label names"), ("beginnerLabels", [1], "must be a label name"),
            ("assignmentPilot", True, "silently uses the default rules"),
            ("allowSelfAssignment", True, "does not read it"), ("maxAssignment", 3, "does not read it"),
        ):
            with self.subTest(key=key, value=value):
                (self.shared / CONFIG).write_text(original)
                self.set_config(lambda c, key=key, value=value: c.update({key: value}))
                code, findings = self.check_shared()
                self.assertEqual(code, 1)
                line = self.line(self.shared, CONFIG, f'"{key}"')
                self.assert_finding(findings, "FAIL", "config", message, file=CONFIG, key=key, line=line, scope="shared")

    def test_missing_settings(self):
        original = (self.shared / CONFIG).read_text()
        for key in json.loads(original):
            with self.subTest(key=key):
                (self.shared / CONFIG).write_text(original)
                self.set_config(lambda c, key=key: c.pop(key))
                code, findings = self.check_shared()
                self.assertEqual(code, 1)
                self.assert_finding(findings, "FAIL", "config", "Missing setting", key=key)

    def test_pilot_overrides(self):
        original = (self.shared / CONFIG).read_text()
        for change, level, key, message in (
            ({"maxOpenPRs": -1, "maxAssignments": 5}, "FAIL", "assignmentPilot.maxOpenPRs", "positive whole number"),
            ({"maxAssignments": 5}, "FAIL", "maxOpenPRs", "Missing setting"),
            ({"maxOpenPRs": 5, "maxAssignments": 5, "staleLabel": "x"}, "FAIL", "assignmentPilot.staleLabel", "does not apply it"),
            ({"maxOpenPRs": 5}, "WARN", "assignmentPilot.maxAssignments", "keeps the default limit"),
        ):
            with self.subTest(change=change):
                (self.shared / CONFIG).write_text(original)
                self.set_config(lambda c, change=change: c.update(assignmentPilot=change))
                code, findings = self.check_shared()
                self.assertEqual(code, 1 if level == "FAIL" else 0)
                self.assert_finding(findings, level, "config", message, key=key)

    def test_nested_setting_line(self):
        self.edit(self.shared, CONFIG, '"maxAssignments": 5', '"maxAssignments": 0')
        line = self.line(self.shared, CONFIG, '"maxAssignments": 0')
        self.assert_finding(self.check_shared()[1], "FAIL", "config", "positive", key="assignmentPilot.maxAssignments", line=line)

    def test_contradictory_deadlines_are_a_warning(self):
        self.set_config(lambda c: c.update(inactivityExpiryDays=10))
        code, findings = self.check_shared()
        self.assertEqual(code, 0)
        self.assert_finding(findings, "WARN", "config", "Contributors are told 10 days", key="inactivityExpiryDays")

    def test_malformed_configuration(self):
        for text, message in (("{", "Invalid JSON"), ("[]", "expected an object"), ('{"a": 1, "a": 2}', "duplicate key 'a'")):
            with self.subTest(text=text):
                (self.shared / CONFIG).write_text(text)
                code, findings = self.check_shared()
                self.assertEqual(code, 1)
                self.assert_finding(findings, "FAIL", "config", message, file=CONFIG)

    def test_labels_are_not_checked_against_an_invalid_configuration(self):
        (self.shared / CONFIG).write_text("{")
        self.write_caller(self.commit())
        self.git("branch", "-f", "released")
        self.assert_finding(self.check()[1], "FAIL", "labels", "configuration is invalid")

    def test_unrecognized_policy_code_is_not_assumed_valid(self):
        (self.shared / POLICY).write_text("module.exports = {};\n")
        code, findings = self.check_shared()
        self.assertEqual(code, 1)
        self.assert_finding(findings, "FAIL", "config", "Cannot find the settings read by policy.cjs")

    # Shared files

    def test_missing_shared_files(self):
        for path in (ACTION, CONFIG, POLICY, TEMPLATE):
            with self.subTest(path=path):
                text = (self.shared / path).read_text()
                (self.shared / path).unlink()
                code, findings = self.check_shared()
                self.assertEqual(code, 1)
                self.assert_finding(findings, "FAIL", "files", "Missing", file=path, scope="shared")
                (self.shared / path).write_text(text)

    def test_files_missing_at_the_pin(self):
        (self.shared / CONFIG).unlink()
        pin = self.commit()
        shutil.copyfile(ROOT / CONFIG, self.shared / CONFIG)
        self.commit()
        self.git("branch", "-f", "released")
        self.write_caller(pin)
        code, findings = self.check()
        self.assertEqual(code, 1)
        self.assert_finding(findings, "FAIL", "files", "Missing", file=f"{CONFIG}@{pin[:12]}", scope="repository")

    def test_invalid_action_definition(self):
        original = (self.shared / ACTION).read_text()
        for old, new, message, key in (
            ("default: 'false'", "default: 'no'", "must be 'true' or 'false'", "inputs.assignment-pilot"),
            ("    default: 'false'\n", "", "Empty or malformed", "inputs.assignment-pilot"),
            ("required: true", "required: [yes]", "'required' must be true or false", "inputs.start"),
            ("${{ inputs.assignment-pilot }}", "'false'", "never used", "inputs.assignment-pilot"),
            ("${{ inputs.start }}", "${{ inputs.begin }}", "not declared", "inputs.begin"),
            ("@3a2844b7e9c422d3c10d287c895573f7108da1b3", "@v9", "not pinned to a full commit SHA", "uses"),
            ("inputs:\n", "inputs: {}\nother:\n", "never used", None),
            ("inputs:\n", "other:\n", "No inputs declared", "inputs"),
        ):
            with self.subTest(new=new):
                (self.shared / ACTION).write_text(original)
                self.edit(self.shared, ACTION, old, new)
                code, findings = self.check_shared()
                self.assertEqual(code, 1)
                if key:
                    self.assert_finding(findings, "FAIL", "action", message, file=ACTION, key=key)

    def test_template_needs_exactly_one_placeholder(self):
        self.edit(self.shared, TEMPLATE, "POLICY_COMMIT_SHA", self.sha)
        code, findings = self.check_shared()
        self.assertEqual(code, 1)
        self.assert_finding(findings, "FAIL", "template", "exactly one step", file=TEMPLATE)

    # Caller workflow and repository differences

    def test_missing_or_malformed_caller(self):
        (self.target / CALLER).write_text("on:\n\tissues:\n")
        self.assert_finding(self.check()[1], "FAIL", "workflow", "Cannot parse: tab", file=CALLER, line=2)
        (self.target / CALLER).write_bytes(b"\xff")
        self.assert_finding(self.check()[1], "FAIL", "workflow", "unreadable", file=CALLER)
        (self.target / CALLER).unlink()
        code, findings = self.check()
        self.assertEqual(code, 1)
        self.assert_finding(findings, "FAIL", "workflow", "Missing", file=CALLER, scope="repository")

    def test_incompatible_caller_changes_are_blocking(self):
        for old, new, key in (
            ("  workflow_dispatch:\n", "", "on.workflow_dispatch"),
            ("types: [created]", "types: [created, edited]", "on.issue_comment.types"),
            ("pull_request_target:", "pull_request:", "on.pull_request_target"),
            ("permissions: {}", "permissions: write-all", "permissions"),
            ("contents: read", "contents: write", "jobs.policy.permissions.contents"),
            ("  queue: max", "  queue: single", "concurrency.queue"),
            ("vars.CONTRIBUTION_POLICY_START != '' &&", "", "jobs.policy.if"),
            ("    steps:\n", "    steps:\n      - uses: actions/checkout@v4\n", "jobs.policy.steps"),
            ("  policy:\n", "  other:\n", "jobs.policy"),
            ("        with:\n", "        continue-on-error: true\n        with:\n", "jobs.policy.steps[0].continue-on-error"),
        ):
            with self.subTest(key=key):
                self.write_caller(self.sha)
                self.edit(self.target, CALLER, old, new)
                code, findings = self.check()
                self.assertEqual(code, 1)
                self.assert_finding(findings, "FAIL", "workflow", "", file=CALLER, key=key)

    def test_repository_specific_differences_are_warnings(self):
        for old, new, key in (
            ("17 6 * * *", "5 4 * * *", "on.schedule[0].cron"), ("ubuntu-latest", "ubuntu-24.04", "jobs.policy.runs-on"),
            ("timeout-minutes: 15", "timeout-minutes: 30", "jobs.policy.timeout-minutes"),
            ("name: Contribution policy automation", "name: Policy", "name"),
        ):
            with self.subTest(key=key):
                self.write_caller(self.sha)
                self.edit(self.target, CALLER, old, new)
                code, findings = self.check()
                self.assertEqual(code, 0)
                self.assertEqual([(f["level"], f["key"]) for f in self.problems(findings)], [("WARN", key)])
                self.assertEqual(self.problems(findings)[0]["line"], self.line(self.target, CALLER, new))

    def test_formatting_differences_are_ignored(self):
        self.edit(self.target, CALLER, "types: [created]", "types:\n    - 'created' # only new comments")
        self.edit(self.target, CALLER, "  workflow_dispatch:", "  workflow_dispatch: {}")
        self.assertEqual(self.check()[0], 0)
        self.assertEqual(self.problems(self.check()[1]), [])

    def test_repository_outside_the_organization(self):
        for name in ("other/kubevuln", "kubescape", "kubescape/../x"):
            with self.subTest(name=name):
                code, findings = self.check(name)
                self.assertEqual(code, 1)
                self.assert_finding(findings, "FAIL", "repository", "not a kubescape repository")

    # YAML subset

    def test_yaml_outside_the_subset_is_rejected(self):
        for text in ("a: &x b", "a: *x", "a: {b: c}", "a: [b", "a: 'b", 'a: "\\x41"', "a: b: c", "a: b\n  c", "a: b\na: c",
                     "<<: b", "- a", "a: |2\n    b", "a:\n    b: c\n  d: e", "", "a: b\n---\nc: d", "a: !!str b"):
            with self.subTest(text=text), self.assertRaises(preflight.YamlError):
                preflight.parse_yaml(text)

    def test_yaml_subset_agrees_with_a_full_parser(self):
        try:
            import yaml
        except ImportError:
            self.skipTest("needs PyYAML")

        def plain(value):
            if isinstance(value, dict):
                return {k: plain(v.value) for k, v in value.items()}
            return [plain(v.value) for v in value] if isinstance(value, list) else " ".join((value or "").split())

        def normal(value):
            if isinstance(value, dict):
                return {k: normal(v) for k, v in value.items()}
            return [normal(v) for v in value] if isinstance(value, list) else " ".join(value.split())
        for path in (ACTION, TEMPLATE, CALLER):
            with self.subTest(path=path):
                text = (ROOT / path).read_text()
                self.assertEqual(plain(preflight.parse_yaml(text)), normal(yaml.load(text, Loader=yaml.BaseLoader)))


if __name__ == "__main__":
    unittest.main()
