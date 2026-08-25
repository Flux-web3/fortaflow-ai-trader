"""The device token on disk: written atomically, hardened, and never logged.

Why this test exists
--------------------
``pairing.py`` is the only module in the connector that writes a credential to a
disk, and every failure mode it has is silent.

**A corrupt file must not look like a crash.** The trader's machine loses power
mid-write, an antivirus product truncates the file, someone opens ``device.json``
in Notepad and saves it as UTF-16. The connector's job in all three cases is to
say "pair this computer again" and name the file -- not to raise
``JSONDecodeError`` out of a service loop, where it reads as a bug in FortaFlow
and produces a support ticket instead of a fix the trader can perform.

**A leaked token is unrecoverable.** The token is a long-lived bearer credential.
It must not reach a log record at any level, or an exception message, on any path
-- including the paths where the file *contains* the token and the code is
complaining about the file. So the tests here write the real token into the
fixtures and then search the messages for it, rather than checking that the code
looks careful.

**A half-written token file is worse than none.** The write goes through a
temporary file and a rename. A leftover ``device.json.tmp`` would be a second
copy of the credential with default permissions, so its absence is asserted.

**The hardening must not lock the connector out.** ``icacls /inheritance:r``
narrows the file to the current account, Administrators and SYSTEM. If the owner
token were ever wrong the write would still succeed and the *next* load would
fail -- on the trader's machine, not here. One test on Windows therefore runs the
real command and then loads the file back.

Nothing in this file touches a real profile: ``setUp`` points
``FORTAFLOW_CONFIG_DIR`` at a fresh ``tempfile`` directory and then asserts that
``state_path()`` actually resolved inside it before any test is allowed to write.
"""

from __future__ import annotations

import getpass
import json
import logging
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

from fortaflow_connector import config, pairing
from fortaflow_connector.config import DeviceRegistration
from fortaflow_connector.pairing import (
    PairingStoreError,
    StoredState,
    load_registration,
    save_registration,
)

ENV_OVERRIDE = "FORTAFLOW_CONFIG_DIR"

#: Distinctive on purpose: every secrecy assertion in this file is a substring
#: search, so the value must not plausibly occur in a path, a key or a message.
TOKEN = "dt-7b41-THIS-IS-THE-DEVICE-TOKEN"
CONNECTION_ID = "conn-8f2e"
LOGIN = 51234567
SERVER = "ICMarketsSC-Demo"

_ABSENT = object()


class FakeSubprocess:
    """Stands in for the ``subprocess`` module *inside* ``pairing``.

    The ACL step is the one place this module shells out. Replacing the module
    reference rather than patching ``subprocess.run`` itself keeps the stdlib
    untouched, and records the exact argument vector so a test can assert the
    command that was issued instead of guessing from a side effect.
    """

    TimeoutExpired = subprocess.TimeoutExpired

    def __init__(self, *, result: Any = None, raises: BaseException | None = None) -> None:
        self.commands: list[list[str]] = []
        self.timeouts: list[Any] = []
        self._result = result
        self._raises = raises

    def run(self, command: list[str], **kwargs: Any) -> Any:
        self.commands.append([str(part) for part in command])
        self.timeouts.append(kwargs.get("timeout"))
        if self._raises is not None:
            raise self._raises
        if self._result is not None:
            return self._result
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    @property
    def command(self) -> list[str]:
        if not self.commands:
            raise AssertionError("the ACL command was never issued")
        return self.commands[0]


