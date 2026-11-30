# FFB-106 — owner requests and draft vendor questions (30 Nov 2026)

Nothing in this document has been sent. Each item needs the owner to act or to approve sending. No vendor email, acceptance, purchase, account activation or API key was created by this work.

## 1. Actual broker MT5 metadata (blocks AC-6 and the broker half of AC-7)

**Needed from the owner:**

1. The **intended broker** for MAVI (Tickmill is the only read-only enquiry on file: ticket 51742116690).
2. The **exact MT5 server name**, as shown in the terminal (Navigator → Accounts), e.g. `Broker-Live05`.
3. The **exact symbol names** for EURUSD, XAUUSD and XAGUSD on that server, including any suffix such as `.raw`, `m` or `#`.
4. The output of the read-only script below, run once on that server, for those three symbols.
5. Whether the broker has given written permission for read-only export and storage of this data. The Tickmill ticket is still unanswered.

Without these, the three `mt5-broker-*` ledger records stay `blocked`, and every broker figure in FFB-105 stays `synthetic`.

### Read-only export script (MQL5)

**Constraints:**

- This script was **not executed in this build**, because no MT5 terminal is available here.
- It calls **no trading function**. There is no `OrderSend`, no `CTrade` and no position access.
- It writes one CSV to the terminal's `MQL5/Files` folder.
- It does not read the account number or balance.

Save it as `MQL5/Scripts/FortaFlowSymbolExport.mq5`, compile it, and run it on any chart.

