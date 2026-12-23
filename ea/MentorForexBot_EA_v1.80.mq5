#property version   "1.80"
#property description "MentorForexBot v1.80 - M1/M5/M15/M30 scalping feeds, MT5 calendar and live XAUUSDm tick relay; Exness DEMO only"
#include <Trade/Trade.mqh>

CTrade Trade;

// ============================================================
// v1.72: Worker v1.72 report compatibility, UTC command-expiry parsing,
// stable close-event capture, and hard risk ceilings.
// v1.70: multi-position hedging support, aggregate SL-risk guard,
// daily equity-loss guard, margin checks, break-even and trailing protection.
// Entries remain Worker-commanded. DEMO-only remains enforced.
// CONFIGURATION
// ============================================================

input string GoldSymbol = "XAUUSDm";
input string WorkerURL = "https://mentor-forexbot.ayindeolamilekan0031.workers.dev";
input string DeviceName = "MentorForexBot Desktop";
input string PairingCode = "";

input int HealthIntervalSeconds = 30;
input int HeartbeatIntervalSeconds = 30;
input int CandleUploadIntervalSeconds = 30;
input int CalendarUploadIntervalSeconds = 900; // 15-minute snapshot; one D1 row per upload
input int LiveQuoteUploadIntervalSeconds = 1;
input int LiveQuoteHttpTimeoutMs = 1200;
input int CommandPollIntervalSeconds = 5;

input int CandleBatchSize = 200;
input int HistoryDays = 365;

input bool EnableM1 = true;
input bool EnableM5 = true;
input bool EnableM15 = true;
input bool EnableM30 = true;
input bool EnableH1 = false;
input bool EnableH4 = false;
input bool EnableD1 = false;

input bool EnableAutomatedExecution = false;

// Position and account-wide risk limits.
input int MaximumOpenPositions = 3;
input double MaximumRiskPercent = 0.25;          // Per-position risk (% equity)
input double MaximumAggregateRiskPercent = 1.00; // All open SL risk (% equity)
input double MaximumDailyLossPercent = 1.50;      // Equity drawdown from daily baseline
input double MaximumSpreadPoints = 100;
input double MaximumFreeMarginUsePercent = 25.0;
input int MaximumDeviationPoints = 30;
input ulong MagicNumber = 170001;

// Local position protection. Values are expressed in initial R multiples.
input bool EnableBreakEven = true;
input double BreakEvenTriggerR = 1.00;
input double BreakEvenOffsetPoints = 5;
input bool EnableTrailingStop = true;
input double TrailingStartR = 1.50;
input double TrailingDistanceR = 0.75;
input int ManagementIntervalSeconds = 2;
input int PositionReportIntervalSeconds = 10;

#define TF_COUNT 7
#define MAX_CANDLE_BATCH_SIZE 200
#define MAX_UTC_OFFSET_SECONDS 50400

ENUM_TIMEFRAMES CandleTF[TF_COUNT] =
{
   PERIOD_M1, PERIOD_M5, PERIOD_M15, PERIOD_M30,
   PERIOD_H1, PERIOD_H4, PERIOD_D1
};

string CandleNames[TF_COUNT] =
{
   "1m", "5m", "15m", "30m", "1h", "4h", "1d"
};

int CandleSeconds[TF_COUNT] =
{
   60, 300, 900, 1800, 3600, 14400, 86400
};

string DeviceToken = "";
string TokenFile = "MentorForexBot_device.dat";

datetime LastHeartbeat = 0;
datetime LastCandleUpload = 0;
datetime LastCalendarUpload = 0;
datetime LastLiveQuoteUpload = 0;
datetime LastLiveQuoteLog = 0;
long LastLiveQuoteTickMsc = 0;
datetime LastCommandPoll = 0;
datetime LastHealthCheck = 0;

int NextHistoryPosition[TF_COUNT] = {1,1,1,1,1,1,1};

bool HistoryBackfillComplete[TF_COUNT] =
{
   false,false,false,false,false,false,false
};

bool CommandProcessing = false;
datetime LastPositionManagement = 0;
datetime LastPositionReport = 0;
datetime LastDailyBaselineCheck = 0;
string DailyBaselineKey = "";

// ============================================================
// BASIC UTILITIES
// ============================================================

string Endpoint(string path)
{
   return WorkerURL + path;
}

string BoolText(bool value)
{
   return value ? "true" : "false";
}

string JsonEscape(string value)
{
   StringReplace(value, "\\", "\\\\");
   StringReplace(value, "\"", "\\\"");
   StringReplace(value, "\r", "\\r");
   StringReplace(value, "\n", "\\n");
   StringReplace(value, "\t", "\\t");
   return value;
}

string JsonNumber(double value, int digits=8)
{
   if(!MathIsValidNumber(value))
      return "null";

   return DoubleToString(value,digits);
}

bool IsTimeframeEnabled(int index)
{
   if(index==0) return EnableM1;
   if(index==1) return EnableM5;
   if(index==2) return EnableM15;
   if(index==3) return EnableM30;
   if(index==4) return EnableH1;
   if(index==5) return EnableH4;
   if(index==6) return EnableD1;
   return false;
}

bool IsValidToken(string token)
{
   if(StringLen(token)!=64)
      return false;

   for(int i=0;i<64;i++)
   {
      ushort c=StringGetCharacter(token,i);

      if(!((c>='0' && c<='9') ||
           (c>='a' && c<='f') ||
           (c>='A' && c<='F')))
         return false;
   }

   return true;
}

bool IsValidPairingCode(string code)
{
   if(StringLen(code)!=6)
      return false;

   for(int i=0;i<6;i++)
   {
      ushort c=StringGetCharacter(code,i);
      if(c<'0' || c>'9')
         return false;
   }

   return true;
}

// ============================================================
// JSON PARSING
// ============================================================

int SkipJSONSpace(string json,int position)
{
   while(position<StringLen(json))
   {
      ushort c=StringGetCharacter(json,position);

      if(c!=' ' && c!='\r' && c!='\n' && c!='\t')
         break;

      position++;
   }

   return position;
}

int FindJSONValue(string json,string key)
{
   string search="\""+key+"\"";
   int p=StringFind(json,search);

   if(p<0)
      return -1;

   p=StringFind(json,":",p);

   if(p<0)
      return -1;

   return SkipJSONSpace(json,p+1);
}

string JSONString(string json,string key)
{
   int p=FindJSONValue(json,key);

   if(p<0 || p>=StringLen(json))
      return "";

   if(StringGetCharacter(json,p)!='"')
      return "";

   p++;

   string result="";
   bool escaped=false;

   for(int i=p;i<StringLen(json);i++)
   {
      ushort c=StringGetCharacter(json,i);

      if(escaped)
      {
         if(c=='n') result+="\n";
         else if(c=='r') result+="\r";
         else if(c=='t') result+="\t";
         else result+=ShortToString(c);

         escaped=false;
         continue;
      }

      if(c=='\\')
      {
         escaped=true;
         continue;
      }

      if(c=='"')
         return result;

      result+=ShortToString(c);
   }

   return "";
}

double JSONNumber(string json,string key,double fallback=0)
{
   int p=FindJSONValue(json,key);

   if(p<0 || p>=StringLen(json))
      return fallback;

   int end=p;

   while(end<StringLen(json))
   {
      ushort c=StringGetCharacter(json,end);

      if(c==',' || c=='}' || c==']' ||
         c==' ' || c=='\r' || c=='\n')
         break;

      end++;
   }

   if(end<=p)
      return fallback;

   string value=StringSubstr(json,p,end-p);

   if(value=="null" || value=="")
      return fallback;

   return StringToDouble(value);
}

string JSONObject(string json,string key)
{
   int p=FindJSONValue(json,key);

   if(p<0 || p>=StringLen(json))
      return "";

   if(StringGetCharacter(json,p)!='{')
      return "";

   int start=p;
   int depth=0;
   bool inside=false;
   bool escaped=false;

   for(int i=p;i<StringLen(json);i++)
   {
      ushort c=StringGetCharacter(json,i);

      if(inside)
      {
         if(escaped)
         {
            escaped=false;
            continue;
         }

         if(c=='\\')
         {
            escaped=true;
            continue;
         }

         if(c=='"')
            inside=false;

         continue;
      }

      if(c=='"')
      {
         inside=true;
         continue;
      }

      if(c=='{') depth++;

      if(c=='}')
      {
         depth--;

         if(depth==0)
            return StringSubstr(json,start,i-start+1);
      }
   }

   return "";
}

