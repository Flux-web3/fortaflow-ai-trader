"""Shared fakes: one fake terminal, one set of sample rows, one definition each.

Why this package exists
-----------------------
The connector's tests must pass on a machine with no ``MetaTrader5`` package --
that is the whole point of the platform marker in ``pyproject.toml``, and it is
how CI and every non-Windows developer machine runs. So the terminal is faked,
and it is faked *here* rather than once per test module, because a fake that
drifts between two files stops being a fake and becomes two different claims
about the same API.

THE ACCESS PATTERN IS THE POINT
-------------------------------
``adapters/mt5.py`` reads every field with ``getattr(source, attr, None)`` (see
``_map``), and the real ``MetaTrader5`` bindings return ``namedtuple`` rows. So the
sample rows below are real ``namedtuple`` types with the real field names. A fake
built on ``dict`` would pass ``dict``-shaped tests forever while the adapter --
which never subscripts anything -- read ``None`` from every field in production.
The rows are namedtuples for that reason, not for tidiness.

Two further shape details are deliberate:

* Field names match the MQL5 property names exactly (``time_msc``, ``position_by_id``,
  ``external_id``), because the adapter's specs are written in those names and a
  typo here would silently exercise the ``getattr`` default instead of the field.
* Absent-by-default is preserved: ``sl``/``tp``/``time_done``/``position_by_id``
  default to ``0`` / ``0.0``, which is how the terminal spells "unset". Tests that
  want a genuine value override it.

The fake offers exactly the eighteen allowlisted reads and nothing else. The one
mutating call MetaQuotes exposes is absent on purpose: ``mt5_readonly.py`` never
asks for it, so a fake that offered it would be modelling an API the connector is
built not to reach. (Its name is unwritable here anyway -- ``test_readonly.py``
scans this file too, and that is the guard working.)
"""

from __future__ import annotations

import importlib
import sys
from collections import namedtuple
from contextlib import contextmanager
from types import ModuleType
from typing import Any, Iterator

__all__ = [
    "TERMINAL_FUNCTIONS",
    "FakeTerminal",
    "terminal_installed",
    "AccountInfo",
    "TerminalInfo",
    "TradePosition",
    "TradeOrder",
    "TradeDeal",
    "account_row",
    "terminal_row",
    "position_row",
    "order_row",
    "deal_row",
    "EPOCH_SECONDS",
    "EPOCH_SECONDS_ISO",
    "MILLIS_FLOAT_ARTEFACT",
    "MILLIS_FLOAT_ARTEFACT_ISO",
]

#: Exactly the names ``mt5_readonly.ALLOWLIST`` binds. The fake module must offer
#: every one of them or ``_bind`` raises ``TerminalApiMismatch`` at import time --
#: which is the wrapper working correctly, and a confusing way to fail a test.
TERMINAL_FUNCTIONS = (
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
)

# --------------------------------------------------------------------------- #
# Time constants shared by the adapter tests.
# --------------------------------------------------------------------------- #

#: 2025-01-01T00:00:00Z, as the terminal's second-resolution ``time`` fields.
EPOCH_SECONDS = 1735689600
EPOCH_SECONDS_ISO = "2025-01-01T00:00:00Z"

#: A ``time_msc`` whose millisecond part survives integer arithmetic and does
#: *not* survive the obvious float one. ``divmod(n, 1000)`` yields 4 ms; the
#: ``int((n / 1000 - whole) * 1000)`` route yields 3 ms, because 1735689600.004 has
#: no exact binary representation. 992 of the 1000 millisecond offsets at this
#: second differ that way, so this is representative rather than cherry-picked.
MILLIS_FLOAT_ARTEFACT = 1735689600004
MILLIS_FLOAT_ARTEFACT_ISO = "2025-01-01T00:00:00.004000Z"


# --------------------------------------------------------------------------- #
# Row types. Field lists mirror the MetaTrader5 bindings' namedtuples.
# --------------------------------------------------------------------------- #

