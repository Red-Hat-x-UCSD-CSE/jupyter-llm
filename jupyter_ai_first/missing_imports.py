"""Add imports a model forgot for well-known module aliases.

Small local models often write ``np.mean(...)`` assuming numpy is already
loaded. This checks, without running the code, for a short list of
conventional aliases that the cell uses but neither the cell nor the notebook
defines, and adds the import at the top. Anything else is left alone.
"""

from __future__ import annotations

import ast
from typing import Iterable

KNOWN_ALIASES = {
    "math": "import math",
    "np": "import numpy as np",
    "pd": "import pandas as pd",
    "plt": "import matplotlib.pyplot as plt",
    "random": "import random",
    "sns": "import seaborn as sns",
    "statistics": "import statistics",
}


def add_missing_imports(code: str, *, available: Iterable[str]) -> tuple[str, list[str]]:
    """Return the code with missing alias imports prepended, and those import lines."""

    try:
        tree = ast.parse(code)
    except SyntaxError:
        return code, []
    used: set[str] = set()
    bound: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            (used if isinstance(node.ctx, ast.Load) else bound).add(node.id)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            bound.update((alias.asname or alias.name).split(".")[0] for alias in node.names)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bound.add(node.name)
        elif isinstance(node, ast.arg):
            bound.add(node.arg)
    missing = sorted((used & KNOWN_ALIASES.keys()) - bound - set(available))
    added = sorted(KNOWN_ALIASES[name] for name in missing)
    return ("\n".join([*added, code]) if added else code), added
