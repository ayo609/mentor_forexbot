
const PROJECT_ID = "forexbot-d5dd6";
const FIREBASE_ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const FIREBASE_JWKS =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const SPOT_URL =
  "https://xaus.com/api/v1/spot?currency=USD&unit=oz&compact=1";

const CHART_URL = "https://xaus.com/api/v1/chart";

const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

let jwksCache = null;
let jwksCacheTime = 0;

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(message, status = 500) {
  return json({ success: false, error: message }, status);
}

function getModel(env) {
  return env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function findPrice(data, depth = 0) {
  if (!data || typeof data !== "object" || depth > 5) return null;

  const keys = [
    "price",
    "spot",
    "value",
    "rate",
    "last",
    "xau",
    "gold",
    "ask",
    "bid",
  ];

  for (const key of keys) {
    if (data[key] !== undefined) {
      const n = number(data[key]);
      if (n !== null && n > 0) return n;
    }
  }

  for (const value of Object.values(data)) {
    if (value && typeof value === "object") {
      const result = findPrice(value, depth + 1);
      if (result !== null) return result;
    }
  }

  return null;
}

function getChartPoints(data) {
  if (Array.isArray(data?.points)) return data.points;
  if (Array.isArray(data?.data?.points)) return data.data.points;
  if (Array.isArray(data?.result?.points)) return data.result.points;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

function getProviderTimestamp(data) {
  return (
    data?.data_state?.as_of ||
    data?.dataState?.as_of ||
    data?.as_of ||
    data?.timestamp ||
    null
  );
}

function toUnixSeconds(value) {
  if (typeof value === "number") {
    return value > 100000000000 ? Math.floor(value / 1000) : value;
  }

  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }

  return null;
}

function validCandle(c) {
  return (
    Number.isFinite(c.time) &&
    c.time > 0 &&
    Number.isFinite(c.open) &&
    Number.isFinite(c.high) &&
    Number.isFinite(c.low) &&
    Number.isFinite(c.close) &&
    c.open > 0 &&
    c.high > 0 &&
    c.low > 0 &&
    c.close > 0 &&
    c.high >= Math.max(c.open, c.close, c.low) &&
    c.low <= Math.min(c.open, c.close, c.high)
  );
}

function normalizeCandles(points) {
  const candles = points
    .map((p) => ({
      time: toUnixSeconds(p.t ?? p.time),
      open: number(p.o ?? p.open),
      high: number(p.h ?? p.high),
      low: number(p.l ?? p.low),
      close: number(p.c ?? p.close),
      volume: number(p.v ?? p.volume) ?? 0,
    }))
    .filter(validCandle);

  const unique = new Map();

  for (const candle of candles) {
    unique.set(candle.time, candle);
  }

  return [...unique.values()].sort((a, b) => a.time - b.time);
}

function isPlaceholderCandle(c) {
  return (
    c.volume === 0 &&
    c.open === c.high &&
    c.high === c.low &&
    c.low === c.close
  );
}

function usableCandles(candles) {
  const result = [...candles];

  // Exclude a final zero-volume, perfectly flat placeholder
  // from indicator calculations. Preserve it in chart data.
  while (result.length > 0 && isPlaceholderCandle(result[result.length - 1])) {
    result.pop();
  }

  return result;
}

async function fetchJSON(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Provider returned HTTP ${response.status}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function getSpot() {
  const data = await fetchJSON(SPOT_URL);
  const price = findPrice(data);

  if (!price) {
    throw new Error("Could not identify a valid Gold spot price.");
  }

  const timestamp =
    data?.timestamp ||
    data?.data?.timestamp ||
    new Date().toISOString();

  const ageSeconds = Math.max(
    0,
    (Date.now() - (toUnixSeconds(timestamp) || Math.floor(Date.now() / 1000))) 
  );

  return {
    success: true,
    price,
    symbol: "XAU/USD",
    instrument: "External Gold spot reference",
    currency: "USD",
    unit: "troy ounce",
    source: "xaus.com",
    priceSource: "xaus.com",
    timestamp,
    updatedAt: new Date().toISOString(),
    ageSeconds,
    stale: ageSeconds > 300,
    dataState: {
      status: ageSeconds > 300 ? "stale" : "fresh",
      source: "upstream",
      age_seconds: ageSeconds,
    },
    tradableQuote: false,
    brokerSymbol: "XAUUSDm",
    brokerFeedConnected: false,
  };
}

async function getCandles(interval = "15m", range = "5d") {
  const allowedIntervals = ["5m", "15m", "30m", "1h", "4h", "1d"];
  const allowedRanges = ["1d", "5d", "1mo", "3mo", "6mo", "1y"];

  if (!allowedIntervals.includes(interval)) {
    throw new Error("Unsupported candle interval.");
  }

  if (!allowedRanges.includes(range)) {
    throw new Error("Unsupported candle range.");
  }

  const url = new URL(CHART_URL);
  url.searchParams.set("symbol", "xau");
  url.searchParams.set("range", range);
  url.searchParams.set("interval", interval);

  const data = await fetchJSON(url.toString());

  const points = getChartPoints(data);
  const candles = normalizeCandles(points);

  if (candles.length < 30) {
    throw new Error(
      `Insufficient valid candle data. Received ${candles.length} candles.`
    );
  }

  const providerTimestamp = getProviderTimestamp(data);
  const providerUnix = toUnixSeconds(providerTimestamp);
  const now = Math.floor(Date.now() / 1000);

  const providerAgeSeconds = providerUnix
    ? Math.max(0, now - providerUnix)
    : Math.max(0, now - candles[candles.length - 1].time);

  const staleThreshold = {
    "5m": 900,
    "15m": 1800,
    "30m": 3600,
    "1h": 7200,
    "4h": 28800,
    "1d": 172800,
  }[interval];

  const dataStale = providerAgeSeconds > staleThreshold;

  const usable = usableCandles(candles);

  if (usable.length < 30) {
    throw new Error("Not enough usable candles for analysis.");
  }

  return {
    success: true,
    symbol: "xau",
    label: "Gold (XAU/USD)",
    instrument: "External XAU/USD reference",
    timeframe: interval,
    range,
    candles,
    count: candles.length,
    usableCount: usable.length,
    source: "XAUS chart API",
    sourceType: "External Gold market reference data",
    brokerFeedConnected: false,
    lastCandleTime: candles[candles.length - 1].time,
    lastCandleClose: candles[candles.length - 1].close,
    lastUsableCandleClose: usable[usable.length - 1].close,
    providerTimestamp,
    providerAgeSeconds,
    dataStale,
    dataState: {
      status: dataStale ? "stale" : "fresh",
      as_of: providerTimestamp,
      source: "upstream",
      age_seconds: providerAgeSeconds,
    },
  };
}

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let result = values.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result = values[i] * multiplier + result * (1 - multiplier);
  }

  return result;
}

