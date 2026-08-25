"""The widening tables, and the refusal at the centre of them.

Why this test exists
--------------------
The terminal sends ``type=0``; FortaFlow's server reads ``"DEAL_TYPE_BUY"``. One
wrong integer in these tables mislabels a trader's buys as sells, and nothing
downstream can detect it -- the payload is well-formed, the name is real, the
direction is inverted. So the whole known table is asserted member by member
rather than spot-checked: a table is either transcribed correctly or it is a
liability, and there is no partial credit.

The unknown path is asserted just as hard, because it is a design decision that
looks like an omission. An integer the table does not know produces ``name=None``
and a note. It does **not** produce a synthesised string like
``"DEAL_TYPE_UNKNOWN_23"``, which would be truthful and would still be wrong: the
server's lookup tables are keyed on names, and a plausible-looking name entering
one of them turns a visible gap into a silent mislabel. ``enums/_table.py`` says
so in its module docstring; this file makes it a build failure. If a future change
starts synthesising names, these tests are the ones that must not be relaxed.
"""

from __future__ import annotations

import dataclasses
import unittest

from fortaflow_connector.enums import (
    DEAL_ENTRY,
    DEAL_TYPE,
    ORDER_STATE,
    ORDER_TYPE,
    POSITION_TYPE,
    TABLES,
    EnumTable,
    Widened,
    widen,
)

