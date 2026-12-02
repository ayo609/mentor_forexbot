
const PROJECT_ID = "forexbot-d5dd6";

const SPOT_URL =
  "https://xaus.com/api/v1/spot?currency=USD&unit=oz&compact=1";

const CHART_URL =
  "https://xaus.com/api/v1/chart";

const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

const ALLOWED_INTERVALS = {
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "4h": 14400,
  "1d": 86400
};

const ALLOWED_RANGES = [
  "1d",
  "5d",
  "1mo",
  "3mo",
  "6mo",
  "1y"
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Content-Type": "application/json; charset=utf-8"
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: CORS_HEADERS
  });

const errorResponse = (message, status = 400, extra = {}) =>
  json({
    success: false,
    error: message,
    ...extra
  }, status);

function number(value) {
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function average(values) {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

async function fetchJSON(url, timeout = 15000) {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "User-Agent": "mentor_forexbot/1.0"
    },
    signal: AbortSignal.timeout(timeout)
  });

  if (!response.ok) {
    throw new Error(`Upstream provider returned HTTP ${response.status}.`);
  }

  return response.json();
}

function getISOTime(timestamp) {
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp * 1000).toISOString();
}

/* -------------------------------------------------------
   SPOT PRICE
------------------------------------------------------- */

function findSpotPrice(data) {
  const candidates = [
    data?.price,
    data?.spot,
    data?.rate,
    data?.data?.price,
    data?.data?.spot,
    data?.result?.price,
    data?.gold?.price,
    data?.xau?.price
  ];

  for (const item of candidates) {
    const value = number(item);
    if (value !== null && value > 0) return value;
  }

  return null;
}

function findSpotTimestamp(data) {
  const candidates = [
    data?.timestamp,
    data?.updatedAt,
    data?.updated_at,
    data?.data?.timestamp,
    data?.data?.updatedAt,
    data?.data_state?.as_of,
    data?.dataState?.as_of
  ];

  for (const item of candidates) {
    if (typeof item === "number" && item > 0) {
      return item > 1000000000000
        ? Math.floor(item / 1000)
        : Math.floor(item);
    }

    if (typeof item === "string") {
      const parsed = Date.parse(item);
      if (Number.isFinite(parsed)) {
        return Math.floor(parsed / 1000);
      }
    }
  }

  return null;
}

async function getSpot() {
  const raw = await fetchJSON(SPOT_URL);

  const price = findSpotPrice(raw);
  const timestamp = findSpotTimestamp(raw);

  if (price === null) {
    throw new Error("The Gold spot provider did not return a valid price.");
  }

  const now = Math.floor(Date.now() / 1000);
  const ageSeconds = timestamp === null
    ? null
    : Math.max(0, now - timestamp);

  const stale = ageSeconds === null || ageSeconds > 300;

  return {
    success: true,
    price,
    symbol: "XAU/USD",
    instrument: "External Gold spot reference",
    currency: "USD",
    unit: "troy ounce",
    source: "xaus.com",
    priceSource: "xaus.com",
    timestamp: timestamp ? getISOTime(timestamp) : null,
    updatedAt: new Date().toISOString(),
    ageSeconds,
    stale,
    dataState: {
      status: stale ? "stale_or_unverified" : "fresh",
      source: "upstream",
      age_seconds: ageSeconds
    },
    tradableQuote: false,
    brokerSymbol: "XAUUSDm",
    brokerFeedConnected: false
  };
}

/* -------------------------------------------------------
   CANDLE DATA - XAUS
------------------------------------------------------- */

function normalizeCandle(point) {
  const time = number(point?.t ?? point?.time);
  const open = number(point?.o ?? point?.open);
  const high = number(point?.h ?? point?.high);
  const low = number(point?.l ?? point?.low);
  const close = number(point?.c ?? point?.close);
  const volume = number(point?.v ?? point?.volume ?? 0);

  if (
    time === null ||
    open === null ||
    high === null ||
    low === null ||
    close === null
  ) {
    return null;
  }

  if (
    time <= 0 ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0
  ) {
    return null;
  }

  if (
    high < Math.max(open, close, low) ||
    low > Math.min(open, close, high)
  ) {
    return null;
  }

  return {
    time: Math.floor(time),
    open,
    high,
    low,
    close,
    volume: volume !== null ? Math.max(0, volume) : 0
  };
}

