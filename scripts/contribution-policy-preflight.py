#!/usr/bin/env python3
"""Check a contribution-policy rollout before enabling it, without changing anything.

Reads local files and local Git objects only: no network, no GitHub API, no writes.
Exit codes: 0 without blocking findings, 1 with blocking findings, 2 for wrong usage.
"""
import argparse
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
ACTION_DIR = ".github/actions/contribution-policy"
ACTION = f"{ACTION_DIR}/action.yaml"
CONFIG = f"{ACTION_DIR}/config.json"
POLICY = f"{ACTION_DIR}/policy.cjs"
TEMPLATE = "templates/contribution-policy.yaml"
CALLER = ".github/workflows/contribution-policy.yaml"
ACTION_REF = f"kubescape/workflows/{ACTION_DIR}"
PLACEHOLDER = "POLICY_COMMIT_SHA"
FULL_SHA = re.compile(r"[0-9a-f]{40}")
SHARED, REPOSITORY = "shared", "repository"
# Settings that only the pilot reads; every other one also needs a default value.
PILOT_ONLY = {"maxOpenPRs"}
# Differences from the template that a repository may choose; others are blocking.
ADJUSTABLE = re.compile(r"name|on\.schedule\[\d+\]\.cron|jobs\.policy\.(runs-on|timeout-minutes|name|steps\[\d+\]\.name)")


class Report:
    def __init__(self):
        self.findings = []

    def add(self, level, scope, check, message, file=None, line=None, key=None):
        self.findings.append({"level": level, "scope": scope, "check": check, "file": file,
                              "line": line, "key": key, "message": message})

    def fail(self, *args, **kwargs):
        self.add("FAIL", *args, **kwargs)

    def warn(self, *args, **kwargs):
        self.add("WARN", *args, **kwargs)

    def passed(self, scope, check, message, **kwargs):
        """Record PASS only if the check produced no other finding."""
        if not any(f["scope"] == scope and f["check"] == check for f in self.findings):
            self.add("PASS", scope, check, message, **kwargs)

    def count(self, level):
        return sum(f["level"] == level for f in self.findings)


# --- YAML -------------------------------------------------------------------
# Python has no YAML parser in its standard library. This reads the subset that
# the action, the template and its callers use, keeps line numbers, and rejects
# everything else instead of guessing.

class YamlError(ValueError):
    def __init__(self, line, message):
        super().__init__(message)
        self.line = line


@dataclass
class Node:
    value: Any
    line: int


KEY = re.compile(r"""(?:"([^"\\]+)"|'([^']+)'|(\w[\w ./-]*?))\s*:(?:\s+(.*))?$""")
SCALAR = r"""'(?:[^']|'')*'|"[^"\\]*"|[^\s'"\[\]{},&*!|>%@`#][^\[\]{},#]*"""


def parse_scalar(text, line):
    text = text.strip()
    quoted = re.match(r"""('(?:[^']|'')*'|"[^"\\]*")\s*(?:#.*)?$""", text)
    if quoted:
        body = quoted[1]
        return body[1:-1].replace("''", "'") if body[0] == "'" else body[1:-1]
    text = re.sub(r"(?:^|\s+)#.*$", "", text)
    if text in {"", "~", "null"}:
        return None
    if text == "{}":
        return {}
    if text.startswith("["):
        items = re.fullmatch(rf"\[\s*(?:({SCALAR})(?:,\s*({SCALAR}))*)?\s*\]", text)
        if not items:
            raise YamlError(line, "unsupported YAML list")
        return [Node(parse_scalar(item, line), line) for item in re.findall(SCALAR, text[1:-1])]
    if text[0] in "'\"{&*!|>%@`" or re.search(r":(?:\s|$)", text) or text.startswith(("- ", "? ")):
        raise YamlError(line, "unsupported YAML syntax")
    return text


