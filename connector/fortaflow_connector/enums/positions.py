"""``ENUM_POSITION_TYPE``.

The smallest of the five tables and the one with the simplest job: ``type`` on a
position payload is ``0`` for long and ``1`` for short, and nothing else. The
server's position mapper reads the name to set ``side``, so the stakes are exactly
as high as everywhere else -- a wrong integer here turns every long into a short.

Provenance
----------
Verified against the official MQL5 documentation, retrieved 2026-08-25:
https://www.mql5.com/en/docs/constants/tradingconstants/positionproperties

The same caveat as ``deals.py`` and ``orders.py`` applies in miniature: two
members, and the page lists ``POSITION_TYPE_BUY`` then ``POSITION_TYPE_SELL``
without printing numeric values, so the integers are the documented-order
ordinals -- 0 and 1 -- corroborated by the same two independent constant
transcriptions (``pymt5adapter``, ``mt5linux``) and matching FortaFlow's own
``providers/metatrader/payloads.ts`` member order.

This is the one table where a two-member enum is also a completeness question: the
platform has no "hedged" position type -- hedging is an account margin mode
(``ACCOUNT_MARGIN_MODE_RETAIL_HEDGING``), not a position direction. So a two-entry
table here is complete, not merely lucky, and the unknown path does not cover a
missing third direction.
"""

from __future__ import annotations

from ._table import EnumTable

__all__ = ["POSITION_TYPE"]

_POSITION_TYPE_PROVENANCE = (
    "MQL5 docs constants/tradingconstants/positionproperties, retrieved "
    "2026-08-25: 2 members, documented order, contiguous 0-1. Numeric values not "
    "printed on the page; ordinals corroborated by pymt5adapter and mt5linux."
)

POSITION_TYPE = EnumTable(
    enum="ENUM_POSITION_TYPE",
    names={
        0: "POSITION_TYPE_BUY",
        1: "POSITION_TYPE_SELL",
    },
    provenance=_POSITION_TYPE_PROVENANCE,
)