AccountInfo = namedtuple(
    "AccountInfo",
    "login trade_mode leverage limit_orders margin_so_mode trade_allowed trade_expert "
    "margin_mode currency_digits fifo_close balance credit profit equity margin "
    "margin_free margin_level margin_so_call margin_so_so margin_initial "
    "margin_maintenance assets liabilities commission_blocked name server currency "
    "company",
)

TerminalInfo = namedtuple(
    "TerminalInfo",
    "community_account connected trade_allowed build maxbars codepage name company path",
)

TradePosition = namedtuple(
    "TradePosition",
    "ticket time time_msc time_update time_update_msc type magic identifier reason "
    "volume price_open sl tp price_current swap profit symbol comment external_id",
)

TradeOrder = namedtuple(
    "TradeOrder",
    "ticket time_setup time_setup_msc time_done time_done_msc time_expiration type "
    "type_time type_filling state magic position_id position_by_id reason "
    "volume_initial volume_current price_open sl tp price_current price_stoplimit "
    "symbol comment external_id",
)

TradeDeal = namedtuple(
    "TradeDeal",
    "ticket order time time_msc type entry magic position_id reason volume price "
    "commission swap profit fee symbol comment external_id",
)

_ACCOUNT_BASE: dict[str, Any] = dict(
    login=51234567,
    trade_mode=0,
    leverage=100,
    limit_orders=200,
    margin_so_mode=0,
    trade_allowed=True,
    trade_expert=True,
    margin_mode=2,
    currency_digits=2,
    fifo_close=False,
    balance=10000.0,
    credit=0.0,
    profit=125.5,
    equity=10125.5,
    margin=250.0,
    margin_free=9875.5,
    margin_level=4050.2,
    margin_so_call=50.0,
    margin_so_so=30.0,
    margin_initial=0.0,
    margin_maintenance=0.0,
    assets=0.0,
    liabilities=0.0,
    commission_blocked=0.0,
    name="Test Trader",
    server="ICMarketsSC-Demo",
    currency="USD",
    company="IC Markets Ltd",
)

_TERMINAL_BASE: dict[str, Any] = dict(
    community_account=False,
    connected=True,
    trade_allowed=True,
    build=4620,
    maxbars=100000,
    codepage=1252,
    name="MetaTrader 5",
    company="IC Markets Ltd",
    path=r"C:\Program Files\MetaTrader 5",
)

_POSITION_BASE: dict[str, Any] = dict(
    ticket=123456789,
    time=EPOCH_SECONDS,
    time_msc=MILLIS_FLOAT_ARTEFACT,
    time_update=EPOCH_SECONDS,
    time_update_msc=MILLIS_FLOAT_ARTEFACT,
    type=0,
    magic=0,
    identifier=123456789,
    reason=0,
    volume=0.1,
    price_open=1.1025,
    sl=0.0,
    tp=0.0,
    price_current=1.1031,
    swap=0.0,
    profit=6.0,
    symbol="EURUSD",
    comment="",
    external_id="",
)

_ORDER_BASE: dict[str, Any] = dict(
    ticket=223456789,
    time_setup=EPOCH_SECONDS,
    time_setup_msc=MILLIS_FLOAT_ARTEFACT,
    time_done=0,
    time_done_msc=0,
    time_expiration=0,
    type=2,
    type_time=0,
    type_filling=1,
    state=1,
    magic=0,
    position_id=0,
    position_by_id=0,
    reason=0,
    volume_initial=0.1,
    volume_current=0.1,
    price_open=1.09,
    sl=0.0,
    tp=0.0,
    price_current=1.1031,
    price_stoplimit=0.0,
    symbol="EURUSD",
    comment="",
    external_id="",
)

_DEAL_BASE: dict[str, Any] = dict(
    ticket=323456789,
    order=223456789,
    time=EPOCH_SECONDS,
    time_msc=MILLIS_FLOAT_ARTEFACT,
    type=0,
    entry=0,
    magic=0,
    position_id=123456789,
    reason=0,
    volume=0.1,
    price=1.1025,
    commission=-0.7,
    swap=0.0,
    profit=0.0,
    fee=0.0,
    symbol="EURUSD",
    comment="",
    external_id="",
)