def parse_yaml(text):
    lines = re.split(r"\r\n|\r|\n", text)
    position = 0

    def skip():
        nonlocal position
        while position < len(lines) and (not lines[position].strip() or lines[position].lstrip().startswith("#")):
            position += 1
        if position == len(lines):
            return -1
        line = lines[position]
        if "\t" in line[:len(line) - len(line.lstrip())]:
            raise YamlError(position + 1, "tab in indentation")
        return len(line) - len(line.lstrip(" "))

    def block_scalar(parent, folded):
        nonlocal position
        body = []
        while position < len(lines):
            line = lines[position]
            if line.strip() and len(line) - len(line.lstrip(" ")) <= parent:
                break
            body.append(line.strip() if folded else line)
            position += 1
        return (" " if folded else "\n").join(body).strip()

    def value(rest, indent, line):
        header = re.fullmatch(r"([|>])[+-]?\s*(?:#.*)?", rest or "")
        if header:
            return block_scalar(indent, header[1] == ">")
        if rest and not rest.startswith("#"):
            return parse_scalar(rest, line)
        following = skip()
        sequence = following == indent and re.match(r"-(\s|$)", lines[position].lstrip())
        return block(following) if following > indent or sequence else None

    def block(indent):
        nonlocal position
        if re.match(r"-(\s|$)", lines[position].lstrip()):
            items = []
            while skip() == indent and re.match(r"-(\s|$)", lines[position].lstrip()):
                number, rest = position + 1, lines[position].lstrip()[1:]
                if KEY.match(rest.strip()):
                    # "- key: value" starts a mapping at the column of the key.
                    lines[position] = " " * (indent + 1) + rest
                    items.append(Node(block(skip()), number))
                else:
                    position += 1
                    items.append(Node(value(rest.strip(), indent, number), number))
            result = items
        else:
            result = {}
            while skip() == indent and not re.match(r"-(\s|$)", lines[position].lstrip()):
                number = position + 1
                match = KEY.match(lines[position].strip())
                if not match:
                    raise YamlError(number, "expected a 'key: value' line")
                key = match[1] or match[2] or match[3]
                if key in result:
                    raise YamlError(number, f"duplicate key {key!r}")
                position += 1
                result[key] = Node(value(match[4], indent, number), number)
        if skip() > indent:
            raise YamlError(position + 1, "unexpected indentation")
        return result

    if skip() == 0 and lines[position].rstrip() == "---":
        position += 1
    first = skip()
    if first < 0:
        raise YamlError(1, "file is empty")
    document = block(first)
    if skip() >= 0:
        raise YamlError(position + 1, "unexpected content")
    if not isinstance(document, dict):
        raise YamlError(1, "expected a mapping")
    return document


def child(node, key):
    """The child of a mapping node, or None for a missing key or another kind of node."""
    value = node.value if isinstance(node, Node) else node
    return value.get(key) if isinstance(value, dict) else None


def steps_of(document):
    """(path, step) for every step of every job."""
    jobs = child(document, "jobs")
    for name, job in (jobs.value if jobs and isinstance(jobs.value, dict) else {}).items():
        steps = child(job, "steps")
        for index, step in enumerate(steps.value if steps and isinstance(steps.value, list) else []):
            yield f"jobs.{name}.steps[{index}]", step


def policy_steps(document):
    for path, step in steps_of(document):
        uses = child(step, "uses")
        if uses and isinstance(uses.value, str) and uses.value.split("@")[0].lower() == ACTION_REF:
            yield path, step


# --- Configuration ----------------------------------------------------------

def json_lines(text):
    """Map each object key path in valid JSON text to its line."""
    lines, path, pending, line = {}, [], None, None
    for token in re.finditer(r'"(?:[^"\\]|\\.)*"|[{}:]', text):
        if token[0] == "{":
            path.append(pending)
        elif token[0] == "}":
            path.pop()
        elif token[0] == ":":
            lines[".".join([p for p in path if p] + [pending])] = line
        else:
            pending, line = json.loads(token[0]), text.count("\n", 0, token.start()) + 1
    return lines


