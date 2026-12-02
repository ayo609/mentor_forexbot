
/*
  MENTOR_FOREXBOT
  Gold-only market analysis backend
  Runtime: Cloudflare Workers
  Authentication: Firebase ID tokens (AI endpoint)
  Spot reference: XAUS
  OHLC candles: Yahoo Finance chart endpoint
  AI: Google Gemini

  IMPORTANT:
  - This is a decision-support system, not an execution bot.
  - It does not connect to Exness or MT5.
  - External XAU/USD data is not an Exness XAUUSDm quote.
  - A signal score is not a measured probability of profit.
*/

const PROJECT_ID = "forexbot-d5dd6";

const FIREBASE_ISSUER =
  `https://securetoken.google.com/${PROJECT_ID}`;

const FIREBASE_JWKS =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const SPOT_URL =
  "https://xaus.com/api/v1/spot?currency=USD&unit=oz&compact=1";

const YAHOO_BASE =
  "https://query1.finance.yahoo.com/v8/finance/chart/XAUUSD%3DX";

const GEMINI_BASE =
  "https://generativelanguage.googleapis.com/v1beta/models";

const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

const ALLOWED_TF = ["5m", "15m", "30m", "1h", "4h", "1d"];

const MAX_SPOT_AGE_SECONDS = 300;

let jwksCache = null;
let jwksExpires = 0;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400"
};

/* -------------------------------------------------------
   COMMON RESPONSE HELPERS
------------------------------------------------------- */

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra
    }
  });
}

function error(message, status = 400) {
  return json({
    success: false,
    error: message
  }, status);
}

function safeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round(value, decimals = 2) {
  if (!Number.isFinite(value)) return null;
  return Number(value.toFixed(decimals));
}

function validDateAge(timestamp) {
  if (!timestamp) return null;

  const parsed = new Date(timestamp).getTime();

  if (!Number.isFinite(parsed)) return null;

  return Math.max(0, (Date.now() - parsed) / 1000);
}

async function fetchJSON(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Accept": "application/json",
      "User-Agent": "mentor-forexbot/2.0",
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(
      `Data provider returned HTTP ${response.status}.`
    );
  }

  return response.json();
}

/* -------------------------------------------------------
   FIREBASE AUTHENTICATION
------------------------------------------------------- */

function base64urlDecode(value) {
  const normalized = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded =
    normalized + "=".repeat((4 - normalized.length % 4) % 4);

  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

function decodeJWTPart(value) {
  return JSON.parse(
    new TextDecoder().decode(base64urlDecode(value))
  );
}

async function getFirebaseKeys() {
  if (jwksCache && Date.now() < jwksExpires) {
    return jwksCache;
  }

  const response = await fetch(FIREBASE_JWKS, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    throw new Error("Could not retrieve Firebase signing keys.");
  }

  const data = await response.json();

  jwksCache = data.keys || [];
  jwksExpires = Date.now() + 60 * 60 * 1000;

  return jwksCache;
}

async function verifyFirebaseToken(request) {
  const authorization =
    request.headers.get("Authorization") || "";

  const match = authorization.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    throw new Error("A Firebase sign-in token is required.");
  }

  const token = match[1];
  const parts = token.split(".");

  if (parts.length !== 3) {
    throw new Error("Invalid authentication token.");
  }

  const header = decodeJWTPart(parts[0]);
  const claims = decodeJWTPart(parts[1]);

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported Firebase token signature.");
  }

  const keys = await getFirebaseKeys();
  const jwk = keys.find(key => key.kid === header.kid);

  if (!jwk) {
    jwksExpires = 0;
    throw new Error("Firebase signing key not found. Please retry.");
  }

  const publicKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256"
    },
    false,
    ["verify"]
  );

  const validSignature = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    base64urlDecode(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );

  if (!validSignature) {
    throw new Error("Firebase token signature is invalid.");
  }

  const now = Math.floor(Date.now() / 1000);

  if (claims.aud !== PROJECT_ID) {
    throw new Error("Invalid Firebase project.");
  }

  if (claims.iss !== FIREBASE_ISSUER) {
    throw new Error("Invalid token issuer.");
  }

  if (
    !claims.sub ||
    typeof claims.sub !== "string" ||
    claims.sub.length > 128
  ) {
    throw new Error("Invalid user identity.");
  }

  if (!Number.isFinite(claims.exp) || claims.exp <= now) {
    throw new Error("Your session has expired. Sign in again.");
  }

  if (!Number.isFinite(claims.iat) || claims.iat > now + 60) {
    throw new Error("Invalid token issue time.");
  }

  if (
    !Number.isFinite(claims.auth_time) ||
    claims.auth_time > now + 60
  ) {
    throw new Error("Invalid authentication time.");
  }

  if (claims.nbf && claims.nbf > now) {
    throw new Error("Authentication token is not active yet.");
  }

  return {
    uid: claims.sub,
    email: claims.email || null
  };
}

