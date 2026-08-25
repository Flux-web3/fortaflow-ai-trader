"""``ENUM_ORDER_TYPE`` and ``ENUM_ORDER_STATE``.

The server's ``ORDER_SHAPES`` table reads the type name to decide whether an order
was a market, limit or stop order and which side it was, and ``ORDER_STATUSES``
reads the state name to decide whether it is working, filled or gone. Both are
keyed on these exact strings.

Provenance
----------
Verified against the official MQL5 documentation, retrieved 2026-08-25:
https://www.mql5.com/en/docs/constants/tradingconstants/orderproperties

Same caveat as ``deals.py``, and it applies for the same reason: the MQL5 table
publishes ``Identifier | Description`` and prints no numeric values, so the
integers here are documented row order read as zero-based ordinals. Both enums are
contiguous with no reserved holes. Corroborated by two independent open-source MT5
constant transcriptions (``pymt5adapter``, ``mt5linux``) which agree with each
other and with the ordinals, and the member order matches FortaFlow's own
independently transcribed ``providers/metatrader/payloads.ts``.

``ORDER_TYPE_CLOSE_BY`` is documented last, at 8. It is an MT5 hedging-account
construct -- closing one position with an opposing one -- and it is a real value a
broker can send, so it is mapped rather than left to the unknown path.

The three ``ORDER_STATE_REQUEST_*`` states are plain continuations of the same
sequence, not a separate numeric block. They describe an order whose add / modify
/ cancel request the server has not yet answered, which is a state a read-only
connector can legitimately observe: seeing one is not evidence that anything in
FortaFlow asked for it.
"""

from __future__ import annotations

from ._table import EnumTable

__all__ = ["ORDER_TYPE", "ORDER_STATE"]

_ORDER_TYPE_PROVENANCE = (
    "MQL5 docs constants/tradingconstants/orderproperties, retrieved 2026-08-25: "
    "9 members, documented order, contiguous 0-8 with CLOSE_BY last. The doc "
    "table prints no numeric values, so the integers are documented-order "
    "ordinals corroborated by pymt5adapter and mt5linux."
)

ORDER_TYPE = EnumTable(
    enum="ENUM_ORDER_TYPE",
    names={
        0: "ORDER_TYPE_BUY",
        1: "ORDER_TYPE_SELL",
        2: "ORDER_TYPE_BUY_LIMIT",
        3: "ORDER_TYPE_SELL_LIMIT",
        4: "ORDER_TYPE_BUY_STOP",
        5: "ORDER_TYPE_SELL_STOP",
        6: "ORDER_TYPE_BUY_STOP_LIMIT",
        7: "ORDER_TYPE_SELL_STOP_LIMIT",
        8: "ORDER_TYPE_CLOSE_BY",
    },
    provenance=_ORDER_TYPE_PROVENANCE,
)

_ORDER_STATE_PROVENANCE = (
    "MQL5 docs constants/tradingconstants/orderproperties, retrieved 2026-08-25: "
    "10 members, documented order, contiguous 0-9; the three REQUEST_* states "
    "continue the same sequence. Numeric values not printed on the page; "
    "ordinals corroborated by pymt5adapter and mt5linux."
)

ORDER_STATE = EnumTable(
    enum="ENUM_ORDER_STATE",
    names={
        0: "ORDER_STATE_STARTED",
        1: "ORDER_STATE_PLACED",
        2: "ORDER_STATE_CANCELED",
        3: "ORDER_STATE_PARTIAL",
        4: "ORDER_STATE_FILLED",
        5: "ORDER_STATE_REJECTED",
        6: "ORDER_STATE_EXPIRED",
        7: "ORDER_STATE_REQUEST_ADD",
        8: "ORDER_STATE_REQUEST_MODIFY",
        9: "ORDER_STATE_REQUEST_CANCEL",
    },
    provenance=_ORDER_STATE_PROVENANCE,
)
