"""Settings, paths and the redaction that keeps the token out of the logs.

Why this test exists
--------------------
Three claims in ``config.py`` are load-bearing and none of them are visible at
runtime until they are already wrong.

**The version is a support tool.** ``__version__`` is sent on every pair and
heartbeat and stored on the device row so support can tell which build a trader is
running. Two copies of it exist -- ``__init__.py`` and ``pyproject.toml`` -- and a
version that only looks right is worse than none at all, so this file compares
them rather than trusting a habit.

**The token is never rendered.** ``DeviceRegistration`` overrides ``__repr__`` and
``__str__`` so an f-string, a ``%s`` in a log line, or a ``%r`` in a traceback
frame all print a placeholder. The test searches the rendered string for the
literal token, because "it looks redacted" is not the property that matters.

**The token lives outside the source tree.** Per-user, under ``%LOCALAPPDATA%`` on
Windows: a token beside the code is a token in somebody's next ``git add -A``, and
traders copy program folders around.

Nothing here writes a file, and no test reads the real environment except to
confirm the override that keeps the tests off a real Windows profile.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

from fortaflow_connector import __version__
from fortaflow_connector.config import (
    DEFAULT_API_URL,
    DEFAULT_HEARTBEAT_SECONDS,
    DEFAULT_HISTORY_DAYS,
    DEFAULT_SYNC_SECONDS,
    REDACTED,
    STATE_FILENAME,
    DeviceRegistration,
    Settings,
    config_dir,
    load_settings,
    state_path,
)

CONNECTOR_ROOT = Path(__file__).resolve().parent.parent
PYPROJECT = CONNECTOR_ROOT / "pyproject.toml"

TOKEN = "dt-9f3c-THIS-IS-THE-DEVICE-TOKEN"


def declared_version() -> str:
    """The version in ``pyproject.toml``, parsed rather than pattern-matched.

    ``tomllib`` is standard from 3.11; the connector supports 3.10, so the regex
    is the fallback rather than the plan.
    """
    raw = PYPROJECT.read_bytes()
    try:
        import tomllib
    except ModuleNotFoundError:
        found = re.search(r'^version\s*=\s*"([^"]+)"', raw.decode("utf-8"), re.MULTILINE)
        if found is None:
            raise AssertionError(f"no version found in {PYPROJECT}") from None
        return found.group(1)
    return str(tomllib.loads(raw.decode("utf-8"))["project"]["version"])


class VersionTest(unittest.TestCase):
    def test_the_package_version_matches_the_project_metadata(self) -> None:
        # Support reads this off the device row to reproduce a trader's problem. A
        # build that reports the wrong version sends them to the wrong changelog.
        self.assertEqual(declared_version(), __version__)

    def test_the_version_is_a_release_number_not_a_placeholder(self) -> None:
        self.assertRegex(__version__, r"^\d+\.\d+\.\d+")


class DefaultsTest(unittest.TestCase):
    """The documented cadence. Changing one of these changes fleet-wide load."""

    def test_the_documented_defaults_are_the_actual_defaults(self) -> None:
        self.assertEqual(60, DEFAULT_SYNC_SECONDS)
        self.assertEqual(60, DEFAULT_HEARTBEAT_SECONDS)
        self.assertEqual(30, DEFAULT_HISTORY_DAYS)

    def test_settings_carry_those_defaults(self) -> None:
        settings = Settings()
        self.assertEqual(DEFAULT_SYNC_SECONDS, settings.sync_seconds)
        self.assertEqual(DEFAULT_HEARTBEAT_SECONDS, settings.heartbeat_seconds)
        self.assertEqual(DEFAULT_HISTORY_DAYS, settings.history_days)

    def test_the_default_platform_is_mt5(self) -> None:
        self.assertEqual("mt5", Settings().platform)

    def test_the_default_api_url_has_no_trailing_slash(self) -> None:
        self.assertFalse(DEFAULT_API_URL.endswith("/"))

    def test_settings_are_frozen(self) -> None:
        # "Safe to log" is a property of the type, and a mutable settings object
        # is one that can be changed after it was judged safe.
        with self.assertRaises(Exception):
            Settings().sync_seconds = 5  # type: ignore[misc]


class LoadSettingsTest(unittest.TestCase):
    """Explicit argument, then environment, then default. Never a response body."""

    def test_the_environment_can_set_the_intervals(self) -> None:
        settings = load_settings(
            {
                "FORTAFLOW_SYNC_SECONDS": "120",
                "FORTAFLOW_HEARTBEAT_SECONDS": "90",
                "FORTAFLOW_HISTORY_DAYS": "7",
            }
        )
        self.assertEqual((120, 90, 7), (settings.sync_seconds, settings.heartbeat_seconds, settings.history_days))

    def test_junk_in_the_environment_falls_back_to_the_default(self) -> None:
        # A typo in an interval must not stop a trader's sync entirely.
        settings = load_settings({"FORTAFLOW_SYNC_SECONDS": "soon"})
        self.assertEqual(DEFAULT_SYNC_SECONDS, settings.sync_seconds)

    def test_a_zero_interval_falls_back_rather_than_spinning(self) -> None:
        settings = load_settings({"FORTAFLOW_SYNC_SECONDS": "0"})
        self.assertEqual(DEFAULT_SYNC_SECONDS, settings.sync_seconds)

    def test_a_negative_interval_falls_back(self) -> None:
        settings = load_settings({"FORTAFLOW_HISTORY_DAYS": "-30"})
        self.assertEqual(DEFAULT_HISTORY_DAYS, settings.history_days)

    def test_an_explicit_api_url_beats_the_environment(self) -> None:
        settings = load_settings(
            {"FORTAFLOW_API_URL": "https://from-env.example"},
            api_url="https://explicit.example",
        )
        self.assertEqual("https://explicit.example", settings.api_url)

    def test_a_trailing_slash_is_stripped_from_the_api_url(self) -> None:
        settings = load_settings({}, api_url="https://explicit.example/")
        self.assertEqual("https://explicit.example", settings.api_url)

    def test_an_empty_environment_yields_the_defaults(self) -> None:
        settings = load_settings({})
        self.assertEqual(DEFAULT_API_URL, settings.api_url)
        self.assertEqual(DEFAULT_SYNC_SECONDS, settings.sync_seconds)

    def test_the_device_label_comes_from_the_machine_name(self) -> None:
        self.assertEqual("TRADER-PC", load_settings({"COMPUTERNAME": "TRADER-PC"}).device_label)

    def test_a_machine_with_no_name_still_gets_a_label(self) -> None:
        self.assertEqual("windows-pc", load_settings({}).device_label)


class StatePathTest(unittest.TestCase):
    """Per-user, outside the source tree, and never beside the code."""

    def test_the_state_file_lands_under_local_appdata_on_windows(self) -> None:
        env = {"LOCALAPPDATA": r"C:\Users\trader\AppData\Local"}
        path = state_path(env)
        self.assertEqual(Path(env["LOCALAPPDATA"]) / "FortaFlow" / "connector", path.parent)
        self.assertEqual(STATE_FILENAME, path.name)

    def test_a_machine_with_no_local_appdata_still_gets_a_per_user_path(self) -> None:
        # macOS and Linux developer machines: a hidden directory in the home
        # directory is the sane equivalent, and is still per-user.
        path = state_path({})
        self.assertEqual(Path.home() / ".fortaflow" / "connector" / STATE_FILENAME, path)

    def test_the_override_wins_over_local_appdata(self) -> None:
        # This is the hook the tests use to stay off a real Windows profile.
        env = {
            "FORTAFLOW_CONFIG_DIR": r"D:\temp\fortaflow",
            "LOCALAPPDATA": r"C:\Users\trader\AppData\Local",
        }
        self.assertEqual(Path(r"D:\temp\fortaflow"), config_dir(env))

    def test_an_empty_override_is_ignored_rather_than_used(self) -> None:
        env = {"FORTAFLOW_CONFIG_DIR": "", "LOCALAPPDATA": r"C:\Users\trader\AppData\Local"}
        self.assertEqual(
            Path(env["LOCALAPPDATA"]) / "FortaFlow" / "connector", config_dir(env)
        )

    def test_the_state_file_is_never_inside_the_source_tree(self) -> None:
        # A token in the working tree is a token in somebody's next `git add -A`.
        resolved = state_path().resolve()
        self.assertNotIn(CONNECTOR_ROOT, [resolved, *resolved.parents])

    def test_the_real_state_path_is_absolute(self) -> None:
        self.assertTrue(state_path().is_absolute())

    @unittest.skipUnless(sys.platform == "win32", "the shipped platform is Windows")
    def test_on_this_windows_machine_the_path_is_under_local_appdata(self) -> None:
        self.assertIn("AppData", str(state_path()))


class RedactionTest(unittest.TestCase):
    """The token must not appear in any rendering of the registration.

    Product requirement. ``logging.info("%s", registration)``, an f-string and a
    ``%r`` in a traceback frame all reach these two methods, so all three are
    checked rather than assumed equivalent.
    """

    def registration(self) -> DeviceRegistration:
        return DeviceRegistration(
            device_token=TOKEN,
            connection_id="conn-42",
            expected_login=51234567,
            expected_server="ICMarketsSC-Demo",
        )

    def test_repr_does_not_contain_the_token(self) -> None:
        self.assertNotIn(TOKEN, repr(self.registration()))

    def test_str_does_not_contain_the_token(self) -> None:
        self.assertNotIn(TOKEN, str(self.registration()))

    def test_an_f_string_does_not_contain_the_token(self) -> None:
        registration = self.registration()
        self.assertNotIn(TOKEN, f"{registration}")
        self.assertNotIn(TOKEN, f"{registration!r}")

    def test_percent_formatting_does_not_contain_the_token(self) -> None:
        # This is the shape a log call takes: LOGGER.info("%s", registration).
        self.assertNotIn(TOKEN, "%s" % (self.registration(),))
        self.assertNotIn(TOKEN, "%r" % (self.registration(),))

    def test_the_placeholder_is_shown_in_its_place(self) -> None:
        self.assertIn(REDACTED, repr(self.registration()))

    def test_the_identifiers_are_still_visible(self) -> None:
        # `expected_login` and `expected_server` are identifiers, not secrets, and
        # they are what support needs to diagnose a mismatch.
        rendered = repr(self.registration())
        self.assertIn("conn-42", rendered)
        self.assertIn("51234567", rendered)
        self.assertIn("ICMarketsSC-Demo", rendered)

    def test_the_token_is_still_readable_by_the_code_that_needs_it(self) -> None:
        # Redaction is for rendering only; the client still has to send it.
        self.assertEqual(TOKEN, self.registration().device_token)

    def test_a_registration_is_frozen(self) -> None:
        with self.assertRaises(Exception):
            self.registration().device_token = "other"  # type: ignore[misc]

    def test_pairing_state_defaults_to_no_expected_account(self) -> None:
        # A registration with no expected account fails `verify` closed rather
        # than matching everything.
        bare = DeviceRegistration(device_token=TOKEN, connection_id="c1")
        self.assertIsNone(bare.expected_login)
        self.assertIsNone(bare.expected_server)


if __name__ == "__main__":
    unittest.main()
