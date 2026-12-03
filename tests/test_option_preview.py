"""Previewing each clarifying option's result on copies of its inputs.

The summary tests run without a kernel. The kernel tests start real preview
kernels and are skipped when pandas, jupyter-client, or ipykernel is missing.
"""

import importlib.util
import unittest

from jupyter_ai_first.option_preview import (
    bootstrap_code,
    capture_inputs,
    describe_change,
    preview_options,
    summarize_namespace,
)

HAS_PANDAS = importlib.util.find_spec("pandas") is not None
HAS_KERNEL = all(importlib.util.find_spec(name) for name in ("pandas", "jupyter_client", "ipykernel"))

if HAS_PANDAS:
    import numpy as np
    import pandas as pd


def _survey():
    return pd.DataFrame({"age": [31, np.nan, 45], "score": [0.5, 0.7, np.nan]})


@unittest.skipUnless(HAS_PANDAS, "pandas is not installed")
class ChangeNoteTests(unittest.TestCase):
    def test_note_counts_removed_rows(self):
        before = _survey()
        self.assertEqual(describe_change(before, before.dropna()), "Removes 2 of 3 rows; missing values 2 → 0")

    def test_note_counts_filled_values(self):
        before = _survey()
        self.assertEqual(describe_change(before, before.fillna(0)), "Fills 2 missing values")

    def test_note_reports_columns_and_no_change(self):
        before = _survey()
        self.assertEqual(describe_change(before, before.assign(flag=1)), "Adds column flag")
        self.assertEqual(describe_change(before, before.drop(columns=["score"])), "Drops column score; missing values 2 → 1")
        self.assertEqual(describe_change(before, before.copy()), "No change to the data")
        self.assertEqual(describe_change(before, before * 2), "Changes 4 values in age, score")
        clipped = before.assign(age=before["age"].clip(upper=40))
        self.assertEqual(describe_change(before, clipped), "Changes 1 value in age")


@unittest.skipUnless(HAS_PANDAS, "pandas is not installed")
class SummaryTests(unittest.TestCase):
    def _namespace(self, **values):
        original = _survey()
        return {"__aif_originals": {"df": original}, "df": original.copy(), **values}

    def test_declared_output_is_preferred(self):
        namespace = self._namespace(data=_survey().dropna())

        summary = summarize_namespace(namespace, None, declared_outputs=["data"], assigned=["data"])

        self.assertEqual(summary["result"], "data")
        self.assertEqual(summary["baseline"], "df")
        self.assertEqual(summary["shape"], [1, 2])
        self.assertEqual(summary["note"], "Removes 2 of 3 rows; missing values 2 → 0")
        self.assertEqual(summary["rows"], [["0", "31.0", "0.5"]])

    def test_input_changed_in_place_is_found(self):
        namespace = self._namespace()
        namespace["df"].dropna(inplace=True)

        summary = summarize_namespace(namespace, None)

        self.assertEqual(summary["result"], "df")
        self.assertEqual(summary["missing_total"], 0)

    def test_last_expression_is_used_when_nothing_is_assigned(self):
        summary = summarize_namespace(self._namespace(), _survey().head(1))

        self.assertEqual(summary["result"], "last expression")
        self.assertEqual(summary["missing_columns"], {})

    def test_missing_values_are_listed_per_column(self):
        namespace = self._namespace(out=_survey())

        summary = summarize_namespace(namespace, None, assigned=["out"])

        self.assertEqual(summary["missing_columns"], {"age": 1, "score": 1})
        self.assertIn("NaN", summary["rows"][1])

    def test_no_dataframe_result_is_reported_not_invented(self):
        self.assertEqual(summarize_namespace({"__aif_originals": {}, "x": 3}, 3, assigned=["x"]), {"result": None})

    def test_sampled_input_is_named_on_the_card(self):
        namespace = self._namespace(data=_survey())

        summary = summarize_namespace(namespace, None, assigned=["data"], sampled={"df": 52340})

        self.assertEqual(summary["sample"], {"name": "df", "rows": 3, "total_rows": 52340})


@unittest.skipUnless(HAS_PANDAS, "pandas is not installed")
class CaptureTests(unittest.TestCase):
    def test_large_frames_are_sampled_and_namespace_is_untouched(self):
        big = pd.DataFrame({"x": range(2500)})
        namespace = {"df": big, "pd": pd}

        inputs = capture_inputs(namespace, ["df", "pd", "missing_name"], sample_rows=1000)

        self.assertEqual(inputs.sampled, {"df": 2500})
        self.assertEqual(inputs.imports, ["import pandas as pd"])
        self.assertIs(namespace["df"], big)
        self.assertEqual(len(big), 2500)
        self.assertIn("globals().update", bootstrap_code(inputs))

    def test_sample_is_random_not_the_first_rows(self):
        # Missing values only at the end: a head() sample would hide them.
        df = pd.DataFrame({"x": [1.0] * 4980 + [np.nan] * 20})

        inputs = capture_inputs({"df": df}, ["df"], sample_rows=1000)
        import pickle
        sample = pickle.loads(inputs.blob)["df"]

        self.assertEqual(len(sample), 1000)
        self.assertTrue(sample.index.is_monotonic_increasing)
        self.assertGreater(int(sample["x"].isna().sum()), 0)

    def test_notebook_defined_functions_are_reported(self):
        def helper(frame):
            return frame

        helper.__module__ = "__main__"
        inputs = capture_inputs({"helper": helper}, ["helper"])

        self.assertIn("defined in the notebook", inputs.problems["helper"])


@unittest.skipUnless(HAS_KERNEL, "pandas, jupyter-client, or ipykernel is not installed")
class KernelPreviewTests(unittest.TestCase):
    """Starts one real preview kernel per option."""

    def test_each_option_runs_on_its_own_copy(self):
        df = _survey()
        namespace = {"df": df, "pd": pd}
        results = {}

        preview_options(
            [
                "df.dropna(inplace=True)\ndata = df",
                "data = df.fillna(0)",
                "data = df.nope()",
                "while True:\n    pass",
                None,
            ],
            namespace=namespace,
            declared_outputs=["data"],
            emit=lambda result: results.__setitem__(result["option"], result),
            timeout=5,
        )

        self.assertEqual(results[0]["status"], "ok")
        self.assertEqual(results[0]["note"], "Removes 2 of 3 rows; missing values 2 → 0")
        self.assertEqual(results[1]["status"], "ok")
        self.assertEqual(results[1]["note"], "Fills 2 missing values")
        self.assertEqual(results[2]["status"], "error")
        self.assertIn("AttributeError", results[2]["error"])
        self.assertEqual(results[3]["status"], "timeout")
        self.assertEqual(results[4]["status"], "skipped")
        # The notebook's own objects are untouched by every option.
        self.assertIs(namespace["df"], df)
        self.assertEqual(df.shape, (3, 2))
        self.assertEqual(int(df.isna().sum().sum()), 2)
        self.assertNotIn("data", namespace)


if __name__ == "__main__":
    unittest.main()