async function requireUser(request) {
  try {
    return await verifyFirebaseToken(request);
  } catch (e) {
    throw new Response(JSON.stringify({
      success: false,
      error: e.message
    }), {
      status: 401,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json"
      }
    });
  }
}

/* -------------------------------------------------------
   LIVE GOLD SPOT REFERENCE
------------------------------------------------------- */

async function getSpot() {
  const data = await fetchJSON(SPOT_URL);

  const price = safeNumber(
    data.spot_usd_oz ?? data.xau?.price
  );

  if (!price || price <= 0) {
    throw new Error(
      "XAUS did not return a valid Gold spot price."
    );
  }

  const timestamp =
    data.price_as_of ||
    data.data_state?.as_of ||
    data.updated_at ||
    null;

  const calculatedAge = validDateAge(timestamp);

  const providerAge = safeNumber(
    data.data_state?.age_seconds
  );

  const ageSeconds =
    calculatedAge !== null ? calculatedAge : providerAge;

  const providerStatus =
    String(data.data_state?.status || "").toLowerCase();

  // Missing timestamps are treated as unknown/stale.
  const stale =
    data.stale === true ||
    providerStatus === "stale" ||
    providerStatus === "unavailable" ||
    ageSeconds === null ||
    ageSeconds > MAX_SPOT_AGE_SECONDS;

  return {
    price,
    symbol: "XAU/USD",
    instrument: "External Gold spot reference",
    currency: "USD",
    unit: "troy ounce",
    source: data.source || "xaus.com",
    priceSource: data.price_source || "xaus.com",
    timestamp,
    updatedAt: data.updated_at || null,
    ageSeconds: ageSeconds === null
      ? null
      : round(ageSeconds, 1),
    stale,
    dataState: data.data_state || null,
    tradableQuote: false,
    brokerSymbol: "XAUUSDm",
    brokerFeedConnected: false
  };
}

/* -------------------------------------------------------
   CANDLE DATA
------------------------------------------------------- */

const RANGE_MAP = {
  "1d": "1d",
  "5d": "5d",
  "1mo": "1mo",
  "3mo": "3mo",
  "6mo": "6mo"
};

function aggregateCandles(candles, minutes) {
  const intervalSeconds = minutes * 60;
  const buckets = new Map();

  for (const candle of candles) {
    const bucket =
      Math.floor(candle.time / intervalSeconds) *
      intervalSeconds;

    const existing = buckets.get(bucket);

    if (!existing) {
      buckets.set(bucket, {
        time: bucket,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume || 0
      });
    } else {
      existing.high = Math.max(existing.high, candle.high);
      existing.low = Math.min(existing.low, candle.low);
      existing.close = candle.close;
      existing.volume += candle.volume || 0;
    }
  }

  return [...buckets.values()]
    .sort((a, b) => a.time - b.time);
}