bool JSONSuccess(string json)
{
   int p=FindJSONValue(json,"success");

   if(p<0)
      return false;

   return StringSubstr(json,p,4)=="true";
}

// ============================================================
// HTTP
// ============================================================

int SendRequest(
   string method,
   string url,
   string body,
   string token,
   string &response,
   int timeoutMs=15000
)
{
   char data[];
   char result[];

   string responseHeaders;

   ArrayResize(data,0);

   if(body!="")
   {
      int size=StringToCharArray(
         body,data,0,WHOLE_ARRAY,CP_UTF8
      );

      if(size>0)
         ArrayResize(data,size-1);
   }

   string headers="Content-Type: application/json\r\n";

   if(token!="")
      headers+="Authorization: Bearer "+token+"\r\n";

   ResetLastError();

   int status=WebRequest(
      method,
      url,
      headers,
      timeoutMs,
      data,
      result,
      responseHeaders
   );

   if(status==-1)
   {
      Print("[HTTP] Error ",GetLastError()," | ",url);
      response="";
      return -1;
   }

   response=CharArrayToString(result,0,-1,CP_UTF8);

   return status;
}

// ============================================================
// ACCOUNT AND EXECUTION SECURITY
// ============================================================

string GetAccountTradeMode()
{
   long mode=AccountInfoInteger(ACCOUNT_TRADE_MODE);

   if(mode==ACCOUNT_TRADE_MODE_DEMO) return "DEMO";
   if(mode==ACCOUNT_TRADE_MODE_REAL) return "REAL";
   if(mode==ACCOUNT_TRADE_MODE_CONTEST) return "CONTEST";

   return "UNKNOWN";
}

bool IsDemoAccount()
{
   return AccountInfoInteger(ACCOUNT_TRADE_MODE)==
          ACCOUNT_TRADE_MODE_DEMO;
}

bool IsDemoExnessEnvironmentAllowed()
{
   if(!IsDemoAccount())
   {
      Print("[SECURITY] Only DEMO accounts are permitted.");
      return false;
   }

   if(StringFind(AccountInfoString(ACCOUNT_SERVER),"Exness")<0)
   {
      Print("[SECURITY] Exness server validation failed.");
      return false;
   }

   if(!TerminalInfoInteger(TERMINAL_CONNECTED))
      return false;

   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED))
      return false;

   if(!AccountInfoInteger(ACCOUNT_TRADE_ALLOWED))
      return false;

   return true;
}

bool IsExecutionEnvironmentAllowed()
{
   return EnableAutomatedExecution && IsDemoExnessEnvironmentAllowed();
}

// ============================================================
// BROKER CLOCK
// ============================================================

bool GetBrokerClock(
   datetime &serverNow,
   datetime &gmtNow,
   long &offset
)
{
   serverNow=TimeTradeServer();

   if(serverNow<=0)
      serverNow=TimeCurrent();

   gmtNow=TimeGMT();

   if(serverNow<=0 || gmtNow<=0)
      return false;

   long raw=(long)serverNow-(long)gmtNow;

   if(MathAbs((double)raw)>MAX_UTC_OFFSET_SECONDS)
      return false;

   long rounded=(long)MathRound((double)raw/900.0)*900;

   if(MathAbs((double)(raw-rounded))>120)
      return false;

   offset=rounded;
   return true;
}

string FormatUTC(datetime value)
{
   if(value<=0)
      return "";

   string s=TimeToString(value,TIME_DATE|TIME_SECONDS);

   StringReplace(s,".","-");
   StringReplace(s," ","T");

   return s+"Z";
}

string QuoteTimestamp(datetime brokerTime)
{
   datetime serverNow,gmtNow;
   long offset;

   if(!GetBrokerClock(serverNow,gmtNow,offset))
      return "";

   return FormatUTC((datetime)((long)brokerTime-offset));
}

// ============================================================
// SYMBOL VALIDATION
// ============================================================

bool ValidateGoldSymbol()
{
   if(!SymbolSelect(GoldSymbol,true))
      return false;

   double point=SymbolInfoDouble(GoldSymbol,SYMBOL_POINT);

   return point>0;
}

bool GetQuote(
   double &bid,
   double &ask,
   datetime &quoteTime
)
{
   MqlTick tick;

   if(!SymbolInfoTick(GoldSymbol,tick))
      return false;

   if(tick.bid<=0 || tick.ask<=tick.bid)
      return false;

   bid=tick.bid;
   ask=tick.ask;
   quoteTime=(datetime)tick.time;

   return quoteTime>0;
}

// ============================================================
// DEVICE TOKEN
// ============================================================

bool SaveDeviceToken(string token)
{
   if(!IsValidToken(token))
      return false;

   int h=FileOpen(
      TokenFile,
      FILE_WRITE|FILE_TXT|FILE_ANSI
   );

   if(h==INVALID_HANDLE)
      return false;

   FileWriteString(h,token);
   FileClose(h);

   return true;
}

bool LoadDeviceToken()
{
   if(!FileIsExist(TokenFile))
      return false;

   int h=FileOpen(
      TokenFile,
      FILE_READ|FILE_TXT|FILE_ANSI
   );

   if(h==INVALID_HANDLE)
      return false;

   string token=FileReadString(h);
   FileClose(h);

   StringTrimLeft(token);
   StringTrimRight(token);

   if(!IsValidToken(token))
      return false;

   DeviceToken=token;
   return true;
}

// ============================================================
// PAIRING
// ============================================================

bool PairDevice()
{
   if(!IsValidPairingCode(PairingCode))
   {
      Print("[PAIR] Enter a valid six-digit pairing code.");
      return false;
   }

   string body="{";
   body+="\"code\":\""+JsonEscape(PairingCode)+"\",";
   body+="\"deviceName\":\""+JsonEscape(DeviceName)+"\"";
   body+="}";

   string response;

   int status=SendRequest(
      "POST",
      Endpoint("/api/mt5/pair"),
      body,
      "",
      response
   );

   if(status!=200 || !JSONSuccess(response))
   {
      Print("[PAIR] Failed: ",response);
      return false;
   }

   string token=JSONString(response,"deviceToken");

   if(!IsValidToken(token))
      return false;

   if(!SaveDeviceToken(token))
      return false;

   DeviceToken=token;

   Print("[PAIR] Device paired successfully.");

   return true;
}

// ============================================================
// HEARTBEAT
// ============================================================

// ============================================================
// BROKER TRADING SESSION TELEMETRY
// Times are broker-server seconds from midnight. The UTC offset is
// reported separately; unknown schedules must never grant permission.
// ============================================================

string BuildTradingSessionsJSON()
{
   string sessions="[";
   int accepted=0;
   for(int day=0;day<7;day++)
   {
      for(uint session=0;session<10;session++)
      {
         datetime sessionFrom=0,sessionTo=0;
         if(!SymbolInfoSessionTrade(GoldSymbol,(ENUM_DAY_OF_WEEK)day,session,sessionFrom,sessionTo))
            break;
         MqlDateTime fromParts,toParts;
         TimeToStruct(sessionFrom,fromParts);
         TimeToStruct(sessionTo,toParts);
         int fromSeconds=fromParts.hour*3600+fromParts.min*60+fromParts.sec;
         int toSeconds=toParts.hour*3600+toParts.min*60+toParts.sec;
         if(fromSeconds<0 || fromSeconds>=86400 || toSeconds<0 || toSeconds>=86400 || fromSeconds==toSeconds)
            continue;
         if(accepted>0) sessions+=",";
         sessions+="{\"day\":"+IntegerToString(day)+",";
         sessions+="\"fromSeconds\":"+IntegerToString(fromSeconds)+",";
         sessions+="\"toSeconds\":"+IntegerToString(toSeconds)+"}";
         accepted++;
      }
   }
   sessions+="]";
   return sessions;
}

long GetBrokerUTCOffsetSeconds()
{
   datetime serverNow=TimeTradeServer();
   if(serverNow<=0) serverNow=TimeCurrent();
   datetime utcNow=TimeGMT();
   if(serverNow<=0 || utcNow<=0) return 0;
   long offset=(long)serverNow-(long)utcNow;
   if(MathAbs((double)offset)>MAX_UTC_OFFSET_SECONDS) return 0;
   return offset;
}