async function getCandles(interval = "15m", range = "5d") {
  if (!Object.hasOwn(ALLOWED_INTERVALS, interval)) {
    throw new Error("Unsupported timeframe.");
  }

  if (!ALLOWED_RANGES.includes(range)) {
    throw new Error("Unsupported chart range.");
  }

  const url = new URL(CHART_URL);
  url.searchParams.set("symbol", "xau");
  url.searchParams.set("range", range);
  url.searchParams.set("interval", interval);

  const raw = await fetchJSON(url.toString(), 20000);

  const points = Array.isArray(raw?.points)
    ? raw.points
    : Array.isArray(raw?.candles)
      ? raw.candles
      : [];

  if (!points.length) {
    throw new Error("XAUS returned no candle data.");
  }

  const unique = new Map();

  for (const point of points) {
    const candle = normalizeCandle(point);
    if (candle) unique.set(candle.time, candle);
  }

  const candles = [...unique.values()]
    .sort((a, b) => a.time - b.time);

  if (candles.length < 30) {
    throw new Error(
      `Not enough valid candles. Received ${candles.length}; at least 30 are required.`
    );
  }

  const latest = candles[candles.length - 1];
  const now = Math.floor(Date.now() / 1000);
  const ageSeconds = Math.max(0, now - latest.time);

  // Do not count an all-equal, zero-volume final point as a completed candle.
  const lastLooksLikePlaceholder =
    latest.volume === 0 &&
    latest.open === latest.high &&
    latest.high === latest.low &&
    latest.low === latest.close;

  const completedCandles = lastLooksLikePlaceholder
    ? candles.slice(0, -1)
    : candles;

  if (completedCandles.length < 30) {
    throw new Error("Not enough completed candles for analysis.");
  }

  const lastCompleted =
    completedCandles[completedCandles.length - 1];

  const providerAsOf =
    raw?.data_state?.as_of ??
    raw?.dataState?.as_of ??
    raw?.providerTimestamp ??
    null;

  const providerTimestamp = providerAsOf
    ? Math.floor(Date.parse(providerAsOf) / 1000)
    : null;

  const providerAgeSeconds = providerTimestamp
    ? Math.max(0, now - providerTimestamp)
    : null;

  const candleAgeSeconds = Math.max(0, now - lastCompleted.time);

  // A candle feed is considered stale after two timeframe lengths,
  // with a minimum allowance of ten minutes.
  const staleThreshold = Math.max(
    600,
    ALLOWED_INTERVALS[interval] * 2
  );

  const dataStale = candleAgeSeconds > staleThreshold;

  let gaps = 0;
  const expectedSeconds = ALLOWED_INTERVALS[interval];

  for (let i = 1; i < completedCandles.length; i++) {
    const difference =
      completedCandles[i].time - completedCandles[i - 1].time;

    if (difference > expectedSeconds * 1.5) gaps++;
  }

  return {
    success: true,
    symbol: "xau",
    label: "Gold (XAU/USD)",
    instrument: "External XAU/USD reference",
    timeframe: interval,
    range,
    candles: completedCandles,
    count: completedCandles.length,
    source: "XAUS chart API",
    sourceType: "External Gold market reference data",
    brokerFeedConnected: false,
    lastCandleTime: lastCompleted.time,
    lastCandleClose: lastCompleted.close,
    providerTimestamp: providerTimestamp
      ? getISOTime(providerTimestamp)
      : providerAsOf,
    providerAgeSeconds,
    candleAgeSeconds,
    dataStale,
    placeholderCandleRemoved: lastLooksLikePlaceholder,
    gapCount: gaps,
    dataState: {
      status: dataStale ? "stale" : "fresh",
      as_of: providerAsOf,
      age_seconds: candleAgeSeconds
    }
  };
}

