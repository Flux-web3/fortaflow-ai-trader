"""The read-only guard. This test is a build gate, not a unit test.

It walks every ``*.py`` file under ``connector/`` and fails if:

* ``MetaTrader5`` is imported anywhere except ``mt5_readonly.py``;
* a forbidden trading symbol appears in code (comments and the allowlist
  module's own exclusion docstring are the only permitted places).

It closes a real gap. ``tests/architecture/testability.test.ts`` already fails a
build where a mutating verb shares a line with a trading path, but it walks only
``supabase/functions/integrations/`` and therefore cannot see Python. This is the
Python half of that guard.

Note how the forbidden strings below are spelled: split across adjacent literals,
so this file contains no forbidden substring and needs no exemption from its own
scan. Do not "tidy" them into single literals.
"""

from __future__ import annotations

import ast
import io
import sys
import tokenize
import unittest
from pathlib import Path

CONNECTOR_ROOT = Path(__file__).resolve().parent.parent
WRAPPER = CONNECTOR_ROOT / "fortaflow_connector" / "mt5_readonly.py"
PACKAGE = "MetaTrader" "5"

#: Symbols that must not appear in connector code at all.
FORBIDDEN = (
    "order" "_send",
    "order" "_check",
    "order" "_calc_margin",
    "order" "_calc_profit",
    "." "login(",
)


def python_files() -> list[Path]:
    return sorted(
        p
        for p in CONNECTOR_ROOT.rglob("*.py")
        if "__pycache__" not in p.parts and ".venv" not in p.parts
    )


def blank_comments(source: str) -> list[str]:
    """Return source lines with every ``#`` comment blanked out in place."""
    lines = source.splitlines()
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
    except (tokenize.TokenError, IndentationError, SyntaxError):
        return lines
    for tok in tokens:
        if tok.type != tokenize.COMMENT:
            continue
        row, col = tok.start
        line = lines[row - 1]
        lines[row - 1] = line[:col] + " " * (len(line) - col)
    return lines


def module_docstring_span(source: str) -> tuple[int, int] | None:
    """1-based inclusive line span of the module docstring, if there is one."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return None
    if not tree.body:
        return None
    first = tree.body[0]
    if not isinstance(first, ast.Expr) or not isinstance(first.value, ast.Constant):
        return None
    if not isinstance(first.value.value, str):
        return None
    return first.value.lineno, (first.value.end_lineno or first.value.lineno)


class ReadOnlyGuard(unittest.TestCase):
    def setUp(self) -> None:
        self.files = python_files()
        self.assertTrue(self.files, f"no python files found under {CONNECTOR_ROOT}")
        self.assertTrue(WRAPPER.exists(), f"the allowlist wrapper is missing: {WRAPPER}")

    def test_only_the_wrapper_imports_the_package(self) -> None:
        offenders: list[str] = []
        for path in self.files:
            source = path.read_text(encoding="utf-8")
            lines = blank_comments(source)
            for number, line in enumerate(lines, start=1):
                hit = f"import {PACKAGE}" in line or f"from {PACKAGE}" in line
                dynamic = "import_module" in line and PACKAGE in line
                if not (hit or dynamic):
                    continue
                if path == WRAPPER and hit:
                    continue
                offenders.append(f"{path.relative_to(CONNECTOR_ROOT)}:{number}: {line.strip()}")
        self.assertEqual(
            [],
            offenders,
            "only fortaflow_connector/mt5_readonly.py may import the terminal package; "
            "import the read-only wrapper instead:\n  " + "\n  ".join(offenders),
        )

    def test_no_forbidden_trading_symbols(self) -> None:
        offenders: list[str] = []
        for path in self.files:
            source = path.read_text(encoding="utf-8")
            lines = blank_comments(source)
            exempt = range(0)
            if path == WRAPPER:
                span = module_docstring_span(source)
                if span is not None:
                    exempt = range(span[0], span[1] + 1)
            for number, line in enumerate(lines, start=1):
                if number in exempt:
                    continue
                for symbol in FORBIDDEN:
                    if symbol in line:
                        offenders.append(
                            f"{path.relative_to(CONNECTOR_ROOT)}:{number}: {symbol!r}"
                        )
        self.assertEqual(
            [],
            offenders,
            "FortaFlow is structurally read-only; these symbols may appear only in a "
            "comment or in the allowlist wrapper's exclusion docstring:\n  "
            + "\n  ".join(offenders),
        )

    def test_allowlist_is_exactly_the_agreed_set(self) -> None:
        sys.modules.setdefault(PACKAGE, _StubTerminal())
        from fortaflow_connector import mt5_readonly

        self.assertEqual(
            {
                "initialize", "shutdown", "version", "last_error", "terminal_info",
                "account_info", "positions_get", "positions_total", "orders_get",
                "orders_total", "history_deals_get", "history_deals_total",
                "history_orders_get", "history_orders_total", "symbol_info",
                "symbol_info_tick", "symbols_get", "symbols_total",
            },
            set(mt5_readonly.ALLOWLIST),
        )
        for blocked in ("order" "_send", "login", "symbol_select", "copy_rates_range"):
            self.assertNotIn(blocked, mt5_readonly.ALLOWLIST)
            with self.assertRaises(mt5_readonly.ReadOnlyViolation):
                getattr(mt5_readonly, blocked)


class _StubTerminal:
    """Minimal stand-in so the wrapper imports on a machine with no terminal."""

    def __getattr__(self, name: str):
        return lambda *a, **k: None


if __name__ == "__main__":
    unittest.main()