string BuildHeartbeatJSON()
{
   double bid=0,ask=0;
   datetime quoteTime=0;

   bool quoteOK=GetQuote(bid,ask,quoteTime);

   double point=SymbolInfoDouble(GoldSymbol,SYMBOL_POINT);
   double spread=0;

   if(quoteOK && point>0)
      spread=(ask-bid)/point;

   string quoteJSON="null";

   if(quoteOK)
   {
      string timestamp=QuoteTimestamp(quoteTime);

      if(timestamp!="")
         quoteJSON="\""+timestamp+"\"";
   }

   string body="{";

   body+="\"accountTradeMode\":\""+GetAccountTradeMode()+"\",";
   body+="\"balance\":"+JsonNumber(AccountInfoDouble(ACCOUNT_BALANCE),2)+",";
   body+="\"equity\":"+JsonNumber(AccountInfoDouble(ACCOUNT_EQUITY),2)+",";
   body+="\"freeMargin\":"+JsonNumber(AccountInfoDouble(ACCOUNT_MARGIN_FREE),2)+",";
   body+="\"marginLevel\":"+JsonNumber(AccountInfoDouble(ACCOUNT_MARGIN_LEVEL),2)+",";
   body+="\"bid\":"+(quoteOK?JsonNumber(bid,10):"null")+",";
   body+="\"ask\":"+(quoteOK?JsonNumber(ask,10):"null")+",";
   body+="\"quoteTime\":"+quoteJSON+",";
   body+="\"currency\":\""+JsonEscape(AccountInfoString(ACCOUNT_CURRENCY))+"\",";
   body+="\"company\":\""+JsonEscape(AccountInfoString(ACCOUNT_COMPANY))+"\",";
   body+="\"server\":\""+JsonEscape(AccountInfoString(ACCOUNT_SERVER))+"\",";
   body+="\"accountLogin\":\""+IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN))+"\",";
   body+="\"digits\":"+IntegerToString((int)SymbolInfoInteger(GoldSymbol,SYMBOL_DIGITS))+",";
   body+="\"point\":"+JsonNumber(point,10)+",";
   body+="\"tickSize\":"+JsonNumber(SymbolInfoDouble(GoldSymbol,SYMBOL_TRADE_TICK_SIZE),10)+",";
   body+="\"tickValue\":"+JsonNumber(SymbolInfoDouble(GoldSymbol,SYMBOL_TRADE_TICK_VALUE),8)+",";
   body+="\"volumeMin\":"+JsonNumber(SymbolInfoDouble(GoldSymbol,SYMBOL_VOLUME_MIN),4)+",";
   body+="\"volumeMax\":"+JsonNumber(SymbolInfoDouble(GoldSymbol,SYMBOL_VOLUME_MAX),4)+",";
   body+="\"volumeStep\":"+JsonNumber(SymbolInfoDouble(GoldSymbol,SYMBOL_VOLUME_STEP),4)+",";
   body+="\"stopsLevel\":"+IntegerToString((int)SymbolInfoInteger(GoldSymbol,SYMBOL_TRADE_STOPS_LEVEL))+",";
   body+="\"freezeLevel\":"+IntegerToString((int)SymbolInfoInteger(GoldSymbol,SYMBOL_TRADE_FREEZE_LEVEL))+",";
   body+="\"spreadPoints\":"+JsonNumber(spread,2)+",";
   body+="\"accountTradeAllowed\":"+BoolText((bool)AccountInfoInteger(ACCOUNT_TRADE_ALLOWED))+",";
   body+="\"symbolTradeAllowed\":"+BoolText(SymbolInfoInteger(GoldSymbol,SYMBOL_TRADE_MODE)!=SYMBOL_TRADE_MODE_DISABLED)+",";
   body+="\"terminalConnected\":"+BoolText((bool)TerminalInfoInteger(TERMINAL_CONNECTED))+",";
   body+="\"terminalTradeAllowed\":"+BoolText((bool)TerminalInfoInteger(TERMINAL_TRADE_ALLOWED))+",";
   body+="\"eaExecutionEnabled\":"+BoolText(EnableAutomatedExecution)+",";
   body+="\"brokerUtcOffsetSeconds\":"+IntegerToString(GetBrokerUTCOffsetSeconds())+",";
   body+="\"tradingSessions\":"+BuildTradingSessionsJSON();
   body+="}";

   return body;
}

bool SendHeartbeat()
{
   if(DeviceToken=="")
      return false;

   string response;

   int status=SendRequest(
      "POST",
      Endpoint("/api/mt5/heartbeat"),
      BuildHeartbeatJSON(),
      DeviceToken,
      response
   );

   if(status==200 && JSONSuccess(response))
   {
      LastHeartbeat=TimeLocal();
      Print("[HEARTBEAT] Uploaded successfully.");
      return true;
   }

   Print("[HEARTBEAT] Failed: ",response);
   return false;
}


bool UploadLiveQuote()
{
   if(DeviceToken=="") return false;
   MqlTick tick;
   if(!SymbolInfoTick(GoldSymbol,tick) || tick.bid<=0 ||
      tick.ask<=tick.bid || tick.time_msc<=0) return false;
   datetime now=TimeLocal();
   int interval=(int)MathMax(1,LiveQuoteUploadIntervalSeconds);
   if(LastLiveQuoteUpload>0 && now-LastLiveQuoteUpload<interval) return false;
   if(tick.time_msc<=LastLiveQuoteTickMsc) return false;

   datetime serverNow,gmtNow;
   long offset;
   if(!GetBrokerClock(serverNow,gmtNow,offset)) return false;
   long utcTimeMsc=tick.time_msc-offset*1000;
   if(utcTimeMsc<=0) return false;
   double point=SymbolInfoDouble(GoldSymbol,SYMBOL_POINT);
   double spreadPoints=point>0?(tick.ask-tick.bid)/point:0;

   string body="{";
   body+="\"symbol\":\""+JsonEscape(GoldSymbol)+"\",";
   body+="\"bid\":"+JsonNumber(tick.bid,10)+",";
   body+="\"ask\":"+JsonNumber(tick.ask,10)+",";
   body+="\"spreadPoints\":"+JsonNumber(spreadPoints,2)+",";
   body+="\"quoteTimeMs\":"+IntegerToString(utcTimeMsc)+",";
   body+="\"quoteTime\":\""+FormatUTC((datetime)(utcTimeMsc/1000))+"\"";
   body+="}";

   string response;
   int timeoutMs=(int)MathMax(500,MathMin(LiveQuoteHttpTimeoutMs,5000));
   int status=SendRequest("POST",Endpoint("/api/mt5/live-quote"),
      body,DeviceToken,response,timeoutMs);
   if(status==200 && JSONSuccess(response)) {
      LastLiveQuoteUpload=now;
      LastLiveQuoteTickMsc=tick.time_msc;
      if(LastLiveQuoteLog==0 || now-LastLiveQuoteLog>=60) {
         Print("[LIVE QUOTE] Exness XAUUSDm relay active. Bid: ",
            DoubleToString(tick.bid,(int)SymbolInfoInteger(GoldSymbol,SYMBOL_DIGITS)),
            " Ask: ",
            DoubleToString(tick.ask,(int)SymbolInfoInteger(GoldSymbol,SYMBOL_DIGITS)));
         LastLiveQuoteLog=now;
      }
      return true;
   }
   if(LastLiveQuoteLog==0 || now-LastLiveQuoteLog>=15) {
      Print("[LIVE QUOTE] Relay upload failed. HTTP: ",status," | ",response);
      LastLiveQuoteLog=now;
   }
   return false;
}

// ============================================================
// CANDLE UPLOAD
// ============================================================

bool ConvertCandleTime(datetime brokerTime,datetime &utcTime)
{
   datetime serverNow,gmtNow;
   long offset;

   if(!GetBrokerClock(serverNow,gmtNow,offset))
      return false;

   utcTime=(datetime)((long)brokerTime-offset);

   return utcTime>0;
}

string BuildCandleJSON(MqlRates &rate,int index)
{
   datetime utc;

   if(!ConvertCandleTime(rate.time,utc))
      return "";

   long timestamp=(long)utc;
   int interval=CandleSeconds[index];

   timestamp=(timestamp/interval)*interval;

   string item="{";

   item+="\"time\":"+IntegerToString(timestamp)+",";
   item+="\"open\":"+JsonNumber(rate.open,10)+",";
   item+="\"high\":"+JsonNumber(rate.high,10)+",";
   item+="\"low\":"+JsonNumber(rate.low,10)+",";
   item+="\"close\":"+JsonNumber(rate.close,10)+",";
   item+="\"tickVolume\":"+IntegerToString((long)rate.tick_volume)+",";
   item+="\"spread\":"+IntegerToString((long)rate.spread)+",";
   item+="\"realVolume\":"+IntegerToString((long)rate.real_volume);
   item+="}";

   return item;
}