/* -------------------------------------------------------
   TECHNICAL INDICATORS
------------------------------------------------------- */

function calculateEMA(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let ema = average(values.slice(0, period));

  for (let i = period; i < values.length; i++) {
    ema =
      (values[i] - ema) * multiplier +
      ema;
  }

  return ema;
}

function calculateRSI(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const difference = values[i] - values[i - 1];

    if (difference >= 0) gains += difference;
    else losses += Math.abs(difference);
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const difference = values[i] - values[i - 1];

    const gain = Math.max(0, difference);
    const loss = Math.max(0, -difference);

    averageGain =
      ((averageGain * (period - 1)) + gain) / period;

    averageLoss =
      ((averageLoss * (period - 1)) + loss) / period;
  }

  if (averageLoss === 0) return 100;

  const rs = averageGain / averageLoss;
  return 100 - (100 / (1 + rs));
}

function calculateATR(candles, period = 14) {
  if (candles.length <= period) return null;

  const trueRanges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    trueRanges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      )
    );
  }

  if (trueRanges.length < period) return null;

  let atr = average(trueRanges.slice(0, period));

  for (let i = period; i < trueRanges.length; i++) {
    atr =
      ((atr * (period - 1)) + trueRanges[i]) / period;
  }

  return atr;
}

function calculateTechnicalAnalysis(candles) {
  if (!Array.isArray(candles) || candles.length < 50) {
    throw new Error("At least 50 candles are required for technical analysis.");
  }

  const closes = candles.map(c => c.close);

  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const rsi14 = calculateRSI(closes, 14);
  const atr14 = calculateATR(candles, 14);

  const last = candles[candles.length - 1];

  const recent = candles.slice(-20);
  const support = Math.min(...recent.map(c => c.low));
  const resistance = Math.max(...recent.map(c => c.high));

  const previous = candles[candles.length - 2];

  const bullishCandle = last.close > last.open;
  const bearishCandle = last.close < last.open;

  const bullishTrend =
    ema20 !== null &&
    ema50 !== null &&
    ema20 > ema50 &&
    last.close > ema20;

  const bearishTrend =
    ema20 !== null &&
    ema50 !== null &&
    ema20 < ema50 &&
    last.close < ema20;

  const bullishMomentum =
    rsi14 !== null &&
    rsi14 > 50 &&
    rsi14 < 70;

  const bearishMomentum =
    rsi14 !== null &&
    rsi14 < 50 &&
    rsi14 > 30;

  let buyScore = 0;
  let sellScore = 0;
  const reasons = [];

  if (bullishTrend) {
    buyScore += 2;
    reasons.push("EMA20 is above EMA50 and price is above EMA20.");
  }

  if (bearishTrend) {
    sellScore += 2;
    reasons.push("EMA20 is below EMA50 and price is below EMA20.");
  }

  if (bullishMomentum) {
    buyScore += 1;
    reasons.push("RSI supports bullish momentum.");
  }

  if (bearishMomentum) {
    sellScore += 1;
    reasons.push("RSI supports bearish momentum.");
  }

  if (bullishCandle) buyScore += 1;
  if (bearishCandle) sellScore += 1;

  if (last.close > previous.high) {
    buyScore += 1;
    reasons.push("Latest candle closed above the previous candle high.");
  }

  if (last.close < previous.low) {
    sellScore += 1;
    reasons.push("Latest candle closed below the previous candle low.");
  }

  let signal = "WAIT";

  if (buyScore >= 4 && buyScore > sellScore) {
    signal = "BUY";
  } else if (sellScore >= 4 && sellScore > buyScore) {
    signal = "SELL";
  }

  const confidence = clamp(
    Math.round(
      50 + Math.abs(buyScore - sellScore) * 8
    ),
    50,
    85
  );

  return {
    signal,
    confidence,
    price: last.close,
    ema20,
    ema50,
    rsi14,
    atr14,
    support,
    resistance,
    buyScore,
    sellScore,
    bullishTrend,
    bearishTrend,
    reasons,
    lastCandle: last,
    calculatedAt: new Date().toISOString()
  };
}