```mql5
// FortaFlow FFB-106 — read-only symbol metadata and volume-field profile export.
// No trading calls. Writes MQL5/Files/fortaflow_symbol_export.csv.
#property script_show_inputs
input string InpSymbols = "EURUSD,XAUUSD,XAGUSD"; // exact broker symbol names
input int    InpBars    = 10000;                   // M1 bars to profile
input int    InpTicks   = 200000;                  // ticks to profile

void Row(int h, string sym, string key, string val) { FileWrite(h, sym, key, val); }

void OnStart()
{
   int h = FileOpen("fortaflow_symbol_export.csv", FILE_WRITE | FILE_CSV | FILE_ANSI, ',');
   if(h == INVALID_HANDLE) { Print("cannot open file: ", GetLastError()); return; }
   FileWrite(h, "symbol", "key", "value");
   Row(h, "*", "ACCOUNT_SERVER", AccountInfoString(ACCOUNT_SERVER));
   Row(h, "*", "ACCOUNT_COMPANY", AccountInfoString(ACCOUNT_COMPANY));
   Row(h, "*", "TERMINAL_BUILD", IntegerToString(TerminalInfoInteger(TERMINAL_BUILD)));
   Row(h, "*", "EXPORTED_AT_UTC", TimeToString(TimeGMT(), TIME_DATE | TIME_SECONDS));

   string syms[];
   int n = StringSplit(InpSymbols, ',', syms);
   for(int i = 0; i < n; i++)
   {
      string s = syms[i];
      StringTrimLeft(s); StringTrimRight(s);
      if(!SymbolSelect(s, true)) { Row(h, s, "ERROR", "symbol not found on this server"); continue; }

      Row(h, s, "SYMBOL_DESCRIPTION", SymbolInfoString(s, SYMBOL_DESCRIPTION));
      Row(h, s, "SYMBOL_PATH", SymbolInfoString(s, SYMBOL_PATH));
      Row(h, s, "SYMBOL_CURRENCY_BASE", SymbolInfoString(s, SYMBOL_CURRENCY_BASE));
      Row(h, s, "SYMBOL_CURRENCY_PROFIT", SymbolInfoString(s, SYMBOL_CURRENCY_PROFIT));
      Row(h, s, "SYMBOL_CURRENCY_MARGIN", SymbolInfoString(s, SYMBOL_CURRENCY_MARGIN));
      Row(h, s, "SYMBOL_DIGITS", IntegerToString(SymbolInfoInteger(s, SYMBOL_DIGITS)));
      Row(h, s, "SYMBOL_CHART_MODE", IntegerToString(SymbolInfoInteger(s, SYMBOL_CHART_MODE)));
      Row(h, s, "SYMBOL_TRADE_CALC_MODE", IntegerToString(SymbolInfoInteger(s, SYMBOL_TRADE_CALC_MODE)));
      Row(h, s, "SYMBOL_TRADE_CONTRACT_SIZE", DoubleToString(SymbolInfoDouble(s, SYMBOL_TRADE_CONTRACT_SIZE), 8));
      Row(h, s, "SYMBOL_TRADE_TICK_SIZE", DoubleToString(SymbolInfoDouble(s, SYMBOL_TRADE_TICK_SIZE), 10));
      Row(h, s, "SYMBOL_TRADE_TICK_VALUE", DoubleToString(SymbolInfoDouble(s, SYMBOL_TRADE_TICK_VALUE), 10));
      Row(h, s, "SYMBOL_VOLUME_MIN", DoubleToString(SymbolInfoDouble(s, SYMBOL_VOLUME_MIN), 8));
      Row(h, s, "SYMBOL_VOLUME_MAX", DoubleToString(SymbolInfoDouble(s, SYMBOL_VOLUME_MAX), 8));
      Row(h, s, "SYMBOL_VOLUME_STEP", DoubleToString(SymbolInfoDouble(s, SYMBOL_VOLUME_STEP), 8));
      Row(h, s, "SYMBOL_SWAP_MODE", IntegerToString(SymbolInfoInteger(s, SYMBOL_SWAP_MODE)));
      Row(h, s, "SYMBOL_SWAP_LONG", DoubleToString(SymbolInfoDouble(s, SYMBOL_SWAP_LONG), 8));
      Row(h, s, "SYMBOL_SWAP_SHORT", DoubleToString(SymbolInfoDouble(s, SYMBOL_SWAP_SHORT), 8));

      // Trading sessions per weekday (server time).
      for(int d = 0; d < 7; d++)
         for(uint k = 0; ; k++)
         {
            datetime from, to;
            if(!SymbolInfoSessionTrade(s, (ENUM_DAY_OF_WEEK)d, k, from, to)) break;
            Row(h, s, StringFormat("SESSION_%d_%d", d, k),
                TimeToString(from, TIME_MINUTES) + "-" + TimeToString(to, TIME_MINUTES));
         }

      // Volume-field population profile on M1 bars.
      MqlRates r[];
      int got = CopyRates(s, PERIOD_M1, 0, InpBars, r);
      long tickPos = 0, realPos = 0;
      for(int j = 0; j < got; j++) { if(r[j].tick_volume > 0) tickPos++; if(r[j].real_volume > 0) realPos++; }
      Row(h, s, "M1_BARS", IntegerToString(got));
      Row(h, s, "M1_FIRST_BAR", got > 0 ? TimeToString(r[0].time) : "");
      Row(h, s, "M1_TICK_VOLUME_POSITIVE", IntegerToString(tickPos));
      Row(h, s, "M1_REAL_VOLUME_POSITIVE", IntegerToString(realPos));

      // Tick-level profile: which flags and volumes are actually populated.
      MqlTick t[];
      int nt = CopyTicks(s, t, COPY_TICKS_ALL, 0, InpTicks);
      long buy = 0, sell = 0, last = 0, vol = 0, volReal = 0;
      for(int j = 0; j < nt; j++)
      {
         if((t[j].flags & TICK_FLAG_BUY) != 0) buy++;
         if((t[j].flags & TICK_FLAG_SELL) != 0) sell++;
         if((t[j].flags & TICK_FLAG_LAST) != 0) last++;
         if(t[j].volume > 0) vol++;
         if(t[j].volume_real > 0) volReal++;
      }
      Row(h, s, "TICKS", IntegerToString(nt));
      Row(h, s, "TICKS_FIRST", nt > 0 ? TimeToString(t[0].time, TIME_DATE | TIME_SECONDS) : "");
      Row(h, s, "TICKS_FLAG_BUY", IntegerToString(buy));
      Row(h, s, "TICKS_FLAG_SELL", IntegerToString(sell));
      Row(h, s, "TICKS_FLAG_LAST", IntegerToString(last));
      Row(h, s, "TICKS_VOLUME_POSITIVE", IntegerToString(vol));
      Row(h, s, "TICKS_VOLUME_REAL_POSITIVE", IntegerToString(volReal));
   }
   FileClose(h);
   Print("FortaFlow export written to MQL5/Files/fortaflow_symbol_export.csv");
}
```

**How the output will be used:**