bool UploadCandleBatch(
   int index,
   MqlRates &rates[],
   int count
)
{
   string candles="";
   int accepted=0;

   for(int i=0;i<count;i++)
   {
      string candle=BuildCandleJSON(rates[i],index);

      if(candle=="")
         continue;

      if(accepted>0)
         candles+=",";

      candles+=candle;
      accepted++;
   }

   if(accepted==0)
      return false;

   string body="{";
   body+="\"timeframe\":\""+CandleNames[index]+"\",";
   body+="\"candles\":["+candles+"]";
   body+="}";

   string response;

   int status=SendRequest(
      "POST",
      Endpoint("/api/mt5/candles"),
      body,
      DeviceToken,
      response
   );

   if(status==200 && JSONSuccess(response))
   {
      Print("[CANDLES] ",CandleNames[index],
            " uploaded: ",accepted);
      return true;
   }

   Print("[CANDLES] Upload failed: ",response);
   return false;
}

bool UploadTimeframe(int index)
{
   if(!IsTimeframeEnabled(index))
      return true;

   int batch=(int)MathMax(
      1,
      MathMin(CandleBatchSize,MAX_CANDLE_BATCH_SIZE)
   );

   MqlRates rates[];
   ArraySetAsSeries(rates,false);

   int copied=CopyRates(
      GoldSymbol,
      CandleTF[index],
      1,
      batch,
      rates
   );

   if(copied<=0)
   {
      Print("[CANDLES] CopyRates failed: ",GetLastError());
      return false;
   }

   return UploadCandleBatch(index,rates,copied);
}

void UploadAllTimeframes()
{
   if(DeviceToken=="")
      return;

   for(int i=0;i<TF_COUNT;i++)
   {
      if(IsTimeframeEnabled(i))
         UploadTimeframe(i);
   }

   LastCandleUpload=TimeLocal();
}

// ============================================================
// READ-ONLY MT5 ECONOMIC CALENDAR BRIDGE
// Uses the terminal's built-in calendar; no Forex Factory scraping,
// no paid Finnhub calendar endpoint, and no trade commands.
// Calendar timestamps are converted from trade-server time to UTC.
// ============================================================

string CalendarImpactText(ENUM_CALENDAR_EVENT_IMPORTANCE importance)
{
   if(importance==CALENDAR_IMPORTANCE_HIGH) return "HIGH";
   if(importance==CALENDAR_IMPORTANCE_MODERATE) return "MEDIUM";
   if(importance==CALENDAR_IMPORTANCE_LOW) return "LOW";
   return "NONE";
}

string CalendarNullableNumber(bool available,double value)
{
   if(!available || !MathIsValidNumber(value)) return "null";
   return JsonNumber(value,8);
}

void UploadEconomicCalendar()
{
   if(DeviceToken=="") return;
   if(CalendarUploadIntervalSeconds<300) return;
   if(TimeLocal()-LastCalendarUpload<CalendarUploadIntervalSeconds) return;
   LastCalendarUpload=TimeLocal();

   datetime serverNow=TimeTradeServer();
   datetime gmtNow=TimeGMT();
   if(serverNow<=0 || gmtNow<=0)
   {
      Print("[CALENDAR] Trade-server/GMT clock unavailable; upload skipped.");
      return;
   }

   int serverOffset=(int)(serverNow-gmtNow);
   datetime fromTime=serverNow-86400;
   datetime toTime=serverNow+14*86400;
   MqlCalendarValue values[];
   ResetLastError();
   int total=CalendarValueHistory(values,fromTime,toTime);
   if(total<0)
   {
      Print("[CALENDAR] MT5 CalendarValueHistory failed. Error: ",GetLastError());
      return;
   }
   if(total==0)
   {
      Print("[CALENDAR] MT5 calendar returned no records in the requested window.");
      return;
   }

   string body="{\"events\":[";
   int accepted=0;
   string relevantCurrencies[]={"USD","EUR","GBP","JPY","CHF","CAD","AUD","NZD","CNY"};

   for(int i=0;i<ArraySize(values) && accepted<200;i++)
   {
      MqlCalendarEvent eventInfo;
      if(!CalendarEventById(values[i].event_id,eventInfo)) continue;
      string impact=CalendarImpactText(eventInfo.importance);
      if(impact=="NONE") continue;

      MqlCalendarCountry countryInfo;
      if(!CalendarCountryById(eventInfo.country_id,countryInfo)) continue;
      bool relevant=false;
      for(int k=0;k<ArraySize(relevantCurrencies);k++)
      {
         if(countryInfo.currency==relevantCurrencies[k])
         {
            relevant=true;
            break;
         }
      }
      if(!relevant) continue;

      datetime utcEventTime=values[i].time-serverOffset;
      if(utcEventTime<gmtNow-86400 || utcEventTime>gmtNow+14*86400) continue;

      if(accepted>0) body+=",";
      body+="{\"eventId\":\""+IntegerToString((long)values[i].id)+"\",";
      body+="\"eventTime\":"+IntegerToString((long)utcEventTime)+",";
      body+="\"name\":\""+JsonEscape(eventInfo.name)+"\",";
      body+="\"currency\":\""+JsonEscape(countryInfo.currency)+"\",";
      body+="\"country\":\""+JsonEscape(countryInfo.name)+"\",";
      body+="\"impact\":\""+impact+"\",";
      body+="\"actual\":"+CalendarNullableNumber(values[i].HasActualValue(),values[i].GetActualValue())+",";
      body+="\"forecast\":"+CalendarNullableNumber(values[i].HasForecastValue(),values[i].GetForecastValue())+",";
      body+="\"previous\":"+CalendarNullableNumber(values[i].HasPreviousValue(),values[i].GetPreviousValue())+",";
      body+="\"unit\":\""+EnumToString(eventInfo.unit)+"\"}";
      accepted++;
   }

   body+="]}";
   if(accepted==0)
   {
      Print("[CALENDAR] No relevant USD/major-currency impact events found; no empty snapshot uploaded.");
      return;
   }

   string response;
   int http=SendRequest("POST",Endpoint("/api/mt5/calendar"),body,DeviceToken,response);
   if(http==200 && JSONSuccess(response))
      Print("[CALENDAR] MT5 native calendar snapshot uploaded. Events: ",accepted," | UTC offset: ",serverOffset," seconds.");
   else
      Print("[CALENDAR] Upload failed. HTTP: ",http," | ",response);
}

// ============================================================
// COMMAND ACKNOWLEDGEMENT
// ============================================================

bool AcknowledgeCommand(
   string commandId,
   string status,
   string resultJSON
)
{
   string body="{";
   body+="\"commandId\":"+(commandId==""?"null":"\""+JsonEscape(commandId)+"\"")+",";
   body+="\"status\":\""+status+"\",";
   body+="\"result\":"+resultJSON;
   body+="}";

   string response;

   int http=SendRequest(
      "POST",
      Endpoint("/api/mt5/commands/ack"),
      body,
      DeviceToken,
      response
   );

   if(http==200 && JSONSuccess(response))
      return true;

   Print("[COMMAND] Acknowledgement failed: ",response);
   return false;
}

// ============================================================
// REPORT SUBMISSION
// ============================================================

bool SubmitTradeReport(
   string commandId,
   string direction,
   string status,
   double volume,
   double entry,
   double sl,
   double tp,
   string ticket,
   double exitPrice=0,
   double profit=0
)
{
   string body="{";

   body+="\"commandId\":\""+JsonEscape(commandId)+"\",";
   body+="\"symbol\":\""+GoldSymbol+"\",";
   body+="\"direction\":\""+direction+"\",";
   body+="\"status\":\""+status+"\",";
   body+="\"volume\":"+JsonNumber(volume,4)+",";
   body+="\"entryPrice\":"+JsonNumber(entry,8)+",";
   body+="\"stopLoss\":"+JsonNumber(sl,8)+",";
   body+="\"takeProfit\":"+JsonNumber(tp,8)+",";
   body+="\"brokerTicket\":\""+JsonEscape(ticket)+"\",";
   body+="\"exitPrice\":"+JsonNumber(exitPrice,8)+",";
   body+="\"profit\":"+JsonNumber(profit,2);
   body+="}";

   string response;

   int http=SendRequest(
      "POST",
      Endpoint("/api/mt5/reports"),
      body,
      DeviceToken,
      response
   );

   if(http==200 && JSONSuccess(response))
      return true;

   Print("[REPORT] Failed: ",response);
   return false;
}