def load_json(text):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"duplicate key {key!r}")
            result[key] = value
        return result
    return json.loads(text, object_pairs_hook=unique)


def label_problem(label):
    if not isinstance(label, str):
        return "must be a label name"
    if not label or label != label.strip():
        return "must be a label name without surrounding spaces"
    if len(label) > 50:
        return "is longer than GitHub's 50-character limit"
    if "," in label:
        return "contains a comma, which GitHub treats as a separator when listing by label"
    return None


def value_problem(key, value):
    """What is wrong with one setting. Kinds follow the naming used in config.json."""
    if key.endswith("Label") and not key.startswith("max"):
        return label_problem(value)
    if key.endswith("Labels"):
        if not isinstance(value, list):
            return "must be a list of label names"
        return next((f"entry {item!r} {label_problem(item)}" for item in value if label_problem(item)), None)
    if key.startswith("max") or key.endswith("Days"):
        return None if type(value) is int and value > 0 else "must be a positive whole number"
    return "is not a setting this check knows how to validate"


def check_config(report, scope, file, text, policy_text):
    """Validate config.json against the settings that policy.cjs reads."""
    def fail(message, key=None):
        report.fail(scope, "config", message, file=file, line=lines.get(key) if key else None, key=key)

    lines = {}
    try:
        config = load_json(text)
        if not isinstance(config, dict):
            raise ValueError("expected an object")
    except ValueError as error:
        report.fail(scope, "config", f"Invalid JSON: {error}", file=file, line=getattr(error, "lineno", None))
        return None
    lines = json_lines(text)
    base_reads = set(re.findall(r"\bconfig\.(\w+)", policy_text)) - {"json"}
    override_reads = set(re.findall(r"\bpolicy\.(\w+)", policy_text)) - {"cjs"}
    # Settings that run() adds itself, next to the assignmentPilot overrides.
    spread = re.search(r"\.\.\.config\.assignmentPilot\s*,([^}]*)\}", policy_text)
    override_reads -= set(re.findall(r"(\w+)\s*:", spread[1])) if spread else set()
    if not base_reads:
        fail("Cannot find the settings read by policy.cjs, so the configuration cannot be validated")
        return None
    pilot = config.get("assignmentPilot") if "assignmentPilot" in base_reads else None
    overrides = pilot if isinstance(pilot, dict) else {}
    for key in sorted(base_reads | (override_reads - (PILOT_ONLY & set(overrides)))):
        if key not in config:
            fail("Missing setting read by policy.cjs", key)
    for key, value in config.items():
        if key not in base_reads | override_reads:
            fail("Unsupported setting: policy.cjs does not read it", key)
        elif key == "assignmentPilot":
            if not isinstance(value, dict):
                fail("must be an object; otherwise the pilot silently uses the default rules", key)
        elif problem := value_problem(key, value):
            fail(f"{value!r} {problem}", key)
    for key, value in overrides.items():
        path = f"assignmentPilot.{key}"
        if key not in override_reads:
            fail("Unsupported override: policy.cjs does not apply it in the pilot", path)
        elif problem := value_problem(key, value):
            fail(f"{value!r} {problem}", path)
    if isinstance(pilot, dict) and "maxAssignments" in override_reads and "maxAssignments" not in pilot:
        report.warn(scope, "config", "Not set, so the pilot keeps the default limit", file=file,
                    line=lines.get("assignmentPilot"), key="assignmentPilot.maxAssignments")
    seen = {}
    for key, label in configured_labels(config):
        if label.casefold() in seen:
            fail(f"{label!r} is already used by {seen[label.casefold()]}", key)
        seen.setdefault(label.casefold(), key)
    days = [config.get(k) for k in ("inactivityReminderDays", "reminderToActionDays", "inactivityExpiryDays")]
    if all(type(d) is int for d in days) and days[0] + days[1] > days[2]:
        report.warn(scope, "config", f"Contributors are told {days[2]} days, but the reminder after {days[0]} days plus "
                    f"{days[1]} days of notice takes longer", file=file, line=lines.get("inactivityExpiryDays"), key="inactivityExpiryDays")
    report.passed(scope, "config", "Settings match what policy.cjs reads", file=file)
    return config


