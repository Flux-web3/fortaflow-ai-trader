"""The MT5 adapter's translation contract, read through an injected fake terminal.

Why this test exists
--------------------
``adapters/mt5.py`` is the only place a trader's real numbers change shape, and
every mistake it can make is silent. A stop loss that never existed becomes a stop
at zero; a ticket becomes a different ticket; a withdrawal becomes a losing trade;
an unrealised profit becomes a realised one. None of those raise, none of them
look wrong in a log, and all of them are wrong in a trader's journal.

So the assertions here are mostly about *absence* -- ``None`` where the terminal
said zero, a key that is not in the payload at all, a field left unnamed with a
note attached. Those are the ones to be suspicious of if this file ever starts
failing: the temptation is to relax the assertion, and the assertion is the
product requirement.

No terminal package is installed on the machines this runs on. The fake in
``tests/fixtures`` is injected into ``sys.modules`` before ``mt5_readonly``
resolves its bindings, and removed again afterwards -- see
``fixtures.terminal_installed``. Nothing here touches a real terminal, and
nothing here reaches the terminal package by name; the adapter is only ever
reached through the read-only wrapper, which is what ``test_readonly.py``
enforces separately.
"""

from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from typing import Any

from fortaflow_connector.adapters.base import (
    AccountMismatch,
    SyncBatch,
    TerminalUnavailable,
)
from tests.fixtures import (
    EPOCH_SECONDS,
    EPOCH_SECONDS_ISO,
    MILLIS_FLOAT_ARTEFACT,
    MILLIS_FLOAT_ARTEFACT_ISO,
    FakeTerminal,
    account_row,
    deal_row,
    order_row,
    position_row,
    terminal_installed,
)

#: One read window. Naive, because that is what the service hands the adapter.
WINDOW_FROM = datetime(2025, 1, 1, 0, 0, 0)
WINDOW_TO = datetime(2025, 1, 8, 0, 0, 0)


class AdapterCase(unittest.TestCase):
    """Installs a fake terminal per test and guarantees its removal."""

    def adapter_for(self, fake: FakeTerminal) -> Any:
        manager = terminal_installed(fake)
        self.module = manager.__enter__()
        self.addCleanup(manager.__exit__, None, None, None)
        self.terminal = fake
        return self.module.Mt5Adapter()

    def read_with(self, **terminal_kwargs: Any) -> SyncBatch:
        adapter = self.adapter_for(FakeTerminal(**terminal_kwargs))
        return adapter.read(WINDOW_FROM, WINDOW_TO)

    def one_position(self, **overrides: Any) -> tuple[dict[str, Any], SyncBatch]:
        batch = self.read_with(positions=(position_row(**overrides),))
        return batch.positions[0], batch

    def one_order(self, **overrides: Any) -> tuple[dict[str, Any], SyncBatch]:
        batch = self.read_with(orders=(order_row(**overrides),))
        return batch.orders[0], batch

    def one_deal(self, **overrides: Any) -> tuple[dict[str, Any], SyncBatch]:
        batch = self.read_with(deals=(deal_row(**overrides),))
        return batch.deals[0], batch


class AttachTest(AdapterCase):
    def test_a_terminal_that_refuses_to_initialise_is_unavailable(self) -> None:
        adapter = self.adapter_for(FakeTerminal(initialize_result=False))
        with self.assertRaises(TerminalUnavailable):
            adapter.attach()

    def test_the_refusal_names_the_terminal_error(self) -> None:
        fake = FakeTerminal(initialize_result=False, error=(-10003, "IPC initialize failed"))
        adapter = self.adapter_for(fake)
        with self.assertRaises(TerminalUnavailable) as caught:
            adapter.attach()
        self.assertIn("IPC initialize failed", str(caught.exception))

    def test_a_signed_out_terminal_is_unavailable_rather_than_a_crash(self) -> None:
        # The trader closed the login, not the terminal. Routine, and recoverable:
        # the service reports the terminal offline and keeps heartbeating.
        adapter = self.adapter_for(FakeTerminal(account=None))
        with self.assertRaises(TerminalUnavailable):
            adapter.attach()

    def test_attach_reports_the_identity_it_read(self) -> None:
        adapter = self.adapter_for(FakeTerminal())
        identity = adapter.attach()
        self.assertTrue(identity.online)
        self.assertEqual(51234567, identity.login)
        self.assertEqual("ICMarketsSC-Demo", identity.server)
        self.assertEqual(4620, identity.build)