function getYahooSettings(timeframe, requestedRange) {
  const range = RANGE_MAP[requestedRange] || "5d";

  if (timeframe === "5m") {
    return { interval: "5m", range: "1d", aggregate: 0 };
  }

  if (timeframe === "15m") {
    return {
      interval: "15m",
      range: ["1d", "5d"].includes(range) ? range : "1mo",
      aggregate: 0
    };
  }

  if (timeframe === "30m") {
    return {
      interval: "15m",
      range: ["1d", "5d"].includes(range) ? range : "1mo",
      aggregate: 30
    };
  }

  if (timeframe === "1h") {
    return {
      interval: "1h",
      range,
      aggregate: 0
    };
  }

  if (timeframe === "4h") {
    return {
      interval: "1h",
      range,
      aggregate: 240
    };
  }

  return {
    interval: "1d",
    range: range === "1d" || range === "5d" ? "1mo" : range,
    aggregate: 0
  };
}

async function getCandles(timeframe, requestedRange = "5d") {
  if (!ALLOWED_TF.includes(timeframe)) {
    throw new Error(
      "Unsupported timeframe. Use 5m, 15m, 30m, 1h, 4h or 1d."
    );
  }

  const settings = getYahooSettings(
    timeframe,
    requestedRange
  );

  const url =
    `${YAHOO_BASE}?range=${encodeURIComponent(settings.range)}` +
    `&interval=${encodeURIComponent(settings.interval)}` +
    `&includePrePost=false`;

  const data = await fetchJSON(url);
  const result = data.chart?.result?.[0];

  if (!result) {
    throw new Error(
      data.chart?.error?.description ||
      "Yahoo Finance returned no Gold candle data."
    );
  }

  const timestamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0] || {};

  const candles = timestamps.map((time, index) => ({
    time: Number(time),
    open: safeNumber(quote.open?.[index]),
    high: safeNumber(quote.high?.[index]),
    low: safeNumber(quote.low?.[index]),
    close: safeNumber(quote.close?.[index]),
    volume: safeNumber(quote.volume?.[index]) || 0
  })).filter(c =>
    Number.isFinite(c.time) &&
    c.open !== null &&
    c.high !== null &&
    c.low !== null &&
    c.close !== null &&
    c.open > 0 &&
    c.high > 0 &&
    c.low > 0 &&
    c.close > 0 &&
    c.high >= c.low &&
    c.high >= Math.max(c.open, c.close) &&
    c.low <= Math.min(c.open, c.close)
  );

  const finalCandles = settings.aggregate
    ? aggregateCandles(candles, settings.aggregate)
    : candles;

  if (finalCandles.length < 60) {
    throw new Error(
      `Insufficient ${timeframe} candle history. ` +
      `Received ${finalCandles.length}; at least 60 are required.`
    );
  }

  const lastCandle =
    finalCandles[finalCandles.length - 1];

  return {
    symbol: "XAUUSD=X",
    instrument: "External XAU/USD reference",
    timeframe,
    candles: finalCandles,
    count: finalCandles.length,
    source: "Yahoo Finance chart endpoint",
    sourceType: "Unofficial public market-data endpoint",
    brokerFeedConnected: false,
    lastCandleTime: lastCandle.time,
    lastCandleClose: lastCandle.close,
    chartTimezone:
      result.meta?.exchangeTimezoneName || "UTC"
  };
}

/* -------------------------------------------------------
   TECHNICAL INDICATORS
------------------------------------------------------- */

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let result =
    values.slice(0, period)
      .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result =
      (values[i] - result) * multiplier + result;
  }

  return result;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    else losses -= change;
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    averageGain =
      (averageGain * (period - 1) +
      Math.max(change, 0)) / period;

    averageLoss =
      (averageLoss * (period - 1) +
      Math.max(-change, 0)) / period;
  }

  if (averageGain === 0 && averageLoss === 0) {
    return 50;
  }

  if (averageLoss === 0) return 100;
  if (averageGain === 0) return 0;

  const relativeStrength = averageGain / averageLoss;

  return 100 - (100 / (1 + relativeStrength));
}

function atr(candles, period = 14) {
  if (candles.length <= period) return null;

  const trueRanges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previousClose = candles[i - 1].close;

    trueRanges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previousClose),
      Math.abs(current.low - previousClose)
    ));
  }

  return trueRanges.slice(-period)
    .reduce((a, b) => a + b, 0) / period;
}

function candleAgeSeconds(candleTime) {
  return Math.max(
    0,
    Date.now() / 1000 - candleTime
  );
}