/* -------------------------------------------------------
   PRICE ALIGNMENT AND SIGNAL SAFETY
------------------------------------------------------- */

function checkPriceAlignment(spot, candleAnalysis) {
  if (
    !spot ||
    !Number.isFinite(spot.price) ||
    !Number.isFinite(candleAnalysis?.price)
  ) {
    return {
      aligned: false,
      status: "unavailable",
      difference: null,
      message: "Spot or candle price is unavailable."
    };
  }

  const difference = Math.abs(
    spot.price - candleAnalysis.price
  );

  const atr = candleAnalysis.atr14 || 0;

  // The permitted difference is intentionally conservative.
  const tolerance = Math.max(3, atr * 1.5);

  const aligned =
    !spot.stale &&
    difference <= tolerance;

  return {
    aligned,
    status: aligned ? "aligned" : "mismatch",
    spotPrice: spot.price,
    candlePrice: candleAnalysis.price,
    difference,
    tolerance,
    message: aligned
      ? "Spot and candle reference prices are within the configured tolerance."
      : "Spot and candle reference prices disagree. Do not use this analysis to enter a trade."
  };
}

function makeSafeAnalysis(
  technical,
  candlesResult,
  spot,
  interval
) {
  const alignment = checkPriceAlignment(spot, technical);

  const reasons = [...technical.reasons];

  let signal = technical.signal;
  let safetyStatus = "normal";

  if (candlesResult.dataStale) {
    signal = "WAIT";
    safetyStatus = "stale_candles";
    reasons.push("Candle data is stale.");
  }

  if (spot.stale) {
    signal = "WAIT";
    safetyStatus = "stale_spot";
    reasons.push("Spot reference is stale or its timestamp could not be verified.");
  }

  if (!alignment.aligned) {
    signal = "WAIT";
    safetyStatus = "price_mismatch";
    reasons.push(alignment.message);
  }

  return {
    success: true,
    symbol: "XAU/USD",
    brokerSymbol: "XAUUSDm",
    instrument: "External Gold reference data",
    brokerFeedConnected: false,
    interval,
    signal,
    confidence: signal === "WAIT" ? 50 : technical.confidence,
    price: technical.price,
    spotPrice: spot.price,
    ema20: technical.ema20,
    ema50: technical.ema50,
    rsi14: technical.rsi14,
    atr14: technical.atr14,
    support: technical.support,
    resistance: technical.resistance,
    buyScore: technical.buyScore,
    sellScore: technical.sellScore,
    bullishTrend: technical.bullishTrend,
    bearishTrend: technical.bearishTrend,
    priceAlignment: alignment,
    safetyStatus,
    reasons,
    data: {
      candleSource: candlesResult.source,
      spotSource: spot.source,
      candleCount: candlesResult.count,
      candleAgeSeconds: candlesResult.candleAgeSeconds,
      spotAgeSeconds: spot.ageSeconds,
      staleCandles: candlesResult.dataStale,
      staleSpot: spot.stale
    },
    tradeLevels: null,
    warning:
      "External XAU/USD reference prices are not Exness XAUUSDm quotes. Confirm the actual broker price, spread and contract specifications in Exness before making any trading decision.",
    calculatedAt: new Date().toISOString()
  };
}

/* -------------------------------------------------------
   FIREBASE ID TOKEN VERIFICATION
------------------------------------------------------- */

function decodeBase64Url(value) {
  const normalized = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded = normalized.padEnd(
    Math.ceil(normalized.length / 4) * 4,
    "="
  );

  return atob(padded);
}

function decodeJWTPart(value) {
  return JSON.parse(decodeBase64Url(value));
}