def configured_labels(config):
    """(setting, label) for every well-formed label in the configuration."""
    for key, value in config.items():
        if key.endswith("Label") and isinstance(value, str):
            yield key, value
        elif key == "beginnerLabels" and isinstance(value, list):
            yield from ((key, label) for label in value if isinstance(label, str))


# --- The shared action ------------------------------------------------------

def start_problem(value):
    """Mirrors the validation at the top of run() in policy.cjs."""
    match = re.fullmatch(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{3})?Z", value, re.ASCII)
    try:
        if match and datetime.strptime(match[1], "%Y-%m-%dT%H:%M:%S") and not re.match(r"1970-01-01T00:00:00(\.000)?Z", value):
            return None
    except ValueError:
        pass
    return "must be a valid ISO UTC timestamp, for example 2026-12-01T00:00:00Z"


def input_problem(name, value, expected_start):
    """(level, message) for an action input value, or None. Never repeats a token."""
    if not isinstance(value, str) or not value.strip():
        return "FAIL", "Empty or malformed value"
    expression = value.startswith("${{")
    compact = re.sub(r"\s", "", value)
    if name == "start" and compact != re.sub(r"\s", "", expected_start or ""):
        if expression:
            return "FAIL", f"{value!r} is not the variable that enables the job; expected {expected_start!r}"
        if problem := start_problem(value):
            return "FAIL", f"{value!r} {problem}"
        return "WARN", f"Fixed timestamp; the template uses {expected_start!r}"
    if name == "assignment-pilot" and value not in {"true", "false"}:
        if expression:
            return "WARN", "Cannot verify an expression: any result other than 'true' silently selects the default rules"
        return "FAIL", f"{value!r} must be 'true' or 'false'; anything else silently selects the default rules"
    if name == "github-token" and compact not in {"${{github.token}}", "${{secrets.GITHUB_TOKEN}}"}:
        if expression:
            return "WARN", "Not the workflow token; the policy needs no other token"
        return "FAIL", "Must be an expression, never a literal token"
    return None


def load_contract(report, scope, read, suffix=""):
    """Validate one version of the shared action. `read` returns a file's text or None."""
    contract = {"inputs": None, "config": None, "template": None, "start": None, "pilot_repositories": None}
    texts = {}
    for path in (ACTION, CONFIG, POLICY, TEMPLATE):
        texts[path] = read(path)
        if texts[path] is None:
            report.fail(scope, "files", "Missing or unreadable file", file=path + suffix)
    report.passed(scope, "files", "The action, its configuration, its code and the caller template exist")
    documents = {}
    for path, check in ((ACTION, "action"), (TEMPLATE, "template")):
        if texts[path] is not None:
            try:
                documents[path] = parse_yaml(texts[path])
            except YamlError as error:
                report.fail(scope, check, f"Cannot parse: {error}", file=path + suffix, line=error.line)
    if TEMPLATE in documents:
        steps = list(policy_steps(documents[TEMPLATE]))
        if len(steps) != 1 or steps[0][1].value["uses"].value != f"{ACTION_REF}@{PLACEHOLDER}" or texts[TEMPLATE].count(PLACEHOLDER) != 1:
            report.fail(scope, "template", f"Expected exactly one step using {ACTION_REF}@{PLACEHOLDER}", file=TEMPLATE + suffix)
        else:
            contract["template"] = documents[TEMPLATE]
            start = child(child(steps[0][1], "with"), "start")
            contract["start"] = start.value if start else None
            report.passed(scope, "template", "The caller template has one placeholder for the pin", file=TEMPLATE + suffix)
    if ACTION in documents:
        check_action(report, scope, documents[ACTION], texts[ACTION], ACTION + suffix, contract)
    if texts[POLICY] is not None:
        allowed = re.search(r"assignmentPilot\s*&&\s*\[([^\]]*)\]\.includes\(repository", texts[POLICY])
        contract["pilot_repositories"] = re.findall(r"'([^']+)'", allowed[1]) if allowed else None
        if texts[CONFIG] is not None:
            contract["config"] = check_config(report, scope, CONFIG + suffix, texts[CONFIG], texts[POLICY])
    return contract