class VerifyTest(AdapterCase):
    """``verify`` fails closed. Every path short of a positive match refuses.

    Product requirement, not an implementation detail: the alternative to failing
    closed is matching everything, which shows one trader another trader's
    account. Do not soften any of these four into a warning.
    """

    def test_no_paired_account_number_refuses(self) -> None:
        adapter = self.adapter_for(FakeTerminal())
        with self.assertRaises(AccountMismatch):
            adapter.verify(None, "ICMarketsSC-Demo")

    def test_a_terminal_with_no_account_information_refuses(self) -> None:
        adapter = self.adapter_for(FakeTerminal(account=None))
        with self.assertRaises(AccountMismatch):
            adapter.verify(51234567, "ICMarketsSC-Demo")

    def test_a_different_account_number_refuses_and_names_both(self) -> None:
        adapter = self.adapter_for(FakeTerminal())
        with self.assertRaises(AccountMismatch) as caught:
            adapter.verify(99999999, "ICMarketsSC-Demo")
        message = str(caught.exception)
        self.assertIn("99999999", message)
        self.assertIn("51234567", message)

    def test_the_same_number_on_a_different_server_refuses(self) -> None:
        # Account numbers are not unique across brokers, so the server is half of
        # the identity. A match on the number alone is not a match.
        adapter = self.adapter_for(FakeTerminal())
        with self.assertRaises(AccountMismatch):
            adapter.verify(51234567, "ICMarketsSC-Live")

    def test_a_matching_account_passes(self) -> None:
        adapter = self.adapter_for(FakeTerminal())
        adapter.verify(51234567, "ICMarketsSC-Demo")

    def test_server_comparison_ignores_case_and_surrounding_space(self) -> None:
        adapter = self.adapter_for(FakeTerminal())
        adapter.verify(51234567, "  icmarketssc-demo  ")


class StopLevelTest(AdapterCase):
    """``0.0`` is the terminal's "unset", and it must not survive as a number.

    Product requirement: an unset stop and a stop at zero are different facts. The
    terminal has no null, so it spells unset as zero; emitting it verbatim reports
    every position as protected by a stop at the bottom of the price scale.
    """

    def test_an_unset_stop_loss_is_absent_not_zero(self) -> None:
        row, _ = self.one_position(sl=0.0)
        self.assertIsNone(row["sl"])

    def test_an_unset_take_profit_is_absent_not_zero(self) -> None:
        row, _ = self.one_position(tp=0.0)
        self.assertIsNone(row["tp"])

    def test_a_genuine_stop_survives_untouched(self) -> None:
        row, _ = self.one_position(sl=1.0925, tp=1.1125)
        self.assertEqual(1.0925, row["sl"])
        self.assertEqual(1.1125, row["tp"])

    def test_an_unset_stop_limit_price_is_absent_not_zero(self) -> None:
        row, _ = self.one_order(price_stoplimit=0.0)
        self.assertIsNone(row["priceStoplimit"])

    def test_a_zero_price_that_is_genuinely_a_price_is_not_a_level(self) -> None:
        # `volume` and `priceCurrent` are plain numbers: zero is data there, and
        # the level rule must not leak into them.
        row, _ = self.one_position(price_current=0.0)
        self.assertEqual(0.0, row["priceCurrent"])


class TicketTest(AdapterCase):
    def test_tickets_are_emitted_as_strings(self) -> None:
        row, _ = self.one_position(ticket=123456789)
        self.assertEqual("123456789", row["ticket"])
        self.assertIsInstance(row["ticket"], str)

    def test_a_zero_attached_position_is_absent_not_position_zero(self) -> None:
        row, _ = self.one_order(position_by_id=0)
        self.assertIsNone(row["positionById"])

    def test_a_genuine_attached_position_survives_as_a_string(self) -> None:
        row, _ = self.one_order(position_by_id=987654321)
        self.assertEqual("987654321", row["positionById"])

    def test_an_unattached_order_has_no_position_id(self) -> None:
        row, _ = self.one_order(position_id=0)
        self.assertIsNone(row["positionId"])

    def test_a_fractional_ticket_is_refused_rather_than_rounded(self) -> None:
        # 123456789.5 must not become "123456789", which is a different, valid,
        # possibly existing ticket rather than a rounding error. Every join in the
        # payload is keyed on this string, so a truncated ticket reattributes a fill
        # to another trade and nothing downstream can tell. The house rule is to emit
        # None and leave a visible gap rather than invent a plausible value -- the same
        # rule `enums/_table.py` follows when it refuses to synthesise a name.
        row, _ = self.one_position(ticket=123456789.5)
        self.assertIsNone(row["ticket"])


