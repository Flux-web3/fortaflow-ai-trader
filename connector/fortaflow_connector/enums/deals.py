"""``ENUM_DEAL_TYPE`` and ``ENUM_DEAL_ENTRY``.

Deals are the only place FortaFlow learns what actually happened, and the two
enums here are what separate a fill from a deposit. ``history_deals_get()``
returns both in one undifferentiated array -- fills, deposits, withdrawals, swap
charges, commissions, dividends and tax -- and the server's ``TRADE_TYPES`` /
``COMMISSION_TYPES`` tables fork on these names. Mislabel one and a withdrawal
becomes a losing trade.

Provenance
----------
Verified against the official MQL5 documentation, retrieved 2026-08-25:
https://www.mql5.com/en/docs/constants/tradingconstants/dealproperties

One caveat, stated because it changes how much the word "verified" is worth: the
MQL5 enum tables publish ``Identifier | Description`` and **do not print the
numeric values**. The integers below are therefore the documented row order read
as zero-based ordinals, which is how MetaQuotes assigns them, and both enums are
contiguous with no reserved holes. The member list and its order are documented;
the specific integers are corroborated rather than printed. Two independent
open-source MT5 constant transcriptions (``pymt5adapter``, ``mt5linux``) agree
with each other and with the ordinals, and the member order matches FortaFlow's
own independently transcribed
``supabase/functions/integrations/providers/metatrader/payloads.ts`` exactly.

Note the naming inconsistency in the last three members: ``DEAL_DIVIDEND``, not
``DEAL_TYPE_DIVIDEND``. That is MetaQuotes' own spelling, it is what the server's
tables match on, and "tidying" it to the regular form would silently misfile
every dividend.
"""

from __future__ import annotations

from ._table import EnumTable

__all__ = ["DEAL_TYPE", "DEAL_ENTRY"]

_DEAL_TYPE_PROVENANCE = (
    "MQL5 docs constants/tradingconstants/dealproperties, retrieved 2026-08-25: "
    "18 members, documented order, contiguous 0-17. The doc table prints no "
    "numeric values, so the integers are documented-order ordinals corroborated "
    "by pymt5adapter and mt5linux; the member list itself is documented."
)

DEAL_TYPE = EnumTable(
    enum="ENUM_DEAL_TYPE",
    names={
        0: "DEAL_TYPE_BUY",
        1: "DEAL_TYPE_SELL",
        2: "DEAL_TYPE_BALANCE",
        3: "DEAL_TYPE_CREDIT",
        4: "DEAL_TYPE_CHARGE",
        5: "DEAL_TYPE_CORRECTION",
        6: "DEAL_TYPE_BONUS",
        7: "DEAL_TYPE_COMMISSION",
        8: "DEAL_TYPE_COMMISSION_DAILY",
        9: "DEAL_TYPE_COMMISSION_MONTHLY",
        10: "DEAL_TYPE_COMMISSION_AGENT_DAILY",
        11: "DEAL_TYPE_COMMISSION_AGENT_MONTHLY",
        12: "DEAL_TYPE_INTEREST",
        13: "DEAL_TYPE_BUY_CANCELED",
        14: "DEAL_TYPE_SELL_CANCELED",
        # MetaQuotes drops the TYPE_ infix on the last three. Deliberate.
        15: "DEAL_DIVIDEND",
        16: "DEAL_DIVIDEND_FRANKED",
        17: "DEAL_TAX",
    },
    provenance=_DEAL_TYPE_PROVENANCE,
)

_DEAL_ENTRY_PROVENANCE = (
    "MQL5 docs constants/tradingconstants/dealproperties, retrieved 2026-08-25: "
    "4 members, documented order, contiguous 0-3. Numeric values not printed on "
    "the page; ordinals corroborated by pymt5adapter and mt5linux."
)

#: Which side of a position a deal is. The server's deal-pairing logic switches on
#: IN / OUT / OUT_BY to reconstruct trades, so these four are load-bearing.
DEAL_ENTRY = EnumTable(
    enum="ENUM_DEAL_ENTRY",
    names={
        0: "DEAL_ENTRY_IN",
        1: "DEAL_ENTRY_OUT",
        2: "DEAL_ENTRY_INOUT",
        3: "DEAL_ENTRY_OUT_BY",
    },
    provenance=_DEAL_ENTRY_PROVENANCE,
)
