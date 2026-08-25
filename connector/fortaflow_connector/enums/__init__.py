"""Integer -> MetaQuotes enum NAME translation.

The ``MetaTrader5`` Python package returns MetaQuotes enums as plain integers
(``type=0``, ``entry=1``). FortaFlow's server already owns ~600 lines of
documented normalisation whose lookup tables are keyed on the enum *names*
(``"DEAL_TYPE_BUY"``, ``"DEAL_ENTRY_IN"``, ``"ORDER_STATE_FILLED"``). Those names
are MetaQuotes', not any vendor's, so widening the integers back to names is the
whole job -- the server's tables then keep working untouched.

This is mechanical translation. Nothing here decides FortaFlow's schema, and
nothing here computes a derived value. A connector that owned normalisation would
put FortaFlow's schema contract on the trader's own machine, where every change
becomes a redeploy somebody else has to perform.

A wrong integer here silently mislabels a trader's buys as sells, so every table
carries a provenance note naming what was verified against the MQL5
documentation and what was not. Unknown integers are never guessed at runtime
either: :func:`widen` returns ``None`` and the caller reports the raw integer
alongside, so an unmapped value is visible rather than mistaken.
"""

from __future__ import annotations

from ._table import EnumTable, Widened
from .deals import DEAL_ENTRY, DEAL_TYPE
from .orders import ORDER_STATE, ORDER_TYPE
from .positions import POSITION_TYPE

__all__ = [
    "DEAL_TYPE",
    "DEAL_ENTRY",
    "ORDER_TYPE",
    "ORDER_STATE",
    "POSITION_TYPE",
    "EnumTable",
    "Widened",
    "widen",
    "TABLES",
]

#: Every table by the MQL5 enum name it translates, for tests and diagnostics.
TABLES = {
    "ENUM_DEAL_TYPE": DEAL_TYPE,
    "ENUM_DEAL_ENTRY": DEAL_ENTRY,
    "ENUM_ORDER_TYPE": ORDER_TYPE,
    "ENUM_ORDER_STATE": ORDER_STATE,
    "ENUM_POSITION_TYPE": POSITION_TYPE,
}


def widen(table: EnumTable, value: object) -> str | None:
    """Return the MetaQuotes name for ``value``, or ``None`` if it is unmapped.

    A name-only convenience for callers that have nowhere to put a note. It
    discards the note :meth:`EnumTable.widen` produces, so the unmapped *value*
    stops being reportable -- prefer ``table.widen(value)`` anywhere the gap can
    actually be surfaced, which is everywhere in the adapter.

    Deliberately total and deliberately guess-free either way: an integer the
    table does not know produces ``None``, never a nearby member and never a
    synthesised string like ``"UNKNOWN_5"`` that a server-side lookup could
    mistake for a real enum member.
    """
    return table.widen(value).name
