"""Platform adapters. One per MetaTrader generation, all behind ``base``.

Only the seam is re-exported here. ``Mt5Adapter`` is deliberately *not*, because
importing it imports the terminal bindings, and ``pair`` must work on a machine
where MetaTrader is not installed yet. :func:`load_adapter` defers that import to
the moment a platform is actually selected.

MT4 is absent rather than stubbed. An adapter that registers and then fails at
runtime claims support FortaFlow does not have; an unknown platform should fail
at the point of choosing it, with a message naming what is missing.
"""

from __future__ import annotations

from .base import (
    AccountMismatch,
    AdapterError,
    PlatformAdapter,
    SyncBatch,
    TerminalIdentity,
    TerminalUnavailable,
)

__all__ = [
    "AccountMismatch",
    "AdapterError",
    "PlatformAdapter",
    "SUPPORTED_PLATFORMS",
    "SyncBatch",
    "TerminalIdentity",
    "TerminalUnavailable",
    "load_adapter",
]

#: Platforms with a working adapter. "mt4" is not here, on purpose: the
#: ``MetaTrader5`` package has no MT4 support at all, and MT4 arrives as a
#: read-only MQL4 Expert Advisor writing this same wire shape.
SUPPORTED_PLATFORMS = ("mt5",)


def load_adapter(platform: str) -> PlatformAdapter:
    """Construct the adapter for ``platform``, importing it only now.

    Raises ``ValueError`` for anything unsupported, naming what was asked for --
    including "mt4", which a trader may reasonably try before it exists.
    """
    if platform == "mt5":
        from .mt5 import Mt5Adapter

        return Mt5Adapter()
    if platform == "mt4":
        raise ValueError(
            "MetaTrader 4 is not supported by this connector yet. MT4 has no "
            "Python bindings, so it arrives separately as a read-only Expert "
            "Advisor. Until then, export your MT4 history and use FortaFlow's "
            "CSV import."
        )
    raise ValueError(
        f"unknown platform {platform!r}; this connector supports: "
        + ", ".join(SUPPORTED_PLATFORMS)
    )