- The CSV becomes the `symbolProperties` evidence for `mt5-broker-*`, tied to `ACCOUNT_SERVER`. A broker contract size can only be `verified` from this kind of source (FFB-105 rule).
- `real_volume` and `TICK_FLAG_BUY/SELL` counts show whether those fields are populated at all.
- Even if they are populated, they are **not** treated as executed volume or aggressor side. That requires broker documentation that defines them for these CFDs, plus a validated fixture.

## 2. Draft vendor questions (owner to approve before sending)

Each draft carries forward the existing wording: evaluation only, no subscription, no production use.

**LMAX (reply on thread `1a202614e143dbf8`; the 29 Nov follow-up is still open)**

> 1. Please confirm, per product (real-time L1/L2/ITCH, Flow Trade data, Premium/Premium Plus, historical T+1), whether XAU/USD and XAG/USD are covered, and their exact LMAX instrument identifiers.
> 2. For Flow Trade data, which delay applies to XAU/USD and XAG/USD (the 5-minute "majors" or the 30-minute category)?
> 3. Does the Trade data `side` field denote the aggressor (taker) side, the passive side or the reporting side? Is a trade price included?
> 4. Could you send the coverage list and data dictionary as attachments? The links could not be opened from our environment.
> 5. An indicative monthly price for a read-only pilot: EURUSD, XAUUSD and XAGUSD, historical T+1 plus delayed Flow, with real-time priced separately.

**Twelve Data (reply to Liam James, thread `1a208b8eb9b77726`)**

> Your replies of 23 and 24 November differ on whether Venture covers customer-run historical backtesting/replay and non-live historical charts. Please confirm in one written answer which plan covers: (a) backend storage and processing, (b) customer-initiated backtesting and replay, (c) non-live historical charts, (d) live charts — for FX (EUR/USD) and metals (XAU/USD, XAG/USD). Your business pricing page also states that price data for regions outside the United States needs additional approval for commercial use; does that apply to FX and metals, and to customers outside the US? Please also state the source/venue and side (bid, ask, mid) of the XAU/USD and XAG/USD "Spot" series, and whether any volume is supplied.

**CoinAPI / API BRICKS (reply to Anya, thread `1a20851c05a01937`)**

> Customer Agreement §1.2 grants use "for your internal business purposes only", while your emails describe customer-facing derived display under the same agreement. Please confirm in writing which clause permits the display of derived analytics to our subscribers, and whether the Commercial Use Policy amends §1.2. Please also provide FinFeed Currencies API pricing and the history start date for EUR/USD, XAU/USD and XAG/USD.

**CME Group Derived Data (after incorporation only)**

> Submit the Derived Data Scope of Use form with the legal entity and UBO. Ask for:
>
> - the exact real-time and DataMine SKUs for 6E, GC, MGC, SI, SIL and FX Tape+ (EURUSD);
> - their fields (trade price/quantity, aggressor indicator, book depth, open interest), start dates and file prices;
> - confirmation of the non-display Category C classification and fee basis (per exchange? per month?);
> - the formal derived-data fee for the stated use.

**Nasdaq — LBMA Trade Data (Olga Jancevič / Lise Mejlholm, thread `1a20ddee739eaba2`)**

> Product availability (daily T+1 and weekly), fields, delivery channels, subscription price, and whether aggregated figures or derived charts may be shown to subscribers of a research platform, with any attribution and retention rules.

**Market History (thread `1a2026125a90fb38`) — questions to resolve before any acceptance**

> 1. Territory: are there restrictions on end-user location or on FortaFlow's place of business?
> 2. Alerts: are in-app alerts derived from the licensed data covered (they are not listed)?
> 3. Please confirm the exact symbol of EUR/USD in `fx/global`.
> 4. Upstream: can you provide written confirmation of the SWFX upstream terms that permit this display use?
>
> (Do **not** reply "agreed": the proposal states that this accepts the licence.)

**Tickmill (ticket 51742116690)** — the owner's 29 Nov follow-up is pending. No new draft.

## 3. Proposed Notion updates (see the PR description for what was actually applied)

- **FFB-106:**
  - Evidence State → "Tests Present".
  - Status stays "Backlog" (or "In Review" if the owner prefers). **Not Done.**
  - Link this PR and the AC outcomes (§6 of the qualification document).
- **FFB-107:** stays blocked. Record its three gates.
- **Governance Register:** correct the four passages that still say metals are not quoted or that Market History has not replied. Add the 30 Nov proposed licence ($125, not accepted).