class TimeTest(AdapterCase):
    def test_second_resolution_times_become_iso_utc(self) -> None:
        row, _ = self.one_position(time=EPOCH_SECONDS)
        self.assertEqual(EPOCH_SECONDS_ISO, row["time"])

    def test_millisecond_times_keep_their_milliseconds_exactly(self) -> None:
        row, _ = self.one_position(time_msc=MILLIS_FLOAT_ARTEFACT)
        self.assertEqual(MILLIS_FLOAT_ARTEFACT_ISO, row["timeMsc"])

    def test_that_millisecond_value_would_drift_under_float_division(self) -> None:
        # This test guards the one above. If the chosen value ever stops diverging
        # between the integer and float routes, the assertion above stops proving
        # that the adapter uses integer arithmetic and needs a new value.
        seconds = MILLIS_FLOAT_ARTEFACT / 1000
        whole = int(seconds)
        drifted = datetime.fromtimestamp(whole, tz=timezone.utc).replace(
            microsecond=int((seconds - whole) * 1000) * 1000
        )
        self.assertNotEqual(
            MILLIS_FLOAT_ARTEFACT_ISO, drifted.isoformat().replace("+00:00", "Z")
        )

    def test_a_time_the_terminal_never_set_is_absent_not_the_epoch(self) -> None:
        # `time_done == 0` on a live order means "not done", not 1970-01-01.
        row, _ = self.one_order(time_done=0, time_done_msc=0)
        self.assertIsNone(row["timeDone"])
        self.assertIsNone(row["timeDoneMsc"])


class PositionProfitTest(AdapterCase):
    """One ``profit`` in, one ``profit`` out. Realised is absent, not guessed.

    Product requirement: the terminal publishes a single unrealised figure per
    position. Realised-per-position can only be rebuilt by grouping history deals
    on ``positionId``, server-side. A zero here would be indistinguishable from a
    fact downstream, and a copy of the unrealised figure would double-count.
    """

    def test_the_published_profit_is_the_unrealised_one(self) -> None:
        row, _ = self.one_position(profit=6.0)
        self.assertEqual(6.0, row["profit"])

    def test_no_realised_profit_key_exists_at_all(self) -> None:
        row, _ = self.one_position(profit=6.0)
        for invented in (
            "profitRealised",
            "profitRealized",
            "realisedProfit",
            "realizedProfit",
            "profitUnrealised",
        ):
            self.assertNotIn(invented, row)

    def test_profit_is_the_only_profit_shaped_key_on_a_position(self) -> None:
        # Broader than the list above: catches any future spelling of a split the
        # connector is not in a position to compute.
        row, _ = self.one_position()
        self.assertEqual({"profit"}, {key for key in row if "profit" in key.lower()})

    def test_a_batch_with_positions_says_the_split_is_missing(self) -> None:
        _, batch = self.one_position()
        self.assertIn(self.module.POSITION_PROFIT_NOTE, batch.notes)

    def test_a_batch_with_no_positions_does_not_say_it(self) -> None:
        batch = self.read_with(positions=())
        self.assertNotIn(self.module.POSITION_PROFIT_NOTE, batch.notes)


class ErrorReturnTest(AdapterCase):
    """``None`` from a read is the package's error return, not "no rows"."""

    def test_a_failed_position_read_is_noted_rather_than_read_as_empty(self) -> None:
        batch = self.read_with(positions=None)
        self.assertEqual([], batch.positions)
        self.assertTrue(
            any("positions_get returned no result" in note for note in batch.notes),
            f"a failed read must be visible in notes; got {batch.notes}",
        )

    def test_a_failed_deal_read_is_noted(self) -> None:
        batch = self.read_with(deals=None)
        self.assertEqual([], batch.deals)
        self.assertTrue(
            any("history_deals_get returned no result" in note for note in batch.notes),
            f"a failed read must be visible in notes; got {batch.notes}",
        )

    def test_an_empty_read_is_not_noted(self) -> None:
        # The distinction is the point: no rows is a fact, no result is a failure.
        batch = self.read_with(positions=(), deals=())
        self.assertFalse(
            any("returned no result" in note for note in batch.notes),
            f"an empty window must not be reported as a failure; got {batch.notes}",
        )

    def test_reading_without_an_account_is_unavailable(self) -> None:
        adapter = self.adapter_for(FakeTerminal(account=None))
        with self.assertRaises(TerminalUnavailable):
            adapter.read(WINDOW_FROM, WINDOW_TO)


