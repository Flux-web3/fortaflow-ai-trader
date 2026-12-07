//+------------------------------------------------------------------+
//| FortaFlowBridge.mq5 — FFB-134 first-party READ-ONLY bridge        |
//|                                                                  |
//| Runs inside a FortaFlow-managed MT5 terminal (never on a          |
//| customer's computer). Reads account, open positions, open orders, |
//| and history orders/deals for a requested window, and writes one   |
//| JSON snapshot per request into its own MQL5/Files sandbox. The    |
//| per-account worker process picks the file up and does the ingest. |
//|                                                                  |
//| READ-ONLY BY CONSTRUCTION: this file contains no trade request,   |
//| no trade class and no trade include, and the terminal is started  |
//| with AllowLiveTrading=0. tests/security/no-order-write.test.ts    |
//| scans this file for every MQL5/MQL4 order-write call.             |
//|                                                                  |
//| STATUS: not compiled or run in the build environment (no          |
//| MetaEditor/terminal available there). See the gateway doc.        |
//+------------------------------------------------------------------+
#property copyright "FortaFlow"
#property version   "1.00"
#property strict

input int InpPollMs = 500;   // how often to look for a request (ms)

#define BRIDGE_DIR "FortaFlow\\"
#define PROTOCOL   "fortaflow-mt5-bridge/1"

bool g_helloWritten = false;

//--- JSON helpers -----------------------------------------------------
string Esc(const string s)
  {
   string out = "";
   int n = StringLen(s);
   for(int i = 0; i < n; i++)
     {
      ushort c = StringGetCharacter(s, i);
      if(c == '"')       out += "\\\"";
      else if(c == '\\') out += "\\\\";
      else if(c == '\n') out += "\\n";
      else if(c == '\r') out += "\\r";
      else if(c == '\t') out += "\\t";
      else if(c < 32)    out += StringFormat("\\u%04x", c);
      else               out += ShortToString(c);
     }
   return out;
  }
string JStr(const string k, const string v)  { return "\"" + k + "\":\"" + Esc(v) + "\""; }
string JNum(const string k, const double v)  { return "\"" + k + "\":" + StringFormat("%.10g", v); }
string JInt(const string k, const long v)    { return "\"" + k + "\":" + IntegerToString(v); }
string JTicket(const string k, const ulong v){ return "\"" + k + "\":\"" + IntegerToString((long)v) + "\""; }
string JBool(const string k, const bool v)   { return "\"" + k + "\":" + (v ? "true" : "false"); }