// ============================================================
// v1.73 POSITION REPORTING
// Reports live positions as OPEN snapshots and deal exits as
// CLOSED / PARTIAL_CLOSED events. Worker must UPSERT by device_id
// + broker_ticket (or position_id), not insert every snapshot.
// ============================================================

string GetCommandPrefixFromComment(string comment)
{
   int marker=StringFind(comment,"MFB170_");
   if(marker<0) return "";

   string suffix=StringSubstr(comment,marker+7);
   if(StringLen(suffix)<12) return "";

   string prefix=StringSubstr(suffix,0,12);
   for(int i=0;i<StringLen(prefix);i++)
   {
      ushort c=StringGetCharacter(prefix,i);
      bool hex=(c>='0' && c<='9') || (c>='a' && c<='f') || (c>='A' && c<='F');
      if(!hex) return "";
   }
   StringToLower(prefix);
   return prefix;
}

bool SendPositionEvent(
   string eventType,
   string direction,
   string status,
   string positionTicket,
   string positionId,
   double volume,
   double entry,
   double sl,
   double tp,
   double exitPrice,
   double profit,
  string commandIdPrefix="",
string dealId=""
)
{
   if(DeviceToken=="") return false;

   string body="{";
   body+="\"commandId\":null,";
   body+="\"commandIdPrefix\":\""+JsonEscape(commandIdPrefix)+"\",";
   body+="\"eventType\":\""+JsonEscape(eventType)+"\",";
   body+="\"positionId\":\""+JsonEscape(positionId)+"\",";
   body+="\"brokerTicket\":\""+JsonEscape(positionTicket)+"\",";
   body+="\"symbol\":\""+JsonEscape(GoldSymbol)+"\",";
   body+="\"direction\":\""+JsonEscape(direction)+"\",";
   body+="\"status\":\""+JsonEscape(status)+"\",";
   body+="\"volume\":"+JsonNumber(volume,4)+",";
   body+="\"entryPrice\":"+JsonNumber(entry,8)+",";
   body+="\"stopLoss\":"+JsonNumber(sl,8)+",";
   body+="\"takeProfit\":"+JsonNumber(tp,8)+",";
   body+="\"exitPrice\":"+JsonNumber(exitPrice,8)+",";
   body+="\"profit\":"+JsonNumber(profit,2)+",";
   body+="\"accountBalance\":"+JsonNumber(AccountInfoDouble(ACCOUNT_BALANCE),2)+",";
   body+="\"accountEquity\":"+JsonNumber(AccountInfoDouble(ACCOUNT_EQUITY),2);
   body+="}";

   string response;
   int http=SendRequest("POST",Endpoint("/api/mt5/reports"),body,DeviceToken,response);
   if(http==200 && JSONSuccess(response)) return true;

   Print("[POSITION REPORT] ",eventType," failed for ticket ",positionTicket,
         " HTTP=",http," response=",response);
   return false;
}

void ReportOpenPositions()
{
   if(DeviceToken=="") return;
   datetime now=TimeLocal();
   if(now-LastPositionReport<MathMax(3,PositionReportIntervalSeconds)) return;
   LastPositionReport=now;

   for(int i=PositionsTotal()-1;i>=0;i--)
   {
      ulong ticket=PositionGetTicket(i);
      if(ticket==0 || !PositionSelectByTicket(ticket)) continue;
      if(PositionGetString(POSITION_SYMBOL)!=GoldSymbol ||
         PositionGetInteger(POSITION_MAGIC)!=(long)MagicNumber) continue;

      ENUM_POSITION_TYPE type=(ENUM_POSITION_TYPE)PositionGetInteger(POSITION_TYPE);
      string direction=(type==POSITION_TYPE_BUY?"BUY":"SELL");
      ulong identifier=(ulong)PositionGetInteger(POSITION_IDENTIFIER);
      string commandPrefix=GetCommandPrefixFromComment(
         PositionGetString(POSITION_COMMENT)
      );
      bool ok=SendPositionEvent(
         "POSITION_SNAPSHOT",direction,"OPEN",
         IntegerToString((long)ticket),IntegerToString((long)identifier),
         PositionGetDouble(POSITION_VOLUME),
         PositionGetDouble(POSITION_PRICE_OPEN),
         PositionGetDouble(POSITION_SL),
         PositionGetDouble(POSITION_TP),
         0,PositionGetDouble(POSITION_PROFIT)+PositionGetDouble(POSITION_SWAP),
         commandPrefix
      );
      if(ok) Print("[POSITION REPORT] Open position synced. Ticket=",ticket);
   }
}

void ReportClosedDeal(ulong dealTicket)
{
   if(dealTicket==0 || !HistoryDealSelect(dealTicket)) return;

   // Capture the closing deal before HistorySelectByPosition changes the
   // terminal's selected history set.
   string dealSymbol=HistoryDealGetString(dealTicket,DEAL_SYMBOL);
   ulong dealMagic=(ulong)HistoryDealGetInteger(dealTicket,DEAL_MAGIC);
   ENUM_DEAL_ENTRY entryType=(ENUM_DEAL_ENTRY)HistoryDealGetInteger(dealTicket,DEAL_ENTRY);
   ulong positionId=(ulong)HistoryDealGetInteger(dealTicket,DEAL_POSITION_ID);
   double exitPrice=HistoryDealGetDouble(dealTicket,DEAL_PRICE);
   double closedVolume=HistoryDealGetDouble(dealTicket,DEAL_VOLUME);
   double netProfit=HistoryDealGetDouble(dealTicket,DEAL_PROFIT)
                   +HistoryDealGetDouble(dealTicket,DEAL_SWAP)
                   +HistoryDealGetDouble(dealTicket,DEAL_COMMISSION);

   if(dealSymbol!=GoldSymbol || dealMagic!=MagicNumber || positionId==0)
      return;

   if(entryType!=DEAL_ENTRY_OUT && entryType!=DEAL_ENTRY_OUT_BY && entryType!=DEAL_ENTRY_INOUT)
      return;

   ulong positionTicket=positionId;
   string direction="UNKNOWN";
   double entryPrice=0, originalSL=0, originalTP=0;
   double reportedVolume=closedVolume;
   string commandPrefix="";

   // Recover the original position side and entry price.
   if(HistorySelectByPosition(positionId))
   {
      int total=HistoryDealsTotal();
      for(int i=0;i<total;i++)
      {
         ulong d=HistoryDealGetTicket(i);
         if(d==0) continue;
         ENUM_DEAL_ENTRY de=(ENUM_DEAL_ENTRY)HistoryDealGetInteger(d,DEAL_ENTRY);
         if(de==DEAL_ENTRY_IN)
         {
            ENUM_DEAL_TYPE dt=(ENUM_DEAL_TYPE)HistoryDealGetInteger(d,DEAL_TYPE);
            direction=(dt==DEAL_TYPE_BUY?"BUY":"SELL");
            entryPrice=HistoryDealGetDouble(d,DEAL_PRICE);
            commandPrefix=GetCommandPrefixFromComment(
               HistoryDealGetString(d,DEAL_COMMENT)
            );
            if(commandPrefix=="")
            {
               ulong openingOrder=(ulong)HistoryDealGetInteger(d,DEAL_ORDER);
               if(openingOrder>0)
                  commandPrefix=GetCommandPrefixFromComment(
                     HistoryOrderGetString(openingOrder,ORDER_COMMENT)
                  );
            }
            break;
         }
      }
   }

   bool stillOpen=false;
   for(int j=PositionsTotal()-1;j>=0;j--)
   {
      ulong t=PositionGetTicket(j);
      if(t==0 || !PositionSelectByTicket(t)) continue;
      if((ulong)PositionGetInteger(POSITION_IDENTIFIER)==positionId &&
         PositionGetString(POSITION_SYMBOL)==GoldSymbol &&
         PositionGetInteger(POSITION_MAGIC)==(long)MagicNumber)
      {
         stillOpen=true;
         positionTicket=t;
         originalSL=PositionGetDouble(POSITION_SL);
         originalTP=PositionGetDouble(POSITION_TP);
         string livePrefix=GetCommandPrefixFromComment(
            PositionGetString(POSITION_COMMENT)
         );
         if(livePrefix!="") commandPrefix=livePrefix;
         // Report remaining volume after a partial close; next snapshot will
         // refresh it as well. The event profit remains the closing deal P/L.
         reportedVolume=PositionGetDouble(POSITION_VOLUME);
         break;
      }
   }

   if(direction!="BUY" && direction!="SELL")
   {
      Print("[POSITION REPORT] Could not recover original direction for position ",positionId);
      return;
   }

   string status=(stillOpen?"PARTIAL_CLOSED":"CLOSED");
     SendPositionEvent(
      "DEAL_EXIT",
      direction,
      status,
      IntegerToString((long)positionTicket),
      IntegerToString((long)positionId),
      reportedVolume,
      entryPrice,
      originalSL,
      originalTP,
      exitPrice,
      netProfit,
      commandPrefix,
      IntegerToString((long)dealTicket)
   );
}