def check_action(report, scope, document, text, file, contract):
    inputs = child(document, "inputs")
    if not inputs or not isinstance(inputs.value, dict):
        report.fail(scope, "action", "No inputs declared", file=file, key="inputs")
        return
    contract["inputs"] = inputs.value
    for name, declared in inputs.value.items():
        key = f"inputs.{name}"
        required, default = child(declared, "required"), child(declared, "default")
        if required and required.value not in ("true", "false"):
            report.fail(scope, "action", "'required' must be true or false", file=file, line=required.line, key=key)
        if not required or required.value != "true":
            problem = input_problem(name, default.value if default else None, None) if default or name in {"assignment-pilot", "github-token"} else None
            if problem:
                report.add(problem[0], scope, "action", f"Default: {problem[1]}", file=file,
                           line=(default or declared).line, key=key)
    used = set(re.findall(r"\$\{\{\s*inputs\.([\w-]+)", text))
    for name in sorted(used ^ set(inputs.value)):
        message = "Used but not declared" if name in used else "Declared but never used, so callers' values are ignored"
        line = inputs.value[name].line if name in inputs.value else None
        report.fail(scope, "action", message, file=file, line=line, key=f"inputs.{name}")
    steps = child(child(document, "runs"), "steps")
    for step in steps.value if steps and isinstance(steps.value, list) else []:
        uses = child(step, "uses")
        if uses and not (isinstance(uses.value, str) and re.fullmatch(r"[^@\s]+@[0-9a-f]{40}", uses.value)):
            report.fail(scope, "action", f"{uses.value!r} is not pinned to a full commit SHA", file=file, line=uses.line, key="uses")
    report.passed(scope, "action", "Inputs, defaults and nested pins are valid", file=file)


# --- Git --------------------------------------------------------------------

def git(root, *args):
    """Run a read-only Git query; lazy fetching is off so that it stays offline."""
    environment = {**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_OPTIONAL_LOCKS": "0"}
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True, env=environment, check=False)


def decode(content):
    try:
        return content.decode("utf-8")
    except UnicodeDecodeError:
        return None


def file_reader(root):
    def read(path):
        try:
            return decode((root / path).read_bytes())
        except OSError:
            return None
    return read


def commit_reader(root, commit):
    def read(path):
        result = git(root, "show", f"{commit}:{path}")
        return decode(result.stdout) if result.returncode == 0 else None
    return read


# --- The calling repository -------------------------------------------------

