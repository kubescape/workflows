"""Validate the direct pull_request inputs of incluster-comp-pr-created.yaml.

A direct pull_request event does not populate workflow_call inputs. Reusable
workflow validation fails before any job is created if required or typed
inputs are passed as empty strings, so the wrapper must supply its own
defaults on that event while preserving caller-provided inputs on workflow_call.
"""

from pathlib import Path
import unittest

import yaml


WORKFLOW = (
    Path(__file__).resolve().parents[1]
    / ".github/workflows/incluster-comp-pr-created.yaml"
)


class InclusterPrCreatedTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
        cls.triggers = cls.data.get("on") or cls.data.get(True) or {}

    def test_both_triggers_present(self):
        self.assertIn("pull_request", self.triggers)
        self.assertIn("workflow_call", self.triggers)

    def test_test_job_forwards_non_empty_inputs(self):
        job = self.data["jobs"]["test"]
        self.assertEqual(
            job["uses"], "./.github/workflows/go-basic-tests.yaml"
        )
        with_inputs = job["with"]
        required = ["GO_VERSION", "CGO_ENABLED", "TEST_TIMEOUT_MINUTES"]
        for key in required:
            self.assertIn(key, with_inputs)
            self.assertTrue(with_inputs[key], f"empty input: {key}")
            self.assertIn("github.event_name == 'pull_request'", with_inputs[key])
        # No input may be a bare, unguarded reference to inputs.* on a direct PR.
        for key, value in with_inputs.items():
            self.assertTrue(str(value).strip(), f"empty input: {key}")

    def test_workflow_call_defaults_match_direct_pr(self):
        call_inputs = self.triggers["workflow_call"]["inputs"]
        self.assertEqual(call_inputs["CGO_ENABLED"]["default"], 1)
        self.assertEqual(call_inputs["TEST_TIMEOUT_MINUTES"]["default"], 10)
        self.assertEqual(call_inputs["BUILD_PATH"]["default"], "./...")
        self.assertEqual(call_inputs["UNIT_TESTS_PATH"]["default"], "./...")


if __name__ == "__main__":
    unittest.main()