let cachedJWKS = null;
let cachedJWKSAt = 0;

async function getFirebaseJWKS() {
  const now = Date.now();

  if (cachedJWKS && now - cachedJWKSAt < 3600000) {
    return cachedJWKS;
  }

  const response = await fetch(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
    {
      headers: { "Accept": "application/json" },
      signal: AbortSignal.timeout(10000)
    }
  );

  if (!response.ok) {
    throw new Error("Unable to retrieve Firebase signing keys.");
  }

  cachedJWKS = await response.json();
  cachedJWKSAt = now;

  return cachedJWKS;
}

async function verifyFirebaseToken(request) {
  const authorization =
    request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    throw new Error("Authorization token is required.");
  }

  const token = authorization.slice(7).trim();
  const parts = token.split(".");

  if (parts.length !== 3) {
    throw new Error("Invalid authentication token.");
  }

  const header = decodeJWTPart(parts[0]);
  const payload = decodeJWTPart(parts[1]);

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported authentication token.");
  }

  const now = Math.floor(Date.now() / 1000);

  if (
    payload.aud !== PROJECT_ID ||
    payload.iss !== `https://securetoken.google.com/${PROJECT_ID}` ||
    !payload.sub ||
    payload.sub !== payload.user_id &&
      payload.user_id !== undefined ||
      typeof payload.exp !== "number" ||
      payload.exp <= now ||
      typeof payload.iat !== "number" ||
      payload.iat > now + 60
  ) {
    throw new Error("Authentication token is invalid or expired.");
  }

  const jwks = await getFirebaseJWKS();

  const jwk = jwks.keys?.find(
    key => key.kid === header.kid
  );

  if (!jwk) {
    cachedJWKS = null;
    cachedJWKSAt = 0;
    throw new Error("Firebase signing key was not found.");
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

  const signatureBytes = Uint8Array.from(
    decodeBase64Url(parts[2]),
    char => char.charCodeAt(0)
  );

  const signingInput = new TextEncoder().encode(
    `${parts[0]}.${parts[1]}`
  );

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    signatureBytes,
    signingInput
  );

  if (!valid) {
    throw new Error("Authentication signature is invalid.");
  }

  return {
    uid: payload.sub,
    email: payload.email || null
  };
}

/* -------------------------------------------------------
   GEMINI AI
------------------------------------------------------- */

async function askGemini(env, prompt) {
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured in Worker secrets.");
  }

  const model = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;

  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": env.GEMINI_API_KEY
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }]
        }
      ],
      generationConfig: {
        temperature: 0.2,
        topP: 0.8,
        maxOutputTokens: 1800
      }
    }),
    signal: AbortSignal.timeout(30000)
  });

  const result = await response.json();

  if (!response.ok) {
    const message =
      result?.error?.message ||
      `Gemini returned HTTP ${response.status}.`;

    throw new Error(message);
  }

  const answer =
    result?.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("\n")
      .trim();

  if (!answer) {
    throw new Error("Gemini returned an empty response.");
  }

  return {
    answer,
    model,
    usage: result?.usageMetadata || null
  };
}

function buildAIPrompt(analysis, candles) {
  return `
You are the analytical assistant inside mentor_forexbot.

Your market scope is GOLD ONLY: XAU/USD.

You must interpret only the supplied data. Never invent prices,
candles, indicators, economic events, news, broker quotes or
market conditions.

IMPORTANT SAFETY RULES:
1. The supplied prices are external XAU/USD reference data.
2. They are NOT verified Exness XAUUSDm prices.
3. No MT5 connection exists.
4. You cannot execute trades.
5. If price alignment is not confirmed, recommend WAIT.
6. Do not promise profitability.
7. A technical score is not a probability of profit.
8. If the data is stale, incomplete or inconsistent, recommend WAIT.

CURRENT ANALYSIS:
${JSON.stringify(analysis)}

RECENT CANDLES:
${JSON.stringify(candles.slice(-30))}

Write a structured report containing:

1. MARKET CONDITION
2. TREND AND MARKET STRUCTURE
3. EMA ANALYSIS
4. RSI AND MOMENTUM
5. VOLATILITY AND ATR
6. SUPPORT AND RESISTANCE
7. CANDLESTICK OBSERVATIONS
8. DATA QUALITY AND PRICE ALIGNMENT
9. BUY/SELL/WAIT DECISION
10. WHAT WOULD INVALIDATE THE CURRENT VIEW

If the signal is WAIT, explain exactly why.
Do not manufacture an entry price, stop loss, take profit or
trade setup from unavailable broker data.

Clearly state that this is analytical decision support,
not a guaranteed trading signal.
`;
}

