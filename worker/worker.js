
const PROJECT_ID = "forexbot-d5dd6";
const FIREBASE_ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const FIREBASE_JWKS =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const SPOT_URL =
  "https://xaus.com/api/v1/spot?currency=USD&unit=oz&compact=1";

const INTRADAY_URL = "https://xaus.com/api/v1/intraday";

const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";

const SAMPLE_INTERVAL_SECONDS = 300;
const MAX_INTRADAY_HOURS = 48;
const MAX_SAMPLE_AGE_SECONDS = 600;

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
  return [...new Set([
    env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    GEMINI_FALLBACK_MODEL,
  ])];
}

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
  const seconds = toUnixSeconds(timestamp);

  if (seconds === null) return null;

  return Math.max(
    0,
    Math.floor(Date.now() / 1000) - seconds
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
      throw new Error(
        `Provider returned HTTP ${response.status}`
      );
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function findNumberByKeys(data, keys, depth = 0) {
  if (!data || typeof data !== "object" || depth > 6) {
    return null;
  }

  for (const key of keys) {
    const value = data[key];
    const parsed = number(value);

    if (parsed !== null && parsed > 0) {
      return parsed;
    }
  }

  for (const value of Object.values(data)) {
    if (value && typeof value === "object") {
      const result = findNumberByKeys(
        value,
        keys,
        depth + 1
      );

      if (result !== null) return result;
    }
  }

  return null;
}

// --------------------------------------------------
// GOLD SPOT PRICE
// --------------------------------------------------

function extractSpotPrice(data) {
  // XAUS documents spot_usd_oz as USD per troy ounce.
  // Prefer it over generic nested "price" properties.
  const direct = number(data?.spot_usd_oz);

  if (direct !== null && direct > 0) {
    return direct;
  }

  const nestedDirect = number(data?.data?.spot_usd_oz);

  if (nestedDirect !== null && nestedDirect > 0) {
    return nestedDirect;
  }

  // The requested xau.price is also valid for USD/troy_oz.
  const xauPrice =
    number(data?.xau?.price) ??
    number(data?.data?.xau?.price);

  if (xauPrice !== null && xauPrice > 0) {
    return xauPrice;
  }

  return findNumberByKeys(data, [
    "spot_usd_oz",
  ]);
}

function getSpotTimestamp(data) {
  return (
    data?.price_as_of ||
    data?.data?.price_as_of ||
    data?.data_state?.as_of ||
    data?.dataState?.as_of ||
    data?.timestamp ||
    data?.updated_at ||
    data?.updatedAt ||
    null
  );
}

async function getSpot() {
  const data = await fetchJSON(SPOT_URL);
  const price = extractSpotPrice(data);

  if (price === null) {
    throw new Error(
      "XAUS did not return a valid USD Gold spot price."
    );
  }

  const timestamp = getSpotTimestamp(data);
  const timestampSeconds = toUnixSeconds(timestamp);
  const ageSeconds = calculateAgeSeconds(timestamp);

  const stale =
    ageSeconds === null ||
    ageSeconds > 300;

  return {
    success: true,
    price,
    symbol: "XAU/USD",
    instrument: "External Gold spot reference",
    currency: "USD",
    unit: "troy ounce",
    source: "xaus.com",
    timestamp,
    timestampSeconds,
    updatedAt: new Date().toISOString(),
    ageSeconds,
    stale,
    dataState: {
      status: stale ? "stale_or_unknown" : "fresh",
      age_seconds: ageSeconds,
    },
    tradableQuote: false,
    brokerSymbol: "XAUUSDm",
    brokerFeedConnected: false,
  };
}

// --------------------------------------------------
// XAUS INTRADAY DATA
// --------------------------------------------------

function hoursForRange(range) {
  const mapping = {
    "1d": 24,
    "2d": 48,
    "5d": 48,
    "1mo": 48,
    "3mo": 48,
    "6mo": 48,
    "1y": 48,
  };

  return mapping[range] || null;
}

function getIntradayPoints(data) {
  if (Array.isArray(data?.points)) return data.points;
  if (Array.isArray(data?.data?.points)) {
    return data.data.points;
  }
  if (Array.isArray(data?.result?.points)) {
    return data.result.points;
  }
  return [];
}

function normalizeSamples(points) {
  const unique = new Map();

  for (const point of points) {
    const time = toUnixSeconds(point?.t ?? point?.time);
    const price = number(point?.p ?? point?.price);

    if (
      time === null ||
      price === null ||
      time <= 0 ||
      price <= 0
    ) {
      continue;
    }

    unique.set(time, { time, price });
  }

  return [...unique.values()].sort(
    (a, b) => a.time - b.time
  );
}

function calculateMedian(values) {
  if (!values.length) return null;

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function sampleStatistics(samples) {
  const gaps = [];

  for (let i = 1; i < samples.length; i++) {
    gaps.push(samples[i].time - samples[i - 1].time);
  }

  let longestRepeatedRun = 1;
  let currentRun = 1;

  for (let i = 1; i < samples.length; i++) {
    if (
      Math.abs(
        samples[i].price - samples[i - 1].price
      ) < 0.000001
    ) {
      currentRun++;
      longestRepeatedRun = Math.max(
        longestRepeatedRun,
        currentRun
      );
    } else {
      currentRun = 1;
    }
  }

  let latestRepeatedRun = 1;

  for (let i = samples.length - 1; i > 0; i--) {
    if (
      Math.abs(
        samples[i].price - samples[i - 1].price
      ) < 0.000001
    ) {
      latestRepeatedRun++;
    } else {
      break;
    }
  }

  const medianGap = calculateMedian(gaps);

  const missingIntervals = gaps.filter(
    gap => gap > SAMPLE_INTERVAL_SECONDS * 2
  ).length;

  return {
    medianSampleIntervalSeconds: medianGap,
    missingIntervals,
    longestRepeatedRun,
    latestRepeatedRun,
  };
}

async function getIntraday(range = "5d") {
  const hours = hoursForRange(range);

  if (!hours) {
    throw new Error("Unsupported historical range.");
  }

  const url = new URL(INTRADAY_URL);

  url.searchParams.set("symbol", "xau");
  url.searchParams.set("hours", String(hours));

  const data = await fetchJSON(url.toString());

  const samples = normalizeSamples(
    getIntradayPoints(data)
  );

  if (samples.length < 10) {
    throw new Error(
      `Insufficient XAUS observations: ${samples.length}`
    );
  }

  const latest = samples[samples.length - 1];
  const latestAgeSeconds = calculateAgeSeconds(latest.time);

  const providerTimestamp =
    data?.data_state?.as_of ||
    data?.dataState?.as_of ||
    data?.as_of ||
    null;

  const providerAgeSeconds =
    calculateAgeSeconds(providerTimestamp);

  const coverageSeconds =
    number(data?.coverage_seconds) ??
    (latest.time - samples[0].time);

  const statistics = sampleStatistics(samples);

  const frozenTail =
    statistics.latestRepeatedRun >= 6;

  const stale =
    latestAgeSeconds === null ||
    latestAgeSeconds > MAX_SAMPLE_AGE_SECONDS ||
    frozenTail;

  return {
    success: true,
    symbol: "xau",
    label: "Gold (XAU/USD)",
    currency: "USD",
    unit: "troy ounce",
    requestedHours: hours,
    maximumHours: MAX_INTRADAY_HOURS,
    samples,
    count: samples.length,
    coverageSeconds,
    providerTimestamp,
    providerAgeSeconds,
    latestSampleTime: latest.time,
    latestSamplePrice: latest.price,
    latestSampleAgeSeconds: latestAgeSeconds,
    stale,
    frozenTail,
    statistics,
    source: "XAUS intraday sampler",
    sourceType: "Observed external Gold spot prices",
    brokerFeedConnected: false,
  };
}

// --------------------------------------------------
// SAMPLE-BASED OHLC AGGREGATION
// --------------------------------------------------

function intervalSeconds(interval) {
  const mapping = {
    "5m": 300,
    "15m": 900,
    "30m": 1800,
    "1h": 3600,
    "4h": 14400,
    "1d": 86400,
  };

  return mapping[interval] || null;
}

function aggregateSamples(samples, interval) {
  const seconds = intervalSeconds(interval);

  if (!seconds) {
    throw new Error("Unsupported candle interval.");
  }

  const buckets = new Map();

  for (const sample of samples) {
    const bucketTime =
      Math.floor(sample.time / seconds) * seconds;

    let candle = buckets.get(bucketTime);

    if (!candle) {
      candle = {
        time: bucketTime,
        open: sample.price,
        high: sample.price,
        low: sample.price,
        close: sample.price,
        sampleCount: 0,
      };

      buckets.set(bucketTime, candle);
    }

    candle.high = Math.max(
      candle.high,
      sample.price
    );

    candle.low = Math.min(
      candle.low,
      sample.price
    );

    candle.close = sample.price;
    candle.sampleCount++;
  }

  const now = Math.floor(Date.now() / 1000);

  return [...buckets.values()]
    .sort((a, b) => a.time - b.time)
    .map(candle => ({
      ...candle,
      complete: candle.time + seconds <= now,
    }));
}

function validCandle(candle) {
  return (
    Number.isFinite(candle.time) &&
    Number.isFinite(candle.open) &&
    Number.isFinite(candle.high) &&
    Number.isFinite(candle.low) &&
    Number.isFinite(candle.close) &&
    candle.open > 0 &&
    candle.high >= Math.max(
      candle.open,
      candle.close,
      candle.low
    ) &&
    candle.low <= Math.min(
      candle.open,
      candle.close,
      candle.high
    )
  );
}

function getCompletedCandles(candles) {
  return candles.filter(
    candle => candle.complete && validCandle(candle)
  );
}

async function getCandles(interval = "15m", range = "5d") {
  if (!intervalSeconds(interval)) {
    throw new Error("Unsupported candle interval.");
  }

  const intraday = await getIntraday(range);

  const candles = aggregateSamples(
    intraday.samples,
    interval
  ).filter(validCandle);

  const completed = getCompletedCandles(candles);

  if (!candles.length) {
    throw new Error("No valid aggregated candles were produced.");
  }

  const lastCandle = candles[candles.length - 1];
  const lastCompleted =
    completed[completed.length - 1] || null;

  const seconds = intervalSeconds(interval);

  return {
    success: true,
    symbol: "xau",
    label: "Gold (XAU/USD)",
    instrument: "External XAU/USD reference",
    timeframe: interval,
    range,
    requestedRange: range,
    effectiveCoverageHours: intraday.requestedHours,
    rangeLimited:
      ["5d", "1mo", "3mo", "6mo", "1y"].includes(range),
    candles,
    count: candles.length,
    usableCount: completed.length,
    source: "XAUS intraday sampler",
    sourceType: "Sample-derived OHLC; not exchange-traded candles",
    volumeAvailable: false,
    brokerFeedConnected: false,
    lastCandleTime: lastCandle.time,
    lastCandleClose: lastCandle.close,
    lastCompletedCandleTime: lastCompleted?.time ?? null,
    lastUsableCandleClose: lastCompleted?.close ?? null,
    latestSampleTime: intraday.latestSampleTime,
    latestSamplePrice: intraday.latestSamplePrice,
    latestSampleAgeSeconds:
      intraday.latestSampleAgeSeconds,
    providerTimestamp: intraday.providerTimestamp,
    providerAgeSeconds: intraday.providerAgeSeconds,
    candleAgeSeconds: intraday.latestSampleAgeSeconds,
    dataStale: intraday.stale,
    frozenTail: intraday.frozenTail,
    statistics: intraday.statistics,
    coverageSeconds: intraday.coverageSeconds,
    dataState: {
      status: intraday.stale ? "stale_or_frozen" : "fresh",
      as_of: intraday.providerTimestamp,
      age_seconds: intraday.providerAgeSeconds,
    },
    aggregation: {
      intervalSeconds: seconds,
      method: "Open=first sample, High=max, Low=min, Close=last sample",
      volume: "Not supplied or fabricated",
      incompleteCurrentCandleIncluded: true,
    },
  };
}

// --------------------------------------------------
// SPOT / LATEST SAMPLE CONSISTENCY
// --------------------------------------------------

function comparePrices(spot, intraday) {
  const spotPrice = number(spot?.price);
  const samplePrice = number(intraday?.latestSamplePrice);

  if (spotPrice === null || samplePrice === null) {
    return {
      status: "unavailable",
      reason: "A valid spot price or intraday sample is missing.",
    };
  }

  const spotTime = toUnixSeconds(
    spot.timestampSeconds ?? spot.timestamp
  );

  const sampleTime = toUnixSeconds(
    intraday.latestSampleTime
  );

  if (spotTime === null || sampleTime === null) {
    return {
      status: "unavailable",
      reason: "Price timestamps are missing.",
    };
  }

  const timestampDifference = Math.abs(
    spotTime - sampleTime
  );

  if (timestampDifference > 600) {
    return {
      status: "unavailable",
      reason: "Spot and intraday observations are too far apart in time.",
      timestampDifferenceSeconds: timestampDifference,
    };
  }

  const difference = Math.abs(
    spotPrice - samplePrice
  );

  const differencePercent =
    (difference / spotPrice) * 100;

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
    latestIntradayPrice: round(samplePrice),
    difference: round(difference),
    differencePercent: round(differencePercent, 4),
    allowedDifference: round(allowedDifference),
    timestampDifferenceSeconds: timestampDifference,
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

  return recent.reduce((a, b) => a + b, 0) /
    recent.length;
}

// --------------------------------------------------
// ANALYSIS ENGINE
// --------------------------------------------------

function calculateAnalysis(
  candleData,
  spot,
  interval,
  range
) {
  const usable = candleData.candles.filter(
    candle => candle.complete && validCandle(candle)
  );

  const closes = usable.map(candle => candle.close);

  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const rsi14 = calculateRSI(closes, 14);
  const atr14 = calculateATR(usable, 14);

  const recent = usable.slice(-20);

  const support = recent.length
    ? Math.min(...recent.map(c => c.low))
    : null;

  const resistance = recent.length
    ? Math.max(...recent.map(c => c.high))
    : null;

  const latestClose =
    usable.length ? usable[usable.length - 1].close : null;

  const alignment = comparePrices(
    spot,
    candleData
  );

  const checks = {
    spotFresh: !spot.stale,
    intradayFresh: !candleData.dataStale,
    latestPriceAligned: alignment.status === "aligned",
    noFrozenTail: !candleData.frozenTail,
    enoughCompletedCandles: usable.length >= 50,
    indicatorsAvailable:
      ema20 !== null &&
      ema50 !== null &&
      rsi14 !== null &&
      atr14 !== null,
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
      "Critical market-data or indicator checks failed. Trading signals are blocked.";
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

  const confidenceChecks = [
    checks.spotFresh,
    checks.intradayFresh,
    checks.latestPriceAligned,
    checks.noFrozenTail,
    checks.enoughCompletedCandles,
    checks.indicatorsAvailable,
    trend !== "NEUTRAL" && trend !== "UNAVAILABLE",
  ];

  const confidenceScore = Math.round(
    confidenceChecks.filter(Boolean).length /
    confidenceChecks.length * 100
  );

  return {
    success: true,
    symbol: "XAUUSDm",
    marketReference:
      "External XAU/USD spot and XAUS sample-derived candles",
    brokerFeedConnected: false,
    tradableQuote: false,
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
      lastCompletedCandleClose: round(latestClose),
      externalSpotPrice: round(spot.price),
    },

    dataIntegrity: {
      checks,
      priceAlignment: alignment,
      spotAgeSeconds: spot.ageSeconds,
      latestSampleAgeSeconds:
        candleData.latestSampleAgeSeconds,
      completedCandleCount: usable.length,
      totalCandleCount: candleData.count,
      sampleStatistics: candleData.statistics,
      coverageHours: round(
        candleData.coverageSeconds / 3600,
        2
      ),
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
        "Heuristic indicator and data-integrity score, not probability of profit",
      executionStatus: "Manual trading only",
    },

    limitations: [
      "External Gold reference data is not an Exness XAUUSDm broker quote.",
      "No live Exness broker feed is connected.",
      "Sample-derived candles are not exchange-traded OHLCV candles.",
      "No real trading volume is available from the intraday samples.",
      "Historical intraday coverage is limited to a maximum of 48 hours per request.",
      "Broker spread, slippage and contract specifications are not verified.",
      "This is a rule-based technical screen, not a trained or backtested predictive model.",
      "No automatic trade execution is connected.",
    ],
  };
}

// --------------------------------------------------
// GEMINI AI
// --------------------------------------------------

async function callGemini(model, apiKey, prompt) {
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  let lastError = null;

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
    payload.sub.length > 128 ||
    payload.exp <= now ||
    payload.iat > now + 60 ||
    payload.auth_time > now + 60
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
// AUTHENTICATED AI ENDPOINT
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

  if (
    !body.analysis ||
    typeof body.analysis !== "object" ||
    Array.isArray(body.analysis)
  ) {
    return errorResponse(
      "A valid analysis object is required.",
      400
    );
  }

  const analysis = body.analysis;

  const suppliedAction = String(
    analysis.action ||
    analysis.signal?.action ||
    "WAIT"
  ).toUpperCase();

  if (!["BUY", "SELL", "WAIT"].includes(suppliedAction)) {
    return errorResponse("Invalid analysis action.", 400);
  }

  const integrity = analysis.dataIntegrity?.checks || {};

  const criticalChecksPassed =
    Object.keys(integrity).length > 0 &&
    Object.values(integrity).every(value => value === true);

  const safeAction =
    criticalChecksPassed ? suppliedAction : "WAIT";

  const safeAnalysis = {
    ...analysis,
    action: safeAction,
    signal: {
      ...analysis.signal,
      action: safeAction,
    },
  };

  const prompt = `
You are the AI interpretation component of mentor_forexbot.
The system focuses exclusively on Gold.

STRICT RULES:
- Use only the supplied analysis object.
- Never invent prices, candles, indicators, news or economic events.
- Never claim an Exness broker feed is connected.
- Never change WAIT into BUY or SELL.
- If the supplied action is WAIT, your conclusion must remain WAIT.
- If critical data-integrity checks fail, explain why trading is blocked.
- Never promise profitable trades.
- Never call a heuristic score a win probability.
- Sample-derived candles are not exchange-traded candles.
- No automatic trade execution is available.

Explain:
1. Gold technical trend.
2. EMA20 and EMA50.
3. RSI and ATR.
4. Support and resistance.
5. Price alignment and data freshness.
6. The supplied BUY, SELL or WAIT action.
7. Risk and invalidation conditions.
8. Limitations of external Gold reference data.

ANALYSIS DATA:
${JSON.stringify(safeAnalysis)}
`;

  try {
    const result = await runGemini(env, prompt);

    return json({
      success: true,
      model: result.model,
      fallbackUsed: result.fallbackUsed,
      enforcedAction: safeAction,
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

  try {
    spot = await getSpot();

    addCheck(
      "Gold spot API",
      spot.stale ? "FAIL" : "PASS",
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

  try {
    candles = await getCandles("15m", "2d");

    addCheck(
      "XAUS intraday API",
      candles.dataStale ? "FAIL" : "PASS",
      {
        count: candles.count,
        completedCandles: candles.usableCount,
        latestSampleTime: candles.latestSampleTime,
        latestSamplePrice: candles.latestSamplePrice,
        latestSampleAgeSeconds:
          candles.latestSampleAgeSeconds,
        coverageHours: round(
          candles.coverageSeconds / 3600,
          2
        ),
        medianSampleIntervalSeconds:
          candles.statistics.medianSampleIntervalSeconds,
        missingIntervals:
          candles.statistics.missingIntervals,
        longestRepeatedRun:
          candles.statistics.longestRepeatedRun,
        latestRepeatedRun:
          candles.statistics.latestRepeatedRun,
        frozenTail: candles.frozenTail,
      }
    );

    addCheck(
      "OHLC aggregation",
      candles.count > 0 ? "PASS" : "FAIL",
      {
        source: candles.source,
        candleType: candles.sourceType,
        volumeAvailable: candles.volumeAvailable,
        candleCount: candles.count,
      }
    );
  } catch (error) {
    addCheck("XAUS intraday API", "FAIL", error.message);
    addCheck("OHLC aggregation", "FAIL", "Intraday data unavailable.");
  }

  if (spot && candles) {
    const alignment = comparePrices(spot, candles);

    addCheck(
      "Spot/latest-sample consistency",
      alignment.status === "aligned" ? "PASS" : "FAIL",
      alignment
    );
  } else {
    addCheck(
      "Spot/latest-sample consistency",
      "FAIL",
      "Cannot compare because a market data source failed."
    );
  }

  addCheck(
    "Firebase project configuration",
    PROJECT_ID && FIREBASE_ISSUER ? "PASS" : "FAIL",
    "Firebase project and issuer are configured. Live token verification is performed on the AI endpoint."
  );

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
    addCheck("Gemini AI", "FAIL", error.message);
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

  const criticalNames = [
    "Gold spot API",
    "XAUS intraday API",
    "OHLC aggregation",
    "Spot/latest-sample consistency",
  ];

  const criticalFailure = checks.some(
    check =>
      criticalNames.includes(check.name) &&
      check.status !== "PASS"
  );

  const otherFailure = checks.some(
    check => check.status === "FAIL"
  );

  const overall = otherFailure
    ? "FAIL"
    : checks.some(check => check.status === "WARNING")
      ? "WARNING"
      : "PASS";

  return {
    success: true,
    service: "mentor_forexbot",
    overall,
    criticalDataChecksPassed: !criticalFailure,
    testedAt: new Date().toISOString(),
    checks,
    tradingPermission:
      criticalFailure
        ? "Trading signals are blocked because critical market-data checks failed."
        : "Critical market-data checks passed. This does not establish a profitable trading strategy or confirm an Exness execution price.",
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
          candleProvider: "XAUS intraday sampler",
          candleConstruction:
            "OHLC aggregated from observed 5-minute price samples",
          maximumHistoricalCoverageHours: MAX_INTRADAY_HOURS,
          volumeAvailable: false,
          aiConfigured: Boolean(env.GEMINI_API_KEY),
          aiPrimaryModel:
            env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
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