// ============================================================
// RISK AND POSITION CHECKS
// ============================================================

double NormalizeVolumeDown(double requested)
{
   double minimum=SymbolInfoDouble(GoldSymbol,SYMBOL_VOLUME_MIN);
   double maximum=SymbolInfoDouble(GoldSymbol,SYMBOL_VOLUME_MAX);
   double step=SymbolInfoDouble(GoldSymbol,SYMBOL_VOLUME_STEP);

   if(minimum<=0 || maximum<=0 || step<=0 || requested<=0)
      return 0;

   requested=MathMin(requested,maximum);

   double volume=MathFloor(requested/step+0.00000001)*step;

   int digits=2;

   if(step>=1.0) digits=0;
   else if(step>=0.1) digits=1;
   else if(step>=0.01) digits=2;
   else if(step>=0.001) digits=3;
   else digits=4;

   volume=NormalizeDouble(volume,digits);

   if(volume<minimum || volume>maximum)
      return 0;

   return volume;
}

int CountOurOpenPositions()
{
   int count=0;

   for(int i=PositionsTotal()-1;i>=0;i--)
   {
      ulong ticket=PositionGetTicket(i);

      if(ticket==0)
         continue;

      if(PositionGetString(POSITION_SYMBOL)==GoldSymbol &&
         PositionGetInteger(POSITION_MAGIC)==(long)MagicNumber)
         count++;
   }

   return count;
}

int EffectiveMaximumPositions()
{
   int cap=MaximumOpenPositions;
   if(cap<1) cap=1;
   if(cap>5) cap=5; // hard safety ceiling
   return cap;
}

bool SupportsHedgingAccount()
{
   return AccountInfoInteger(ACCOUNT_MARGIN_MODE)==ACCOUNT_MARGIN_MODE_RETAIL_HEDGING;
}

string CurrentDayKey()
{
   MqlDateTime dt;
   TimeToStruct(TimeTradeServer()>0?TimeTradeServer():TimeCurrent(),dt);
   return StringFormat("%04d%02d%02d",dt.year,dt.mon,dt.day);
}

bool DailyLossGuard()
{
   double equity=AccountInfoDouble(ACCOUNT_EQUITY);
   if(equity<=0 || MaximumDailyLossPercent<=0) return false;
   string key="MFB170_DAY_"+IntegerToString((long)AccountInfoInteger(ACCOUNT_LOGIN))+"_"+CurrentDayKey();
   if(!GlobalVariableCheck(key))
      GlobalVariableSet(key,equity);
   double baseline=GlobalVariableGet(key);
   if(baseline<=0) return false;
   double effectiveDailyLoss=MathMin(MaximumDailyLossPercent,2.00);
   double floorEquity=baseline*(1.0-effectiveDailyLoss/100.0);
   if(equity<=floorEquity)
   {
      Print("[RISK] Daily equity-loss limit reached. New entries blocked.");
      return false;
   }
   return true;
}

double PositionCashRisk(ulong ticket)
{
   if(!PositionSelectByTicket(ticket)) return 0;
   if(PositionGetString(POSITION_SYMBOL)!=GoldSymbol ||
      PositionGetInteger(POSITION_MAGIC)!=(long)MagicNumber) return 0;
   double sl=PositionGetDouble(POSITION_SL);
   if(sl<=0) return DBL_MAX; // unprotected position blocks additional risk
   ENUM_POSITION_TYPE pt=(ENUM_POSITION_TYPE)PositionGetInteger(POSITION_TYPE);
   ENUM_ORDER_TYPE ot=(pt==POSITION_TYPE_BUY?ORDER_TYPE_BUY:ORDER_TYPE_SELL);
   double result=0;
   if(!OrderCalcProfit(ot,GoldSymbol,PositionGetDouble(POSITION_VOLUME),
                       PositionGetDouble(POSITION_PRICE_OPEN),sl,result))
      return DBL_MAX;
   return MathAbs(result);
}

double AggregateOpenRisk()
{
   double total=0;
   for(int i=PositionsTotal()-1;i>=0;i--)
   {
      ulong ticket=PositionGetTicket(i);
      if(ticket==0) continue;
      double risk=PositionCashRisk(ticket);
      if(risk==DBL_MAX) return DBL_MAX;
      total+=risk;
   }
   return total;
}

bool AggregateRiskAllows(double newRisk)
{
   double equity=AccountInfoDouble(ACCOUNT_EQUITY);
   if(equity<=0 || MaximumAggregateRiskPercent<=0) return false;
   double current=AggregateOpenRisk();
   if(current==DBL_MAX) return false;
   double effectiveAggregateRisk=MathMin(MaximumAggregateRiskPercent,1.00);
   double cap=equity*effectiveAggregateRisk/100.0;
   if(current+newRisk>cap)
   {
      Print("[RISK] Aggregate open-position risk cap would be exceeded.");
      return false;
   }
   return true;
}

bool MarginAllows(string direction,double volume,double price)
{
   ENUM_ORDER_TYPE type=(direction=="BUY"?ORDER_TYPE_BUY:ORDER_TYPE_SELL);
   double required=0;
   if(!OrderCalcMargin(type,GoldSymbol,volume,price,required) || required<=0)
      return false;
   double freeMargin=AccountInfoDouble(ACCOUNT_MARGIN_FREE);
   double marginUseCap=MathMin(MaximumFreeMarginUsePercent,25.0);
   if(freeMargin<=0 || marginUseCap<=0 || required>freeMargin*marginUseCap/100.0)
   {
      Print("[RISK] Free-margin allocation check failed.");
      return false;
   }
   return true;
}

string InitialRiskGlobalKey(ulong ticket)
{
   return "MFB170_R_"+IntegerToString((long)ticket);
}

void ManageOpenPositions()
{
   if(!IsDemoExnessEnvironmentAllowed()) return;
   datetime now=TimeLocal();
   if(now-LastPositionManagement<MathMax(1,ManagementIntervalSeconds)) return;
   LastPositionManagement=now;

   MqlTick tick;
   if(!SymbolInfoTick(GoldSymbol,tick)) return;
   int digits=(int)SymbolInfoInteger(GoldSymbol,SYMBOL_DIGITS);
   double point=SymbolInfoDouble(GoldSymbol,SYMBOL_POINT);
   if(point<=0) return;

   for(int i=PositionsTotal()-1;i>=0;i--)
   {
      ulong ticket=PositionGetTicket(i);
      if(ticket==0 || !PositionSelectByTicket(ticket)) continue;
      if(PositionGetString(POSITION_SYMBOL)!=GoldSymbol ||
         PositionGetInteger(POSITION_MAGIC)!=(long)MagicNumber) continue;

      ENUM_POSITION_TYPE type=(ENUM_POSITION_TYPE)PositionGetInteger(POSITION_TYPE);
      double open=PositionGetDouble(POSITION_PRICE_OPEN);
      double oldSL=PositionGetDouble(POSITION_SL);
      double tp=PositionGetDouble(POSITION_TP);
      if(open<=0 || oldSL<=0) continue;
      string riskKey=InitialRiskGlobalKey(ticket);
      double initialRisk=MathAbs(open-oldSL);
      if(GlobalVariableCheck(riskKey))
         initialRisk=GlobalVariableGet(riskKey);
      else if(initialRisk>0)
         GlobalVariableSet(riskKey,initialRisk);
      if(initialRisk<=0) continue;
      double market=(type==POSITION_TYPE_BUY?tick.bid:tick.ask);
      double favorable=(type==POSITION_TYPE_BUY?market-open:open-market);
      double r=favorable/initialRisk;
      double candidate=oldSL;

      if(EnableBreakEven && r>=BreakEvenTriggerR)
      {
         double be=(type==POSITION_TYPE_BUY ? open+BreakEvenOffsetPoints*point
                                             : open-BreakEvenOffsetPoints*point);
         if(type==POSITION_TYPE_BUY && be>candidate) candidate=be;
         if(type==POSITION_TYPE_SELL && be<candidate) candidate=be;
      }
      if(EnableTrailingStop && r>=TrailingStartR)
      {
         double trail=(type==POSITION_TYPE_BUY ? market-TrailingDistanceR*initialRisk
                                                : market+TrailingDistanceR*initialRisk);
         if(type==POSITION_TYPE_BUY && trail>candidate) candidate=trail;
         if(type==POSITION_TYPE_SELL && trail<candidate) candidate=trail;
      }

      candidate=NormalizeDouble(candidate,digits);
      bool improves=(type==POSITION_TYPE_BUY ? candidate>oldSL+point
                                              : candidate<oldSL-point);
      if(!improves) continue;

      double minDistance=SymbolInfoInteger(GoldSymbol,SYMBOL_TRADE_STOPS_LEVEL)*point;
      if(type==POSITION_TYPE_BUY && market-candidate<minDistance) continue;
      if(type==POSITION_TYPE_SELL && candidate-market<minDistance) continue;

      if(!IsExecutionEnvironmentAllowed()) return;
      if(Trade.PositionModify(ticket,candidate,tp))
         Print("[PROTECTION] Position ",ticket," stop advanced to ",DoubleToString(candidate,digits));
      else
         Print("[PROTECTION] Modify failed for ",ticket,": ",Trade.ResultRetcodeDescription());
   }
}