#: The MetaQuotes members, transcribed independently of the tables under test.
#: Deliberately a second copy: comparing a table against itself proves nothing.
EXPECTED = {
    "ENUM_DEAL_TYPE": {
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
        15: "DEAL_DIVIDEND",
        16: "DEAL_DIVIDEND_FRANKED",
        17: "DEAL_TAX",
    },
    "ENUM_DEAL_ENTRY": {
        0: "DEAL_ENTRY_IN",
        1: "DEAL_ENTRY_OUT",
        2: "DEAL_ENTRY_INOUT",
        3: "DEAL_ENTRY_OUT_BY",
    },
    "ENUM_ORDER_TYPE": {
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
    "ENUM_ORDER_STATE": {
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
    "ENUM_POSITION_TYPE": {
        0: "POSITION_TYPE_BUY",
        1: "POSITION_TYPE_SELL",
    },
}


class KnownValueTest(unittest.TestCase):
    def test_every_table_maps_every_documented_integer(self) -> None:
        for enum_name, members in EXPECTED.items():
            table = TABLES[enum_name]
            for value, name in members.items():
                with self.subTest(enum=enum_name, value=value):
                    self.assertEqual(name, table.widen(value).name)

    def test_no_table_carries_a_member_that_is_not_documented(self) -> None:
        for enum_name, members in EXPECTED.items():
            with self.subTest(enum=enum_name):
                self.assertEqual(members, TABLES[enum_name].names)

    def test_a_known_value_is_marked_known_and_keeps_its_raw_integer(self) -> None:
        widened = DEAL_TYPE.widen(1)
        self.assertTrue(widened.known)
        self.assertEqual(1, widened.raw)
        self.assertIsNone(widened.note)

    def test_the_metaquotes_spelling_of_the_last_three_deal_types_is_preserved(self) -> None:
        # MetaQuotes drops the TYPE_ infix on these three. Regularising them to
        # DEAL_TYPE_DIVIDEND would silently misfile every dividend, because the
        # server's tables match the platform's spelling, not a tidy one.
        self.assertEqual("DEAL_DIVIDEND", DEAL_TYPE.widen(15).name)
        self.assertEqual("DEAL_DIVIDEND_FRANKED", DEAL_TYPE.widen(16).name)
        self.assertEqual("DEAL_TAX", DEAL_TYPE.widen(17).name)

    def test_the_two_direction_enums_disagree_about_nothing(self) -> None:
        # Long is 0 and short is 1 in both, and a swap between them inverts every
        # recorded trade direction.
        self.assertEqual("POSITION_TYPE_BUY", POSITION_TYPE.widen(0).name)
        self.assertEqual("POSITION_TYPE_SELL", POSITION_TYPE.widen(1).name)
        self.assertEqual("ORDER_TYPE_BUY", ORDER_TYPE.widen(0).name)
        self.assertEqual("ORDER_TYPE_SELL", ORDER_TYPE.widen(1).name)

    def test_membership_and_length_read_off_the_names(self) -> None:
        self.assertIn(4, ORDER_STATE)
        self.assertNotIn(99, ORDER_STATE)
        self.assertEqual(10, len(ORDER_STATE))
        self.assertEqual(4, len(DEAL_ENTRY))


class UnknownValueTest(unittest.TestCase):
    """An unmapped integer is reported, never guessed. This is the design."""

    def test_an_unknown_integer_has_no_name(self) -> None:
        self.assertIsNone(DEAL_TYPE.widen(23).name)

    def test_an_unknown_integer_is_not_marked_known(self) -> None:
        self.assertFalse(DEAL_TYPE.widen(23).known)

    def test_an_unknown_integer_keeps_its_raw_value_for_reporting(self) -> None:
        # The value must survive: a note that cannot name the integer it rejected
        # is not actionable.
        self.assertEqual(23, DEAL_TYPE.widen(23).raw)

    def test_an_unknown_integer_carries_a_note(self) -> None:
        note = DEAL_TYPE.widen(23).note
        self.assertIsNotNone(note)
        self.assertIn("ENUM_DEAL_TYPE", str(note))
        self.assertIn("23", str(note))

    def test_no_plausible_name_is_ever_synthesised(self) -> None:
        # THE decision this module exists to encode. A synthesised name would be
        # truthful and still wrong: the server's lookup tables are keyed on names,
        # so a plausible-looking one entering them converts a visible gap into a
        # silent mislabel. Do not "improve" this by inventing a placeholder.
        widened = DEAL_TYPE.widen(23)
        self.assertNotEqual("DEAL_TYPE_UNKNOWN_23", widened.name)
        self.assertNotEqual("UNKNOWN_23", widened.name)
        self.assertIsNone(widened.name)

    def test_no_table_invents_a_name_for_any_unmapped_integer(self) -> None:
        for enum_name, table in TABLES.items():
            for value in (-1, 250, 9999):
                with self.subTest(enum=enum_name, value=value):
                    self.assertIsNone(table.widen(value).name)

    def test_an_unmapped_integer_is_never_coerced_to_a_neighbour(self) -> None:
        # A buy mislabelled as a sell inverts a trader's recorded direction, and
        # nothing later in the pipeline can tell.
        self.assertIsNone(POSITION_TYPE.widen(2).name)
        self.assertIsNone(DEAL_ENTRY.widen(4).name)

    def test_a_non_integer_is_reported_rather_than_coerced(self) -> None:
        widened = DEAL_TYPE.widen("0")
        self.assertIsNone(widened.name)
        self.assertEqual("0", widened.raw)
        self.assertIn("expected an integer", str(widened.note))

    def test_a_float_that_looks_like_a_member_is_still_not_one(self) -> None:
        self.assertIsNone(DEAL_TYPE.widen(1.0).name)

    def test_a_bool_is_not_an_integer_here(self) -> None:
        # True == 1 in Python, so a bool would otherwise widen to the SELL member
        # of whichever table it reached.
        widened = DEAL_TYPE.widen(True)
        self.assertIsNone(widened.name)
        self.assertIsNotNone(widened.note)

    def test_a_bool_is_not_a_member_for_containment_either(self) -> None:
        self.assertNotIn(True, DEAL_TYPE)

    def test_a_missing_field_is_quiet_rather_than_noisy(self) -> None:
        # `None` means the terminal never sent the field, which is not a gap in
        # the table and must not produce a note the trader cannot act on.
        widened = DEAL_TYPE.widen(None)
        self.assertIsNone(widened.name)
        self.assertIsNone(widened.raw)
        self.assertIsNone(widened.note)


class NameOnlyHelperTest(unittest.TestCase):
    def test_the_helper_returns_the_name_for_a_known_value(self) -> None:
        self.assertEqual("ORDER_STATE_FILLED", widen(ORDER_STATE, 4))

    def test_the_helper_returns_none_rather_than_a_placeholder(self) -> None:
        self.assertIsNone(widen(ORDER_STATE, 77))


class ImmutabilityTest(unittest.TestCase):
    """Frozen on purpose: a table mutated at runtime is a mislabel with no trace."""

    def test_a_widened_result_cannot_be_rewritten(self) -> None:
        widened = DEAL_TYPE.widen(0)
        with self.assertRaises(dataclasses.FrozenInstanceError):
            widened.name = "DEAL_TYPE_SELL"  # type: ignore[misc]

    def test_a_widened_raw_value_cannot_be_rewritten(self) -> None:
        widened = DEAL_TYPE.widen(0)
        with self.assertRaises(dataclasses.FrozenInstanceError):
            widened.raw = 1  # type: ignore[misc]

    def test_a_table_cannot_be_repointed_at_another_enum(self) -> None:
        with self.assertRaises(dataclasses.FrozenInstanceError):
            DEAL_TYPE.enum = "ENUM_ORDER_TYPE"  # type: ignore[misc]

    def test_a_table_cannot_have_its_names_replaced(self) -> None:
        with self.assertRaises(dataclasses.FrozenInstanceError):
            DEAL_TYPE.names = {}  # type: ignore[misc]

    def test_known_is_derived_rather_than_stored(self) -> None:
        # `known` is a property, so it cannot drift out of step with `name`.
        self.assertTrue(Widened("DEAL_TYPE_BUY", 0).known)
        self.assertFalse(Widened(None, 23, "unmapped").known)


class CoverageTest(unittest.TestCase):
    """``TABLES`` is the connector's claim about what it can widen. It must be true."""

    def test_tables_covers_every_enum_the_adapter_widens(self) -> None:
        # These five are the enums `adapters/mt5.py` attaches to a field. If a
        # sixth is ever widened there, it belongs here too -- and if one is
        # dropped, this is where that becomes visible.
        self.assertEqual(
            {
                "ENUM_DEAL_TYPE",
                "ENUM_DEAL_ENTRY",
                "ENUM_ORDER_TYPE",
                "ENUM_ORDER_STATE",
                "ENUM_POSITION_TYPE",
            },
            set(TABLES),
        )

    def test_every_table_is_keyed_by_the_enum_it_names_itself(self) -> None:
        # A note says which table failed, so the key and the table's own `enum`
        # must agree or a gap report points at the wrong place.
        for key, table in TABLES.items():
            with self.subTest(enum=key):
                self.assertEqual(key, table.enum)

    def test_every_table_is_an_enum_table_with_provenance(self) -> None:
        for key, table in TABLES.items():
            with self.subTest(enum=key):
                self.assertIsInstance(table, EnumTable)
                self.assertIn("MQL5 docs", table.provenance)

    def test_every_table_is_contiguous_from_zero(self) -> None:
        # All five MetaQuotes enums here are contiguous ordinals with no reserved
        # holes. A hole would mean a transcription slipped a row -- which is
        # exactly how a buy becomes a sell.
        for key, table in TABLES.items():
            with self.subTest(enum=key):
                self.assertEqual(list(range(len(table))), sorted(table.names))

    def test_no_two_integers_in_one_table_share_a_name(self) -> None:
        for key, table in TABLES.items():
            with self.subTest(enum=key):
                names = list(table.names.values())
                self.assertEqual(len(names), len(set(names)))


if __name__ == "__main__":
    unittest.main()
