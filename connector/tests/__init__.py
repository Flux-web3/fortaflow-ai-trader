"""Connector tests.

This file exists so that ``python -m unittest discover -s tests -t .`` works from
``connector/``: unittest's discovery requires the start directory to be an
importable package, and without it the run fails with "Start directory is not
importable" before a single test is collected.

Nothing is imported here on purpose. ``test_readonly.py`` walks this tree as
*text* to prove no module outside ``mt5_readonly.py`` imports ``MetaTrader5``, and
the rest of the suite injects fakes rather than touching a terminal -- so the
whole suite runs on macOS and Linux, where the ``MetaTrader5`` wheel does not
exist.
"""