function calculateRSI(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    if (change >= 0) gains += change;
    else losses -= change;
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function calculateATR(candles, period = 14) {
  if (candles.length <= period) return null;

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    ranges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      )
    );
  }

  const recent = ranges.slice(-period);
  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function comparePrices(spotPrice, candlePrice) {
  const difference = Math.abs(spotPrice - candlePrice);
  const differencePercent = (difference / spotPrice) * 100;

  // Data-integrity threshold, not a trading signal threshold.
  const allowedDifference = Math.max(3, spotPrice * 0.0015);

  return {
    status: difference <= allowedDifference ? "aligned" : "mismatch",
    spotPrice: round(spotPrice),
    candlePrice: round(candlePrice),
    difference: round(difference),
    differencePercent: round(differencePercent, 4),
    allowedDifference: round(allowedDifference),
  };
}

function calculateAnalysis(candles, spot, interval, range) {
  const usable = usableCandles(candles.candles);
  const closes = usable.map((c) => c.close);

  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const rsi14 = calculateRSI(closes, 14);
  const atr14 = calculateATR(usable, 14);

  const recent = usable.slice(-20);
  const support = Math.min(...recent.map((c) => c.low));
  const resistance = Math.max(...recent.map((c) => c.high));

  const latestClose = usable[usable.length - 1].close;
  const alignment = comparePrices(spot.price, latestClose);

  const checks = {
    spotFresh: !spot.stale,
    candlesFresh: !candles.dataStale,
    priceAligned: alignment.status === "aligned",
    enoughCandles: usable.length >= 50,
  };

  let action = "WAIT";
  let reason = "Market conditions do not currently meet the signal rules.";

  const trend =
    ema20 !== null && ema50 !== null
      ? ema20 > ema50
        ? "BULLISH"
        : ema20 < ema50
          ? "BEARISH"
          : "NEUTRAL"
      : "UNAVAILABLE";

  if (!Object.values(checks).every(Boolean)) {
    reason = "Data integrity checks failed. Trading signals are blocked.";
  } else if (trend === "BULLISH" && latestClose > ema20 && rsi14 >= 50 && rsi14 <= 68) {
    action = "BUY";
    reason = "Bullish EMA alignment, price above EMA20 and RSI within the selected range.";
  } else if (trend === "BEARISH" && latestClose < ema20 && rsi14 <= 50 && rsi14 >= 32) {
    action = "SELL";
    reason = "Bearish EMA alignment, price below EMA20 and RSI within the selected range.";
  }

  let entry = null;
  let stopLoss = null;
  let takeProfit1 = null;
  let takeProfit2 = null;
  let takeProfit3 = null;
  let riskReward = null;

  if (action !== "WAIT" && atr14 !== null) {
    entry = spot.price;

    const riskDistance = atr14 * 1.5;

    if (action === "BUY") {
      stopLoss = entry - riskDistance;
      takeProfit1 = entry + riskDistance * 2;
      takeProfit2 = entry + riskDistance * 3;
      takeProfit3 = entry + riskDistance * 4;
    } else {
      stopLoss = entry + riskDistance;
      takeProfit1 = entry - riskDistance * 2;
      takeProfit2 = entry - riskDistance * 3;
      takeProfit3 = entry - riskDistance * 4;
    }

    riskReward = "1:2 / 1:3 / 1:4";
  }

  if (atr14 === null) {
    action = "WAIT";
    reason = "Insufficient data to calculate volatility and trade levels.";
  }

  const alignmentScore = [
    checks.spotFresh,
    checks.candlesFresh,
    checks.priceAligned,
    checks.enoughCandles,
    trend !== "NEUTRAL" && trend !== "UNAVAILABLE",
    rsi14 !== null,
  ].filter(Boolean).length;

  return {
    success: true,
    symbol: "XAUUSDm",
    marketReference: "External XAU/USD spot and XAUS candles",
    brokerFeedConnected: false,
    timeframe: interval,
    range,
    generatedAt: new Date().toISOString(),

    action,
    reason,
    trend,

    indicators: {
      ema20: round(ema20),
      ema50: round(ema50),
      rsi14: round(rsi14),
      atr14: round(atr14, 4),
      support: round(support),
      resistance: round(resistance),
      lastCandleClose: round(latestClose),
      externalSpotPrice: round(spot.price),
    },

    dataIntegrity: {
      checks,
      priceAlignment: alignment,
      spotStale: spot.stale,
      candlesStale: candles.dataStale,
      providerAgeSeconds: candles.providerAgeSeconds,
    },

    signal: {
      action,
      entry,
      stopLoss: round(stopLoss),
      takeProfit1: round(takeProfit1),
      takeProfit2: round(takeProfit2),
      takeProfit3: round(takeProfit3),
      riskReward,
      confidenceScore: Math.round((alignmentScore / 6) * 100),
      confidenceType: "Heuristic data and indicator alignment score, not probability of profit",
    },

    limitations: [
      "External Gold reference data is not an Exness XAUUSDm broker quote.",
      "Broker spread, slippage and contract specifications are not verified.",
      "This is a rule-based technical screen, not a trained or backtested predictive model.",
      "No automatic trade execution is connected.",
    ],
  };
}

