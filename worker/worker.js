
const PROJECT_ID = "forexbot-d5dd6";
const FIREBASE_ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const FIREBASE_JWKS =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const SPOT_URL =
  "https://xaus.com/api/v1/spot?currency=USD&unit=oz&compact=1";

const CHART_URL = "https://xaus.com/api/v1/chart";

const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

let jwksCache = null;
let jwksCacheTime = 0;

// --------------------------------------------------
// GENERAL UTILITIES
// --------------------------------------------------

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

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value, digits = 2) {
  return Number.isFinite(value)
    ? Number(value.toFixed(digits))
    : null;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function modelList(env) {
  const primary = env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;

  return [...new Set([
    primary,
    GEMINI_FALLBACK_MODEL,
  ])];
}

// Convert ISO dates, seconds and milliseconds to Unix seconds.
function toUnixSeconds(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 100000000000
      ? Math.floor(value / 1000)
      : Math.floor(value);
  }

  if (typeof value === "string") {
    const trimmed = value.trim();

    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return toUnixSeconds(Number(trimmed));
    }

    const parsed = Date.parse(trimmed);

    if (Number.isFinite(parsed)) {
      return Math.floor(parsed / 1000);
    }
  }

  return null;
}

function calculateAgeSeconds(timestamp) {
  const timestampSeconds = toUnixSeconds(timestamp);

  if (timestampSeconds === null) return null;

  // IMPORTANT: Both values are now in seconds.
  return Math.max(
    0,
    Math.floor(Date.now() / 1000) - timestampSeconds
  );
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

// --------------------------------------------------
// GOLD SPOT PRICE
// --------------------------------------------------

function findPrice(data, depth = 0) {
  if (!data || typeof data !== "object" || depth > 5) {
    return null;
  }

  const keys = [
    "price",
    "spot",
    "rate",
    "last",
    "xau",
    "gold",
    "ask",
    "bid",
  ];

  for (const key of keys) {
    const value = data[key];

    if (value !== undefined && value !== null) {
      const result = number(value);

      if (result !== null && result > 0) {
        return result;
      }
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

function getSpotTimestamp(data) {
  return (
    data?.timestamp ||
    data?.updatedAt ||
    data?.updated_at ||
    data?.data?.timestamp ||
    data?.data?.updatedAt ||
    data?.data_state?.as_of ||
    data?.dataState?.as_of ||
    null
  );
}

async function getSpot() {
  const data = await fetchJSON(SPOT_URL);
  const price = findPrice(data);

  if (!price) {
    throw new Error("No valid Gold spot price was returned.");
  }

  const timestamp = getSpotTimestamp(data);
  const ageSeconds = calculateAgeSeconds(timestamp);

  // Unknown timestamp is not considered fresh.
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
    timestamp,
    updatedAt: new Date().toISOString(),
    ageSeconds,
    stale,
    dataState: {
      status: stale ? "stale_or_unknown" : "fresh",
      source: "upstream",
      age_seconds: ageSeconds,
    },
    tradableQuote: false,
    brokerSymbol: "XAUUSDm",
    brokerFeedConnected: false,
  };
}

// --------------------------------------------------
// GOLD CANDLE DATA
// --------------------------------------------------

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
    .map(p => ({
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

  return [...unique.values()].sort(
    (a, b) => a.time - b.time
  );
}

function isPlaceholderCandle(candle) {
  return (
    candle.volume === 0 &&
    candle.open === candle.high &&
    candle.high === candle.low &&
    candle.low === candle.close
  );
}

function usableCandles(candles) {
  const result = [...candles];

  // Do not calculate indicators using a final flat,
  // zero-volume placeholder candle.
  while (
    result.length &&
    isPlaceholderCandle(result[result.length - 1])
  ) {
    result.pop();
  }

  return result;
}

async function getCandles(interval = "15m", range = "5d") {
  const allowedIntervals = [
    "5m", "15m", "30m", "1h", "4h", "1d",
  ];

  const allowedRanges = [
    "1d", "5d", "1mo", "3mo", "6mo", "1y",
  ];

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
  const candles = normalizeCandles(getChartPoints(data));

  if (candles.length < 30) {
    throw new Error(
      `Insufficient valid candles: ${candles.length}`
    );
  }

  const providerTimestamp = getProviderTimestamp(data);

  const providerAgeSeconds = calculateAgeSeconds(
    providerTimestamp
  );

  const staleThreshold = {
    "5m": 900,
    "15m": 1800,
    "30m": 3600,
    "1h": 7200,
    "4h": 28800,
    "1d": 172800,
  }[interval];

  const lastCandle = candles[candles.length - 1];
  const usable = usableCandles(candles);

  if (usable.length < 30) {
    throw new Error("Not enough usable candles for analysis.");
  }

  const candleAgeSeconds = Math.max(
    0,
    Math.floor(Date.now() / 1000) - lastCandle.time
  );

  const dataStale =
    providerAgeSeconds === null ||
    providerAgeSeconds > staleThreshold ||
    candleAgeSeconds > staleThreshold;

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
    lastCandleTime: lastCandle.time,
    lastCandleClose: lastCandle.close,
    lastUsableCandleClose:
      usable[usable.length - 1].close,
    providerTimestamp,
    providerAgeSeconds,
    candleAgeSeconds,
    dataStale,
    dataState: {
      status: dataStale ? "stale" : "fresh",
      as_of: providerTimestamp,
      source: "upstream",
      age_seconds: providerAgeSeconds,
    },
  };
}

// --------------------------------------------------
// PRICE CONSISTENCY
// --------------------------------------------------

function comparePrices(spotPrice, candlePrice) {
  const difference = Math.abs(spotPrice - candlePrice);

  const differencePercent =
    (difference / spotPrice) * 100;

  // Conservative data-integrity threshold.
  // This is NOT a trading entry or exit threshold.
  const allowedDifference = Math.max(
    3,
    spotPrice * 0.0015
  );

  return {
    status:
      difference <= allowedDifference
        ? "aligned"
        : "mismatch",
    spotPrice: round(spotPrice),
    candlePrice: round(candlePrice),
    difference: round(difference),
    differencePercent: round(differencePercent, 4),
    allowedDifference: round(allowedDifference),
  };
}

// --------------------------------------------------
// TECHNICAL INDICATORS
// --------------------------------------------------

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let result =
    values.slice(0, period).reduce((a, b) => a + b, 0) /
    period;

  for (let i = period; i < values.length; i++) {
    result =
      values[i] * multiplier +
      result * (1 - multiplier);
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

    avgGain =
      (avgGain * (period - 1) +
        Math.max(change, 0)) / period;

    avgLoss =
      (avgLoss * (period - 1) +
        Math.max(-change, 0)) / period;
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

  return (
    recent.reduce((a, b) => a + b, 0) /
    recent.length
  );
}

// --------------------------------------------------
// ANALYSIS ENGINE
// --------------------------------------------------

function calculateAnalysis(candleData, spot, interval, range) {
  const usable = usableCandles(candleData.candles);
  const closes = usable.map(c => c.close);

  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const rsi14 = calculateRSI(closes, 14);
  const atr14 = calculateATR(usable, 14);

  const recent = usable.slice(-20);

  const support = Math.min(
    ...recent.map(c => c.low)
  );

  const resistance = Math.max(
    ...recent.map(c => c.high)
  );

  const latestClose = usable[usable.length - 1].close;

  const alignment = comparePrices(
    spot.price,
    latestClose
  );

  const checks = {
    spotFresh: !spot.stale,
    candlesFresh: !candleData.dataStale,
    priceAligned: alignment.status === "aligned",
    enoughCandles: usable.length >= 50,
  };

  const trend =
    ema20 !== null && ema50 !== null
      ? ema20 > ema50
        ? "BULLISH"
        : ema20 < ema50
          ? "BEARISH"
          : "NEUTRAL"
      : "UNAVAILABLE";

  let action = "WAIT";
  let reason =
    "Market conditions do not meet the selected signal rules.";

  if (!Object.values(checks).every(Boolean)) {
    reason =
      "Critical data-integrity checks failed. Trading signals are blocked.";
  } else if (
    trend === "BULLISH" &&
    latestClose > ema20 &&
    rsi14 >= 50 &&
    rsi14 <= 68
  ) {
    action = "BUY";
    reason =
      "Bullish EMA alignment, price above EMA20 and RSI within the selected range.";
  } else if (
    trend === "BEARISH" &&
    latestClose < ema20 &&
    rsi14 <= 50 &&
    rsi14 >= 32
  ) {
    action = "SELL";
    reason =
      "Bearish EMA alignment, price below EMA20 and RSI within the selected range.";
  }

  let entry = null;
  let stopLoss = null;
  let takeProfit1 = null;
  let takeProfit2 = null;
  let takeProfit3 = null;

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
  }

  if (atr14 === null) {
    action = "WAIT";
    reason = "Insufficient data to calculate ATR.";
  }

  // This score measures rule alignment only.
  // It is not a probability of winning.
  const scoreChecks = [
    checks.spotFresh,
    checks.candlesFresh,
    checks.priceAligned,
    checks.enoughCandles,
    trend !== "NEUTRAL" && trend !== "UNAVAILABLE",
    rsi14 !== null,
  ];

  const confidenceScore = Math.round(
    (scoreChecks.filter(Boolean).length / 6) * 100
  );

  return {
    success: true,
    symbol: "XAUUSDm",
    marketReference:
      "External XAU/USD spot and XAUS candles",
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
      spotAgeSeconds: spot.ageSeconds,
      candlesProviderAgeSeconds:
        candleData.providerAgeSeconds,
      candlesAgeSeconds:
        candleData.candleAgeSeconds,
    },

    signal: {
      action,
      entry: round(entry),
      stopLoss: round(stopLoss),
      takeProfit1: round(takeProfit1),
      takeProfit2: round(takeProfit2),
      takeProfit3: round(takeProfit3),
      riskReward: action === "WAIT"
        ? null
        : "1:2 / 1:3 / 1:4",
      confidenceScore,
      confidenceType:
        "Heuristic indicator and data-alignment score, not probability of profit",
    },

    limitations: [
      "External Gold reference data is not an Exness XAUUSDm broker quote.",
      "Broker spread, slippage and contract specifications are not verified.",
      "This is a rule-based technical screen, not a trained or backtested predictive model.",
      "No automatic trade execution is connected.",
    ],
  };
}

// --------------------------------------------------
// GEMINI AI WITH RETRIES AND MODEL FALLBACK
// --------------------------------------------------

async function callGemini(model, apiKey, prompt) {
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  let lastError = null;

  // Retry temporary service and rate-limit errors.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          contents: [{
            parts: [{ text: prompt }],
          }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 1200,
          },
        }),
      });

      if (response.ok) {
        const result = await response.json();

        const text = result?.candidates?.[0]?.content?.parts
          ?.map(part => part.text || "")
          .join("\n")
          .trim();

        if (!text) {
          throw new Error("Gemini returned an empty response.");
        }

        return {
          success: true,
          model,
          text,
        };
      }

      const detail = await response.text();

      lastError = new Error(
        `Gemini HTTP ${response.status}: ${detail.slice(0, 350)}`
      );

      // Retry only temporary errors.
      if (![429, 500, 502, 503, 504].includes(response.status)) {
        break;
      }
    } catch (error) {
      lastError = error;
    }

    if (attempt < 2) {
      await sleep(1000 * attempt);
    }
  }

  throw lastError || new Error("Gemini request failed.");
}