class PairingCase(unittest.TestCase):
    """A temporary profile, a fake ``icacls``, and a silenced logger."""

    #: ``RealAclTest`` turns this off to exercise the genuine command.
    patch_subprocess = True

    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory(prefix="fortaflow-pairing-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        # Deliberately two levels deep and absent: `save_registration` is required
        # to create its own directory on a machine that has never paired.
        self.config_dir = self.root / "FortaFlow" / "connector"
        self.use_config_dir(self.config_dir)

        if self.patch_subprocess:
            self.subprocess = FakeSubprocess()
            self.patch(pairing, "subprocess", self.subprocess)

        # No handler anywhere in the chain means `logging.lastResort` prints
        # warnings to stderr and pollutes the run; a NullHandler counts as
        # "handled" without suppressing `assertLogs`.
        logger = logging.getLogger("fortaflow_connector.pairing")
        handler = logging.NullHandler()
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)

    # -- harness ------------------------------------------------------------- #

    def use_config_dir(self, directory: Path) -> None:
        """Point the override at ``directory`` and prove the redirect took.

        The assertion is the point. If the override ever stopped working, these
        tests would write a token file into a real ``%LOCALAPPDATA%`` and pass
        while doing it.
        """
        previous = os.environ.get(ENV_OVERRIDE, _ABSENT)
        os.environ[ENV_OVERRIDE] = str(directory)
        self.addCleanup(self._restore_env, previous)
        self.state = config.state_path()
        self.assertEqual(directory / config.STATE_FILENAME, self.state)
        self.assertTrue(
            str(self.state).startswith(str(self.root)),
            f"the harness escaped its temporary directory: {self.state}",
        )

    @staticmethod
    def _restore_env(previous: Any) -> None:
        if previous is _ABSENT:
            os.environ.pop(ENV_OVERRIDE, None)
        else:
            os.environ[ENV_OVERRIDE] = previous

    def patch(self, target: Any, attribute: str, value: Any) -> None:
        original = getattr(target, attribute)
        setattr(target, attribute, value)
        self.addCleanup(setattr, target, attribute, original)

    def registration(self, **overrides: Any) -> DeviceRegistration:
        fields: dict[str, Any] = {
            "device_token": TOKEN,
            "connection_id": CONNECTION_ID,
            "expected_login": LOGIN,
            "expected_server": SERVER,
        }
        fields.update(overrides)
        return DeviceRegistration(**fields)

    def write_state(self, text: str) -> None:
        """Put arbitrary bytes where the loader will look for the registration."""
        self.state.parent.mkdir(parents=True, exist_ok=True)
        self.state.write_text(text, encoding="utf-8", newline="\n")

    def write_state_bytes(self, raw: bytes) -> None:
        self.state.parent.mkdir(parents=True, exist_ok=True)
        self.state.write_bytes(raw)

    def assertNoToken(self, text: str) -> None:
        self.assertNotIn(TOKEN, text, "the device token reached a message")


class RoundTripTest(PairingCase):
    """Save then load. Anything lost here logs a trader out on the next restart."""

    def test_a_saved_registration_loads_back_identically(self) -> None:
        save_registration(self.registration())
        loaded = load_registration()
        self.assertEqual(TOKEN, loaded.device_token)
        self.assertEqual(CONNECTION_ID, loaded.connection_id)
        self.assertEqual(LOGIN, loaded.expected_login)
        self.assertEqual(SERVER, loaded.expected_server)

    def test_a_registration_with_no_expected_account_round_trips_as_none(self) -> None:
        # Not a detail: `expected_login is None` is what makes account
        # verification fail closed, so it must survive the disk unchanged rather
        # than coming back as 0 or "".
        save_registration(self.registration(expected_login=None, expected_server=None))
        loaded = load_registration()
        self.assertIsNone(loaded.expected_login)
        self.assertIsNone(loaded.expected_server)

    def test_save_returns_the_path_it_wrote(self) -> None:
        path = save_registration(self.registration())
        self.assertEqual(self.state, path)
        self.assertTrue(path.is_file())

    def test_the_directory_is_created_on_a_machine_that_never_paired(self) -> None:
        self.assertFalse(self.config_dir.exists())
        save_registration(self.registration())
        self.assertTrue(self.config_dir.is_dir())

    def test_re_pairing_replaces_the_file_rather_than_appending(self) -> None:
        # A trader who re-pairs must not end up with two JSON documents in one
        # file -- which loads as a corrupt file and locks them out.
        save_registration(self.registration())
        save_registration(self.registration(device_token="dt-second", connection_id="conn-2"))
        loaded = load_registration()
        self.assertEqual("dt-second", loaded.device_token)
        self.assertEqual("conn-2", loaded.connection_id)

    def test_no_temporary_file_survives_the_write(self) -> None:
        # A leftover `device.json.tmp` is a second copy of the credential that
        # nothing hardened and nothing will ever clean up.
        save_registration(self.registration())
        self.assertEqual([], sorted(str(p) for p in self.config_dir.glob("*.tmp")))

    def test_only_the_state_file_is_left_in_the_directory(self) -> None:
        save_registration(self.registration())
        self.assertEqual([config.STATE_FILENAME], [p.name for p in self.config_dir.iterdir()])