async function getDiagnostics(env) {
  const checks = [];

  const addCheck = (name, status, details) => {
    checks.push({ name, status, details });
  };

  let spot = null;
  let candles = null;

  try {
    spot = await getSpot();
    addCheck(
      "Gold spot API",
      spot.stale ? "WARNING" : "PASS",
      `Price: ${spot.price}; age: ${Math.round(spot.ageSeconds)} seconds`
    );
  } catch (error) {
    addCheck("Gold spot API", "FAIL", error.message);
  }

  try {
    candles = await getCandles("15m", "5d");
    addCheck(
      "Gold candle API",
      candles.dataStale ? "WARNING" : "PASS",
      `${candles.count} candles; provider age: ${Math.round(candles.providerAgeSeconds)} seconds`
    );
  } catch (error) {
    addCheck("Gold candle API", "FAIL", error.message);
  }

  if (spot && candles) {
    const alignment = comparePrices(
      spot.price,
      candles.lastUsableCandleClose
    );

    addCheck(
      "Spot/candle price consistency",
      alignment.status === "aligned" ? "PASS" : "FAIL",
      alignment
    );
  } else {
    addCheck(
      "Spot/candle price consistency",
      "FAIL",
      "Cannot compare prices because one or both data sources failed."
    );
  }

  addCheck(
    "Firebase project configuration",
    PROJECT_ID && FIREBASE_ISSUER ? "PASS" : "FAIL",
    "Firebase project ID and issuer are configured. Token verification is performed on the AI endpoint."
  );

  if (!env.GEMINI_API_KEY) {
    addCheck("Gemini AI", "FAIL", "GEMINI_API_KEY secret is missing.");
  } else {
    try {
      const model = getModel(env);
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{
              parts: [{ text: "Reply with the single word OK." }],
            }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 5,
            },
          }),
        }
      );

      if (!response.ok) {
        const detail = await response.text();
        throw new Error(`Gemini HTTP ${response.status}: ${detail.slice(0, 300)}`);
      }

      addCheck("Gemini AI", "PASS", `Model ${model} responded successfully.`);
    } catch (error) {
      addCheck("Gemini AI", "FAIL", error.message);
    }
  }

  addCheck(
    "Exness broker connection",
    "WARNING",
    "No live Exness XAUUSDm feed is connected. External XAU/USD data is reference data only."
  );

  addCheck(
    "Automatic trade execution",
    "INFO",
    "Disabled intentionally. Trades must be placed manually."
  );

  const statuses = checks.map((c) => c.status);

  const overall =
    statuses.includes("FAIL")
      ? "FAIL"
      : statuses.includes("WARNING")
        ? "WARNING"
        : "PASS";

  return {
    success: true,
    service: "mentor_forexbot",
    overall,
    testedAt: new Date().toISOString(),
    checks,
    tradingPermission:
      overall === "PASS"
        ? "Data checks passed. This does not guarantee a profitable trade."
        : "Trading signals must remain blocked until critical data issues are resolved.",
  };
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function getFirebaseKeys() {
  const now = Date.now();

  if (jwksCache && now - jwksCacheTime < 3600000) {
    return jwksCache;
  }

  const response = await fetch(FIREBASE_JWKS);

  if (!response.ok) {
    throw new Error("Could not retrieve Firebase public keys.");
  }

  const data = await response.json();

  jwksCache = data.keys || [];
  jwksCacheTime = now;

  return jwksCache;
}