/* -------------------------------------------------------
   MAIN WORKER ROUTER
------------------------------------------------------- */

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS_HEADERS
      });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "GET" && path === "/api/health") {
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
          candleProvider: "XAUS chart API",
          aiConfigured: Boolean(env.GEMINI_API_KEY),
          aiModel: env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
          authentication: "Firebase ID token verification on AI endpoint",
          execution: "Manual trading only. No MT5 execution connection."
        });
      }

      if (request.method === "GET" && path === "/api/spot") {
        const spot = await getSpot();
        return json(spot);
      }

      if (request.method === "GET" && path === "/api/candles") {
        const interval =
          url.searchParams.get("interval") || "15m";

        const range =
          url.searchParams.get("range") || "5d";

        const candles = await getCandles(interval, range);
        return json(candles);
      }

      if (request.method === "GET" && path === "/api/analyze") {
        const interval =
          url.searchParams.get("interval") || "15m";

        const range =
          url.searchParams.get("range") || "5d";

        const [spot, candlesResult] = await Promise.all([
          getSpot(),
          getCandles(interval, range)
        ]);

        const technical = calculateTechnicalAnalysis(
          candlesResult.candles
        );

        const analysis = makeSafeAnalysis(
          technical,
          candlesResult,
          spot,
          interval
        );

        return json(analysis);
      }

      if (request.method === "POST" && path === "/api/ai") {
        const user = await verifyFirebaseToken(request);

        const body = await request.json().catch(() => null);

        if (!body || typeof body !== "object") {
          return errorResponse("A valid JSON request body is required.");
        }

        const interval =
          typeof body.interval === "string" &&
          Object.hasOwn(ALLOWED_INTERVALS, body.interval)
            ? body.interval
            : "15m";

        const range =
          typeof body.range === "string" &&
          ALLOWED_RANGES.includes(body.range)
            ? body.range
            : "5d";

        const [spot, candlesResult] = await Promise.all([
          getSpot(),
          getCandles(interval, range)
        ]);

        const technical = calculateTechnicalAnalysis(
          candlesResult.candles
        );

        const analysis = makeSafeAnalysis(
          technical,
          candlesResult,
          spot,
          interval
        );

        if (
          analysis.signal === "WAIT" ||
          candlesResult.dataStale ||
          spot.stale
        ) {
          return json({
            success: true,
            uid: user.uid,
            analysis,
            ai: {
              status: "blocked_by_data_safety",
              answer:
                "AI interpretation was not run because the current market data failed the safety checks. Resolve the data freshness or price-alignment issue before relying on a market interpretation."
            }
          });
        }

        const prompt = buildAIPrompt(
          analysis,
          candlesResult.candles
        );

        const aiResult = await askGemini(env, prompt);

        return json({
          success: true,
          uid: user.uid,
          analysis,
          ai: {
            status: "completed",
            model: aiResult.model,
            answer: aiResult.answer,
            usage: aiResult.usage
          },
          disclaimer:
            "AI-generated market interpretation is not a guarantee of trading results. Verify the Exness XAUUSDm price and risk independently."
        });
      }

      return errorResponse("Endpoint not found.", 404);

    } catch (error) {
      return errorResponse(
        error?.message || "An unexpected server error occurred.",
        500
      );
    }
  }
};
