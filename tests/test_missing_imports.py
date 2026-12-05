import unittest

from jupyter_ai_first.missing_imports import add_missing_imports
from jupyter_ai_first.providers import CellRevision, refinement_payload


class AddMissingImportsTests(unittest.TestCase):
    def test_adds_numpy_when_np_is_used_but_never_imported(self):
        code, added = add_missing_imports("average = np.mean(xs)", available=set())
        self.assertEqual(code, "import numpy as np\naverage = np.mean(xs)")
        self.assertEqual(added, ["import numpy as np"])

    def test_leaves_code_alone_when_the_cell_imports_it(self):
        source = "import numpy as np\naverage = np.mean(xs)"
        self.assertEqual(add_missing_imports(source, available=set()), (source, []))

    def test_leaves_code_alone_when_an_earlier_cell_defined_it(self):
        self.assertEqual(add_missing_imports("x = pd.Series([1])", available={"pd"}), ("x = pd.Series([1])", []))

    def test_adds_several_in_a_stable_order(self):
        code, added = add_missing_imports("plt.plot(np.arange(3))\nprint(math.pi)", available=set())
        self.assertEqual(added, ["import math", "import matplotlib.pyplot as plt", "import numpy as np"])
        self.assertTrue(code.endswith("plt.plot(np.arange(3))\nprint(math.pi)"))

    def test_unknown_names_and_attributes_are_not_touched(self):
        self.assertEqual(add_missing_imports("df.np = foo.bar()", available=set()), ("df.np = foo.bar()", []))

    def test_name_assigned_in_the_cell_is_not_imported(self):
        self.assertEqual(add_missing_imports("np = 3\nprint(np)", available=set()), ("np = 3\nprint(np)", []))

    def test_unparsable_code_is_returned_unchanged(self):
        self.assertEqual(add_missing_imports("np.mean(", available=set()), ("np.mean(", []))


class RefinementPayloadImportTests(unittest.TestCase):
    def test_payload_adds_import_and_says_so(self):
        payload = refinement_payload(CellRevision(code="average = np.mean(xs)", summary="Use numpy."), available=set())
        self.assertEqual(payload["code"], "import numpy as np\naverage = np.mean(xs)")
        self.assertEqual(payload["summary"], "Use numpy. Added import numpy as np.")

    def test_payload_without_namespace_is_unchanged(self):
        payload = refinement_payload(CellRevision(code="average = np.mean(xs)", summary="Use numpy."))
        self.assertEqual(payload["code"], "average = np.mean(xs)")


if __name__ == "__main__":
    unittest.main()