class UnknownEnumTest(AdapterCase):
    def test_an_unknown_deal_type_leaves_the_field_unnamed(self) -> None:
        row, _ = self.one_deal(type=23)
        self.assertIsNone(row["type"])

    def test_an_unknown_deal_type_is_reported_in_the_notes(self) -> None:
        _, batch = self.one_deal(type=23)
        self.assertTrue(
            any("ENUM_DEAL_TYPE" in note and "23" in note for note in batch.notes),
            f"an unmapped enum must be visible in notes; got {batch.notes}",
        )

    def test_an_unknown_deal_type_is_not_forwarded_as_its_integer(self) -> None:
        # A name-keyed lookup downstream would read 23 as a miss, but an integer
        # arriving where a name belongs is how a mislabel starts.
        row, _ = self.one_deal(type=23)
        self.assertNotEqual(23, row["type"])

    def test_a_known_deal_type_is_widened_to_its_metaquotes_name(self) -> None:
        row, _ = self.one_deal(type=1)
        self.assertEqual("DEAL_TYPE_SELL", row["type"])

    def test_enum_fields_with_no_table_here_are_forwarded_with_a_note(self) -> None:
        row, batch = self.one_position(reason=3)
        self.assertEqual(3, row["reason"])
        self.assertIn(self.module.RAW_ENUM_NOTE, batch.notes)

    def test_one_unknown_value_produces_one_note_not_one_per_row(self) -> None:
        batch = self.read_with(
            deals=(deal_row(type=23, ticket=1), deal_row(type=23, ticket=2))
        )
        matching = [note for note in batch.notes if "ENUM_DEAL_TYPE" in note]
        self.assertEqual(1, len(matching))


class WireShapeTest(AdapterCase):
    def test_field_names_arrive_in_camel_case(self) -> None:
        row, _ = self.one_position()
        self.assertIn("priceOpen", row)
        self.assertIn("timeMsc", row)
        self.assertNotIn("price_open", row)

    def test_the_account_carries_the_platform_tag(self) -> None:
        batch = self.read_with()
        self.assertEqual("mt5", batch.account["platform"])

    def test_open_and_historical_orders_arrive_in_one_list(self) -> None:
        batch = self.read_with(
            orders=(order_row(ticket=1),), history_orders=(order_row(ticket=2),)
        )
        self.assertEqual(["1", "2"], [row["ticket"] for row in batch.orders])

    def test_a_missing_field_reads_as_absent_rather_than_raising(self) -> None:
        # A broker on an older build can omit a field entirely. The adapter must
        # survive that; `getattr(..., None)` is why.
        sparse = account_row()._replace(company=None)
        batch = self.read_with(account=sparse)
        self.assertIsNone(batch.account["company"])


class WindowTest(AdapterCase):
    def test_the_history_window_reaches_the_terminal_as_naive_utc(self) -> None:
        # The bindings read a naive datetime as UTC and shift an aware one, so an
        # aware window must be flattened before it is handed over.
        adapter = self.adapter_for(FakeTerminal())
        aware_from = datetime(2025, 1, 1, tzinfo=timezone.utc)
        aware_to = aware_from + timedelta(days=7)
        adapter.read(aware_from, aware_to)
        self.assertEqual(
            (datetime(2025, 1, 1), datetime(2025, 1, 8)),
            self.terminal.args_for("history_deals_get"),
        )

    def test_an_offset_window_is_converted_not_merely_stripped(self) -> None:
        adapter = self.adapter_for(FakeTerminal())
        offset = timezone(timedelta(hours=3))
        adapter.read(datetime(2025, 1, 1, 3, 0, tzinfo=offset), datetime(2025, 1, 8))
        since = self.terminal.args_for("history_orders_get")[0]
        self.assertEqual(datetime(2025, 1, 1, 0, 0), since)
        self.assertIsNone(since.tzinfo)


class DetachTest(AdapterCase):
    def test_detach_shuts_the_session_down(self) -> None:
        adapter = self.adapter_for(FakeTerminal())
        adapter.attach()
        adapter.detach()
        self.assertIn("shutdown", self.terminal.names_called())

    def test_detach_is_idempotent(self) -> None:
        adapter = self.adapter_for(FakeTerminal())
        adapter.attach()
        adapter.detach()
        adapter.detach()
        self.assertEqual(1, self.terminal.names_called().count("shutdown"))

    def test_detaching_without_attaching_touches_nothing(self) -> None:
        adapter = self.adapter_for(FakeTerminal())
        adapter.detach()
        self.assertNotIn("shutdown", self.terminal.names_called())


if __name__ == "__main__":
    unittest.main()