/* -------------------------------------------------------
   GOLD ANALYSIS ENGINE
------------------------------------------------------- */

function analyzeCandles(candles, timeframe, spot) {
  if (!Array.isArray(candles) || candles.length < 60) {
    throw new Error("Not enough valid candles for analysis.");
  }

  const closes = candles.map(c => c.close);

  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 2];

  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const rsi14 = rsi(closes, 14);
  const atr14 = atr(candles, 14);

  if (
    [ema20, ema50, rsi14, atr14].some(
      value => value === null || !Number.isFinite(value)
    )
  ) {
    throw new Error("Technical indicator calculation failed.");
  }

  const lookback = candles.slice(-20);

  const support = Math.min(
    ...lookback.map(c => c.low)
  );

  const resistance = Math.max(
    ...lookback.map(c => c.high)
  );

  const trend =
    last.close > ema20 && ema20 > ema50
      ? "BULLISH"
      : last.close < ema20 && ema20 < ema50
        ? "BEARISH"
        : "MIXED";

  const momentum =
    rsi14 >= 55
      ? "POSITIVE"
      : rsi14 <= 45
        ? "NEGATIVE"
        : "NEUTRAL";

  const volatilityPercent =
    (atr14 / last.close) * 100;

  const bullishPoints =
    (trend === "BULLISH" ? 1 : 0) +
    (momentum === "POSITIVE" ? 1 : 0) +
    (last.close > previous.close ? 1 : 0);

  const bearishPoints =
    (trend === "BEARISH" ? 1 : 0) +
    (momentum === "NEGATIVE" ? 1 : 0) +
    (last.close < previous.close ? 1 : 0);

  const age = candleAgeSeconds(last.time);

  const maxCandleAge = {
    "5m": 20 * 60,
    "15m": 45 * 60,
    "30m": 75 * 60,
    "1h": 150 * 60,
    "4h": 8 * 60 * 60,
    "1d": 36 * 60 * 60
  }[timeframe];

  const candleStale = age > maxCandleAge;

  let signal = "WAIT";
  const reasons = [];

  if (spot.stale) {
    reasons.push(
      "Spot reference is stale or its freshness cannot be verified."
    );
  }

  if (candleStale) {
    reasons.push(
      "The latest candle is older than the allowed timeframe threshold."
    );
  }

  if (!spot.stale && !candleStale) {
    if (
      trend === "BULLISH" &&
      bullishPoints === 3 &&
      rsi14 < 70
    ) {
      signal = "BUY";

      reasons.push("EMA20 is above EMA50.");
      reasons.push("Price is above EMA20.");
      reasons.push("RSI confirms positive momentum.");
      reasons.push("Latest candle closed higher.");
    } else if (
      trend === "BEARISH" &&
      bearishPoints === 3 &&
      rsi14 > 30
    ) {
      signal = "SELL";

      reasons.push("EMA20 is below EMA50.");
      reasons.push("Price is below EMA20.");
      reasons.push("RSI confirms negative momentum.");
      reasons.push("Latest candle closed lower.");
    } else {
      reasons.push(
        "Trend and momentum are not sufficiently aligned."
      );
    }
  }

  if (rsi14 >= 70) {
    reasons.push("RSI indicates overbought conditions.");
  }

  if (rsi14 <= 30) {
    reasons.push("RSI indicates oversold conditions.");
  }

  if (volatilityPercent > 1.5) {
    reasons.push("Elevated volatility; additional caution is required.");
  }

  const entry = last.close;
  const stopDistance = atr14 * 1.5;

  const stopLoss =
    signal === "BUY"
      ? entry - stopDistance
      : signal === "SELL"
        ? entry + stopDistance
        : null;

  const takeProfit1 =
    signal === "BUY"
      ? entry + stopDistance * 2
      : signal === "SELL"
        ? entry - stopDistance * 2
        : null;

  const takeProfit2 =
    signal === "BUY"
      ? entry + stopDistance * 3
      : signal === "SELL"
        ? entry - stopDistance * 3
        : null;

  const confidence =
    signal === "WAIT"
      ? 0
      : Math.min(
          85,
          55 + Math.abs(bullishPoints - bearishPoints) * 10
        );

  return {
    instrument: "External XAU/USD reference",
    brokerSymbol: "XAUUSDm",
    brokerFeedConnected: false,

    timeframe,
    signal,
    confidence: Math.round(confidence),

    confidenceMeaning:
      "Heuristic alignment score. It is not a measured probability of profit.",

    entry: signal === "WAIT" ? null : round(entry),
    stopLoss: round(stopLoss),
    takeProfit1: round(takeProfit1),
    takeProfit2: round(takeProfit2),

    riskReward:
      signal === "WAIT"
        ? null
        : "Theoretical ATR-based targets: 1:2 and 1:3",

    trend,
    momentum,

    volatility: round(volatilityPercent, 3) + "%",

    indicators: {
      ema20: round(ema20, 3),
      ema50: round(ema50, 3),
      rsi14: round(rsi14, 2),
      atr14: round(atr14, 3),
      support: round(support, 3),
      resistance: round(resistance, 3)
    },

    reasons,

    invalidation:
      signal === "BUY"
        ? "Reassess if price closes below relevant market structure or EMA50."
        : signal === "SELL"
          ? "Reassess if price closes above relevant market structure or EMA50."
          : "Wait for clearer trend and momentum alignment.",

    candleClose: round(last.close),
    candleTimestamp: last.time,
    candleAgeSeconds: round(age, 1),
    candleStale,

    spotReference: spot.price,
    spotTimestamp: spot.timestamp,
    spotStale: spot.stale,

    dataSource:
      "Yahoo Finance OHLC candles + XAUS Gold spot reference",

    warning:
      "This is not an Exness execution quote. Confirm XAUUSDm price, spread, contract size and broker conditions before trading."
  };
}