async function runGemini(env, prompt) {
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY secret is missing.");
  }

  const models = modelList(env);
  const failures = [];

  for (const model of models) {
    try {
      const result = await callGemini(
        model,
        env.GEMINI_API_KEY,
        prompt
      );

      return {
        ...result,
        fallbackUsed: model !== models[0],
      };
    } catch (error) {
      failures.push({
        model,
        error: error.message,
      });
    }
  }

  throw new Error(
    "All Gemini models failed: " +
    failures.map(f => `${f.model}: ${f.error}`).join(" | ")
  );
}

// --------------------------------------------------
// FIREBASE AUTHENTICATION
// --------------------------------------------------

function decodeBase64Url(value) {
  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded =
    base64 + "=".repeat((4 - (base64.length % 4)) % 4);

  const binary = atob(padded);

  return Uint8Array.from(
    binary,
    character => character.charCodeAt(0)
  );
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
  const jwk = keys.find(key => key.kid === header.kid);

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

// --------------------------------------------------
// GEMINI AI ENDPOINT
// --------------------------------------------------

async function handleAI(request, env) {
  if (!env.GEMINI_API_KEY) {
    return errorResponse(
      "Gemini API key is not configured.",
      503
    );
  }

  const authorization =
    request.headers.get("Authorization") || "";

  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : null;

  if (!token) {
    return errorResponse(
      "Firebase authentication token is required.",
      401
    );
  }

  try {
    await verifyFirebaseToken(token);
  } catch (error) {
    return errorResponse(
      `Authentication failed: ${error.message}`,
      401
    );
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return errorResponse(
      "Request body must contain valid JSON.",
      400
    );
  }

  if (!body.analysis || typeof body.analysis !== "object") {
    return errorResponse(
      "A valid analysis object is required.",
      400
    );
  }

  const analysis = body.analysis;

  const prompt = `
You are the AI interpretation component of mentor_forexbot.
The system focuses exclusively on Gold.

STRICT RULES:
- Use only the supplied analysis object.
- Never invent prices, candles, indicators, news or economic events.
- Never claim an Exness broker feed is connected.
- Never change WAIT into BUY or SELL.
- If the supplied action is WAIT, your conclusion must remain WAIT.
- If data integrity checks fail, explain why trading is blocked.
- Never promise profitable trades.
- Never call a heuristic score a win probability.
- No automatic trade execution is available.

Explain:
1. Gold technical trend.
2. EMA20 and EMA50.
3. RSI and ATR.
4. Support and resistance.
5. Price alignment and data freshness.
6. The supplied BUY, SELL or WAIT action.
7. Risk and invalidation conditions.

ANALYSIS DATA:
${JSON.stringify(analysis)}
`;

  try {
    const result = await runGemini(env, prompt);

    return json({
      success: true,
      model: result.model,
      fallbackUsed: result.fallbackUsed,
      analysis: result.text,
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    return errorResponse(error.message, 503);
  }
}

// --------------------------------------------------
// AUTOMATED DIAGNOSTICS
// --------------------------------------------------

async function getDiagnostics(env) {
  const checks = [];

  function addCheck(name, status, details) {
    checks.push({ name, status, details });
  }

  let spot = null;
  let candles = null;

  // Spot check
  try {
    spot = await getSpot();

    addCheck(
      "Gold spot API",
      spot.stale ? "WARNING" : "PASS",
      {
        price: spot.price,
        timestamp: spot.timestamp,
        ageSeconds: spot.ageSeconds,
        stale: spot.stale,
      }
    );
  } catch (error) {
    addCheck("Gold spot API", "FAIL", error.message);
  }

  // Candle check
  try {
    candles = await getCandles("15m", "5d");

    addCheck(
      "Gold candle API",
      candles.dataStale ? "WARNING" : "PASS",
      {
        count: candles.count,
        usableCount: candles.usableCount,
        providerTimestamp: candles.providerTimestamp,
        providerAgeSeconds: candles.providerAgeSeconds,
        candleAgeSeconds: candles.candleAgeSeconds,
        stale: candles.dataStale,
      }
    );
  } catch (error) {
    addCheck("Gold candle API", "FAIL", error.message);
  }

  // Compare market prices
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
      "Cannot compare because a market data source failed."
    );
  }

  // Firebase configuration check
  addCheck(
    "Firebase project configuration",
    PROJECT_ID && FIREBASE_ISSUER ? "PASS" : "FAIL",
    "Firebase project and issuer are configured. Live token verification is performed on the AI endpoint."
  );

  // Gemini availability check, including fallback.
  try {
    const result = await runGemini(
      env,
      "Reply with the single word OK."
    );

    addCheck(
      "Gemini AI",
      "PASS",
      {
        respondingModel: result.model,
        fallbackUsed: result.fallbackUsed,
        availableModels: modelList(env),
      }
    );
  } catch (error) {
    addCheck(
      "Gemini AI",
      "FAIL",
      error.message
    );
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

  const statuses = checks.map(check => check.status);

  const overall = statuses.includes("FAIL")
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
        ? "Diagnostic checks passed. This does not establish a profitable trading strategy."
        : "Trading signals must remain blocked until critical data issues are resolved.",
  };
}

// --------------------------------------------------
// MAIN CLOUDFLARE WORKER
// --------------------------------------------------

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
          candleProvider: "XAUS chart API",
          aiConfigured: Boolean(env.GEMINI_API_KEY),
          aiPrimaryModel: env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
          aiFallbackModel: GEMINI_FALLBACK_MODEL,
          authentication:
            "Firebase ID token verification on AI endpoint",
          execution:
            "Manual trading only. No MT5 execution connection.",
        });
      }

      if (
        path === "/api/diagnostics" &&
        request.method === "GET"
      ) {
        return json(await getDiagnostics(env));
      }

      if (
        path === "/api/spot" &&
        request.method === "GET"
      ) {
        return json(await getSpot());
      }

      if (
        path === "/api/candles" &&
        request.method === "GET"
      ) {
        const interval =
          url.searchParams.get("interval") || "15m";

        const range =
          url.searchParams.get("range") || "5d";

        return json(
          await getCandles(interval, range)
        );
      }

      if (
        path === "/api/analyze" &&
        request.method === "GET"
      ) {
        const interval =
          url.searchParams.get("interval") || "15m";

        const range =
          url.searchParams.get("range") || "5d";

        const [spot, candles] = await Promise.all([
          getSpot(),
          getCandles(interval, range),
        ]);

        return json(
          calculateAnalysis(
            candles,
            spot,
            interval,
            range
          )
        );
      }

      if (
        path === "/api/ai" &&
        request.method === "POST"
      ) {
        return await handleAI(request, env);
      }

      return errorResponse("Endpoint not found.", 404);

    } catch (error) {
      return errorResponse(
        error.message || "Internal server error.",
        500
      );
    }
  },
};