def check_pin(report, root, main_ref, uses, file):
    """Return the pinned commit if it is valid and available in the shared checkout."""
    where = {"file": file, "line": uses.line, "key": "uses"}
    reference, _, pin = uses.value.partition("@")
    if reference != ACTION_REF:
        report.fail(REPOSITORY, "pin", f"{reference!r} must be written as {ACTION_REF!r}", **where)
    if not FULL_SHA.fullmatch(pin):
        if not pin:
            problem = "No commit given"
        elif pin == PLACEHOLDER:
            problem = f"{PLACEHOLDER} was not replaced"
        elif re.fullmatch(r"[0-9a-fA-F]{7,}", pin):
            problem = f"{pin!r} is not a full lowercase 40-character SHA"
        else:
            problem = f"{pin!r} is a mutable or malformed reference"
        report.fail(REPOSITORY, "pin", f"{problem}; pin a full commit SHA", **where)
        return None
    if git(root, "cat-file", "-e", f"{pin}^{{commit}}").returncode:
        report.fail(REPOSITORY, "pin", f"Commit {pin} is not in the shared checkout; fetch it or correct the pin", **where)
        return None
    main = git(root, "rev-parse", "--verify", "--quiet", "--end-of-options", f"{main_ref}^{{commit}}")
    if main.returncode:
        report.fail(REPOSITORY, "pin", f"Cannot resolve {main_ref!r} to verify the pin; fetch it or pass --main-ref", **where)
        return pin
    main_commit = main.stdout.decode().strip()
    if git(root, "merge-base", "--is-ancestor", pin, main_commit).returncode:
        report.fail(REPOSITORY, "pin", f"Commit {pin} is not on {main_ref} in the shared checkout; the history must be complete and current", **where)
    else:
        pinned, current = commit_reader(root, pin), commit_reader(root, main_commit)
        if any(pinned(path) != current(path) for path in (ACTION, CONFIG, POLICY)):
            report.warn(REPOSITORY, "pin", f"{main_ref} has a different version of the action", **where)
    return pin


def check_inputs(report, step, contract, repository, file):
    values = child(step, "with")
    given = values.value if values and isinstance(values.value, dict) else {}
    if values and values.value is not None and not isinstance(values.value, dict):
        report.fail(REPOSITORY, "inputs", "Must be a mapping", file=file, line=values.line, key="with")
    for name, declared in contract["inputs"].items():
        required = child(declared, "required")
        if required and required.value == "true" and name not in given:
            report.fail(REPOSITORY, "inputs", "Missing required input", file=file, line=step.line, key=f"with.{name}")
    for name, node in given.items():
        where = {"file": file, "line": node.line, "key": f"with.{name}"}
        if name not in contract["inputs"]:
            report.fail(REPOSITORY, "inputs", "The pinned action does not support this input and would ignore it", **where)
        elif problem := input_problem(name, node.value, contract["start"]):
            report.add(problem[0], REPOSITORY, "inputs", problem[1], **where)
        elif name == "assignment-pilot" and node.value == "true" and repository.lower() not in (contract["pilot_repositories"] or []):
            report.fail(REPOSITORY, "inputs", f"The pinned action does not offer the pilot to {repository}; the default rules would apply silently", **where)
    report.passed(REPOSITORY, "inputs", "Inputs match the pinned action", file=file)


def differences(expected, actual, path, line):
    """(path, line, message) for every difference from the template, except the step's pin and inputs."""
    if isinstance(expected, dict) and isinstance(actual, dict):
        for key in [*expected, *(k for k in actual if k not in expected)]:
            inner = f"{path}.{key}" if path else key
            if re.fullmatch(r"jobs\.policy\.steps\[0\]\.(uses|with)", inner):
                continue
            if key not in actual:
                yield inner, line, "Missing; the template sets it"
            elif key not in expected:
                yield inner, actual[key].line, "Not in the template"
            else:
                yield from differences(expected[key].value, actual[key].value, inner, actual[key].line)
    elif isinstance(expected, list) and isinstance(actual, list):
        if all(isinstance(n.value, str) for n in expected + actual):
            wanted, found = {n.value for n in expected}, {n.value for n in actual}
            for item in sorted(wanted ^ found):
                yield path, line, f"{item!r} is {'missing' if item in wanted else 'not in the template'}"
            return
        for index, (one, other) in enumerate(zip(expected, actual)):
            yield from differences(one.value, other.value, f"{path}[{index}]", other.line)
        if len(expected) != len(actual):
            yield path, line, f"Has {len(actual)} entries; the template has {len(expected)}"
    elif isinstance(expected, str) and isinstance(actual, str):
        if expected.split() != actual.split():
            yield path, line, f"{' '.join(actual.split())!r} differs from the template's {' '.join(expected.split())!r}"
    elif expected != actual and not (path.startswith("on.") and not expected and not actual):
        yield path, line, "Has a different type from the template"