/* -------------------------------------------------------
   GEMINI AI
------------------------------------------------------- */

function geminiModel(env) {
  return (
    env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL
  ).trim();
}

async function generateAI(env, analysis) {
  if (!env.GEMINI_API_KEY) {
    throw new Error(
      "AI is not configured. Add GEMINI_API_KEY as a Cloudflare secret."
    );
  }

  const prompt = `
You are the research assistant for mentor_forexbot.
The system analyzes GOLD only.

Interpret only the supplied analysis object.
Do not invent prices, news, economic releases, indicators,
candles, liquidity levels, or market events.

Never claim guaranteed profitability.
Never describe a heuristic confidence score as a win probability.
Never recommend a trade when the supplied signal is WAIT.

The supplied data is an external XAU/USD reference.
It is NOT an executable Exness XAUUSDm quote.
The system has no MT5 connection and cannot execute trades.

Discuss:
- Market trend
- Momentum
- Volatility
- EMA agreement
- RSI and ATR
- Support and resistance
- Signal quality and limitations
- Invalidation
- What the trader must verify before a manual trade

If the supplied data is stale or incomplete, say so clearly.

VERIFIED ANALYSIS:
${JSON.stringify(analysis)}

Return a clear assessment using these headings:

1. Market Condition
2. Technical Evidence
3. Signal Assessment
4. Important Price Levels
5. Invalidation and Risk
6. Checks Before Manual Execution
`;

  const endpoint =
    `${GEMINI_BASE}/${encodeURIComponent(geminiModel(env))}:generateContent`;

  const payload = {
    contents: [{
      parts: [{ text: prompt }]
    }],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 2500,
      thinkingConfig: {
        thinkingLevel: "low"
      }
    }
  };

  let lastError = "Gemini request failed.";

  // Retry temporary rate limits and provider outages.
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25000)
    });

    const data = await response.json().catch(() => ({}));

    if (response.ok) {
      const answer = data.candidates?.[0]?.content?.parts
        ?.filter(part => !part.thought)
        .map(part => part.text || "")
        .join("\n")
        .trim();

      if (!answer) {
        throw new Error("Gemini returned an empty response.");
      }

      return answer;
    }

    lastError =
      data.error?.message ||
      `Gemini provider returned HTTP ${response.status}.`;

    if (![429, 500, 502, 503, 504].includes(response.status)) {
      throw new Error(lastError);
    }

    if (attempt < 2) {
      await new Promise(resolve =>
        setTimeout(resolve, 1000 * (attempt + 1))
      );
    }
  }

  throw new Error(lastError);
}