class OnDiskShapeTest(PairingCase):
    """The file is a contract with future versions of this connector."""

    def stored(self) -> dict[str, Any]:
        save_registration(self.registration())
        return json.loads(self.state.read_text(encoding="utf-8"))

    def test_the_file_holds_exactly_the_four_documented_keys(self) -> None:
        # Product requirement, stated in the module docstring: identifiers only,
        # no settings. Mixing configuration into this file would make every
        # config edit a secret-handling decision. Do not widen this set to park
        # an unrelated value here.
        self.assertEqual(
            {"connection_id", "device_token", "expected_login", "expected_server"},
            set(self.stored()),
        )

    def test_the_file_contains_no_mt5_credential(self) -> None:
        # There is no MT5 password anywhere in the connector: the trader logs
        # into the terminal themselves and `initialize()` attaches to that
        # session. A key like this appearing would mean that changed.
        text = json.dumps(self.stored()).lower()
        for forbidden in ("password", "investor", "secret", "master"):
            with self.subTest(key=forbidden):
                self.assertNotIn(forbidden, text)

    def test_the_file_is_a_json_object_not_an_array(self) -> None:
        self.assertIsInstance(self.stored(), dict)

    def test_the_file_is_utf8_and_newline_terminated(self) -> None:
        save_registration(self.registration())
        raw = self.state.read_bytes()
        self.assertTrue(raw.endswith(b"\n"))
        self.assertNotIn(b"\r\n", raw)  # written with newline="\n" on purpose

    def test_an_unknown_key_written_by_a_newer_version_is_ignored(self) -> None:
        # Forward compatibility: a trader who downgrades the connector must not
        # be logged out because the file gained a field.
        self.write_state(
            json.dumps(
                {
                    "connection_id": CONNECTION_ID,
                    "device_token": TOKEN,
                    "expected_login": LOGIN,
                    "expected_server": SERVER,
                    "something_from_version_9": {"nested": True},
                }
            )
        )
        self.assertEqual(TOKEN, load_registration().device_token)

    def test_the_stored_shape_defaults_to_no_expected_account(self) -> None:
        state = StoredState(connection_id=CONNECTION_ID, device_token=TOKEN)
        self.assertIsNone(state.expected_login)
        self.assertIsNone(state.expected_server)

    def test_the_stored_shape_is_frozen(self) -> None:
        state = StoredState(connection_id=CONNECTION_ID, device_token=TOKEN)
        with self.assertRaises(Exception):
            state.device_token = "other"  # type: ignore[misc]


class MissingFileTest(PairingCase):
    """The commonest case: this computer was never paired."""

    def test_a_missing_file_raises_the_pairing_error(self) -> None:
        with self.assertRaises(PairingStoreError):
            load_registration()

    def test_a_missing_file_does_not_raise_file_not_found(self) -> None:
        # A bare `FileNotFoundError` escaping the service loop reads as a bug in
        # FortaFlow rather than an instruction the trader can act on.
        try:
            load_registration()
        except PairingStoreError as exc:
            self.assertNotIsInstance(exc, FileNotFoundError)
        else:
            self.fail("a missing registration was accepted")

    def test_the_message_names_the_file_and_the_command_that_fixes_it(self) -> None:
        # Encoded product requirement: this string is what a trader is shown
        # when the connector will not start. It must say where to look and what
        # to run, or it generates a support ticket instead of a fix.
        with self.assertRaises(PairingStoreError) as caught:
            load_registration()
        message = str(caught.exception)
        self.assertIn(str(self.state), message)
        self.assertIn("pair", message.lower())
        self.assertIn("--code", message)

    def test_the_pairing_error_is_a_runtime_error(self) -> None:
        # Callers that guard a broad `RuntimeError` still catch it.
        self.assertTrue(issubclass(PairingStoreError, RuntimeError))

    def test_an_empty_directory_is_not_mistaken_for_a_registration(self) -> None:
        self.config_dir.mkdir(parents=True)
        with self.assertRaises(PairingStoreError):
            load_registration()