def check_labels(report, config, snapshot):
    """`snapshot` is the output of `gh api repos/OWNER/NAME/labels`: JSON arrays or objects."""
    file = str(snapshot)
    names, decoder = [], json.JSONDecoder()
    try:
        text = snapshot.read_text(encoding="utf-8").strip()
        if not text:
            raise ValueError("the file is empty")
        while text:
            page, end = decoder.raw_decode(text)
            for label in page if isinstance(page, list) else [page]:
                if not isinstance(label, dict) or not isinstance(label.get("name"), str):
                    raise ValueError("every label needs a 'name'")
                names.append(label["name"])
            text = text[end:].strip()
    except (OSError, ValueError) as error:
        report.fail(REPOSITORY, "labels", f"Cannot read the label list: {error}", file=file)
        return

    def simplify(name):
        return re.sub(r"[\W_]+", "", name).casefold()
    for key, label in configured_labels(config):
        if label in names:
            continue
        similar = [name for name in names if simplify(name) and simplify(name) == simplify(label)]
        add = report.warn if key == "beginnerLabels" else report.fail
        if similar:
            add(REPOSITORY, "labels", f"Misconfigured label: found {', '.join(map(repr, similar))}, but the policy only matches {label!r} exactly", file=file, key=key)
        else:
            add(REPOSITORY, "labels", f"Missing label {label!r}", file=file, key=key)
    report.passed(REPOSITORY, "labels", "Every label used by the policy exists", file=file)


