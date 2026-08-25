"""The table type. One place decides what an unmapped integer does.

Kept separate from the tables themselves so ``deals.py`` / ``orders.py`` /
``positions.py`` are nothing but data and a provenance note, and so the unknown
path is defined once rather than re-argued per enum.

The unknown path is the reason this file exists. An integer the table does not
know must not be dropped -- a missing ``type`` reads downstream as "no type",
which is indistinguishable from a field the terminal never sent -- and must not be
coerced to a neighbour, because a buy mislabelled as a sell inverts a trader's
recorded direction and nothing later in the pipeline can tell. So
:meth:`EnumTable.widen` returns a :class:`Widened` carrying ``name=None``, the raw
integer, and a note naming the table and the value. The caller emits the ``None``
(visibly absent) and surfaces the note, so the gap is reported rather than
guessed at.

Note what is *not* returned: a synthesised string like ``"DEAL_TYPE_UNKNOWN_23"``.
It would be truthful and it would still be wrong, because the server's lookup
tables are keyed on names and a plausible-looking name entering one of them turns
a visible gap into a silent mislabel -- the exact failure this whole module exists
to prevent.
"""

from __future__ import annotations

from dataclasses import dataclass

__all__ = ["EnumTable", "Widened"]


@dataclass(frozen=True)
class Widened:
    """The result of widening one integer.

    ``name`` is the MetaQuotes enum name, or ``None`` when the integer is not in
    the table (including when it was not an integer at all). ``raw`` is always
    what came in, so a caller can report the unmapped value rather than lose it.
    ``note`` is set only when something was unrecognised.
    """

    name: str | None
    raw: object
    note: str | None = None

    @property
    def known(self) -> bool:
        return self.name is not None


@dataclass(frozen=True)
class EnumTable:
    """One MQL5 integer -> name mapping, with its provenance attached.

    ``enum`` is the MQL5 enum's own name (``"ENUM_DEAL_TYPE"``), used in notes so
    a gap report says which table failed. ``provenance`` records what was checked
    against the MetaQuotes documentation and what was not, because "verified"
    and "looks right" are different claims and a reader deserves to know which
    one a table is making.
    """

    enum: str
    names: dict[int, str]
    provenance: str

    def widen(self, value: object) -> Widened:
        """Total, and never a guess. See the module docstring for why."""
        if isinstance(value, bool) or not isinstance(value, int):
            if value is None:
                return Widened(None, None)
            return Widened(
                None,
                value,
                f"{self.enum}: expected an integer, got {type(value).__name__} "
                f"{value!r}; emitted as unrecognised rather than coerced",
            )
        name = self.names.get(value)
        if name is None:
            return Widened(
                None,
                value,
                f"{self.enum}: no known name for {value}; emitted as unrecognised. "
                "Either the broker sent a value MetaQuotes has not documented, or "
                "this table is behind the platform -- check the MQL5 docs before "
                "adding it.",
            )
        return Widened(name, value)

    def __contains__(self, value: object) -> bool:
        return isinstance(value, int) and not isinstance(value, bool) and value in self.names

    def __len__(self) -> int:
        return len(self.names)