class CorruptFileTest(PairingCase):
    """Every unusable file is one actionable error, never a stdlib traceback."""

    def assertRejected(self, *, contains: str = "") -> str:
        with self.assertRaises(PairingStoreError) as caught:
            load_registration()
        message = str(caught.exception)
        self.assertIn(str(self.state), message)
        if contains:
            self.assertIn(contains, message)
        self.assertNoToken(message)
        return message

    def test_a_truncated_file_is_reported_rather_than_crashing(self) -> None:
        # Power loss mid-write, or an antivirus product that clipped the file.
        self.write_state('{"connection_id": "conn-8f2e", "device_tok')
        self.assertRejected(contains="unreadable")

    def test_a_truncated_file_does_not_raise_a_json_error(self) -> None:
        # `json.JSONDecodeError` is a `ValueError`; letting one out of here would
        # surface in the service loop as an unhandled crash with no instruction.
        self.write_state("{oh dear")
        try:
            load_registration()
        except PairingStoreError as exc:
            self.assertNotIsInstance(exc, ValueError)
            self.assertIsInstance(exc.__cause__, ValueError)  # the cause is kept
        else:
            self.fail("a truncated registration was accepted")

    def test_an_empty_file_is_reported(self) -> None:
        self.write_state("")
        self.assertRejected(contains="unreadable")

    def test_bytes_that_are_not_utf8_are_reported(self) -> None:
        # Notepad saving as UTF-16 produces exactly this.
        self.write_state_bytes(b"\xff\xfe{\x00\x22\x00")
        self.assertRejected(contains="unreadable")

    def test_a_json_array_is_not_accepted_as_a_registration(self) -> None:
        self.write_state(json.dumps([{"device_token": TOKEN, "connection_id": CONNECTION_ID}]))
        self.assertRejected(contains="not a JSON object")

    def test_a_bare_json_string_is_not_accepted(self) -> None:
        self.write_state(json.dumps(TOKEN))
        self.assertRejected(contains="not a JSON object")

    def test_json_null_is_not_accepted(self) -> None:
        self.write_state("null")
        self.assertRejected(contains="not a JSON object")

    def test_a_missing_token_is_reported_as_incomplete(self) -> None:
        self.write_state(json.dumps({"connection_id": CONNECTION_ID}))
        self.assertRejected(contains="incomplete")

    def test_a_missing_connection_id_is_reported_as_incomplete(self) -> None:
        self.write_state(json.dumps({"device_token": TOKEN}))
        self.assertRejected(contains="incomplete")

    def test_a_blank_token_is_rejected_rather_than_sent(self) -> None:
        # An empty Bearer credential would 401 on every request forever, and the
        # 401 handler treats that as a revoked device -- so a blank token in the
        # file would look like the account had been unpaired on the server.
        self.write_state(json.dumps({"device_token": "", "connection_id": CONNECTION_ID}))
        self.assertRejected(contains="incomplete")

    def test_a_whitespace_only_token_is_rejected_like_an_empty_one(self) -> None:
        # `"   "` is a truthy `str`, so a truthiness check would load a blank
        # credential as a valid one. It would then go out as `Authorization: Bearer
        # ` , the server would answer 401, and the client maps 401 to DeviceRevoked --
        # reporting a corrupt local file to the trader as "this device was unpaired on
        # the server", which is a different problem with a different fix. Emptiness is
        # therefore tested with `.strip()`, matching how `_as_str` already treats
        # `expected_server` two lines further down.
        self.write_state(json.dumps({"device_token": "   ", "connection_id": CONNECTION_ID}))
        self.assertRejected(contains="incomplete")

    def test_a_whitespace_only_connection_id_is_rejected(self) -> None:
        # Same guard: a blank connection id is sent on every heartbeat and ingest call
        # and matches no row, so the sync fails on the server side for a reason the
        # local logs never explain.
        self.write_state(json.dumps({"device_token": TOKEN, "connection_id": "   "}))
        self.assertRejected(contains="incomplete")

    def test_a_non_string_token_is_rejected_rather_than_coerced(self) -> None:
        # `str(12345)` would be a plausible-looking token and a guaranteed 401.
        self.write_state(json.dumps({"device_token": 12345, "connection_id": CONNECTION_ID}))
        self.assertRejected(contains="incomplete")

    def test_a_null_token_is_rejected(self) -> None:
        self.write_state(json.dumps({"device_token": None, "connection_id": CONNECTION_ID}))
        self.assertRejected(contains="incomplete")

    def test_a_directory_where_the_file_belongs_is_reported(self) -> None:
        # A trader who created a folder called device.json by accident.
        self.state.mkdir(parents=True)
        self.assertRejected(contains="unreadable")

    def test_a_login_stored_as_a_string_is_still_understood(self) -> None:
        # Older files and hand-edited ones spell the login as a string; refusing
        # it would unpair a working install for no benefit.
        self.write_state(
            json.dumps(
                {"device_token": TOKEN, "connection_id": CONNECTION_ID, "expected_login": "51234567"}
            )
        )
        self.assertEqual(51234567, load_registration().expected_login)

    def test_a_junk_login_becomes_none_and_fails_closed(self) -> None:
        # `None` means "no expected account", which `verify` treats as a failure
        # rather than a match -- so a damaged login field stops the sync instead
        # of accepting whichever account happens to be logged in.
        self.write_state(
            json.dumps(
                {"device_token": TOKEN, "connection_id": CONNECTION_ID, "expected_login": "n/a"}
            )
        )
        self.assertIsNone(load_registration().expected_login)

    def test_a_blank_server_becomes_none_rather_than_matching_nothing(self) -> None:
        self.write_state(
            json.dumps(
                {"device_token": TOKEN, "connection_id": CONNECTION_ID, "expected_server": "   "}
            )
        )
        self.assertIsNone(load_registration().expected_server)

    def test_a_server_name_is_stripped_of_stray_whitespace(self) -> None:
        self.write_state(
            json.dumps(
                {
                    "device_token": TOKEN,
                    "connection_id": CONNECTION_ID,
                    "expected_server": f"  {SERVER}\n",
                }
            )
        )
        self.assertEqual(SERVER, load_registration().expected_server)