def check_start(report, value):
    if problem := start_problem(value):
        report.fail(REPOSITORY, "start", f"{value!r} {problem}", key="CONTRIBUTION_POLICY_START")
    elif datetime.strptime(value[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc) > datetime.now(timezone.utc):
        report.warn(REPOSITORY, "start", f"{value} is in the future; the policy does nothing until then", key="CONTRIBUTION_POLICY_START")
    report.passed(REPOSITORY, "start", f"{value} is a valid rollout timestamp", key="CONTRIBUTION_POLICY_START")


def check_repository(report, root, target, repository, main_ref, shared, labels=None, start=None):
    if not re.fullmatch(r"kubescape/[\w.-]+", repository, re.ASCII | re.IGNORECASE):
        report.fail(REPOSITORY, "repository", f"{repository!r} is not a kubescape repository; the job only runs there")
    workflows = target / ".github/workflows"
    for path in sorted([*workflows.glob("*.yaml"), *workflows.glob("*.yml")]):
        file = path.relative_to(target).as_posix()
        if file == CALLER:
            continue
        text = file_reader(target)(file)
        if text is None:
            report.fail(REPOSITORY, "workflow", "Unreadable file", file=file)
            continue
        for number, line in enumerate(text.splitlines(), 1):
            uses = re.match(r"""\s*(?:-\s+)?["']?uses["']?\s*:\s*["']?([^\s"'#]+)""", line)
            if uses and uses[1].split("@")[0].lower() == ACTION_REF:
                report.warn(REPOSITORY, "workflow", f"Also runs the policy; only {CALLER} is expected to", file=file, line=number)
                check_pin(report, root, main_ref, Node(uses[1], number), file)
    contract = shared
    text = file_reader(target)(CALLER)
    if text is None:
        report.fail(REPOSITORY, "workflow", "Missing or unreadable caller workflow", file=CALLER)
    else:
        try:
            document = parse_yaml(text)
        except YamlError as error:
            report.fail(REPOSITORY, "workflow", f"Cannot parse: {error}", file=CALLER, line=error.line)
        else:
            steps = list(policy_steps(document))
            if not steps:
                report.fail(REPOSITORY, "workflow", f"No step uses {ACTION_REF}", file=CALLER)
            for _, step in steps:
                pin = check_pin(report, root, main_ref, step.value["uses"], CALLER)
                contract = pinned_contract(report, root, pin, shared) if pin else shared
                if contract["inputs"] is not None:
                    check_inputs(report, step, contract, repository, CALLER)
            if steps:
                report.passed(REPOSITORY, "pin", "Pinned to a commit on the shared main branch", file=CALLER)
            if contract["template"] is not None:
                for path, line, message in differences(contract["template"], document, "", 1):
                    add = report.warn if ADJUSTABLE.fullmatch(path) else report.fail
                    add(REPOSITORY, "workflow", message, file=CALLER, line=line, key=path)
                report.passed(REPOSITORY, "workflow", "Triggers, permissions, concurrency and steps match the template", file=CALLER)
    if labels is None:
        report.warn(REPOSITORY, "labels", "Not checked; pass --labels")
    elif contract["config"] is not None:
        check_labels(report, contract["config"], labels)
    else:
        report.fail(REPOSITORY, "labels", "Not checked because the policy configuration is invalid")
    if start is None:
        report.warn(REPOSITORY, "start", "Not checked; pass --start", key="CONTRIBUTION_POLICY_START")
    else:
        check_start(report, start)


def pinned_contract(report, root, pin, shared):
    """What the caller really runs: the action at its pin, not the one in the checkout."""
    pinned, local = commit_reader(root, pin), file_reader(root)
    if all(pinned(path) == local(path) for path in (ACTION, CONFIG, POLICY, TEMPLATE)):
        return shared
    return load_contract(report, REPOSITORY, pinned, f"@{pin[:12]}")


# --- Command line -----------------------------------------------------------

def printable(text):
    """Keep file content from injecting terminal escapes or extra lines."""
    return "".join(c if c.isprintable() else repr(c)[1:-1] for c in text)


def render(report):
    for finding in report.findings:
        place = finding["file"] or ""
        if finding["line"]:
            place += f":{finding['line']}"
        if finding["key"]:
            place += f" ({finding['key']})"
        prefix = f"{finding['level']} [{finding['scope']}/{finding['check']}]"
        yield printable(" ".join(part for part in (prefix, place.strip() + ":" if place else "", finding["message"]) if part))
    yield f"{report.count('PASS')} passed, {report.count('WARN')} warnings, {report.count('FAIL')} blocking"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--shared", type=Path, default=ROOT, help="kubescape/workflows checkout (default: this one)")
    parser.add_argument("--main-ref", default="origin/main", help="ref of kubescape/workflows main in that checkout (default: origin/main)")
    parser.add_argument("--target", type=Path, help="checkout of the repository that calls the policy")
    parser.add_argument("--repository", help="its full name, such as kubescape/kubevuln")
    parser.add_argument("--labels", type=Path, help="its labels, saved from: gh api --paginate repos/OWNER/NAME/labels")
    parser.add_argument("--start", help="its CONTRIBUTION_POLICY_START value")
    parser.add_argument("--json", action="store_true", help="print JSON instead of text")
    args = parser.parse_args(argv)
    if bool(args.target) != bool(args.repository):
        parser.error("--target and --repository must be used together")
    if not args.target and (args.labels is not None or args.start is not None):
        parser.error("--labels and --start need --target and --repository")
    for directory in filter(None, (args.shared, args.target)):
        if not directory.is_dir():
            parser.error(f"not a directory: {directory}")

    report = Report()
    shared = load_contract(report, SHARED, file_reader(args.shared))
    if args.target:
        check_repository(report, args.shared, args.target, args.repository, args.main_ref, shared, args.labels, args.start)
    blocking = report.count("FAIL")
    if args.json:
        print(json.dumps({"ok": not blocking, "passed": report.count("PASS"), "warnings": report.count("WARN"),
                          "blocking": blocking, "findings": report.findings}, indent=2))
    else:
        print("\n".join(render(report)))
    return 1 if blocking else 0


if __name__ == "__main__":
    sys.exit(main())
