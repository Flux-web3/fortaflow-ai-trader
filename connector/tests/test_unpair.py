"""``unpair``: the local token goes first, and the exit code says whether FortaFlow knows."""

from __future__ import annotations

import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fortaflow_connector import __main__ as cli
from fortaflow_connector.client import ConnectorClient, TransportFailure
from fortaflow_connector.config import DeviceRegistration, state_path
from fortaflow_connector.pairing import delete_registration, save_registration

TOKEN = "dt-unpair-THIS-IS-THE-DEVICE-TOKEN"


class UnpairTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = mock.patch.dict(os.environ, {"FORTAFLOW_CONFIG_DIR": directory.name})
        env.start()
        self.addCleanup(env.stop)
        self.path = state_path()
        self.assertTrue(self.path.is_relative_to(Path(directory.name)))
        self.calls: list[tuple[dict, dict, bool]] = []

    def pair(self) -> None:
        save_registration(DeviceRegistration(device_token=TOKEN, connection_id="c-1"))

    def unpair(self, status: int = 200, body: object = None, error: Exception | None = None):
        def transport(url, raw, headers, timeout):
            self.calls.append((json.loads(raw), headers, self.path.exists()))
            if error:
                raise error
            return status, json.dumps({"ok": True} if body is None else body).encode()

        client = ConnectorClient("https://x.test", connector_version="t", transport=transport)
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(cli, "ConnectorClient", return_value=client):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = cli.main(["unpair"])
        self.assertNotIn(TOKEN, out.getvalue() + err.getvalue())
        return code, out.getvalue(), err.getvalue()

    def test_deletes_the_token_before_telling_the_server(self) -> None:
        self.pair()
        code, out, _ = self.unpair()
        self.assertEqual(code, cli.EXIT_OK)
        self.assertIn("no longer paired", out)
        body, headers, file_was_there = self.calls[0]
        self.assertEqual(body, {"action": "unpair"})
        self.assertEqual(headers["Authorization"], f"Bearer {TOKEN}")
        self.assertFalse(file_was_there)
        self.assertFalse(self.path.exists())

    def test_a_pairing_the_server_no_longer_knows_is_a_success(self) -> None:
        self.pair()
        self.assertEqual(self.unpair(status=401)[0], cli.EXIT_OK)
        self.assertFalse(self.path.exists())

    def test_running_it_again_is_a_success_and_calls_nobody(self) -> None:
        self.pair()
        self.unpair()
        code, out, _ = self.unpair()
        self.assertEqual(code, cli.EXIT_OK)
        self.assertIn("not paired", out)
        self.assertEqual(len(self.calls), 1)

    def test_unreachable_or_failing_server_is_reported_and_the_token_is_still_gone(self) -> None:
        for answer in (
            {"error": TransportFailure("could not reach https://x.test")},
            {"status": 503},
            {"status": 400},
            {"body": {}},
        ):
            with self.subTest(answer=answer):
                self.pair()
                code, out, err = self.unpair(**answer)
                self.assertEqual(code, cli.EXIT_ERROR)
                self.assertEqual(out, "")
                self.assertIn("could not be told", err)
                self.assertIn("Retire", err)
                self.assertFalse(self.path.exists())

    def test_a_damaged_file_is_removed_without_claiming_the_server_knows(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text("{", encoding="utf-8")
        code, _, err = self.unpair()
        self.assertEqual(code, cli.EXIT_ERROR)
        self.assertIn("could not be told", err)
        self.assertEqual(self.calls, [])
        self.assertFalse(self.path.exists())

    def test_a_file_that_cannot_be_deleted_is_still_paired_and_reports_nothing(self) -> None:
        self.pair()
        with mock.patch.object(Path, "unlink", side_effect=PermissionError("in use")):
            code, _, err = self.unpair()
        self.assertEqual(code, cli.EXIT_ERROR)
        self.assertIn("still paired", err)
        self.assertEqual(self.calls, [])

    def test_a_half_written_token_file_goes_too(self) -> None:
        self.pair()
        leftover = self.path.parent / (self.path.name + ".tmp")
        leftover.write_text(TOKEN, encoding="utf-8")
        self.assertTrue(delete_registration())
        self.assertFalse(leftover.exists())


if __name__ == "__main__":
    unittest.main()