class WriteFailureTest(PairingCase):
    """A disk that refuses the write names the path, and only the path."""

    def test_a_blocked_directory_raises_the_pairing_error(self) -> None:
        blocker = self.root / "not-a-directory"
        blocker.write_text("I am a file", encoding="utf-8")
        self.use_config_dir(blocker)  # the "directory" is this file
        with self.assertRaises(PairingStoreError) as caught:
            save_registration(self.registration())
        message = str(caught.exception)
        self.assertIn(str(blocker), message)
        self.assertNoToken(message)

    def test_a_blocked_write_keeps_the_underlying_os_error_as_the_cause(self) -> None:
        blocker = self.root / "also-not-a-directory"
        blocker.write_text("I am a file", encoding="utf-8")
        self.use_config_dir(blocker)
        with self.assertRaises(PairingStoreError) as caught:
            save_registration(self.registration())
        self.assertIsInstance(caught.exception.__cause__, OSError)


class SecrecyTest(PairingCase):
    """The token appears in no log record and no exception message, ever."""

    LOGGER_NAME = "fortaflow_connector.pairing"

    def test_a_successful_save_logs_the_path_and_not_the_token(self) -> None:
        with self.assertLogs(self.LOGGER_NAME, level="DEBUG") as captured:
            save_registration(self.registration())
        joined = "\n".join(captured.output)
        self.assertIn(str(self.state), joined)
        self.assertNoToken(joined)

    def test_no_log_record_carries_the_token_as_an_argument(self) -> None:
        # `assertLogs` formats the message, so a token passed as a lazy `%s`
        # argument would be caught above too -- but a record whose `args` hold
        # the token also reaches any handler with a custom formatter.
        with self.assertLogs(self.LOGGER_NAME, level="DEBUG") as captured:
            save_registration(self.registration())
        for record in captured.records:
            with self.subTest(message=record.msg):
                self.assertNoToken(repr(record.args))
                self.assertNoToken(record.getMessage())

    def test_a_load_failure_over_a_file_containing_the_token_stays_quiet(self) -> None:
        # The nastiest shape: the file the code is complaining about holds the
        # credential, so any message that echoes contents leaks it.
        self.write_state(json.dumps({"device_token": TOKEN}))
        with self.assertRaises(PairingStoreError) as caught:
            load_registration()
        self.assertNoToken(str(caught.exception))
        self.assertNoToken(repr(caught.exception))

    def test_a_corrupt_file_message_does_not_echo_the_contents(self) -> None:
        self.write_state('{"device_token": "' + TOKEN + '", trunca')
        with self.assertRaises(PairingStoreError) as caught:
            load_registration()
        self.assertNoToken(str(caught.exception))

    def test_the_acl_warning_names_the_command_and_not_the_token(self) -> None:
        self.subprocess._result = subprocess.CompletedProcess(
            ["icacls.exe"], 5, stdout="", stderr="Access is denied."
        )
        with self.assertLogs(self.LOGGER_NAME, level="WARNING") as captured:
            save_registration(self.registration())
        joined = "\n".join(captured.output)
        self.assertIn(str(self.state), joined)
        self.assertNoToken(joined)

    def test_a_successful_load_logs_nothing_at_all(self) -> None:
        save_registration(self.registration())
        logger = logging.getLogger(self.LOGGER_NAME)
        records: list[logging.LogRecord] = []
        handler = logging.Handler()
        handler.emit = records.append  # type: ignore[method-assign]
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)
        load_registration()
        self.assertEqual([], [record.getMessage() for record in records])


