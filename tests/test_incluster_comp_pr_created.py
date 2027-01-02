"""Validate the direct pull_request inputs of incluster-comp-pr-created.yaml.

A direct pull_request event does not populate workflow_call inputs. Reusable
workflow validation fails before any job is created if required or typed
inputs are passed as empty strings, so the wrapper must supply its own
defaults only when inputs are empty while preserving caller-provided inputs,
including explicit numeric 0, even when the caller itself runs on pull_request.
"""

from pathlib import Path
import re
import unittest

import yaml


WORKFLOW = (
    Path(__file__).resolve().parents[1]
    / ".github/workflows/incluster-comp-pr-created.yaml"
)

FALLBACK_RE = re.compile(
    r"^\s*(?:format\('\{0\}',\s*)?inputs\.([A-Z0-9_]+)(?:\))?"
    r"\s*==\s*''\s*&&\s*(.+?)\s*\|\|\s*inputs\.\1\s*$"
)
FALSY_DEFAULT_RE = re.compile(
    r"^\s*inputs\.([A-Z0-9_]+)\s*\|\|\s*(.+?)\s*$"
)


def literal(token):
    token = token.strip()
    if token.startswith("'") and token.endswith("'"):
        return token[1:-1]
    return int(token)


def evaluate(value, inputs):
    """Evaluate the simple fallback expressions used by this wrapper."""
    expr = value.strip()
    if expr.startswith("${{") and expr.endswith("}}"):
        expr = expr[3:-2].strip()
    plain = re.fullmatch(r"inputs\.([A-Z0-9_]+)", expr)
    if plain:
        return inputs.get(plain.group(1), "")
    m = FALLBACK_RE.match(expr)
    if m:
        name, default = m.group(1), literal(m.group(2))
        value = inputs.get(name, "")
        if expr.startswith("format("):
            empty = format(value, "") == ""
        else:
            # GitHub loose equality: numeric 0 == '' is true, so unformatted
            # comparisons would clobber an explicit numeric 0.
            empty = value == "" or value == 0
        return default if empty else value
    m = FALSY_DEFAULT_RE.match(expr)
    if m:
        name, default = m.group(1), literal(m.group(2))
        value = inputs.get(name, "")
        return value if value else default
    return literal(expr) if expr.strip() else ""


class InclusterPrCreatedTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
        cls.triggers = cls.data.get("on") or cls.data.get(True) or {}
        cls.with_inputs = cls.data["jobs"]["test"]["with"]

    def forwarded(self, inputs, call=False):
        # workflow_call applies declared input defaults before the wrapper sees
        # them; a direct pull_request has no inputs at all.
        call_defaults = self.triggers["workflow_call"]["inputs"] if call else {}
        merged = {}
        for name in (
            "GO_VERSION",
            "GO111MODULE",
            "CGO_ENABLED",
            "UNIT_TESTS_PATH",
            "BUILD_PATH",
            "TEST_TIMEOUT_MINUTES",
            "TEST_PARALLELISM",
            "TEST_PACKAGE_PARALLELISM",
        ):
            if name in inputs:
                merged[name] = inputs[name]
            elif "default" in call_defaults.get(name, {}):
                merged[name] = call_defaults[name]["default"]
            else:
                merged[name] = ""
        return {
            key: evaluate(value, merged)
            for key, value in self.with_inputs.items()
            if not key.startswith("#")
        }

    def test_both_triggers_present(self):
        self.assertIn("pull_request", self.triggers)
        self.assertIn("workflow_call", self.triggers)
        job = self.data["jobs"]["test"]
        self.assertEqual(job["uses"], "./.github/workflows/go-basic-tests.yaml")

    def test_direct_pull_request_defaults(self):
        got = self.forwarded({}, call=False)
        self.assertEqual(got["GO_VERSION"], "1.19")
        self.assertEqual(got["CGO_ENABLED"], 1)
        self.assertEqual(got["TEST_TIMEOUT_MINUTES"], 10)
        # go.work at the repo root only includes ./testdata
        self.assertEqual(got["UNIT_TESTS_PATH"], "./testdata/.")
        self.assertEqual(got["BUILD_PATH"], "./testdata/.")
        self.assertEqual(got["TEST_PARALLELISM"], 0)
        self.assertEqual(got["TEST_PACKAGE_PARALLELISM"], 0)
        for key, value in got.items():
            # GO111MODULE is an optional untyped pass-through, not a required or
            # number-typed input, so an empty string is valid there.
            if key == "GO111MODULE":
                continue
            self.assertNotEqual(value, "", f"empty input forwarded: {key}")

    def test_workflow_call_caller_inputs_preserved(self):
        caller = {
            "GO_VERSION": "1.25",
            "CGO_ENABLED": 0,
            "UNIT_TESTS_PATH": "./pkg/...",
            "BUILD_PATH": "./cmd/...",
            "TEST_TIMEOUT_MINUTES": 30,
            "TEST_PARALLELISM": 4,
            "TEST_PACKAGE_PARALLELISM": 2,
        }
        got = self.forwarded(caller, call=True)
        self.assertEqual(got["GO_VERSION"], "1.25")
        self.assertEqual(got["CGO_ENABLED"], 0)
        self.assertEqual(got["TEST_TIMEOUT_MINUTES"], 30)
        self.assertEqual(got["UNIT_TESTS_PATH"], "./pkg/...")
        self.assertEqual(got["BUILD_PATH"], "./cmd/...")
        self.assertEqual(got["TEST_PARALLELISM"], 4)
        self.assertEqual(got["TEST_PACKAGE_PARALLELISM"], 2)

    def test_workflow_call_omitted_paths_keep_declared_defaults(self):
        got = self.forwarded({"GO_VERSION": "1.25"}, call=True)
        self.assertEqual(got["UNIT_TESTS_PATH"], "./...")
        self.assertEqual(got["BUILD_PATH"], "./...")

    def test_pull_request_caller_inputs_not_overwritten(self):
        # A called reusable workflow sees the caller's github.event_name, so
        # gating defaults on event_name would clobber these caller inputs.
        caller = {"GO_VERSION": "1.25", "CGO_ENABLED": 0, "TEST_TIMEOUT_MINUTES": 0}
        got = self.forwarded(caller, call=True)
        self.assertEqual(got["GO_VERSION"], "1.25")
        self.assertEqual(got["CGO_ENABLED"], 0)
        self.assertEqual(got["TEST_TIMEOUT_MINUTES"], 0)

    def test_workflow_call_defaults(self):
        call_inputs = self.triggers["workflow_call"]["inputs"]
        self.assertEqual(call_inputs["CGO_ENABLED"]["default"], 1)
        self.assertEqual(call_inputs["TEST_TIMEOUT_MINUTES"]["default"], 10)
        self.assertEqual(call_inputs["BUILD_PATH"]["default"], "./...")
        self.assertEqual(call_inputs["UNIT_TESTS_PATH"]["default"], "./...")


if __name__ == "__main__":
    unittest.main()