bool WriteAtomically(const string name, const string body)
  {
   string tmp = BRIDGE_DIR + name + ".tmp";
   int h = FileOpen(tmp, FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(h == INVALID_HANDLE)
      return false;
   FileWriteString(h, body);
   FileClose(h);
   return FileMove(tmp, 0, BRIDGE_DIR + name, FILE_REWRITE);
  }

//--- sections -----------------------------------------------------------
string AccountJson()
  {
   string s = "{";
   s += JInt("login", AccountInfoInteger(ACCOUNT_LOGIN)) + ",";
   s += JInt("tradeMode", AccountInfoInteger(ACCOUNT_TRADE_MODE)) + ",";
   s += JInt("leverage", AccountInfoInteger(ACCOUNT_LEVERAGE)) + ",";
   s += JInt("limitOrders", AccountInfoInteger(ACCOUNT_LIMIT_ORDERS)) + ",";
   s += JInt("marginSoMode", AccountInfoInteger(ACCOUNT_MARGIN_SO_MODE)) + ",";
   s += JInt("marginMode", AccountInfoInteger(ACCOUNT_MARGIN_MODE)) + ",";
   s += JInt("currencyDigits", AccountInfoInteger(ACCOUNT_CURRENCY_DIGITS)) + ",";
   s += JBool("tradeAllowed", (bool)AccountInfoInteger(ACCOUNT_TRADE_ALLOWED)) + ",";
   s += JBool("tradeExpert", (bool)AccountInfoInteger(ACCOUNT_TRADE_EXPERT)) + ",";
   s += JBool("fifoClose", (bool)AccountInfoInteger(ACCOUNT_FIFO_CLOSE)) + ",";
   s += JNum("balance", AccountInfoDouble(ACCOUNT_BALANCE)) + ",";
   s += JNum("credit", AccountInfoDouble(ACCOUNT_CREDIT)) + ",";
   s += JNum("profit", AccountInfoDouble(ACCOUNT_PROFIT)) + ",";
   s += JNum("equity", AccountInfoDouble(ACCOUNT_EQUITY)) + ",";
   s += JNum("margin", AccountInfoDouble(ACCOUNT_MARGIN)) + ",";
   s += JNum("marginFree", AccountInfoDouble(ACCOUNT_MARGIN_FREE)) + ",";
   s += JNum("marginLevel", AccountInfoDouble(ACCOUNT_MARGIN_LEVEL)) + ",";
   s += JNum("marginSoCall", AccountInfoDouble(ACCOUNT_MARGIN_SO_CALL)) + ",";
   s += JNum("marginSoSo", AccountInfoDouble(ACCOUNT_MARGIN_SO_SO)) + ",";
   s += JNum("marginInitial", AccountInfoDouble(ACCOUNT_MARGIN_INITIAL)) + ",";
   s += JNum("marginMaintenance", AccountInfoDouble(ACCOUNT_MARGIN_MAINTENANCE)) + ",";
   s += JNum("assets", AccountInfoDouble(ACCOUNT_ASSETS)) + ",";
   s += JNum("liabilities", AccountInfoDouble(ACCOUNT_LIABILITIES)) + ",";
   s += JNum("commissionBlocked", AccountInfoDouble(ACCOUNT_COMMISSION_BLOCKED)) + ",";
   // ACCOUNT_NAME (the holder's name) is deliberately not read: not needed, not collected.
   s += JStr("server", AccountInfoString(ACCOUNT_SERVER)) + ",";
   s += JStr("currency", AccountInfoString(ACCOUNT_CURRENCY)) + ",";
   s += JStr("company", AccountInfoString(ACCOUNT_COMPANY));
   return s + "}";
  }

string PositionsJson(bool &complete)
  {
   complete = true;
   string rows = "";
   int total = PositionsTotal();
   for(int i = 0; i < total; i++)
     {
      ulong t = PositionGetTicket(i);   // selects the position (read)
      if(t == 0) { complete = false; continue; }
      string r = "{";
      r += JTicket("ticket", t) + ",";
      r += JTicket("identifier", (ulong)PositionGetInteger(POSITION_IDENTIFIER)) + ",";
      r += JInt("time", PositionGetInteger(POSITION_TIME)) + ",";
      r += JInt("timeUpdate", PositionGetInteger(POSITION_TIME_UPDATE)) + ",";
      r += JInt("timeMsc", PositionGetInteger(POSITION_TIME_MSC)) + ",";
      r += JInt("timeUpdateMsc", PositionGetInteger(POSITION_TIME_UPDATE_MSC)) + ",";
      r += JInt("magic", PositionGetInteger(POSITION_MAGIC)) + ",";
      r += JInt("reason", PositionGetInteger(POSITION_REASON)) + ",";
      r += JInt("type", PositionGetInteger(POSITION_TYPE)) + ",";
      r += JNum("volume", PositionGetDouble(POSITION_VOLUME)) + ",";
      r += JNum("priceOpen", PositionGetDouble(POSITION_PRICE_OPEN)) + ",";
      r += JNum("priceCurrent", PositionGetDouble(POSITION_PRICE_CURRENT)) + ",";
      r += JNum("swap", PositionGetDouble(POSITION_SWAP)) + ",";
      r += JNum("profit", PositionGetDouble(POSITION_PROFIT)) + ",";
      r += JNum("sl", PositionGetDouble(POSITION_SL)) + ",";
      r += JNum("tp", PositionGetDouble(POSITION_TP)) + ",";
      r += JStr("symbol", PositionGetString(POSITION_SYMBOL)) + ",";
      r += JStr("comment", PositionGetString(POSITION_COMMENT)) + ",";
      r += JStr("externalId", PositionGetString(POSITION_EXTERNAL_ID));
      r += "}";
      rows += (rows == "" ? "" : ",") + r;
     }
   return "[" + rows + "]";
  }

string OrderRow(const ulong t, const bool history)
  {
   // Same fields for open (Order*) and history (HistoryOrder*) orders.
   #define OI(p) (history ? HistoryOrderGetInteger(t, p) : OrderGetInteger(p))
   #define OD(p) (history ? HistoryOrderGetDouble(t, p) : OrderGetDouble(p))
   #define OS(p) (history ? HistoryOrderGetString(t, p) : OrderGetString(p))
   string r = "{";
   r += JTicket("ticket", t) + ",";
   r += JTicket("positionId", (ulong)OI(ORDER_POSITION_ID)) + ",";
   r += JTicket("positionById", (ulong)OI(ORDER_POSITION_BY_ID)) + ",";
   r += JInt("timeSetup", OI(ORDER_TIME_SETUP)) + ",";
   r += JInt("timeDone", OI(ORDER_TIME_DONE)) + ",";
   r += JInt("timeExpiration", OI(ORDER_TIME_EXPIRATION)) + ",";
   r += JInt("timeSetupMsc", OI(ORDER_TIME_SETUP_MSC)) + ",";
   r += JInt("timeDoneMsc", OI(ORDER_TIME_DONE_MSC)) + ",";
   r += JInt("magic", OI(ORDER_MAGIC)) + ",";
   r += JInt("reason", OI(ORDER_REASON)) + ",";
   r += JInt("typeTime", OI(ORDER_TYPE_TIME)) + ",";
   r += JInt("typeFilling", OI(ORDER_TYPE_FILLING)) + ",";
   r += JInt("type", OI(ORDER_TYPE)) + ",";
   r += JInt("state", OI(ORDER_STATE)) + ",";
   r += JNum("volumeInitial", OD(ORDER_VOLUME_INITIAL)) + ",";
   r += JNum("volumeCurrent", OD(ORDER_VOLUME_CURRENT)) + ",";
   r += JNum("priceOpen", OD(ORDER_PRICE_OPEN)) + ",";
   r += JNum("priceCurrent", OD(ORDER_PRICE_CURRENT)) + ",";
   r += JNum("sl", OD(ORDER_SL)) + ",";
   r += JNum("tp", OD(ORDER_TP)) + ",";
   r += JNum("priceStoplimit", OD(ORDER_PRICE_STOPLIMIT)) + ",";
   r += JStr("symbol", OS(ORDER_SYMBOL)) + ",";
   r += JStr("comment", OS(ORDER_COMMENT)) + ",";
   r += JStr("externalId", OS(ORDER_EXTERNAL_ID));
   #undef OI
   #undef OD
   #undef OS
   return r + "}";
  }

string OpenOrdersJson(bool &complete)
  {
   complete = true;
   string rows = "";
   int total = OrdersTotal();
   for(int i = 0; i < total; i++)
     {
      ulong t = OrderGetTicket(i);   // selects the order (read)
      if(t == 0) { complete = false; continue; }
      rows += (rows == "" ? "" : ",") + OrderRow(t, false);
     }
   return "[" + rows + "]";
  }

string HistoryJson(const datetime from, const datetime to, bool &ordersComplete, bool &dealsComplete, string &orders)
  {
   ordersComplete = HistorySelect(from, to);
   dealsComplete = ordersComplete;
   orders = "";
   string deals = "";
   if(!ordersComplete)
      return "[]";
   int no = HistoryOrdersTotal();
   for(int i = 0; i < no; i++)
     {
      ulong t = HistoryOrderGetTicket(i);
      if(t == 0) { ordersComplete = false; continue; }
      orders += (orders == "" ? "" : ",") + OrderRow(t, true);
     }
   int nd = HistoryDealsTotal();
   for(int i = 0; i < nd; i++)
     {
      ulong t = HistoryDealGetTicket(i);
      if(t == 0) { dealsComplete = false; continue; }
      string r = "{";
      r += JTicket("ticket", t) + ",";
      r += JTicket("order", (ulong)HistoryDealGetInteger(t, DEAL_ORDER)) + ",";
      r += JTicket("positionId", (ulong)HistoryDealGetInteger(t, DEAL_POSITION_ID)) + ",";
      r += JInt("time", HistoryDealGetInteger(t, DEAL_TIME)) + ",";
      r += JInt("timeMsc", HistoryDealGetInteger(t, DEAL_TIME_MSC)) + ",";
      r += JInt("magic", HistoryDealGetInteger(t, DEAL_MAGIC)) + ",";
      r += JInt("reason", HistoryDealGetInteger(t, DEAL_REASON)) + ",";
      r += JInt("type", HistoryDealGetInteger(t, DEAL_TYPE)) + ",";
      r += JInt("entry", HistoryDealGetInteger(t, DEAL_ENTRY)) + ",";
      r += JNum("volume", HistoryDealGetDouble(t, DEAL_VOLUME)) + ",";
      r += JNum("price", HistoryDealGetDouble(t, DEAL_PRICE)) + ",";
      r += JNum("commission", HistoryDealGetDouble(t, DEAL_COMMISSION)) + ",";
      r += JNum("swap", HistoryDealGetDouble(t, DEAL_SWAP)) + ",";
      r += JNum("profit", HistoryDealGetDouble(t, DEAL_PROFIT)) + ",";
      r += JNum("fee", HistoryDealGetDouble(t, DEAL_FEE)) + ",";
      r += JStr("symbol", HistoryDealGetString(t, DEAL_SYMBOL)) + ",";
      r += JStr("comment", HistoryDealGetString(t, DEAL_COMMENT)) + ",";
      r += JStr("externalId", HistoryDealGetString(t, DEAL_EXTERNAL_ID));
      r += "}";
      deals += (deals == "" ? "" : ",") + r;
     }
   return "[" + deals + "]";
  }

//--- request handling ------------------------------------------------------
long JsonLong(const string json, const string key)
  {
   int p = StringFind(json, "\"" + key + "\":");
   if(p < 0) return -1;
   p += StringLen(key) + 3;
   int e = p;
   while(e < StringLen(json) && StringGetCharacter(json, e) >= '0' && StringGetCharacter(json, e) <= '9') e++;
   return StringToInteger(StringSubstr(json, p, e - p));
  }

string JsonString(const string json, const string key)
  {
   int p = StringFind(json, "\"" + key + "\":\"");
   if(p < 0) return "";
   p += StringLen(key) + 4;
   int e = StringFind(json, "\"", p);
   return e < 0 ? "" : StringSubstr(json, p, e - p);
  }

void ServeRequest()
  {
   string req = BRIDGE_DIR + "request.json";
   if(!FileIsExist(req)) return;
   int h = FileOpen(req, FILE_READ | FILE_TXT | FILE_ANSI);
   if(h == INVALID_HANDLE) return;
   string body = "";
   while(!FileIsEnding(h)) body += FileReadString(h);
   FileClose(h);
   FileDelete(req);

   string requestId = JsonString(body, "requestId");
   long from = JsonLong(body, "fromServer");
   long to = JsonLong(body, "toServer");
   // Request ids are UUIDs: anything else is ignored rather than used in a file name.
   if(StringLen(requestId) != 36 || from < 0 || to < from) return;

   bool posOk, ordOk, histOrdOk, dealsOk;
   string histOrders;
   string positions = PositionsJson(posOk);
   string openOrders = OpenOrdersJson(ordOk);
   string deals = HistoryJson((datetime)from, (datetime)to, histOrdOk, dealsOk, histOrders);
   int err = GetLastError();

   string s = "{";
   s += JStr("protocol", PROTOCOL) + ",";
   s += JStr("requestId", requestId) + ",";
   s += JInt("serverTime", (long)TimeTradeServer()) + ",";
   s += JInt("gmtTime", (long)TimeGMT()) + ",";
   s += "\"terminal\":{" + JBool("connected", (bool)TerminalInfoInteger(TERMINAL_CONNECTED)) + "," +
        JInt("build", TerminalInfoInteger(TERMINAL_BUILD)) + "," +
        JStr("company", TerminalInfoString(TERMINAL_COMPANY)) + "},";
   s += "\"account\":" + AccountJson() + ",";
   s += "\"positions\":{" + JBool("complete", posOk) + ",\"rows\":" + positions + "},";
   s += "\"orders\":{" + JBool("complete", ordOk) + ",\"rows\":" + openOrders + "},";
   s += "\"historyOrders\":{" + JBool("complete", histOrdOk) + "," + JInt("from", from) + "," + JInt("to", to) + ",\"rows\":[" + histOrders + "]},";
   s += "\"deals\":{" + JBool("complete", dealsOk) + "," + JInt("from", from) + "," + JInt("to", to) + ",\"rows\":" + deals + "},";
   s += "\"errors\":[" + (err == 0 ? "" : "{" + JStr("section", "history") + "," + JInt("code", err) + "," + JStr("message", "") + "}") + "]";
   s += "}";
   WriteAtomically("response-" + requestId + ".json", s);
  }

void TryHello()
  {
   if(g_helloWritten) return;
   if(!TerminalInfoInteger(TERMINAL_CONNECTED) || AccountInfoInteger(ACCOUNT_LOGIN) == 0) return;
   string s = "{";
   s += JInt("login", AccountInfoInteger(ACCOUNT_LOGIN)) + ",";
   s += JStr("server", AccountInfoString(ACCOUNT_SERVER)) + ",";
   s += JBool("tradeAllowed", (bool)AccountInfoInteger(ACCOUNT_TRADE_ALLOWED)) + ",";
   s += JInt("build", TerminalInfoInteger(TERMINAL_BUILD)) + ",";
   s += JInt("serverTime", (long)TimeTradeServer()) + ",";
   s += JInt("gmtTime", (long)TimeGMT());
   s += "}";
   g_helloWritten = WriteAtomically("hello.json", s);
  }

//--- lifecycle ---------------------------------------------------------------
int OnInit()
  {
   EventSetMillisecondTimer(MathMax(100, InpPollMs));
   return INIT_SUCCEEDED;
  }

void OnDeinit(const int reason) { EventKillTimer(); }

void OnTimer()
  {
   TryHello();
   if(g_helloWritten) ServeRequest();
  }

void OnTick() { /* no trading logic, by design */ }
//+------------------------------------------------------------------+