class AclTest(PairingCase):
    """The hardening step: issued on Windows, and never fatal."""

    @unittest.skipUnless(sys.platform.startswith("win"), "the ACL step is Windows only")
    def test_the_acl_command_targets_the_file_that_was_written(self) -> None:
        save_registration(self.registration())
        self.assertIn(str(self.state), self.subprocess.command)

    @unittest.skipUnless(sys.platform.startswith("win"), "the ACL step is Windows only")
    def test_the_acl_command_breaks_inheritance(self) -> None:
        # Without `/inheritance:r` the grants below are additive and every
        # principal the parent directory admits keeps its access -- which is the
        # whole failure this step exists to prevent.
        save_registration(self.registration())
        self.assertIn("/inheritance:r", self.subprocess.command)

    @unittest.skipUnless(sys.platform.startswith("win"), "the ACL step is Windows only")
    def test_the_acl_grants_the_current_account_and_system(self) -> None:
        save_registration(self.registration())
        command = self.subprocess.command
        self.assertIn(f"{getpass.getuser()}:F", command)
        self.assertIn("SYSTEM:F", command)

    @unittest.skipUnless(sys.platform.startswith("win"), "the ACL step is Windows only")
    def test_the_acl_call_cannot_hang_the_connector(self) -> None:
        # A wedged `icacls` on a domain-joined machine must not stop the service
        # from starting, so the call is bounded.
        save_registration(self.registration())
        self.assertIsNotNone(self.subprocess.timeouts[0])

    @unittest.skipUnless(sys.platform.startswith("win"), "the ACL step is Windows only")
    def test_the_acl_runs_after_the_file_exists(self) -> None:
        # Restricting a path that has not been written yet either fails or, worse,
        # succeeds against a file created later with default permissions.
        seen: list[bool] = []
        self.patch(
            pairing,
            "subprocess",
            _WatchingSubprocess(lambda: seen.append(self.state.is_file())),
        )
        save_registration(self.registration())
        self.assertEqual([True], seen)

    def test_a_failed_acl_does_not_lose_the_pairing(self) -> None:
        # Encoded product requirement: a missing hardening step on a laptop is
        # not worth losing a trader's pairing on a VPS. Do not "fix" this by
        # raising -- the token has already been written at this point.
        self.subprocess._result = subprocess.CompletedProcess(
            ["icacls.exe"], 1332, stdout="", stderr="No mapping between account names."
        )
        save_registration(self.registration())
        self.assertEqual(TOKEN, load_registration().device_token)

    def test_a_missing_icacls_does_not_lose_the_pairing(self) -> None:
        self.patch(pairing, "subprocess", FakeSubprocess(raises=FileNotFoundError("icacls.exe")))
        save_registration(self.registration())
        self.assertEqual(TOKEN, load_registration().device_token)

    def test_a_timed_out_icacls_does_not_lose_the_pairing(self) -> None:
        self.patch(
            pairing,
            "subprocess",
            FakeSubprocess(raises=subprocess.TimeoutExpired(["icacls.exe"], 20)),
        )
        save_registration(self.registration())
        self.assertEqual(TOKEN, load_registration().device_token)

    @unittest.skipIf(sys.platform.startswith("win"), "the non-Windows branch")
    def test_off_windows_the_step_is_skipped_and_said_so(self) -> None:
        with self.assertLogs("fortaflow_connector.pairing", level="WARNING") as captured:
            save_registration(self.registration())
        self.assertEqual([], self.subprocess.commands)
        self.assertIn("Windows", "\n".join(captured.output))