bool ValidateSpread()
{
   MqlTick tick;

   if(!SymbolInfoTick(GoldSymbol,tick))
      return false;

   double point=SymbolInfoDouble(GoldSymbol,SYMBOL_POINT);

   if(point<=0)
      return false;

   double spread=(tick.ask-tick.bid)/point;

   double spreadCap=MathMin(MaximumSpreadPoints,100.0);
   if(spreadCap<=0 || spread>spreadCap)
   {
      Print("[RISK] Spread rejected: ",spread);
      return false;
   }

   return true;
}

bool ValidateStops(
   string direction,
   double entry,
   double sl,
   double tp
)
{
   double point=SymbolInfoDouble(GoldSymbol,SYMBOL_POINT);

   if(point<=0 || entry<=0 || sl<=0 || tp<=0)
      return false;

   double minimum=
      SymbolInfoInteger(GoldSymbol,SYMBOL_TRADE_STOPS_LEVEL)*point;

   if(direction=="BUY")
   {
      if(sl>=entry || tp<=entry)
         return false;

      if(entry-sl<minimum || tp-entry<minimum)
         return false;
   }
   else if(direction=="SELL")
   {
      if(sl<=entry || tp>=entry)
         return false;

      if(sl-entry<minimum || entry-tp<minimum)
         return false;
   }
   else
      return false;

   return true;
}

bool ValidateCashRisk(
   string direction,
   double volume,
   double entry,
   double sl,
   double riskPercent,
   double &cashRisk
)
{
   ENUM_ORDER_TYPE type;

   if(direction=="BUY")
      type=ORDER_TYPE_BUY;
   else if(direction=="SELL")
      type=ORDER_TYPE_SELL;
   else
      return false;

   double result=0;

   if(!OrderCalcProfit(type,GoldSymbol,volume,entry,sl,result))
   {
      Print("[RISK] OrderCalcProfit failed: ",GetLastError());
      return false;
   }

   cashRisk=MathAbs(result);

   double equity=AccountInfoDouble(ACCOUNT_EQUITY);

   if(equity<=0)
      return false;

   double allowed=MathMin(
      MathMin(riskPercent,MaximumRiskPercent),
      0.50 // hard per-position ceiling; Worker v1.72 also caps at 0.50%
   );

   if(allowed<=0)
      return false;

   double maximumCash=equity*allowed/100.0;

   if(cashRisk>maximumCash)
   {
      Print("[RISK] Cash risk exceeds permitted amount.");
      return false;
   }

   return true;
}

// ============================================================
// COMMAND DUPLICATE PROTECTION
// ============================================================

string CommandKey(string commandId)
{
   return "MFB173_"+StringSubstr(commandId,0,32);
}

bool AlreadyProcessed(string commandId)
{
   if(commandId=="")
      return true;

   return GlobalVariableCheck(CommandKey(commandId));
}

void MarkProcessed(string commandId)
{
   if(commandId!="")
      GlobalVariableSet(CommandKey(commandId),(double)TimeLocal());
}

// ============================================================
// COMMAND EXPIRY
// ============================================================

bool ParseISO8601UTC(string value,datetime &parsed)
{
   parsed=0;
   // Worker emits UTC timestamps such as 2026-12-06T12:34:56.000Z.
   // Do not use StringToTime(): it can interpret the value in local time.
   if(StringLen(value)<20)
      return false;

   if(StringSubstr(value,4,1)!="-" ||
      StringSubstr(value,7,1)!="-" ||
      StringSubstr(value,10,1)!="T" ||
      StringSubstr(value,13,1)!=":" ||
      StringSubstr(value,16,1)!=":" ||
      StringSubstr(value,StringLen(value)-1,1)!="Z")
      return false;

   MqlDateTime dt;
   ZeroMemory(dt);
   dt.year=(int)StringToInteger(StringSubstr(value,0,4));
   dt.mon=(int)StringToInteger(StringSubstr(value,5,2));
   dt.day=(int)StringToInteger(StringSubstr(value,8,2));
   dt.hour=(int)StringToInteger(StringSubstr(value,11,2));
   dt.min=(int)StringToInteger(StringSubstr(value,14,2));
   dt.sec=(int)StringToInteger(StringSubstr(value,17,2));

   if(dt.year<2020 || dt.mon<1 || dt.mon>12 ||
      dt.day<1 || dt.day>31 || dt.hour<0 || dt.hour>23 ||
      dt.min<0 || dt.min>59 || dt.sec<0 || dt.sec>59)
      return false;

   parsed=StructToTime(dt);
   return parsed>0;
}

bool CommandIsFresh(string expiry)
{
   datetime expiryTime=0;
   if(!ParseISO8601UTC(expiry,expiryTime))
      return false;

   datetime now=TimeGMT();
   long secondsLeft=(long)expiryTime-(long)now;

   // Worker command lifetime is 45 seconds. Allow a small network/clock
   // tolerance, but never accept a command more than 60 seconds ahead.
   if(secondsLeft<0 || secondsLeft>60)
      return false;

   return true;
}

// ============================================================
// COMMAND REJECTION
// ============================================================

void RejectCommand(string commandId,string reason)
{
   if(commandId=="")
      return;

   string result="{";
   result+="\"accepted\":false,";
   result+="\"reason\":\""+JsonEscape(reason)+"\"";
   result+="}";

   AcknowledgeCommand(commandId,"FAILED",result);
   MarkProcessed(commandId);

   Print("[COMMAND] Rejected: ",reason);
}

// ============================================================
// COMMAND EXECUTION
// ============================================================

