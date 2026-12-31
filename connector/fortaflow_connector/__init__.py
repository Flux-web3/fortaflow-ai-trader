"""FortaFlow Connector: read a local MetaTrader terminal, push to FortaFlow.

Read-only by construction. The terminal is reachable only through
:mod:`fortaflow_connector.mt5_readonly`, whose allowlist omits every mutating
call, and ``connector/tests/test_readonly.py`` fails the build if any module
here reaches past it. The transport in :mod:`fortaflow_connector.client` only
ever POSTs and acts on nothing in a response, so there is no channel through
which FortaFlow could instruct this program even if FortaFlow were compromised.

Nothing is imported here. Importing the package must not import the terminal
bindings, because ``pair`` has to work on a machine where MetaTrader is not
installed yet, and because the guard test imports this package to inspect it.
"""

from __future__ import annotations

__all__ = ["__version__"]

#: Reported to the server on every pair and heartbeat, and stored on the device
#: row so support can tell which build a trader is running. Keep it in step with
#: ``connector/pyproject.toml``; ``connector/tests/test_config.py`` asserts they
#: match, because a version that only looks right is worse than none at all.
__version__ = "0.2.0"