class _WatchingSubprocess(FakeSubprocess):
    """Calls a probe at the moment ``run`` is entered, then behaves normally."""

    def __init__(self, probe: Any) -> None:
        super().__init__()
        self._probe = probe

    def run(self, command: list[str], **kwargs: Any) -> Any:
        self._probe()
        return super().run(command, **kwargs)


class RealAclTest(PairingCase):
    """One test that lets the real command run, because a wrong ACL locks us out.

    Everything else here fakes ``icacls`` so the suite is hermetic, which means
    nothing else would notice if the owner token were wrong: the save succeeds
    either way and the *load* is what breaks -- on the trader's machine, weeks
    later. This runs the genuine command against a file in a temporary directory
    and then reads the file back.
    """

    patch_subprocess = False

    @unittest.skipUnless(sys.platform.startswith("win"), "icacls exists on Windows only")
    def test_the_file_is_still_readable_after_the_real_hardening(self) -> None:
        save_registration(self.registration())
        self.assertEqual(TOKEN, load_registration().device_token)

    @unittest.skipUnless(sys.platform.startswith("win"), "icacls exists on Windows only")
    def test_the_real_command_reports_success_or_warns(self) -> None:
        # Either outcome is acceptable -- what is not acceptable is a silent
        # failure, so a non-zero return must produce a warning record.
        logger = logging.getLogger("fortaflow_connector.pairing")
        records: list[logging.LogRecord] = []
        handler = logging.Handler()
        handler.emit = records.append  # type: ignore[method-assign]
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)
        save_registration(self.registration())
        warnings = [r for r in records if r.levelno >= logging.WARNING]
        for record in warnings:
            with self.subTest(message=record.getMessage()):
                self.assertNoToken(record.getMessage())
                self.assertIn(str(self.state), record.getMessage())


class HarnessTest(PairingCase):
    """The redirect these tests depend on, asserted rather than assumed."""

    def test_the_override_puts_the_state_file_in_the_temporary_directory(self) -> None:
        self.assertEqual(self.config_dir / config.STATE_FILENAME, config.state_path())

    def test_nothing_here_can_reach_a_real_local_appdata(self) -> None:
        # If this ever fails, a test run is writing a device token into the
        # developer's own Windows profile.
        real = os.environ.get("LOCALAPPDATA")
        if real:
            self.assertNotIn(real, str(config.state_path()))


if __name__ == "__main__":
    unittest.main()