bool ExecuteTradeCommand(string payload)
{
   string commandId=JSONString(payload,"commandId");
   string symbol=JSONString(payload,"symbol");
   string action=JSONString(payload,"action");
   string direction=JSONString(payload,"direction");
   string accountMode=JSONString(payload,"accountMode");

   double requestedVolume=JSONNumber(payload,"volume");
   double sl=JSONNumber(payload,"stopLoss");
   double tp=JSONNumber(payload,"takeProfit");
   double riskPercent=JSONNumber(
      payload,"riskPercent",MaximumRiskPercent
   );

   if(commandId=="" || symbol!=GoldSymbol)
      return false;

   if(action!="OPEN_MARKET")
      return false;

   if(direction!="BUY" && direction!="SELL")
      return false;

   if(accountMode!="DEMO")
      return false;

   if(AlreadyProcessed(commandId))
      return false;

   if(!IsExecutionEnvironmentAllowed())
      return false;

   if(!ValidateGoldSymbol() || !ValidateSpread())
      return false;

   if(EffectiveMaximumPositions()>1 && !SupportsHedgingAccount())
   {
      Print("[RISK] Multi-position mode requires an MT5 hedging account. Set MaximumOpenPositions=1 to use a netting account.");
      return false;
   }

   if(CountOurOpenPositions()>=EffectiveMaximumPositions())
      return false;

   if(!DailyLossGuard())
      return false;

   MqlTick tick;

   if(!SymbolInfoTick(GoldSymbol,tick))
      return false;

   double entry=(direction=="BUY")?tick.ask:tick.bid;

   int digits=(int)SymbolInfoInteger(GoldSymbol,SYMBOL_DIGITS);

   entry=NormalizeDouble(entry,digits);
   sl=NormalizeDouble(sl,digits);
   tp=NormalizeDouble(tp,digits);

   if(!ValidateStops(direction,entry,sl,tp))
      return false;

   double riskDistance=MathAbs(entry-sl);
   double rewardDistance=MathAbs(tp-entry);

   if(riskDistance<=0)
      return false;

   if(rewardDistance/riskDistance<1.5)
      return false;

   double volume=NormalizeVolumeDown(requestedVolume);

   if(volume<=0)
      return false;

   double cashRisk=0;

   if(!ValidateCashRisk(
      direction,volume,entry,sl,riskPercent,cashRisk
   ))
      return false;

   if(!AggregateRiskAllows(cashRisk))
      return false;

   if(!MarginAllows(direction,volume,entry))
      return false;

   // Recheck all execution permissions immediately before order.
   if(!IsExecutionEnvironmentAllowed() || !ValidateSpread())
      return false;

   if(!SymbolInfoTick(GoldSymbol,tick))
      return false;

   entry=(direction=="BUY")?tick.ask:tick.bid;

   if(!ValidateStops(direction,entry,sl,tp))
      return false;

   if(!ValidateCashRisk(
      direction,volume,entry,sl,riskPercent,cashRisk
   ))
      return false;

   if(!AggregateRiskAllows(cashRisk) ||
      !MarginAllows(direction,volume,entry) ||
      CountOurOpenPositions()>=EffectiveMaximumPositions() ||
      !DailyLossGuard())
      return false;

   Trade.SetExpertMagicNumber(MagicNumber);
   Trade.SetDeviationInPoints(MaximumDeviationPoints);
   Trade.SetTypeFillingBySymbol(GoldSymbol);
   Trade.SetAsyncMode(false);

   string comment="MFB170_"+StringSubstr(commandId,0,12);

   bool sent=false;

   if(direction=="BUY")
      sent=Trade.Buy(volume,GoldSymbol,0,sl,tp,comment);
   else
      sent=Trade.Sell(volume,GoldSymbol,0,sl,tp,comment);

   uint retcode=Trade.ResultRetcode();

   if(!sent ||
      (retcode!=TRADE_RETCODE_DONE &&
       retcode!=TRADE_RETCODE_DONE_PARTIAL &&
       retcode!=TRADE_RETCODE_PLACED))
   {
      Print("[EXECUTION] Failed: ",
            retcode," ",Trade.ResultRetcodeDescription());
      return false;
   }

   double actualEntry=Trade.ResultPrice();

   if(actualEntry<=0)
      actualEntry=entry;

   ulong orderTicket=Trade.ResultOrder();

   string ticket=IntegerToString((long)orderTicket);

   MarkProcessed(commandId);

   SubmitTradeReport(
      commandId,
      direction,
      "PLACED",
      volume,
      actualEntry,
      sl,
      tp,
      ticket
   );

   string result="{";
   result+="\"accepted\":true,";
   result+="\"symbol\":\""+GoldSymbol+"\",";
   result+="\"direction\":\""+direction+"\",";
   result+="\"volume\":"+JsonNumber(volume,4)+",";
   result+="\"entryPrice\":"+JsonNumber(actualEntry,8)+",";
   result+="\"stopLoss\":"+JsonNumber(sl,8)+",";
   result+="\"takeProfit\":"+JsonNumber(tp,8)+",";
   result+="\"estimatedRisk\":"+JsonNumber(cashRisk,2)+",";
   result+="\"orderTicket\":\""+ticket+"\"";
   result+="}";

   AcknowledgeCommand(commandId,"COMPLETED",result);

   Print("[EXECUTION] Accepted ",direction,
         " ",DoubleToString(volume,2),
         " lots. Estimated risk: ",
         DoubleToString(cashRisk,2));

   return true;
}

// ============================================================
// COMMAND POLLING
// ============================================================

void PollCommands()
{
   if(DeviceToken=="" || CommandProcessing)
      return;

   if(!EnableAutomatedExecution)
      return;

   if(!IsExecutionEnvironmentAllowed())
      return;

   if(TimeLocal()-LastCommandPoll<CommandPollIntervalSeconds)
      return;

   LastCommandPoll=TimeLocal();
   CommandProcessing=true;

   string response;

   int http=SendRequest(
      "GET",
      Endpoint("/api/mt5/commands"),
      "",
      DeviceToken,
      response
   );

   if(http!=200 || !JSONSuccess(response))
   {
      CommandProcessing=false;
      return;
   }

   if(StringFind(response,"\"command\":null")>=0)
   {
      CommandProcessing=false;
      return;
   }

   string command=JSONObject(response,"command");

   if(command=="")
   {
      CommandProcessing=false;
      return;
   }

   string commandId=JSONString(command,"id");
   string expiry=JSONString(command,"expiresAt");
   string payload=JSONObject(command,"payload");

   if(commandId=="" || payload=="")
   {
      CommandProcessing=false;
      return;
   }

   if(AlreadyProcessed(commandId))
   {
      CommandProcessing=false;
      return;
   }

   if(!CommandIsFresh(expiry))
   {
      RejectCommand(commandId,"Command expired or invalid.");
      CommandProcessing=false;
      return;
   }

   bool executed=ExecuteTradeCommand(payload);

   if(!executed)
      RejectCommand(commandId,"EA validation or broker execution rejected command.");

   CommandProcessing=false;
}

// ============================================================
// HEALTH CHECK
// ============================================================

void HealthCheck()
{
   if(TimeLocal()-LastHealthCheck<HealthIntervalSeconds)
      return;

   LastHealthCheck=TimeLocal();

   string response;

   int http=SendRequest(
      "GET",
      Endpoint("/api/health"),
      "",
      "",
      response
   );

   if(http==200)
      Print("[HEALTH] Worker reachable.");
   else
      Print("[HEALTH] Worker check failed: ",http);
}

// ============================================================
// INITIALISATION
// ============================================================

int OnInit()
{
   Print("==========================================");
   Print("MENTORFOREXBOT v1.79");
   Print("==========================================");

   if(!ValidateGoldSymbol())
   {
      Print("[INIT] Cannot select ",GoldSymbol);
      return INIT_FAILED;
   }

   Trade.SetExpertMagicNumber(MagicNumber);
   Trade.SetDeviationInPoints(MaximumDeviationPoints);
   Trade.SetTypeFillingBySymbol(GoldSymbol);
   Trade.SetAsyncMode(false);

   LoadDeviceToken();

   if(DeviceToken=="")
   {
      if(PairingCode!="")
         PairDevice();
      else
         Print("[PAIR] No saved token or pairing code.");
   }

   EventSetTimer(1);

   HealthCheck();

   if(DeviceToken!="")
   {
      SendHeartbeat();
      UploadAllTimeframes();
      UploadEconomicCalendar();
   }

   Print("[INIT] Symbol: ",GoldSymbol);
   Print("[INIT] Account: ",GetAccountTradeMode());
   Print("[INIT] Execution: ",
         EnableAutomatedExecution?"ENABLED":"DISABLED");
   Print("[INIT] DEMO-only protection active.");
   Print("[INIT] Broker session schedule telemetry enabled.");
   Print("[INIT] Live XAUUSDm tick relay enabled; execution remains disabled.");

   return INIT_SUCCEEDED;
}

// ============================================================
// DEINITIALISATION
// ============================================================

void OnDeinit(const int reason)
{
   EventKillTimer();

   Print("[SHUTDOWN] EA stopped. Reason: ",reason);
}

// ============================================================
// TIMER
// ============================================================

void OnTimer()
{
   HealthCheck();

   if(DeviceToken=="")
   {
      if(PairingCode!="")
         PairDevice();

      return;
   }

   datetime now=TimeLocal();

   UploadLiveQuote();

   if(now-LastHeartbeat>=HeartbeatIntervalSeconds)
      SendHeartbeat();

   if(now-LastCandleUpload>=CandleUploadIntervalSeconds)
      UploadAllTimeframes();

   UploadEconomicCalendar();

   ManageOpenPositions();
   ReportOpenPositions();

   if(EnableAutomatedExecution)
      PollCommands();
}

// ============================================================
// TICK
// ============================================================

void OnTick()
{
   // Local protective stop management only; entries remain Worker-commanded.
   ManageOpenPositions();
}

// ============================================================
// TRADE TRANSACTION EVENTS
// ============================================================

void OnTradeTransaction(const MqlTradeTransaction &trans,
                        const MqlTradeRequest &request,
                        const MqlTradeResult &result)
{
   if(trans.type==TRADE_TRANSACTION_DEAL_ADD && trans.deal>0)
      ReportClosedDeal(trans.deal);
}

// END OF MENTORFOREXBOT v1.79
// ============================================================