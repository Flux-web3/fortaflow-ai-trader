"""The only module in this tree permitted to import the ``MetaTrader5`` package.

THE RULE
--------
FortaFlow is structurally read-only against a trader's MetaTrader 5 terminal. It
must never place, modify or cancel an order, never move funds, never change an
account setting, never start a strategy. That guarantee is not a UI decision and
it is not a policy document: it is this file. Every other module in the
connector imports its terminal access *from here*, by name, and
``connector/tests/test_readonly.py`` fails the build if any of them imports
``MetaTrader5`` directly.

The package exposes 32 functions. Exactly one of them mutates trading state:
``order_send``. It places, modifies and closes orders, and it is not in the
allowlist below. It never will be.

WHY THE HARMLESS ONES ARE EXCLUDED TOO
--------------------------------------
``order_check``, ``order_calc_margin`` and ``order_calc_profit`` are
evaluation-only. They compute what *would* happen; they change nothing. They are
still excluded.

The reason is not that they are dangerous. It is that an allowlist which admits
trading-adjacent calls because someone judged them harmless has stopped being an
allowlist and become a code review. The next contributor inherits the judgement,
not the rule, and "this one is read-only too" is precisely the argument that
lands ``order_send`` in the tree six months from now. The line is drawn where it
can be checked mechanically: no function whose name begins with ``order_`` other
than ``orders_get`` / ``orders_total``, and nothing that writes.

``login`` is excluded for a different reason. The connector holds no MT5
credentials at all -- see the credential model in ``README.md``. It calls
``initialize()`` with no arguments and attaches to the terminal session the
trader authenticated themselves, then verifies it got the expected account by
*reading* ``account_info().login``. A connector that could call ``.login(`` would
need somewhere to keep a password, and the whole point is that there is nowhere,
because there is no password. Excluding it keeps that true by construction.

Three more functions are read-shaped and still excluded, because they mutate
terminal-local state rather than trading state: ``symbol_select`` (changes the
trader's Market Watch), ``market_book_add`` and ``market_book_release``
(subscribe/unsubscribe a depth-of-market feed). ``market_book_get`` goes with
them -- it is useless without the subscription that ``market_book_add`` creates,
so admitting it would only be a foothold. The ``copy_rates_*`` / ``copy_ticks_*``
family is excluded as out of scope: it returns market history, and account sync
does not need market history. Add it when a requirement justifies it, with a
test that says why.

IF YOU ARE HERE TO ADD ONE WRITE
--------------------------------
You cannot get it past ``connector/tests/test_readonly.py`` by editing this
file, and you should not try to get it past by editing that file either. If
FortaFlow genuinely needs to act on a trader's account, that is a product
decision with a threat model attached, not a one-line diff -- and it does not
belong in the component whose documented contract to the trader is that it can
only look.
"""

from __future__ import annotations

import MetaTrader5 as _terminal  # noqa: F401  -- the one permitted import

__all__ = [
    "ReadOnlyViolation",
    "TerminalApiMismatch",
    "ALLOWLIST",
    "initialize",
    "shutdown",
    "version",
    "last_error",
    "terminal_info",
    "account_info",
    "positions_get",
    "positions_total",
    "orders_get",
    "orders_total",
    "history_deals_get",
    "history_deals_total",
    "history_orders_get",
    "history_orders_total",
    "symbol_info",
    "symbol_info_tick",
    "symbols_get",
    "symbols_total",
]


class ReadOnlyViolation(AttributeError):
    """Raised when code reaches for a terminal function that is not allowlisted."""


class TerminalApiMismatch(RuntimeError):
    """Raised when an allowlisted name is absent from the installed package."""


#: The complete set of terminal functions this connector may call. Deny by
#: default: anything absent -- including functions MetaQuotes adds in a future
#: release -- is unreachable through this module.
ALLOWLIST = frozenset(
    {
        "initialize",
        "shutdown",
        "version",
        "last_error",
        "terminal_info",
        "account_info",
        "positions_get",
        "positions_total",
        "orders_get",
        "orders_total",
        "history_deals_get",
        "history_deals_total",
        "history_orders_get",
        "history_orders_total",
        "symbol_info",
        "symbol_info_tick",
        "symbols_get",
        "symbols_total",
    }
)


def _bind(name: str):
    """Resolve one allowlisted function off the package, or refuse."""
    if name not in ALLOWLIST:
        raise ReadOnlyViolation(
            f"{name!r} is not in the FortaFlow read-only allowlist. "
            "See the module docstring before changing this."
        )
    fn = getattr(_terminal, name, None)
    if not callable(fn):
        raise TerminalApiMismatch(
            f"the installed MetaTrader5 package has no callable {name!r}; "
            "the connector will not run against an API it cannot verify"
        )
    return fn


initialize = _bind("initialize")
shutdown = _bind("shutdown")
version = _bind("version")
last_error = _bind("last_error")
terminal_info = _bind("terminal_info")
account_info = _bind("account_info")
positions_get = _bind("positions_get")
positions_total = _bind("positions_total")
orders_get = _bind("orders_get")
orders_total = _bind("orders_total")
history_deals_get = _bind("history_deals_get")
history_deals_total = _bind("history_deals_total")
history_orders_get = _bind("history_orders_get")
history_orders_total = _bind("history_orders_total")
symbol_info = _bind("symbol_info")
symbol_info_tick = _bind("symbol_info_tick")
symbols_get = _bind("symbols_get")
symbols_total = _bind("symbols_total")


def __getattr__(name: str):
    """Deny by default, so ``mt5_readonly.<anything else>`` cannot resolve."""
    raise ReadOnlyViolation(
        f"{name!r} is not exported by fortaflow_connector.mt5_readonly. "
        "This module re-exports read-only terminal functions by explicit name; "
        "it is not a passthrough to the MetaTrader5 package."
    )