async function verifyFirebaseToken(token) {
  const parts = token.split(".");

  if (parts.length !== 3) {
    throw new Error("Invalid Firebase ID token.");
  }

  const header = JSON.parse(
    new TextDecoder().decode(decodeBase64Url(parts[0]))
  );

  const payload = JSON.parse(
    new TextDecoder().decode(decodeBase64Url(parts[1]))
  );

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported token signing algorithm.");
  }

  const now = Math.floor(Date.now() / 1000);

  if (
    payload.aud !== PROJECT_ID ||
    payload.iss !== FIREBASE_ISSUER ||
    !payload.sub ||
    payload.exp <= now ||
    payload.iat > now + 60
  ) {
    throw new Error("Firebase token claims are invalid or expired.");
  }

  const keys = await getFirebaseKeys();
  const jwk = keys.find((key) => key.kid === header.kid);

  if (!jwk) {
    jwksCache = null;
    throw new Error("Firebase signing key was not found.");
  }

  const publicKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
    },
    false,
    ["verify"]
  );

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    decodeBase64Url(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );

  if (!valid) {
    throw new Error("Firebase token signature is invalid.");
  }

  return payload;
}

async function handleAI(request, env) {
  if (!env.GEMINI_API_KEY) {
    return errorResponse("Gemini API key is not configured.", 503);
  }

  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : null;

  if (!token) {
    return errorResponse("Firebase authentication token is required.", 401);
  }

  try {
    await verifyFirebaseToken(token);
  } catch (error) {
    return errorResponse(`Authentication failed: ${error.message}`, 401);
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return errorResponse("Request body must contain valid JSON.", 400);
  }

  if (!body.analysis || typeof body.analysis !== "object") {
    return errorResponse("A valid analysis object is required.", 400);
  }

  const analysis = body.analysis;

  const prompt = `
You are the AI interpretation component of mentor_forexbot.
The system focuses exclusively on Gold (XAU/USD).

Interpret the supplied analysis object.

STRICT RULES:
- Use only the supplied data.
- Never invent prices, candles, indicators, news, economic events or market facts.
- Never claim that the system has an Exness broker feed.
- Never change a WAIT signal into BUY or SELL.
- If data integrity checks fail, clearly explain why trading should be avoided.
- Do not claim guaranteed profitability.
- Do not describe a heuristic confidence score as a probability of winning.
- Distinguish facts from interpretation.
- This system does not execute trades.

Explain:
1. Current technical trend.
2. EMA20 and EMA50 relationship.
3. RSI and ATR interpretation.
4. Support and resistance.
5. Data freshness and price alignment.
6. Whether the supplied action is BUY, SELL or WAIT.
7. Important risks and invalidation conditions.

Return a clear, structured analysis.

SUPPLIED ANALYSIS:
${JSON.stringify(analysis)}
`;

  const model = getModel(env);

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 1200,
        },
      }),
    }
  );

  if (!response.ok) {
    const detail = await response.text();
    return errorResponse(
      `Gemini API error (${response.status}): ${detail.slice(0, 500)}`,
      502
    );
  }

  const result = await response.json();

  const text = result?.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || "")
    .join("\n")
    .trim();

  if (!text) {
    return errorResponse("Gemini returned no usable analysis.", 502);
  }

  return json({
    success: true,
    model,
    analysis: text,
    generatedAt: new Date().toISOString(),
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS_HEADERS,
      });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/api/health" && request.method === "GET") {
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
          aiModel: getModel(env),
          authentication: "Firebase ID token verification on AI endpoint",
          execution: "Manual trading only. No MT5 execution connection.",
        });
      }

      if (path === "/api/diagnostics" && request.method === "GET") {
        return json(await getDiagnostics(env));
      }

      if (path === "/api/spot" && request.method === "GET") {
        return json(await getSpot());
      }

      if (path === "/api/candles" && request.method === "GET") {
        const interval = url.searchParams.get("interval") || "15m";
        const range = url.searchParams.get("range") || "5d";

        return json(await getCandles(interval, range));
      }

      if (path === "/api/analyze" && request.method === "GET") {
        const interval = url.searchParams.get("interval") || "15m";
        const range = url.searchParams.get("range") || "5d";

        const [spot, candles] = await Promise.all([
          getSpot(),
          getCandles(interval, range),
        ]);

        return json(
          calculateAnalysis(candles, spot, interval, range)
        );
      }

      if (path === "/api/ai" && request.method === "POST") {
        return await handleAI(request, env);
      }

      return errorResponse("Endpoint not found.", 404);
    } catch (error) {
      return errorResponse(error.message || "Internal server error.", 500);
    }
  },
};