/* -------------------------------------------------------
   API ROUTER
------------------------------------------------------- */

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (!path.startsWith("/api/")) {
      return error("Unknown route.", 404);
    }

    if (!["GET", "POST"].includes(request.method)) {
      return error("Method not allowed.", 405);
    }

    try {
      /* HEALTH */

      if (
        path === "/api/health" &&
        request.method === "GET"
      ) {
        return json({
          success: true,
          service: "mentor_forexbot",
          status: "online",
          timestamp: new Date().toISOString(),
          project: PROJECT_ID,
          market: "Gold only",
          brokerSymbol: "XAUUSDm",
          brokerConnection: false,
          spotProvider: "XAUS",
          candleProvider: "Yahoo Finance",
          aiConfigured: Boolean(env.GEMINI_API_KEY),
          aiModel: geminiModel(env),
          authentication:
            "Firebase ID token verification on AI endpoint",
          execution:
            "Manual trading only. No MT5 execution connection."
        });
      }

      /* SPOT PRICE */

      if (
        path === "/api/spot" &&
        request.method === "GET"
      ) {
        const spot = await getSpot();

        return json({
          success: true,
          price: spot.price,
          ...spot
        });
      }

      /* CANDLES */

      if (
        path === "/api/candles" &&
        request.method === "GET"
      ) {
        const timeframe =
          url.searchParams.get("interval") || "15m";

        const range =
          url.searchParams.get("range") || "5d";

        const result = await getCandles(
          timeframe,
          range
        );

        return json({
          success: true,
          ...result
        });
      }

      /* TECHNICAL ANALYSIS */

      if (
        path === "/api/analyze" &&
        request.method === "GET"
      ) {
        const timeframe =
          url.searchParams.get("interval") || "15m";

        if (!ALLOWED_TF.includes(timeframe)) {
          return error("Unsupported timeframe.", 400);
        }

        const [spot, candleResult] = await Promise.all([
          getSpot(),
          getCandles(timeframe, "5d")
        ]);

        const analysis = analyzeCandles(
          candleResult.candles,
          timeframe,
          spot
        );

        return json({
          success: true,
          analysis,
          source: candleResult.source,
          spot
        });
      }

      /* AI INTERPRETATION */

      if (
        path === "/api/ai" &&
        request.method === "POST"
      ) {
        const user = await requireUser(request);

        const contentLength = Number(
          request.headers.get("Content-Length") || 0
        );

        if (contentLength > 100000) {
          return error("Request body is too large.", 413);
        }

        const body = await request.json().catch(() => null);

        if (
          !body ||
          !body.analysis ||
          typeof body.analysis !== "object"
        ) {
          return error(
            "A valid technical analysis object is required.",
            400
          );
        }

        const signal = String(
          body.analysis.signal || ""
        ).toUpperCase();

        if (!["BUY", "SELL", "WAIT"].includes(signal)) {
          return error("Invalid analysis signal.", 400);
        }

        // Do not allow AI to interpret stale analysis as current.
        if (
          body.analysis.spotStale === true ||
          body.analysis.candleStale === true
        ) {
          return json({
            success: true,
            analysis:
              "AI interpretation withheld because the supplied market data is stale. Refresh the market data before requesting an assessment.",
            userId: user.uid,
            generatedAt: new Date().toISOString(),
            provider: "mentor_forexbot safety check",
            model: null
          });
        }

        const result = await generateAI(
          env,
          body.analysis
        );

        return json({
          success: true,
          analysis: result,
          userId: user.uid,
          generatedAt: new Date().toISOString(),
          provider: "Google Gemini",
          model: geminiModel(env),
          disclaimer:
            "AI interpretation is not a guarantee of trading performance."
        });
      }

      return error("API endpoint not found.", 404);

    } catch (e) {
      if (e instanceof Response) {
        return e;
      }

      console.error("mentor_forexbot error:", e);

      return error(
        e.message || "Unexpected backend error.",
        502
      );
    }
  }
};