def account_row(**overrides: Any) -> AccountInfo:
    return AccountInfo(**{**_ACCOUNT_BASE, **overrides})


def terminal_row(**overrides: Any) -> TerminalInfo:
    return TerminalInfo(**{**_TERMINAL_BASE, **overrides})


def position_row(**overrides: Any) -> TradePosition:
    return TradePosition(**{**_POSITION_BASE, **overrides})


def order_row(**overrides: Any) -> TradeOrder:
    return TradeOrder(**{**_ORDER_BASE, **overrides})


def deal_row(**overrides: Any) -> TradeDeal:
    return TradeDeal(**{**_DEAL_BASE, **overrides})


# --------------------------------------------------------------------------- #
# The fake terminal.
# --------------------------------------------------------------------------- #


#: Distinguishes "the test said nothing" from "the test said ``None``". ``None`` is
#: a meaningful script for both ``account_info()`` and ``terminal_info()`` -- it is
#: how a signed-out terminal answers -- so it cannot double as "use the default".
_DEFAULT: Any = object()


class FakeTerminal:
    """A scriptable stand-in for the terminal package.

    Every read returns whatever the constructor was handed, and ``None`` is a
    legitimate script: it is the package's own error return, distinct from an
    empty tuple, and the adapter is required to tell those apart. ``calls``
    records name and arguments so a test can assert *what was asked of the
    terminal* -- including that the history window arrived as naive UTC.
    """

    def __init__(
        self,
        *,
        account: Any = _DEFAULT,
        info: Any = _DEFAULT,
        positions: Any = (),
        orders: Any = (),
        history_orders: Any = (),
        deals: Any = (),
        initialize_result: bool = True,
        error: tuple[int, str] = (1, "Success"),
        build: tuple[int, int, str] = (500, 4620, "25 Aug 2026"),
    ) -> None:
        self.account = account_row() if account is _DEFAULT else account
        self.info = terminal_row() if info is _DEFAULT else info
        self.positions = positions
        self.orders = orders
        self.history_orders = history_orders
        self.deals = deals
        self.initialize_result = initialize_result
        self.error = error
        self.build = build
        self.calls: list[tuple[Any, ...]] = []

    # -- record-keeping ----------------------------------------------------- #

    def _record(self, name: str, *args: Any) -> None:
        self.calls.append((name, *args))

    def names_called(self) -> list[str]:
        return [call[0] for call in self.calls]

    def args_for(self, name: str) -> tuple[Any, ...]:
        """Arguments of the first call to ``name``. Raises if it was never called."""
        for call in self.calls:
            if call[0] == name:
                return call[1:]
        raise AssertionError(f"{name!r} was never called; calls were {self.names_called()}")

    # -- the allowlisted surface -------------------------------------------- #

    def initialize(self, *args: Any, **kwargs: Any) -> bool:
        self._record("initialize", *args)
        return self.initialize_result

    def shutdown(self) -> bool:
        self._record("shutdown")
        return True

    def version(self) -> tuple[int, int, str]:
        self._record("version")
        return self.build

    def last_error(self) -> tuple[int, str]:
        self._record("last_error")
        return self.error

    def terminal_info(self) -> Any:
        self._record("terminal_info")
        return self.info

    def account_info(self) -> Any:
        self._record("account_info")
        return self.account

    def positions_get(self, *args: Any, **kwargs: Any) -> Any:
        self._record("positions_get", *args)
        return self.positions

    def positions_total(self) -> int:
        self._record("positions_total")
        return len(self.positions or ())

    def orders_get(self, *args: Any, **kwargs: Any) -> Any:
        self._record("orders_get", *args)
        return self.orders

    def orders_total(self) -> int:
        self._record("orders_total")
        return len(self.orders or ())

    def history_orders_get(self, *args: Any, **kwargs: Any) -> Any:
        self._record("history_orders_get", *args)
        return self.history_orders

    def history_orders_total(self, *args: Any) -> int:
        self._record("history_orders_total", *args)
        return len(self.history_orders or ())

    def history_deals_get(self, *args: Any, **kwargs: Any) -> Any:
        self._record("history_deals_get", *args)
        return self.deals

    def history_deals_total(self, *args: Any) -> int:
        self._record("history_deals_total", *args)
        return len(self.deals or ())

    def symbol_info(self, symbol: str) -> Any:
        self._record("symbol_info", symbol)
        return None

    def symbol_info_tick(self, symbol: str) -> Any:
        self._record("symbol_info_tick", symbol)
        return None

    def symbols_get(self, *args: Any) -> tuple[Any, ...]:
        self._record("symbols_get", *args)
        return ()

    def symbols_total(self) -> int:
        self._record("symbols_total")
        return 0

    # -- installation ------------------------------------------------------- #

    def as_module(self) -> ModuleType:
        """Wrap the fake in a real module object, for ``sys.modules``.

        A ``ModuleType`` rather than a bare instance so that the wrapper's own
        ``import`` statement resolves exactly as it does in production, and so
        ``_bind``'s ``getattr(..., None)`` / ``callable`` check sees the same shape.
        """
        module = ModuleType("MetaTrader5")
        module.__file__ = "<fortaflow test fake>"
        for name in TERMINAL_FUNCTIONS:
            setattr(module, name, getattr(self, name))
        return module


