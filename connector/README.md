# FortaFlow Connector

## What this does

The FortaFlow Connector is a small program you install on your own Windows PC or your own Windows VPS. It reads your MetaTrader 5 terminal and sends a copy of your account information to FortaFlow: balance and equity, open positions, open orders, and closed trade history.

That is how your FortaFlow dashboard shows your real account instead of figures you type in by hand. It replaces the paid third-party bridge that charged a fee for every account you connected.

## What FortaFlow can and cannot do

Please read this section before you install anything.

### 1. FortaFlow never places trades

The connector can only look. It cannot buy, sell, close, modify or cancel an order. It cannot move, transfer or withdraw money. It cannot change a setting on your account. It cannot run a strategy or an Expert Advisor on your behalf.

This is not just a promise in a document, it is built into the program. The connector is only allowed to call a fixed list of read-only MetaTrader functions. The one function that places an order, `order_send`, is not on that list and never will be. There is simply no code inside the connector that could send a trade.

The connector also only ever sends data out to FortaFlow. It never receives instructions back. There is no channel through which FortaFlow, or anyone who broke into FortaFlow, could tell your terminal to trade.

### 2. You log in to MetaTrader 5 yourself, and FortaFlow never sees your password

You open MetaTrader 5 and log in exactly as you always do. The connector then attaches to the session that is already open on your machine. It never asks for your MT5 login number, your master password or your investor password, and there is nowhere in its settings to put one. Your master password never reaches FortaFlow's servers, because the connector never learns it.

One thing to understand as a result: MetaTrader 5 must be open and logged in for your data to sync. If you close MT5, the connector keeps running and keeps reporting "terminal offline" in its log until you open MT5 again.

## Before you start

You need:

1. A Windows PC or Windows VPS that stays switched on while you want your account to sync.
2. MetaTrader 5 installed on that same machine, open, and logged in to your trading account.
3. Python 3.10 or newer, from https://www.python.org/downloads/windows/ . On the first screen of the installer, tick the box "Add Python to PATH" before you click Install. That box is what makes the commands below work.

## Install

1. Open the Start menu, type `cmd` and press Enter. A Command Prompt window opens.
2. Go to the `connector` folder that came with FortaFlow, for example `cd C:\FortaFlow\connector`.
3. Run this command. The dot at the end matters.

```
pip install .
```

## Pair (once)

Pairing links this one computer to your FortaFlow account. You only do it once per computer.

1. In the FortaFlow web app, open **Accounts** in the sidebar. In the "Connect a trading account" panel, leave **MetaTrader 5** selected and click **Set up MetaTrader 5**.
2. On the next page, click **Create connection**. FortaFlow makes the connection and takes you to its own page.
3. On that page, find the "Connector" panel and click **Pair a machine**. FortaFlow shows you a pairing code. It can be used once and it expires about ten minutes after it appears, so use it straight away. The same page lists the install commands next to the code, so you can leave it open while you work through them.
4. In Command Prompt, run the command below, replacing YOUR-PAIRING-CODE with the code from the web app.

```
python -m fortaflow_connector pair --code YOUR-PAIRING-CODE
```

The page keeps watching while you do this, so once the connector reports in, the machine appears under "Paired machines" without you refreshing anything.

Pairing saves a device token in the file `%LOCALAPPDATA%\FortaFlow\connector\device.json`. Treat that file as this computer's key to your FortaFlow account. It lives inside your own Windows user profile and is protected by your Windows account, but it is ordinary text and it is not encrypted, so do not email it and do not paste it into a chat. If you think someone else has seen it, open the connection's page in FortaFlow, click **Retire** next to this machine under "Paired machines", and then pair again with a new code.

To pair the same computer a second time you must add `--force`, because the new token replaces the stored one: `python -m fortaflow_connector pair --code YOUR-NEW-CODE --force`.

## Run

```
python -m fortaflow_connector run
```

Leave that window open. The connector syncs continuously in the background, every minute or so, and sends a regular heartbeat so FortaFlow knows it is still alive. Closing the window stops the syncing. It has no effect on your trading.

Two optional settings exist. Only use them if FortaFlow support asks you to:

- `--api-url` points the connector at a different FortaFlow address. It already defaults to the correct one, so you should not normally need this.
- `--log-level`, for example `--log-level debug`, makes the connector record more detail while support helps you diagnose a problem.

There is also `python -m fortaflow_connector run --once`, which does one heartbeat and one sync and then exits. It is only useful for checking that pairing worked.

## Keep it running at startup

MetaTrader 5 needs a logged-in Windows desktop, so the connector has to run inside your own logged-in session. Pick one of these two options.

**Option A, a Startup shortcut. This is the simplest.** Press Win+R, type `shell:startup` and press Enter. In the folder that opens, right-click, choose New, then Shortcut, and enter `python -m fortaflow_connector run` as the location. Name it FortaFlow Connector. It now starts every time you log in to Windows.

**Option B, Task Scheduler.** Open Task Scheduler, choose Create Task, then:

1. On the General tab, choose "Run only when user is logged on". Do not choose "Run whether user is logged on or not". MetaTrader 5 cannot work without a desktop session, so that setting would never sync anything.
2. On the Triggers tab, add a new trigger and set "Begin the task" to "At log on".
3. On the Actions tab, add a new action, "Start a program", and fill it in exactly like this. Program/script: `python`. Add arguments: `-m fortaflow_connector run`. Start in: any folder you like, for example `C:\FortaFlow`.
4. Save the task.

If you want your account to keep syncing while your home PC is switched off, a VPS is the better choice. MetaTrader 5 has to be open for data to flow, so some machine has to stay on.

## If something goes wrong

- **The log keeps saying "terminal offline".** MetaTrader 5 is closed, or it is open but not logged in. Open MT5 and log in. The connector picks up again on its own.
- **"python is not recognised as an internal or external command".** Python was installed without being added to PATH. Reinstall Python and tick "Add Python to PATH".
- **The connector stops with a message about the device being revoked.** This machine was retired, or the whole connection was disconnected, in the FortaFlow web app. If that was on purpose, run `python -m fortaflow_connector unpair` and you are done. If the connection was disconnected, it cannot be paired again: connect MetaTrader 5 as a new connection. If only this machine was retired, open the connection's page, click **Pair another machine** for a fresh code, and pair again with `--force`.
- **An error about the wrong account.** This computer was paired while a different MT5 account number was logged in. Either log back in to the account you paired, or pair this computer again with a new code and `--force`.

## Uninstall or disconnect

1. Close the connector window.
2. Run `python -m fortaflow_connector unpair`. This deletes the device token from this computer and tells FortaFlow to refuse it from then on. Everything the machine has already sent stays on your account. If FortaFlow cannot be reached, the command says so. In that case open the MetaTrader 5 connection in the web app and click **Retire** next to this computer.
3. Remove the program with `pip uninstall fortaflow-connector`.
4. Delete the Startup shortcut or the Task Scheduler task, if you created one.

You can also start in the web app. **Retire** stops one computer. **Disconnect** stops every computer paired to that account and ends the connection for good. FortaFlow refuses the connector from that moment, but it has no way to close a program on your computer or delete a file there. The connector closes itself the next time it tries to send, and `unpair` removes the leftover token. The connection's page shows which of these FortaFlow has seen happen.