#: The modules that must be reloaded around an injection: ``mt5_readonly`` resolves
#: its bindings at import time, so a stale copy would hold the previous fake's
#: functions and every later test would talk to the wrong terminal.
_MANAGED = (
    "MetaTrader5",
    "fortaflow_connector.mt5_readonly",
    "fortaflow_connector.adapters.mt5",
)

#: Clearing ``sys.modules`` is not enough. ``adapters/mt5.py`` reaches the wrapper
#: with ``from fortaflow_connector import mt5_readonly``, and that form is
#: satisfied by an *attribute* on the parent package if one is already set --
#: without consulting ``sys.modules`` at all. A previous import leaves exactly
#: that attribute behind, so a re-import would silently rebind to the stale
#: wrapper and read the previous test's terminal. Both attributes go, and both
#: come back.
_MANAGED_ATTRIBUTES = (
    ("fortaflow_connector", "mt5_readonly"),
    ("fortaflow_connector.adapters", "mt5"),
)

_ABSENT = object()


def _take_attributes() -> dict[tuple[str, str], Any]:
    saved: dict[tuple[str, str], Any] = {}
    for parent_name, attribute in _MANAGED_ATTRIBUTES:
        parent = sys.modules.get(parent_name)
        if parent is None:
            continue
        saved[(parent_name, attribute)] = getattr(parent, attribute, _ABSENT)
        if hasattr(parent, attribute):
            delattr(parent, attribute)
    return saved


def _give_attributes_back(saved: dict[tuple[str, str], Any]) -> None:
    for (parent_name, attribute), value in saved.items():
        parent = sys.modules.get(parent_name)
        if parent is None:
            continue
        if value is _ABSENT:
            if hasattr(parent, attribute):
                delattr(parent, attribute)
        else:
            setattr(parent, attribute, value)


@contextmanager
def terminal_installed(fake: FakeTerminal) -> Iterator[ModuleType]:
    """Install ``fake`` as the terminal package and yield a fresh ``adapters.mt5``.

    Restores ``sys.modules`` and the parent packages' submodule attributes exactly
    on the way out. Leaving either behind would let one test's fake terminal
    answer another test's reads -- and would leave a module that reaches for the
    terminal bindings resident in a process where they do not exist.
    """
    saved_modules = {name: sys.modules.get(name) for name in _MANAGED}
    for name in _MANAGED:
        sys.modules.pop(name, None)
    saved_attributes = _take_attributes()
    sys.modules["MetaTrader5"] = fake.as_module()
    try:
        yield importlib.import_module("fortaflow_connector.adapters.mt5")
    finally:
        for name in _MANAGED:
            sys.modules.pop(name, None)
            if saved_modules[name] is not None:
                sys.modules[name] = saved_modules[name]
        _give_attributes_back(saved_attributes)
