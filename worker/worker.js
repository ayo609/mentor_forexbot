
// ============================================================
// MENTOR_FOREXBOT — AUTOMATED TRADING WORKER
// VERSION 1.76 — HISTORICAL ANALYSIS AND STRICT LIVE-TRADE FRESHNESS
// PART 1 OF 3
// Core configuration, authentication, D1 access, MT5 data,
// technical indicators and market-data validation.
//
// IMPORTANT:
// - DEMO execution only.
// - REAL accounts are rejected by the execution pipeline.
// - Uses real Exness MT5 candles only.
// - No external spot-price fallback for trading decisions.
// ============================================================

const PROJECT_ID = "forexbot-d5dd6";
const FIREBASE_ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const FIREBASE_JWKS =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const SPOT_URL =
  "https://xaus.com/api/v1/spot?currency=USD&unit=oz&compact=1";

const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";

const SYMBOL = "XAUUSDm";
const STRATEGY_VERSION = "MFB-AUTO-1.3-REOPEN";

const MAX_TELEMETRY_AGE_SECONDS = 120;
const MAX_QUOTE_AGE_SECONDS = 60;
const MAX_CANDLE_AGE_SECONDS = 365 * 24 * 60 * 60;
const MAX_CANDLE_BATCH_SIZE = 200;
const MAX_ANALYSIS_CANDLES = 3000;
const MAX_CHART_CANDLES = 50000;
const MAX_HISTORY_ITEMS = 50;

const TIMEFRAMES = Object.freeze({
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "4h": 14400,
  "1d": 86400
});

const STRATEGY_TIMEFRAMES = ["5m", "15m", "30m"];

const DEFAULT_SETTINGS = Object.freeze({
  automation_enabled: 0,
  execution_mode: "DISABLED",
  risk_percent: 0.25,
  daily_loss_limit_percent: 1.5,
  max_open_positions: 3,
  minimum_risk_reward: 1.5
});

const MAX_RISK_PERCENT = 0.5;
const MAX_DAILY_LOSS_PERCENT = 2.0;
const MAX_SPREAD_POINTS = 100;
const MAX_OPEN_POSITIONS = 5;
const MAX_AGGREGATE_RISK_PERCENT = 1.0;
const COMMAND_EXPIRY_SECONDS = 45;
const MIN_COMMAND_COOLDOWN_SECONDS = 300;
const MAX_SCHEDULED_USERS = 25;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Device-Token",
  "Access-Control-Max-Age": "86400"
};

// ------------------------------------------------------------
// RESPONSE AND GENERAL UTILITIES
// ------------------------------------------------------------

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function errorResponse(message, status = 400, details = undefined) {
  return json({
    success: false,
    error: message,
    ...(details !== undefined ? { details } : {})
  }, status);
}

function number(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function round(value, digits = 2) {
  const n = number(value);
  if (n === null) return null;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function randomHex(bytes = 32) {
  const array = new Uint8Array(bytes);
  crypto.getRandomValues(array);
  return [...array].map(x => x.toString(16).padStart(2, "0")).join("");
}

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

function isoNow() {
  return new Date().toISOString();
}

function toUnixSeconds(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1000000000000
      ? Math.floor(value / 1000)
      : Math.floor(value);
  }

  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return Math.floor(parsed / 1000);
    }

    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric > 1000000000000
        ? Math.floor(numeric / 1000)
        : Math.floor(numeric);
    }
  }

  return null;
}

function calculateAgeSeconds(value) {
  const timestamp = toUnixSeconds(value);
  if (timestamp === null) return Infinity;
  return Math.max(0, unixNow() - timestamp);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function modelList(env) {
  const configured = String(env.GEMINI_MODEL || "").trim();
  return [...new Set([
    configured || DEFAULT_GEMINI_MODEL,
    DEFAULT_GEMINI_MODEL,
    GEMINI_FALLBACK_MODEL
  ])];
}

async function fetchJSON(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const text = await response.text();
    let data = null;

    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new Error("The remote service returned invalid JSON.");
    }

    if (!response.ok) {
      throw new Error(
        data?.error?.message ||
        data?.error ||
        `Remote request failed (${response.status}).`
      );
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
}

async function readJsonBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;

  const encoder = new TextEncoder();
  const aa = encoder.encode(a);
  const bb = encoder.encode(b);

  if (aa.length !== bb.length) return false;

  let result = 0;
  for (let i = 0; i < aa.length; i++) {
    result |= aa[i] ^ bb[i];
  }
  return result === 0;
}

async function sha256Hex(value) {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map(x => x.toString(16).padStart(2, "0"))
    .join("");
}

// ------------------------------------------------------------
// D1 DATABASE
// ------------------------------------------------------------

function requireDatabase(env) {
  if (!env.BOT_DB) {
    throw new Error("D1 database binding BOT_DB is missing.");
  }
  return env.BOT_DB;
}

async function getDeviceById(db, deviceId, userUid = null) {
  if (!deviceId) return null;

  let query = `
    SELECT *
    FROM bot_devices
    WHERE id = ?
  `;

  const params = [deviceId];

  if (userUid) {
    query += " AND user_uid = ?";
    params.push(userUid);
  }

  return db.prepare(query).bind(...params).first();
}

async function getLatestDevice(db, userUid) {
  return db.prepare(`
    SELECT *
    FROM bot_devices
    WHERE user_uid = ?
    ORDER BY COALESCE(last_seen, created_at) DESC
    LIMIT 1
  `).bind(userUid).first();
}

async function getBotSettings(db, userUid) {
  const existing = await db.prepare(`
    SELECT *
    FROM bot_settings
    WHERE user_uid = ?
  `).bind(userUid).first();

  if (existing) return existing;

  return {
    user_uid: userUid,
    ...DEFAULT_SETTINGS
  };
}

function normalizeTimeframe(value) {
  const timeframe = String(value || "").toLowerCase().trim();
  return Object.hasOwn(TIMEFRAMES, timeframe) ? timeframe : null;
}

function intervalSeconds(timeframe) {
  const normalized = normalizeTimeframe(timeframe);
  return normalized ? TIMEFRAMES[normalized] : null;
}

function normalizeRange(value) {
  const allowed = new Set([
    "1d", "2d", "3d", "5d", "7d", "14d",
    "30d", "60d", "90d", "180d", "365d"
  ]);

  const range = String(value || "2d").toLowerCase().trim();
  return allowed.has(range) ? range : "2d";
}

function secondsForRange(range) {
  const days = Number(String(normalizeRange(range)).replace("d", ""));
  return days * 86400;
}

function chartLimitFor(timeframe, range) {
  const interval = intervalSeconds(timeframe);
  if (!interval) return 500;

  return Math.min(
    MAX_CHART_CANDLES,
    Math.ceil(secondsForRange(range) / interval)
  );
}

// ------------------------------------------------------------
// FIREBASE AUTHENTICATION
// ------------------------------------------------------------

let firebaseKeyCache = null;
let firebaseKeyCacheTime = 0;

async function getFirebasePublicKeys() {
  const now = Date.now();

  if (firebaseKeyCache && now - firebaseKeyCacheTime < 3600000) {
    return firebaseKeyCache;
  }

  const response = await fetch(FIREBASE_JWKS, {
    headers: { "Accept": "application/json" }
  });

  if (!response.ok) {
    throw new Error("Unable to retrieve Firebase public keys.");
  }

  const data = await response.json();

  if (!Array.isArray(data.keys)) {
    throw new Error("Firebase public-key response is invalid.");
  }

  firebaseKeyCache = data.keys;
  firebaseKeyCacheTime = now;

  return firebaseKeyCache;
}

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function decodeJwtPart(value) {
  const bytes = base64UrlToBytes(value);
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function verifyFirebaseToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid Firebase authentication token.");
  }

  const header = decodeJwtPart(parts[0]);
  const payload = decodeJwtPart(parts[1]);

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported Firebase token signature.");
  }

  const keys = await getFirebasePublicKeys();
  const jwk = keys.find(key => key.kid === header.kid);

  if (!jwk) {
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

  const signedData = new TextEncoder().encode(
    `${parts[0]}.${parts[1]}`
  );

  const signature = base64UrlToBytes(parts[2]);

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    signature,
    signedData
  );

  if (!valid) {
    throw new Error("Firebase token signature is invalid.");
  }

  const now = unixNow();

  if (payload.iss !== FIREBASE_ISSUER) {
    throw new Error("Firebase token issuer is invalid.");
  }

  if (payload.aud !== PROJECT_ID) {
    throw new Error("Firebase token audience is invalid.");
  }

  if (!payload.sub || typeof payload.sub !== "string") {
    throw new Error("Firebase user ID is missing.");
  }

  if (number(payload.exp, 0) <= now) {
    throw new Error("Firebase session has expired.");
  }

  if (number(payload.iat, 0) > now + 60) {
    throw new Error("Firebase token issue time is invalid.");
  }

  if (number(payload.auth_time, 0) > now + 60) {
    throw new Error("Firebase authentication time is invalid.");
  }

  return {
    uid: payload.sub,
    email: payload.email || null,
    claims: payload
  };
}

async function getAuthenticatedUser(request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    throw new Error("Firebase authentication is required.");
  }

  return verifyFirebaseToken(match[1].trim());
}

// ------------------------------------------------------------
// MT5 DEVICE AUTHENTICATION
// ------------------------------------------------------------

function getDeviceToken(request) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);

  if (match) return match[1].trim();

  return String(request.headers.get("X-Device-Token") || "").trim();
}

async function getAuthenticatedDevice(request, env) {
  const token = getDeviceToken(request);

  if (!token || !/^[a-f0-9]{64}$/i.test(token)) {
    throw new Error("A valid paired MT5 device token is required.");
  }

  if (!env.EA_SHARED_SECRET) {
    throw new Error("EA_SHARED_SECRET is not configured.");
  }

  const db = requireDatabase(env);
  const tokenHash = await sha256Hex(
    `${env.EA_SHARED_SECRET}:${token}`
  );

  const device = await db.prepare(`
    SELECT *
    FROM bot_devices
    WHERE token_hash = ?
    LIMIT 1
  `).bind(tokenHash).first();

  if (!device) {
    throw new Error("MT5 device authentication failed.");
  }

  return device;
}

// ------------------------------------------------------------
// BROKER CONNECTION STATUS
// Heartbeat + telemetry determine connection.
// Quote freshness is evaluated separately.
// This keeps the device connected during weekends.
// ------------------------------------------------------------

function parseStatusJson(device) {
  try {
    return device?.last_status_json
      ? JSON.parse(device.last_status_json)
      : {};
  } catch {
    return {};
  }
}

function getMarketSessionStatus(device, marketData = {}) {
  const now = new Date();
  const utcDay = now.getUTCDay();
  const connection = getBrokerConnectionStatus(device);
  const timeframeFreshness = {};

  for (const [timeframe, item] of Object.entries(marketData || {})) {
    const latest = number(item?.indicators?.latestCandleTime);
    const interval = intervalSeconds(timeframe);
    const ageSeconds = latest === null ? null : Math.max(0, unixNow() - latest);
    const freshnessStatus = ageSeconds === null || interval === null
      ? "unavailable"
      : ageSeconds <= interval * 2
        ? "fresh"
        : ageSeconds <= interval * 3
          ? "aging"
          : "stale";
    timeframeFreshness[timeframe] = {
      latestCandleTime: latest === null ? null : new Date(latest * 1000).toISOString(),
      ageSeconds,
      freshnessStatus,
      fresh: freshnessStatus === "fresh"
    };
  }

  const brokerSessionOpen = brokerSessionIsOpenNow(parseStatusJson(device));
  const weekendClosed = utcDay === 6;
  const status = brokerSessionOpen === false
    ? "BROKER_SESSION_CLOSED"
    : brokerSessionOpen === true
      ? connection.connected && connection.quoteFresh ? "LIVE_QUOTES" : "NO_FRESH_QUOTES"
      : weekendClosed ? "WEEKEND_CLOSED"
        : connection.connected && connection.quoteFresh ? "LIVE_QUOTES" : "NO_FRESH_QUOTES";

  return {
    status,
    weekendClosed,
    brokerSessionOpen,
    brokerSessionScheduleAvailable: brokerSessionOpen !== null,
    quoteFresh: connection.quoteFresh === true,
    quoteAgeSeconds: connection.quoteAgeSeconds ?? null,
    heartbeatFresh: connection.heartbeatFresh === true,
    checkedAt: now.toISOString(),
    timeframes: timeframeFreshness,
    message: brokerSessionOpen === false
      ? "The MT5-reported Exness symbol trading session is closed. Historical candles are analysis-only."
      : brokerSessionOpen === null
        ? "Exact MT5 trading-session telemetry is unavailable; automated entries remain blocked."
        : connection.connected && connection.quoteFresh
          ? "Fresh broker quotes are being received inside the reported MT5 trading session."
          : connection.reason || "No fresh broker quote is available; new entries must remain blocked."
  };
}

function getBrokerConnectionStatus(device) {
  if (!device) {
    return {
      connected: false,
      heartbeatFresh: false,
      telemetryReceived: false,
      quoteFresh: false,
      reason: "No paired MT5 device."
    };
  }

  const heartbeatAge = calculateAgeSeconds(device.last_seen);
  const status = parseStatusJson(device);

  const heartbeatFresh =
    heartbeatAge <= MAX_TELEMETRY_AGE_SECONDS;

  const telemetryReceived =
    number(device.account_equity) !== null &&
    number(device.account_balance) !== null;

  const quoteAge = calculateAgeSeconds(device.quote_time);
  const quoteFresh = quoteAge <= MAX_QUOTE_AGE_SECONDS;

  return {
    connected: heartbeatFresh && telemetryReceived,
    heartbeatFresh,
    telemetryReceived,
    quoteFresh,
    heartbeatAgeSeconds: Number.isFinite(heartbeatAge)
      ? heartbeatAge
      : null,
    quoteAgeSeconds: Number.isFinite(quoteAge)
      ? quoteAge
      : null,
    broker: device.broker || "Exness",
    symbol: device.symbol || SYMBOL,
    accountTradeMode: device.account_trade_mode || "UNKNOWN",
    accountCurrency: device.account_currency || null,
    balance: number(device.account_balance),
    equity: number(device.account_equity),
    bid: number(device.quote_bid),
    ask: number(device.quote_ask),
    quoteTime: device.quote_time || null,
    symbolTradeAllowed:
      number(device.symbol_trade_allowed, 0) === 1,
    reason: !heartbeatFresh
      ? "MT5 heartbeat is stale."
      : !telemetryReceived
        ? "Broker account telemetry is missing."
        : !quoteFresh
          ? "Device connected; broker quote is stale."
          : "Connected."
  };
}

// ------------------------------------------------------------
// MT5 CANDLE DATA
// Only actual broker candles are used for strategy decisions.
// ------------------------------------------------------------

async function getLatestBrokerCandles(
  db,
  device,
  timeframe,
  limit = 500
) {
  const normalized = normalizeTimeframe(timeframe);
  if (!normalized) return [];

  const safeLimit = clamp(
    Math.floor(number(limit, 500)),
    1,
    MAX_ANALYSIS_CANDLES
  );

  const result = await db.prepare(`
    SELECT
      candle_time,
      open,
      high,
      low,
      close,
      tick_volume,
      spread,
      real_volume,
      received_at
    FROM market_candles
    WHERE user_uid = ?
      AND device_id = ?
      AND symbol = ?
      AND timeframe = ?
    ORDER BY candle_time DESC
    LIMIT ?
  `).bind(
    device.user_uid,
    device.id,
    SYMBOL,
    normalized,
    safeLimit
  ).all();

  return (result.results || [])
    .map(candle => ({
      time: number(candle.candle_time),
      open: number(candle.open),
      high: number(candle.high),
      low: number(candle.low),
      close: number(candle.close),
      volume: number(candle.tick_volume, 0),
      spread: number(candle.spread, 0),
      realVolume: number(candle.real_volume, 0),
      receivedAt: candle.received_at
    }))
    .filter(candle =>
      candle.time !== null &&
      candle.open !== null &&
      candle.high !== null &&
      candle.low !== null &&
      candle.close !== null &&
      candle.high >= candle.low &&
      candle.high >= Math.max(candle.open, candle.close) &&
      candle.low <= Math.min(candle.open, candle.close)
    )
    .reverse();
}

function validateClosedCandles(candles, timeframe, options = {}) {
  const interval = intervalSeconds(timeframe);
  const allowStale = options.allowStale === true;

  if (!interval || !Array.isArray(candles)) {
    return { valid: false, reason: "Invalid timeframe or candle data." };
  }

  if (candles.length < 60) {
    return {
      valid: false,
      reason: `Insufficient ${timeframe} candles. At least 60 are required.`
    };
  }

  const now = unixNow();
  const latest = candles[candles.length - 1];

  if (!latest || !Number.isFinite(latest.time)) {
    return { valid: false, reason: "Latest candle timestamp is invalid." };
  }

  // Historical analysis may use completed candles after market close.
  // Automated trading retains strict closed-candle and freshness checks.
  if (!allowStale && now - latest.time < interval) {
    return {
      valid: false,
      reason: `The latest ${timeframe} candle may still be forming.`
    };
  }

  if (!allowStale && now - latest.time > interval * 3) {
    return {
      valid: false,
      reason: `The latest ${timeframe} candle is stale.`
    };
  }

  for (let i = 0; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const anchorTime = candles[0]?.time;
    if (
      !Number.isFinite(current.time) ||
      !Number.isFinite(anchorTime) ||
      (current.time - anchorTime) % interval !== 0
    ) {
      return { valid: false, reason: "Candle timestamp spacing is invalid." };
    }

    if (i > 0 && current.time <= previous.time) {
      return {
        valid: false,
        reason: "Candle timestamps are not strictly increasing."
      };
    }
  }

  return {
    valid: true,
    count: candles.length,
    latestTime: latest.time,
    stale: now - latest.time > interval * 3
  };
}

// ------------------------------------------------------------
// TECHNICAL INDICATORS
// ------------------------------------------------------------

function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) {
    return null;
  }

  const multiplier = 2 / (period + 1);

  let current = values
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < values.length; i++) {
    current =
      (values[i] - current) * multiplier + current;
  }

  return current;
}

function rsi(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) {
    return null;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);

    averageGain =
      (averageGain * (period - 1) + gain) / period;

    averageLoss =
      (averageLoss * (period - 1) + loss) / period;
  }

  if (averageLoss === 0) return 100;

  const rs = averageGain / averageLoss;
  return 100 - (100 / (1 + rs));
}

function atr(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length <= period) {
    return null;
  }

  const trueRanges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    trueRanges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }

  if (trueRanges.length < period) return null;

  let currentAtr = trueRanges
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < trueRanges.length; i++) {
    currentAtr =
      (currentAtr * (period - 1) + trueRanges[i]) / period;
  }

  return currentAtr;
}

function calculateSupportResistance(candles, lookback = 30) {
  const sample = candles.slice(-lookback);

  if (sample.length < 10) {
    return { support: null, resistance: null };
  }

  return {
    support: Math.min(...sample.map(c => c.low)),
    resistance: Math.max(...sample.map(c => c.high))
  };
}

function calculateCandleStructure(candles) {
  if (candles.length < 3) {
    return {
      direction: "UNKNOWN",
      bullishEngulfing: false,
      bearishEngulfing: false
    };
  }

  const previous = candles[candles.length - 2];
  const current = candles[candles.length - 1];

  const previousBullish = previous.close > previous.open;
  const previousBearish = previous.close < previous.open;
  const currentBullish = current.close > current.open;
  const currentBearish = current.close < current.open;

  const bullishEngulfing =
    previousBearish &&
    currentBullish &&
    current.open <= previous.close &&
    current.close >= previous.open;

  const bearishEngulfing =
    previousBullish &&
    currentBearish &&
    current.open >= previous.close &&
    current.close <= previous.open;

  return {
    direction: currentBullish
      ? "BULLISH"
      : currentBearish
        ? "BEARISH"
        : "NEUTRAL",
    bullishEngulfing,
    bearishEngulfing
  };
}

function calculateTimeframeIndicators(candles, timeframe, options = {}) {
  const validation = validateClosedCandles(candles, timeframe, options);

  if (!validation.valid) {
    return {
      valid: false,
      timeframe,
      reason: validation.reason
    };
  }

  const closes = candles.map(c => c.close);
  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const rsi14 = rsi(closes, 14);
  const atr14 = atr(candles, 14);
  const sr = calculateSupportResistance(candles);
  const structure = calculateCandleStructure(candles);

  const latest = candles[candles.length - 1];

  if ([ema20, ema50, rsi14, atr14].some(v =>
    v === null || !Number.isFinite(v)
  )) {
    return {
      valid: false,
      timeframe,
      reason: "Unable to calculate all required indicators."
    };
  }

  let trend = "SIDEWAYS";

  if (ema20 > ema50 && latest.close > ema20) {
    trend = "BULLISH";
  } else if (ema20 < ema50 && latest.close < ema20) {
    trend = "BEARISH";
  }

  return {
    valid: true,
    timeframe,
    candleCount: candles.length,
    latestCandleTime: latest.time,
    price: latest.close,
    ema20,
    ema50,
    rsi14,
    atr14,
    support: sr.support,
    resistance: sr.resistance,
    trend,
    structure,
    latestSpread: latest.spread
  };
}

// ============================================================
// END OF PART 1
// CONTINUE DIRECTLY WITH PART 2.
// Do not add another export or fetch handler between parts.
// ============================================================

// ============================================================
// MENTOR_FOREXBOT — AUTOMATED TRADING WORKER
// PART 2 OF 3
// Strategy, Gemini confirmation, risk management,
// daily risk tracking and trade-command queue.
// Append directly after Part 1.
// ============================================================

// ------------------------------------------------------------
// MULTI-TIMEFRAME STRATEGY
// ------------------------------------------------------------

async function getBrokerMarketData(db, device, timeframe, limit = 500, options = {}) {
  const candles = await getLatestBrokerCandles(
    db,
    device,
    timeframe,
    limit
  );

  const indicators = calculateTimeframeIndicators(
    candles,
    timeframe,
    options
  );

  return { candles, indicators };
}

function buildTechnicalCandidate(data) {
  const m5 = data["5m"]?.indicators;
  const m15 = data["15m"]?.indicators;
  const m30 = data["30m"]?.indicators;

  if (![m5, m15, m30].every(item => item?.valid)) {
    return {
      signal: "WAIT",
      reason: "One or more required timeframes are invalid."
    };
  }

  const bullishAlignment =
    m5.trend === "BULLISH" &&
    m15.trend === "BULLISH" &&
    m30.trend === "BULLISH";

  const bearishAlignment =
    m5.trend === "BEARISH" &&
    m15.trend === "BEARISH" &&
    m30.trend === "BEARISH";

  if (!bullishAlignment && !bearishAlignment) {
    return {
      signal: "WAIT",
      reason: "M5, M15 and M30 trends are not aligned."
    };
  }

  const direction = bullishAlignment ? "BUY" : "SELL";

  if (direction === "BUY") {
    if (m15.rsi14 < 50 || m15.rsi14 > 68) {
      return {
        signal: "WAIT",
        reason: "M15 RSI is outside the permitted BUY range."
      };
    }

    if (m5.rsi14 < 45 || m5.rsi14 > 72) {
      return {
        signal: "WAIT",
        reason: "M5 RSI does not confirm bullish momentum."
      };
    }

    if (
      m5.structure.direction !== "BULLISH" &&
      !m5.structure.bullishEngulfing
    ) {
      return {
        signal: "WAIT",
        reason: "M5 candle structure does not confirm BUY."
      };
    }
  }

  if (direction === "SELL") {
    if (m15.rsi14 < 32 || m15.rsi14 > 50) {
      return {
        signal: "WAIT",
        reason: "M15 RSI is outside the permitted SELL range."
      };
    }

    if (m5.rsi14 < 28 || m5.rsi14 > 55) {
      return {
        signal: "WAIT",
        reason: "M5 RSI does not confirm bearish momentum."
      };
    }

    if (
      m5.structure.direction !== "BEARISH" &&
      !m5.structure.bearishEngulfing
    ) {
      return {
        signal: "WAIT",
        reason: "M5 candle structure does not confirm SELL."
      };
    }
  }

  const price = m5.price;
  const atrValue = m15.atr14;

  if (!Number.isFinite(price) || !Number.isFinite(atrValue) || atrValue <= 0) {
    return {
      signal: "WAIT",
      reason: "Invalid market price or ATR."
    };
  }

  const stopDistance = atrValue * 1.5;

  const entryReference = price;
  const stopLoss = direction === "BUY"
    ? entryReference - stopDistance
    : entryReference + stopDistance;

  const minimumRR = 2.0;
  const takeProfit = direction === "BUY"
    ? entryReference + stopDistance * minimumRR
    : entryReference - stopDistance * minimumRR;

  const support = m15.support;
  const resistance = m15.resistance;

  // Avoid buying directly into nearby resistance or selling
  // directly into nearby support.
  const proximity = atrValue * 0.25;

  if (
    direction === "BUY" &&
    resistance !== null &&
    resistance > entryReference &&
    resistance - entryReference < proximity
  ) {
    return {
      signal: "WAIT",
      reason: "Price is too close to M15 resistance."
    };
  }

  if (
    direction === "SELL" &&
    support !== null &&
    support < entryReference &&
    entryReference - support < proximity
  ) {
    return {
      signal: "WAIT",
      reason: "Price is too close to M15 support."
    };
  }

  return {
    signal: direction,
    reason: "M5, M15 and M30 trend and momentum conditions aligned.",
    entryReference,
    stopLoss,
    takeProfit,
    stopDistance,
    riskReward: minimumRR,
    atr: atrValue,
    strategyVersion: STRATEGY_VERSION,
    timeframeSummary: {
      "5m": {
        trend: m5.trend,
        rsi: round(m5.rsi14, 2),
        structure: m5.structure.direction
      },
      "15m": {
        trend: m15.trend,
        rsi: round(m15.rsi14, 2)
      },
      "30m": {
        trend: m30.trend,
        rsi: round(m30.rsi14, 2)
      }
    }
  };
}

// ------------------------------------------------------------
// GEMINI CONFIRMATION
// Gemini can only CONFIRM or REJECT a technical candidate.
// It cannot change entry, SL, TP or lot size.
// ------------------------------------------------------------

function extractGeminiText(response) {
  const parts = response?.candidates?.[0]?.content?.parts || [];
  return parts.map(part => part.text || "").join("\n").trim();
}

function parseGeminiDecision(raw) {
  if (!raw) {
    throw new Error("Gemini returned an empty response.");
  }

  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  let parsed;

  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");

    if (start < 0 || end <= start) {
      throw new Error("Gemini response was not valid JSON.");
    }

    parsed = JSON.parse(cleaned.slice(start, end + 1));
  }

  const decision = String(parsed.decision || "").toUpperCase();

  if (!["CONFIRM", "REJECT"].includes(decision)) {
    throw new Error("Gemini returned an invalid decision.");
  }

  const reason = String(parsed.reason || "").slice(0, 500);

  return { decision, reason };
}

async function callGemini(env, prompt) {
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }

  let lastError = null;

  for (const model of modelList(env)) {
    try {
      const url =
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

      const response = await fetchJSON(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [{ text: prompt }]
          }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
            maxOutputTokens: 300
          }
        })
      }, 20000);

      const text = extractGeminiText(response);

      if (!text) {
        throw new Error("Gemini returned no text.");
      }

      return {
        model,
        raw: text,
        decision: parseGeminiDecision(text)
      };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("All Gemini models failed.");
}

async function confirmWithGemini(env, candidate, marketData) {
  if (!["BUY", "SELL"].includes(candidate.signal)) {
    return {
      approved: false,
      reason: "No valid technical candidate."
    };
  }

  const summary = {
    symbol: SYMBOL,
    candidate: candidate.signal,
    strategyVersion: candidate.strategyVersion,
    entryReference: round(candidate.entryReference, 3),
    stopLoss: round(candidate.stopLoss, 3),
    takeProfit: round(candidate.takeProfit, 3),
    riskReward: candidate.riskReward,
    timeframes: candidate.timeframeSummary,
    latestPrices: {
      "5m": round(marketData["5m"].indicators.price, 3),
      "15m": round(marketData["15m"].indicators.price, 3),
      "30m": round(marketData["30m"].indicators.price, 3)
    }
  };

  const prompt = `
You are the confirmation layer of an automated XAUUSDm trading system.

Your task is ONLY to confirm or reject the supplied technical candidate.

You must:
- Check whether the supplied multi-timeframe evidence is directionally coherent.
- Reject contradictory, weak or unclear evidence.
- Never create a new trade.
- Never change the direction.
- Never calculate or change entry, stop-loss, take-profit or lot size.
- Never override risk controls.
- Never claim certainty or guaranteed profit.

Return JSON only:
{
  "decision": "CONFIRM" or "REJECT",
  "reason": "brief explanation"
}

Technical candidate:
${JSON.stringify(summary)}
`;

  const result = await callGemini(env, prompt);

  return {
    approved: result.decision.decision === "CONFIRM",
    decision: result.decision.decision,
    reason: result.decision.reason,
    model: result.model
  };
}

// ------------------------------------------------------------
// BROKER TELEMETRY VALIDATION
// ------------------------------------------------------------

function validateDemoAccount(device) {
  if (!device) return false;

  const mode = String(device.account_trade_mode || "")
    .trim()
    .toUpperCase();
  const status = parseStatusJson(device);
  const company = String(
    status.brokerCompany || device.broker || ""
  ).trim();
  const server = String(status.brokerServer || "").trim();

  // Do not rely on the paired device label alone. Require a fresh MT5
  // heartbeat identifying an Exness server and DEMO account mode.
  return mode === "DEMO" &&
    /exness/i.test(company) &&
    /exness/i.test(server);
}

function getBrokerMetrics(device) {
  const status = parseStatusJson(device);

  return {
    digits: number(status.digits),
    point: number(status.point),
    tickSize: number(status.tickSize ?? status.tradeTickSize),
    tickValue: number(status.tickValue ?? status.tradeTickValue),
    volumeMin: number(status.volumeMin ?? status.volume_min),
    volumeMax: number(status.volumeMax ?? status.volume_max),
    volumeStep: number(status.volumeStep ?? status.volume_step),
    stopsLevel: number(status.stopsLevel ?? status.tradeStopsLevel, 0),
    freezeLevel: number(status.freezeLevel ?? status.tradeFreezeLevel, 0),
    spreadPoints: number(status.spreadPoints),
    symbolTradeAllowed:
      number(device.symbol_trade_allowed, 0) === 1,
    accountTradeAllowed:
      status.accountTradeAllowed === true ||
      number(status.accountTradeAllowed, 0) === 1,
    terminalConnected:
      status.terminalConnected === true ||
      number(status.terminalConnected, 0) === 1,
    terminalTradeAllowed:
      status.terminalTradeAllowed === true ||
      number(status.terminalTradeAllowed, 0) === 1,
    eaExecutionEnabled:
      status.eaExecutionEnabled === true ||
      number(status.eaExecutionEnabled, 0) === 1
  };
}

// ------------------------------------------------------------
// POSITION SIZE CALCULATION
// Uses tick size and tick value from MT5 telemetry.
// EA must independently verify using OrderCalcProfit.
// ------------------------------------------------------------

function normalizeVolume(volume, metrics) {
  const min = metrics.volumeMin;
  const max = metrics.volumeMax;
  const step = metrics.volumeStep;

  if (
    min === null || max === null || step === null ||
    min <= 0 || max < min || step <= 0
  ) {
    return null;
  }

  const floored = Math.floor((volume + 1e-10) / step) * step;

  // Never round upward to the broker minimum if that would
  // exceed the permitted cash-risk budget.
  if (floored < min) return null;

  const bounded = Math.min(max, floored);
  const precision = Math.max(0, Math.min(8,
    (String(step).split(".")[1] || "").length
  ));

  return Number(bounded.toFixed(precision));
}

function calculatePositionSize({
  equity,
  riskPercent,
  entry,
  stopLoss,
  metrics
}) {
  const tickSize = metrics.tickSize;
  const tickValue = metrics.tickValue;

  if (
    !Number.isFinite(equity) || equity <= 0 ||
    !Number.isFinite(tickSize) || tickSize <= 0 ||
    !Number.isFinite(tickValue) || tickValue <= 0
  ) {
    return {
      valid: false,
      reason: "Missing or invalid broker tick-value information."
    };
  }

  const stopDistance = Math.abs(entry - stopLoss);

  if (stopDistance <= 0) {
    return {
      valid: false,
      reason: "Stop-loss distance is invalid."
    };
  }

  const cashRisk = equity * (riskPercent / 100);
  const lossPerLot = (stopDistance / tickSize) * tickValue;

  if (!Number.isFinite(lossPerLot) || lossPerLot <= 0) {
    return {
      valid: false,
      reason: "Unable to calculate estimated loss per lot."
    };
  }

  const rawVolume = cashRisk / lossPerLot;
  const volume = normalizeVolume(rawVolume, metrics);

  if (volume === null) {
    return {
      valid: false,
      reason: "Calculated volume is below broker minimum or invalid."
    };
  }

  const estimatedRisk = volume * lossPerLot;

  if (estimatedRisk > cashRisk * 1.001) {
    return {
      valid: false,
      reason: "Rounded volume exceeds the risk budget."
    };
  }

  return {
    valid: true,
    volume,
    cashRisk: round(cashRisk, 2),
    estimatedRisk: round(estimatedRisk, 2),
    lossPerLot: round(lossPerLot, 2),
    stopDistance
  };
}

// ------------------------------------------------------------
// DAILY RISK RECORD
// ------------------------------------------------------------

function utcTradingDay() {
  return new Date().toISOString().slice(0, 10);
}

async function getOrCreateDailyRisk(db, device) {
  const day = utcTradingDay();

  let record = await db.prepare(`
    SELECT *
    FROM bot_daily_risk
    WHERE user_uid = ?
      AND device_id = ?
      AND trading_day = ?
  `).bind(device.user_uid, device.id, day).first();

  if (record) return record;

  const equity = number(device.account_equity, 0);

  await db.prepare(`
    INSERT OR IGNORE INTO bot_daily_risk (
      user_uid,
      device_id,
      trading_day,
      starting_equity,
      current_equity,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).bind(
    device.user_uid,
    device.id,
    day,
    equity,
    equity
  ).run();

  record = await db.prepare(`
    SELECT *
    FROM bot_daily_risk
    WHERE user_uid = ?
      AND device_id = ?
      AND trading_day = ?
  `).bind(device.user_uid, device.id, day).first();

  return record;
}

async function updateDailyRisk(db, device) {
  const record = await getOrCreateDailyRisk(db, device);

  await db.prepare(`
    UPDATE bot_daily_risk
    SET current_equity = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE user_uid = ?
      AND device_id = ?
      AND trading_day = ?
  `).bind(
    number(device.account_equity, 0),
    device.user_uid,
    device.id,
    utcTradingDay()
  ).run();

  return record;
}

function calculateDailyDrawdown(record, currentEquity) {
  const starting = number(record?.starting_equity, 0);

  if (starting <= 0) {
    return {
      valid: false,
      reason: "Daily starting equity is unavailable."
    };
  }

  const drawdown = Math.max(
    0,
    ((starting - currentEquity) / starting) * 100
  );

  return {
    valid: true,
    startingEquity: starting,
    currentEquity,
    drawdownPercent: round(drawdown, 3)
  };
}

// ------------------------------------------------------------
// OPEN POSITION / PENDING COMMAND CHECKS
// ------------------------------------------------------------

async function getOpenTradeReportRows(db, device) {
  const result = await db.prepare(`
    SELECT
      id,
      command_id,
      broker_ticket,
      volume,
      entry_price,
      stop_loss,
      status,
      report_json
    FROM trade_reports
    WHERE user_uid = ?
      AND device_id = ?
      AND symbol = ?
      AND UPPER(status) IN ('OPEN', 'PLACED', 'EXECUTED', 'PARTIAL_CLOSED')
    ORDER BY created_at DESC
  `).bind(
    device.user_uid,
    device.id,
    SYMBOL
  ).all();

  return result.results || [];
}

function uniqueOpenTradeReports(rows) {
  const unique = new Map();

  for (const row of rows) {
    let saved = {};
    try {
      saved = JSON.parse(row.report_json || "{}");
    } catch {
      saved = {};
    }

    // A full command ID joins the initial order acknowledgement to later
    // MT5 position snapshots. Older records fall back to the stable MT5
    // position identifier, then the broker ticket.
    const key = row.command_id
      ? `command:${row.command_id}`
      : saved.positionId
        ? `position:${saved.positionId}`
        : row.broker_ticket
          ? `ticket:${row.broker_ticket}`
          : `row:${row.id}`;

    if (!unique.has(key)) unique.set(key, row);
  }

  return [...unique.values()];
}

async function countOpenTradeReports(db, device) {
  const rows = await getOpenTradeReportRows(db, device);
  return uniqueOpenTradeReports(rows).length;
}

async function calculateAggregateOpenRisk(db, device, metrics) {
  if (
    !Number.isFinite(metrics.tickSize) || metrics.tickSize <= 0 ||
    !Number.isFinite(metrics.tickValue) || metrics.tickValue <= 0
  ) {
    return {
      valid: false,
      reason: "Broker tick-size or tick-value data is unavailable for aggregate risk validation."
    };
  }

  const rows = uniqueOpenTradeReports(
    await getOpenTradeReportRows(db, device)
  );

  let totalRisk = 0;
  const positions = [];

  for (const row of rows) {
    const volume = number(row.volume);
    const entry = number(row.entry_price);
    const stop = number(row.stop_loss);

    // An open trade without a valid stop is unbounded from the server's
    // perspective. Fail closed instead of approving another position.
    if (
      volume === null || volume <= 0 ||
      entry === null || entry <= 0 ||
      stop === null || stop <= 0 ||
      Math.abs(entry - stop) <= 0
    ) {
      return {
        valid: false,
        reason: "An existing open position has incomplete SL-risk data; new entries are blocked."
      };
    }

    const risk = (Math.abs(entry - stop) / metrics.tickSize) *
      metrics.tickValue * volume;

    if (!Number.isFinite(risk) || risk < 0) {
      return {
        valid: false,
        reason: "Unable to calculate aggregate risk for an existing position."
      };
    }

    totalRisk += risk;
    positions.push({ reportId: row.id, risk });
  }

  return {
    valid: true,
    totalRisk: round(totalRisk, 2),
    positionCount: rows.length,
    positions
  };
}
async function hasActiveCommand(db, device) {
  const result = await db.prepare(`
    SELECT id
    FROM trade_commands
    WHERE user_uid = ?
      AND device_id = ?
      AND status IN ('PENDING', 'RECEIVED')
      AND expires_at > ?
    LIMIT 1
  `).bind(
    device.user_uid,
    device.id,
    isoNow()
  ).first();

  return Boolean(result);
}

// ------------------------------------------------------------
// DETERMINISTIC RISK ENGINE
// ------------------------------------------------------------

async function evaluateTradeRisk({
  db,
  device,
  settings,
  candidate
}) {
  if (!validateDemoAccount(device)) {
    return {
      approved: false,
      reason: "Execution is restricted to DEMO accounts."
    };
  }

  const connection = getBrokerConnectionStatus(device);

  if (!connection.connected) {
    return {
      approved: false,
      reason: "MT5 device is not connected."
    };
  }

  if (!connection.quoteFresh) {
    return {
      approved: false,
      reason: "Broker quote is stale."
    };
  }

  const metrics = getBrokerMetrics(device);

  if (
    !metrics.symbolTradeAllowed ||
    !metrics.accountTradeAllowed ||
    !metrics.terminalConnected ||
    !metrics.terminalTradeAllowed ||
    !metrics.eaExecutionEnabled
  ) {
    return {
      approved: false,
      reason: "Terminal, account, symbol or EA-local execution permission is disabled."
    };
  }

  if (
    metrics.spreadPoints === null ||
    metrics.spreadPoints > MAX_SPREAD_POINTS
  ) {
    return {
      approved: false,
      reason: "Spread is missing or exceeds the configured limit."
    };
  }

  const equity = number(device.account_equity);
  const balance = number(device.account_balance);
  const bid = number(device.quote_bid);
  const ask = number(device.quote_ask);

  if (
    equity === null || balance === null ||
    equity <= 0 || balance <= 0 ||
    bid === null || ask === null ||
    bid <= 0 || ask <= bid
  ) {
    return {
      approved: false,
      reason: "Broker account or quote telemetry is invalid."
    };
  }

  const riskPercent = clamp(
    number(settings.risk_percent, DEFAULT_SETTINGS.risk_percent),
    0.01,
    MAX_RISK_PERCENT
  );

  const dailyLossLimit = clamp(
    number(
      settings.daily_loss_limit_percent,
      DEFAULT_SETTINGS.daily_loss_limit_percent
    ),
    0.1,
    MAX_DAILY_LOSS_PERCENT
  );

  const maxPositions = clamp(
    Math.floor(number(settings.max_open_positions, DEFAULT_SETTINGS.max_open_positions)),
    1,
    MAX_OPEN_POSITIONS
  );

  const minimumRR = Math.max(
    1.5,
    number(settings.minimum_risk_reward, 1.5)
  );

  const dailyRecord = await getOrCreateDailyRisk(db, device);
  await updateDailyRisk(db, device);

  const daily = calculateDailyDrawdown(dailyRecord, equity);

  if (!daily.valid) {
    return {
      approved: false,
      reason: daily.reason
    };
  }

  if (daily.drawdownPercent >= dailyLossLimit) {
    return {
      approved: false,
      reason: "Daily loss limit has been reached."
    };
  }

  const openPositions = await countOpenTradeReports(db, device);

  if (openPositions >= maxPositions) {
    return {
      approved: false,
      reason: "Maximum open-position limit reached."
    };
  }

  if (await hasActiveCommand(db, device)) {
    return {
      approved: false,
      reason: "An active trade command already exists."
    };
  }

  const cooldownSince = new Date(
    Date.now() - MIN_COMMAND_COOLDOWN_SECONDS * 1000
  ).toISOString();
  const recentCommand = await db.prepare(`
    SELECT id
    FROM trade_commands
    WHERE user_uid = ?
      AND device_id = ?
      AND command_type = 'OPEN_MARKET'
      AND created_at > ?
    LIMIT 1
  `).bind(
    device.user_uid,
    device.id,
    cooldownSince
  ).first();

  if (recentCommand) {
    return {
      approved: false,
      reason: "A trade was already queued or executed during the current five-minute signal window."
    };
  }

  if (!["BUY", "SELL"].includes(candidate.signal)) {
    return {
      approved: false,
      reason: "Candidate direction is invalid."
    };
  }

  // BUY enters at ask; SELL enters at bid.
  const entry = candidate.signal === "BUY" ? ask : bid;
  const stopLoss = number(candidate.stopLoss);
  const takeProfit = number(candidate.takeProfit);

  if (
    stopLoss === null || takeProfit === null ||
    stopLoss <= 0 || takeProfit <= 0
  ) {
    return {
      approved: false,
      reason: "Stop-loss or take-profit is invalid."
    };
  }

  const stopDistance = Math.abs(entry - stopLoss);
  const targetDistance = Math.abs(takeProfit - entry);

  if (stopDistance <= 0 || targetDistance <= 0) {
    return {
      approved: false,
      reason: "Invalid entry, stop-loss or take-profit distance."
    };
  }

  const actualRR = targetDistance / stopDistance;

  if (actualRR < minimumRR) {
    return {
      approved: false,
      reason: "Trade does not meet minimum risk-to-reward."
    };
  }

  if (
    candidate.signal === "BUY" &&
    !(stopLoss < entry && takeProfit > entry)
  ) {
    return {
      approved: false,
      reason: "BUY price levels are inconsistent."
    };
  }

  if (
    candidate.signal === "SELL" &&
    !(stopLoss > entry && takeProfit < entry)
  ) {
    return {
      approved: false,
      reason: "SELL price levels are inconsistent."
    };
  }

  const point = metrics.point;
  const digits = metrics.digits;

  if (
    point === null || point <= 0 ||
    digits === null || digits < 0 || digits > 10
  ) {
    return {
      approved: false,
      reason: "Broker symbol precision information is missing."
    };
  }

  const minimumStopPoints = Math.max(
    metrics.stopsLevel || 0,
    metrics.freezeLevel || 0
  );

  if (stopDistance / point < minimumStopPoints) {
    return {
      approved: false,
      reason: "Stop-loss is inside the broker minimum distance."
    };
  }

  const sizing = calculatePositionSize({
    equity,
    riskPercent,
    entry,
    stopLoss,
    metrics
  });

  if (!sizing.valid) {
    return {
      approved: false,
      reason: sizing.reason
    };
  }

  const aggregate = await calculateAggregateOpenRisk(db, device, metrics);

  if (!aggregate.valid) {
    return {
      approved: false,
      reason: aggregate.reason
    };
  }

  const aggregateRiskCap = equity *
    (MAX_AGGREGATE_RISK_PERCENT / 100);

  if (aggregate.totalRisk + sizing.estimatedRisk > aggregateRiskCap) {
    return {
      approved: false,
      reason: "The new position would exceed the 1.00% aggregate open-risk ceiling.",
      aggregateOpenRisk: aggregate.totalRisk,
      proposedRisk: sizing.estimatedRisk,
      aggregateRiskCap: round(aggregateRiskCap, 2)
    };
  }

  return {
    approved: true,
    symbol: SYMBOL,
    direction: candidate.signal,
    volume: sizing.volume,
    entryReference: round(entry, digits),
    stopLoss: round(stopLoss, digits),
    takeProfit: round(takeProfit, digits),
    riskPercent,
    riskAmount: sizing.cashRisk,
    estimatedRisk: sizing.estimatedRisk,
    riskReward: round(actualRR, 2),
    equity,
    balance,
    spreadPoints: metrics.spreadPoints,
    dailyDrawdownPercent: daily.drawdownPercent,
    aggregateOpenRisk: aggregate.totalRisk,
    aggregateRiskCap: round(aggregateRiskCap, 2),
    strategyVersion: STRATEGY_VERSION
  };
}

// ------------------------------------------------------------
// TRADE COMMAND CREATION
// Only called after technical, AI and risk approval.
// ------------------------------------------------------------

async function createTradeCommand(db, device, risk, candidate, ai) {
  const commandId = randomHex(16);
  const now = new Date();
  const expires = new Date(
    now.getTime() + COMMAND_EXPIRY_SECONDS * 1000
  );

  const payload = {
    commandId,
    symbol: SYMBOL,
    action: "OPEN_MARKET",
    direction: risk.direction,
    volume: risk.volume,
    entryReference: risk.entryReference,
    stopLoss: risk.stopLoss,
    takeProfit: risk.takeProfit,
    riskAmount: risk.riskAmount,
    riskPercent: risk.riskPercent,
    riskReward: risk.riskReward,
    strategyVersion: STRATEGY_VERSION,
    technicalReason: candidate.reason,
    aiReason: ai.reason,
    aiModel: ai.model,
    createdAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    accountMode: "DEMO"
  };

  const insert = await db.prepare(`
    INSERT INTO trade_commands (
      id,
      user_uid,
      device_id,
      command_type,
      payload,
      status,
      created_at,
      expires_at
    )
    SELECT ?, ?, ?, 'OPEN_MARKET', ?, 'PENDING', ?, ?
    WHERE NOT EXISTS (
      SELECT 1
      FROM trade_commands
      WHERE user_uid = ?
        AND device_id = ?
        AND status IN ('PENDING', 'RECEIVED')
        AND expires_at > ?
    )
    AND NOT EXISTS (
      SELECT 1
      FROM trade_commands
      WHERE user_uid = ?
        AND device_id = ?
        AND command_type = 'OPEN_MARKET'
        AND created_at > ?
    )
  `).bind(
    commandId,
    device.user_uid,
    device.id,
    JSON.stringify(payload),
    now.toISOString(),
    expires.toISOString(),
    device.user_uid,
    device.id,
    now.toISOString(),
    device.user_uid,
    device.id,
    new Date(now.getTime() - MIN_COMMAND_COOLDOWN_SECONDS * 1000).toISOString()
  ).run();

  if (number(insert.meta?.changes, 0) !== 1) {
    return {
      created: false,
      reason: "An active command exists or the five-minute signal cooldown is active."
    };
  }

  return {
    created: true,
    commandId,
    expiresAt: expires.toISOString(),
    payload
  };
}

// ------------------------------------------------------------
// AUTOMATION DECISION PIPELINE
// Called by the scheduled/analysis endpoint in Part 3.
// ------------------------------------------------------------

async function runAutomatedTradingCycle(env, userUid, device) {
  const db = requireDatabase(env);
  const settings = await getBotSettings(db, userUid);

  if (number(settings.automation_enabled, 0) !== 1) {
    return {
      success: true,
      signal: "WAIT",
      execution: "DISABLED",
      reason: "Automation is disabled in bot settings."
    };
  }

  // This is a hard server-side account-mode gate.
  if (!validateDemoAccount(device)) {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED",
      reason: "Only Exness DEMO accounts are permitted."
    };
  }

  if (String(settings.execution_mode || "").toUpperCase() !== "DEMO") {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED",
      reason: "Execution mode must explicitly be DEMO."
    };
  }

  const connection = getBrokerConnectionStatus(device);
  const brokerSessionOpen = brokerSessionIsOpenNow(parseStatusJson(device));
  if (brokerSessionOpen !== true) {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED",
      reason: brokerSessionOpen === false
        ? "The MT5-reported Exness symbol trading session is closed."
        : "Exact MT5 trading-session telemetry is required before automated execution."
    };
  }
  if (new Date().getUTCDay() === 6) {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED",
      reason: "Gold market is closed on Saturday. No trade commands may be created."
    };
  }

  if (!connection.connected || !connection.quoteFresh) {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED",
      reason: connection.reason
    };
  }

  // Deterministic preflight gates run before candle analysis and Gemini.
  if (await hasActiveCommand(db, device)) {
    return { success: true, signal: "WAIT", execution: "BLOCKED",
      reason: "An active trade command already exists." };
  }

  const cooldownSince = new Date(Date.now() - MIN_COMMAND_COOLDOWN_SECONDS * 1000).toISOString();
  const recentCommand = await db.prepare(`
    SELECT id FROM trade_commands
    WHERE user_uid = ? AND device_id = ?
      AND command_type = 'OPEN_MARKET' AND created_at > ?
    LIMIT 1
  `).bind(device.user_uid, device.id, cooldownSince).first();

  if (recentCommand) {
    return { success: true, signal: "WAIT", execution: "BLOCKED",
      reason: "The five-minute trade-command cooldown is active." };
  }

  const preflightMetrics = getBrokerMetrics(device);
  if (!preflightMetrics.symbolTradeAllowed ||
      !preflightMetrics.accountTradeAllowed ||
      !preflightMetrics.terminalConnected ||
      !preflightMetrics.terminalTradeAllowed ||
      !preflightMetrics.eaExecutionEnabled) {
    return { success: true, signal: "WAIT", execution: "BLOCKED",
      reason: "Terminal, account or symbol trading permission is disabled." };
  }

  if (preflightMetrics.spreadPoints === null ||
      preflightMetrics.spreadPoints > MAX_SPREAD_POINTS) {
    return { success: true, signal: "WAIT", execution: "BLOCKED",
      reason: "Spread is missing or exceeds the configured limit." };
  }

  const preflightEquity = number(device.account_equity);
  if (preflightEquity === null || preflightEquity <= 0) {
    return { success: true, signal: "WAIT", execution: "BLOCKED",
      reason: "Broker equity telemetry is invalid." };
  }

  const preflightMaxPositions = clamp(
    Math.floor(number(settings.max_open_positions, DEFAULT_SETTINGS.max_open_positions)),
    1, MAX_OPEN_POSITIONS
  );
  if (await countOpenTradeReports(db, device) >= preflightMaxPositions) {
    return { success: true, signal: "WAIT", execution: "BLOCKED",
      reason: "Maximum open-position limit reached." };
  }

  const preflightDailyRecord = await getOrCreateDailyRisk(db, device);
  const preflightDaily = calculateDailyDrawdown(preflightDailyRecord, preflightEquity);
  const preflightDailyLimit = clamp(
    number(settings.daily_loss_limit_percent, DEFAULT_SETTINGS.daily_loss_limit_percent),
    0.1, MAX_DAILY_LOSS_PERCENT
  );
  if (!preflightDaily.valid || preflightDaily.drawdownPercent >= preflightDailyLimit) {
    return { success: true, signal: "WAIT", execution: "BLOCKED",
      reason: preflightDaily.valid ? "Daily loss limit has been reached." : preflightDaily.reason };
  }

  const marketData = {};

  for (const timeframe of STRATEGY_TIMEFRAMES) {
    marketData[timeframe] = await getBrokerMarketData(
      db,
      device,
      timeframe,
      MAX_ANALYSIS_CANDLES
    );
  }

  // Hard execution gate: every required timeframe must be valid, fresh,
  // and at least 80% continuous before strategy evaluation can proceed.
  const initialQuality = evaluateExecutionDataQuality(marketData, device);
  if (!initialQuality.approved) {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED_DATA_QUALITY",
      reason: "Execution blocked: all required timeframes must be valid, fresh and at least 80% continuous. " +
        initialQuality.failures.join(" "),
      dataIntegrity: initialQuality.dataIntegrity,
      dataQualityScore: initialQuality.dataQualityScore,
      requiredContinuityPercent: 80,
      strategyVersion: STRATEGY_VERSION
    };
  }

  const candidate = buildTechnicalCandidate(marketData);

  // Weekend reopening execution gate: the first eligible trade after a
  // weekend/extended-closure data gap must wait for a completed M1 opening
  // range and two consecutive M1 closes in the same direction as the
  // M5/M15/M30 technical candidate. This never overrides existing risk gates.
  const reopenM1Candles = await getLatestBrokerCandles(db, device, "1m", 300);
  const weekendGap = getWeekendGap(reopenM1Candles);
  const weekendGapRecent = Boolean(
    weekendGap && reopenM1Candles.length - weekendGap.index <= 90
  );
  if (weekendGapRecent && ["BUY", "SELL"].includes(candidate.signal)) {
    const openingCandles = reopenM1Candles.slice(weekendGap.index);
    if (openingCandles.length < 15) {
      return {
        success: true, signal: "WAIT", execution: "WAIT_REOPEN_RANGE",
        reason: "Weekend reopening detected. Waiting for 15 completed M1 candles to establish the opening range.",
        strategyVersion: STRATEGY_VERSION
      };
    }
    const openingHigh = Math.max(...openingCandles.slice(0, 15).map(c => c.high));
    const openingLow = Math.min(...openingCandles.slice(0, 15).map(c => c.low));
    const latestM1 = reopenM1Candles.at(-1);
    const priorM1 = reopenM1Candles.at(-2);
    const m1Indicators = calculateTimeframeIndicators(reopenM1Candles, "1m");
    const alignedBreakout = candidate.signal === "BUY"
      ? latestM1.close > openingHigh && priorM1.close > openingHigh
      : latestM1.close < openingLow && priorM1.close < openingLow;
    const m1Aligned = m1Indicators.valid &&
      m1Indicators.trend === (candidate.signal === "BUY" ? "BULLISH" : "BEARISH");
    const m15Atr = number(marketData["15m"]?.indicators?.atr14);
    const m5Data = marketData["5m"]?.indicators;
    const notExtended = m15Atr !== null && m15Atr > 0 && m5Data?.valid &&
      Math.abs(m5Data.price - m5Data.ema20) <= m15Atr * 1.5;
    if (!alignedBreakout || !m1Aligned || !notExtended) {
      return {
        success: true, signal: "WAIT", execution: "WAIT_REOPEN_CONFIRMATION",
        reason: "Weekend reopening detected. A trade is withheld until two consecutive M1 closes break the 15-minute opening range in the aligned direction, M1 confirms the trend, and price is not extended.",
        openingRange: { high: round(openingHigh, 3), low: round(openingLow, 3) },
        breakoutConfirmed: alignedBreakout,
        m1Confirmed: m1Aligned,
        notExtended,
        strategyVersion: STRATEGY_VERSION
      };
    }
  }

  if (!["BUY", "SELL"].includes(candidate.signal)) {
    return {
      success: true,
      signal: "WAIT",
      execution: "NO_TRADE",
      reason: candidate.reason,
      strategyVersion: STRATEGY_VERSION
    };
  }

  let ai;

  try {
    ai = await confirmWithGemini(env, candidate, marketData);
  } catch (error) {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED",
      reason: `AI confirmation failed: ${error.message}`
    };
  }

  if (!ai.approved) {
    return {
      success: true,
      signal: "WAIT",
      execution: "REJECTED_BY_AI",
      reason: ai.reason
    };
  }

  const risk = await evaluateTradeRisk({
    db,
    device,
    settings,
    candidate
  });

  if (!risk.approved) {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED_BY_RISK",
      reason: risk.reason
    };
  }

  // Recheck immediately before queuing: AI/risk processing may have taken
  // long enough for one or more timeframe samples to become stale.
  const finalQuality = evaluateExecutionDataQuality(marketData, device);
  if (!finalQuality.approved) {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED_DATA_QUALITY",
      reason: "Final execution data-quality check failed. " +
        finalQuality.failures.join(" "),
      dataIntegrity: finalQuality.dataIntegrity,
      dataQualityScore: finalQuality.dataQualityScore,
      requiredContinuityPercent: 80,
      strategyVersion: STRATEGY_VERSION
    };
  }

  const command = await createTradeCommand(
    db,
    device,
    risk,
    candidate,
    ai
  );

  if (!command.created) {
    return {
      success: true,
      signal: "WAIT",
      execution: "BLOCKED",
      reason: command.reason
    };
  }

  return {
    success: true,
    signal: candidate.signal,
    execution: "COMMAND_QUEUED",
    commandId: command.commandId,
    expiresAt: command.expiresAt,
    risk,
    ai: {
      decision: ai.decision,
      reason: ai.reason,
      model: ai.model
    },
    strategyVersion: STRATEGY_VERSION
  };
}

// ============================================================
// END OF PART 2
// CONTINUE DIRECTLY WITH PART 3.
// ============================================================

// ============================================================
// MENTOR_FOREXBOT — AUTOMATED TRADING WORKER
// PART 3 OF 3
// MT5 pairing, heartbeat, candle ingestion, command polling,
// acknowledgements, reports, settings, analysis and routing.
// Append directly after Part 2.
// ============================================================

// ------------------------------------------------------------
// USER AUTHENTICATION HELPERS
// ------------------------------------------------------------

async function requireUser(request) {
  try {
    return await getAuthenticatedUser(request);
  } catch (error) {
    throw new Error(`AUTH:${error.message}`);
  }
}

async function requireDevice(request, env) {
  try {
    return await getAuthenticatedDevice(request, env);
  } catch (error) {
    throw new Error(`DEVICE:${error.message}`);
  }
}

// ------------------------------------------------------------
// PAIRING CODE GENERATION
// ------------------------------------------------------------

async function createPairCode(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);

  const random = new Uint32Array(1);
  crypto.getRandomValues(random);
  const code = String(100000 + (random[0] % 900000));

  const codeHash = await sha256Hex(code);
  const id = randomHex(16);

  const expires = new Date(Date.now() + 10 * 60 * 1000);

  await db.prepare(`
    INSERT INTO device_pair_codes (
      id,
      user_uid,
      code_hash,
      expires_at,
      created_at
    ) VALUES (?, ?, ?, ?, ?)
  `).bind(
    id,
    user.uid,
    codeHash,
    expires.toISOString(),
    isoNow()
  ).run();

  return json({
    success: true,
    pairingCode: code,
    expiresAt: expires.toISOString(),
    expiresInSeconds: 600
  });
}

// ------------------------------------------------------------
// MT5 DEVICE PAIRING
// ------------------------------------------------------------

async function mt5Pair(request, env) {
  const body = await readJsonBody(request);

  if (!body) {
    return errorResponse("Invalid pairing request.");
  }

  const code = String(
    body.pairingCode || body.code || ""
  ).trim();

  if (!/^\d{6}$/.test(code)) {
    return errorResponse("A valid six-digit pairing code is required.");
  }

  if (!env.EA_SHARED_SECRET) {
    return errorResponse("EA_SHARED_SECRET is not configured.", 500);
  }

  const db = requireDatabase(env);
  const codeHash = await sha256Hex(code);

  const pairRecord = await db.prepare(`
    SELECT *
    FROM device_pair_codes
    WHERE code_hash = ?
      AND used_at IS NULL
      AND expires_at > ?
    LIMIT 1
  `).bind(codeHash, isoNow()).first();

  if (!pairRecord) {
    return errorResponse("Pairing code is invalid, expired or already used.", 401);
  }

  const deviceId = randomHex(16);
  const deviceToken = randomHex(32);
  const tokenHash = await sha256Hex(
    `${env.EA_SHARED_SECRET}:${deviceToken}`
  );

  const deviceName = String(
    body.deviceName || "MentorForexBot Desktop"
  ).slice(0, 100);

  // Consume the pairing code only if it has not already been used.
  const consumed = await db.prepare(`
    UPDATE device_pair_codes
    SET used_at = ?
    WHERE id = ?
      AND used_at IS NULL
      AND expires_at > ?
  `).bind(
    isoNow(),
    pairRecord.id,
    isoNow()
  ).run();

  if (number(consumed.meta?.changes, 0) !== 1) {
    return errorResponse("Pairing code has already been consumed.", 409);
  }

  await db.prepare(`
    INSERT INTO bot_devices (
      id,
      user_uid,
      device_name,
      broker,
      symbol,
      status,
      token_hash,
      token_last4,
      paired_at,
      account_trade_mode,
      created_at
    ) VALUES (
      ?, ?, ?, 'Exness', ?, 'paired',
      ?, ?, ?, 'UNKNOWN', ?
    )
  `).bind(
    deviceId,
    pairRecord.user_uid,
    deviceName,
    SYMBOL,
    tokenHash,
    deviceToken.slice(-4),
    isoNow(),
    isoNow()
  ).run();

  return json({
    success: true,
    paired: true,
    deviceId,
    deviceToken,
    deviceName,
    symbol: SYMBOL,
    message: "Device paired. Store the device token securely."
  });
}

// ------------------------------------------------------------
// MT5 HEARTBEAT AND TELEMETRY
// ------------------------------------------------------------


async function mt5LiveQuoteRoute(request, env) {
  const device = await requireDevice(request, env);
  if (!env.LIVE_QUOTES) return errorResponse("Live quote relay binding LIVE_QUOTES is not configured.", 503);
  const body = await readJsonBody(request);
  if (!body) return errorResponse("Invalid live quote payload.");
  const bid = number(body.bid), ask = number(body.ask);
  const quoteTimeMs = number(body.quoteTimeMs), spreadPoints = number(body.spreadPoints);
  if (String(body.symbol || "").trim().toUpperCase() !== SYMBOL.toUpperCase() || bid === null ||
      ask === null || bid <= 0 || ask <= bid || quoteTimeMs === null || quoteTimeMs <= 0) {
    return errorResponse("Invalid XAUUSDm live quote.");
  }
  const now = Date.now();
  if (quoteTimeMs > now + 30000 || now - quoteTimeMs > 15000) {
    return errorResponse("Live quote timestamp is outside the accepted freshness window.", 409);
  }
  const quote = { symbol: SYMBOL, bid, ask, spreadPoints, quoteTimeMs,
    quoteTime: new Date(quoteTimeMs).toISOString(), deviceId: device.id, source: "Exness MT5" };
  const id = env.LIVE_QUOTES.idFromName(device.user_uid);
  const stub = env.LIVE_QUOTES.get(id);
  const response = await stub.fetch("https://live-quote.internal/publish", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(quote)
  });
  const result = await response.json().catch(() => ({}));
  return json(result, response.status);
}

async function marketLiveQuoteRoute(request, env) {
  const user = await requireUser(request);
  if (!env.LIVE_QUOTES) return errorResponse("Live quote relay binding LIVE_QUOTES is not configured.", 503);
  const id = env.LIVE_QUOTES.idFromName(user.uid);
  const stub = env.LIVE_QUOTES.get(id);
  const response = await stub.fetch("https://live-quote.internal/latest");
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return json(result, response.status);
  const quoteTimeMs = number(result.quoteTimeMs, 0);
  return json({ ...result, ageMs: Math.max(0, Date.now() - quoteTimeMs), stale: Date.now() - quoteTimeMs > 5000 });
}

async function mt5Heartbeat(request, env) {
  const device = await requireDevice(request, env);
  const body = await readJsonBody(request);

  if (!body) {
    return errorResponse("Invalid heartbeat payload.");
  }

  const db = requireDatabase(env);

  const tradeMode = String(
    body.accountTradeMode || body.tradeMode || "UNKNOWN"
  ).toUpperCase();

  const allowedModes = ["DEMO", "REAL", "CONTEST", "UNKNOWN"];

  if (!allowedModes.includes(tradeMode)) {
    return errorResponse("Invalid account trade mode.");
  }

  const balance = number(body.balance ?? body.accountBalance);
  const equity = number(body.equity ?? body.accountEquity);
  const bid = number(body.bid);
  const ask = number(body.ask);

  if (
    balance === null || equity === null ||
    balance < 0 || equity < 0
  ) {
    return errorResponse("Invalid account balance or equity.");
  }

  const quoteTime = body.quoteTime || body.quote_time || null;

  const statusPayload = {
    digits: number(body.digits),
    point: number(body.point),
    tickSize: number(body.tickSize ?? body.tradeTickSize),
    tickValue: number(body.tickValue ?? body.tradeTickValue),
    volumeMin: number(body.volumeMin ?? body.volume_min),
    volumeMax: number(body.volumeMax ?? body.volume_max),
    volumeStep: number(body.volumeStep ?? body.volume_step),
    stopsLevel: number(body.stopsLevel ?? body.tradeStopsLevel, 0),
    freezeLevel: number(body.freezeLevel ?? body.tradeFreezeLevel, 0),
    spreadPoints: number(body.spreadPoints),
    accountTradeAllowed: body.accountTradeAllowed === true,
    symbolTradeAllowed: body.symbolTradeAllowed === true,
    terminalConnected: body.terminalConnected === true,
    terminalTradeAllowed: body.terminalTradeAllowed === true,
    eaExecutionEnabled: body.eaExecutionEnabled === true,
    brokerCompany: String(body.company || body.broker || "Exness").slice(0, 100),
    brokerServer: String(body.server || "").slice(0, 100),
    accountLogin: String(body.accountLogin || "").slice(0, 40),
    quoteTime,
    brokerUtcOffsetSeconds: Number.isFinite(Number(body.brokerUtcOffsetSeconds)) &&
      Math.abs(Number(body.brokerUtcOffsetSeconds)) <= 50400
        ? Math.trunc(Number(body.brokerUtcOffsetSeconds)) : null,
    tradingSessions: Array.isArray(body.tradingSessions)
      ? body.tradingSessions.slice(0, 70).map(session => ({
          day: Math.trunc(number(session?.day, -1)),
          fromSeconds: Math.trunc(number(session?.fromSeconds, -1)),
          toSeconds: Math.trunc(number(session?.toSeconds, -1))
        })).filter(session =>
          session.day >= 0 && session.day <= 6 &&
          session.fromSeconds >= 0 && session.fromSeconds < 86400 &&
          session.toSeconds >= 0 && session.toSeconds < 86400 &&
          session.fromSeconds !== session.toSeconds
        )
      : [],
  };

  await db.prepare(`
    UPDATE bot_devices
    SET
      status = 'paired',
      last_seen = ?,
      account_trade_mode = ?,
      account_currency = ?,
      account_balance = ?,
      account_equity = ?,
      quote_bid = ?,
      quote_ask = ?,
      quote_time = ?,
      symbol_trade_allowed = ?,
      last_status_json = ?
    WHERE id = ?
      AND user_uid = ?
  `).bind(
    isoNow(),
    tradeMode,
    String(body.currency || "USD").slice(0, 10),
    balance,
    equity,
    bid,
    ask,
    quoteTime,
    statusPayload.symbolTradeAllowed ? 1 : 0,
    JSON.stringify(statusPayload),
    device.id,
    device.user_uid
  ).run();

  const updatedDevice = await getDeviceById(
    db,
    device.id,
    device.user_uid
  );

  const connection = getBrokerConnectionStatus(updatedDevice);

  return json({
    success: true,
    heartbeat: true,
    connected: connection.connected,
    quoteFresh: connection.quoteFresh,
    accountTradeMode: tradeMode,
    automationAllowed:
      tradeMode === "DEMO" &&
      statusPayload.accountTradeAllowed &&
      statusPayload.symbolTradeAllowed,
    executionMode: tradeMode === "DEMO" ? "DEMO" : "BLOCKED",
    message: tradeMode === "DEMO"
      ? "DEMO telemetry received."
      : "Telemetry received. Automated execution is blocked."
  });
}

// ------------------------------------------------------------
// MT5 CANDLE UPLOAD
// ------------------------------------------------------------

async function mt5UploadCandles(request, env) {
  const device = await requireDevice(request, env);
  const body = await readJsonBody(request);

  if (!body) {
    return errorResponse("Invalid candle upload payload.");
  }

  const timeframe = normalizeTimeframe(body.timeframe);
  const candles = body.candles;

  if (!timeframe) {
    return errorResponse("Unsupported timeframe.");
  }

  if (!Array.isArray(candles) || candles.length < 1) {
    return errorResponse("Candle array is required.");
  }

  if (candles.length > MAX_CANDLE_BATCH_SIZE) {
    return errorResponse(
      `Maximum batch size is ${MAX_CANDLE_BATCH_SIZE}.`
    );
  }

  const db = requireDatabase(env);
  const interval = intervalSeconds(timeframe);
  const now = unixNow();

  let accepted = 0;
  let rejected = 0;

  const insert = db.prepare(`
    INSERT INTO market_candles (
      device_id,
      user_uid,
      symbol,
      timeframe,
      candle_time,
      open,
      high,
      low,
      close,
      tick_volume,
      spread,
      real_volume,
      received_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, symbol, timeframe, candle_time)
    DO NOTHING
  `);

  const statements = [];
  const firstTimestamp = toUnixSeconds(
    candles[0]?.time ?? candles[0]?.timestamp ?? candles[0]?.candle_time
  );
  let previousAcceptedTimestamp = null;

  for (const candle of candles) {
    const timestamp = toUnixSeconds(
      candle.time ?? candle.timestamp ?? candle.candle_time
    );

    const open = number(candle.open);
    const high = number(candle.high);
    const low = number(candle.low);
    const close = number(candle.close);

    const tickVolume = number(
      candle.tickVolume ?? candle.tick_volume ?? candle.volume,
      0
    );

    const spread = number(candle.spread, 0);
    const realVolume = number(
      candle.realVolume ?? candle.real_volume,
      0
    );

    const valid =
      timestamp !== null &&
      firstTimestamp !== null &&
      timestamp >= firstTimestamp &&
      (timestamp - firstTimestamp) % interval === 0 &&
      (previousAcceptedTimestamp === null || timestamp > previousAcceptedTimestamp) &&
      timestamp < now - interval &&
      now - timestamp <= MAX_CANDLE_AGE_SECONDS &&
      open !== null && high !== null &&
      low !== null && close !== null &&
      high >= low &&
      high >= Math.max(open, close) &&
      low <= Math.min(open, close) &&
      tickVolume >= 0 &&
      spread >= 0 &&
      realVolume >= 0;

    if (!valid) {
      rejected++;
      continue;
    }

    previousAcceptedTimestamp = timestamp;

    statements.push(insert.bind(
      device.id,
      device.user_uid,
      SYMBOL,
      timeframe,
      timestamp,
      open,
      high,
      low,
      close,
      tickVolume,
      spread,
      realVolume,
      isoNow()
    ));

    accepted++;
  }

  if (statements.length) {
    await db.batch(statements);
  }

  return json({
    success: true,
    timeframe,
    accepted,
    rejected,
    totalReceived: candles.length
  });
}

// ------------------------------------------------------------
// MT5 COMMAND POLLING
// Atomic PENDING -> RECEIVED claim.
// Expired commands are marked EXPIRED.
// ------------------------------------------------------------

async function mt5GetCommands(request, env) {
  const device = await requireDevice(request, env);
  const db = requireDatabase(env);

  await db.prepare(`
    UPDATE trade_commands
    SET status = 'EXPIRED'
    WHERE device_id = ?
      AND status IN ('PENDING', 'RECEIVED')
      AND expires_at <= ?
  `).bind(device.id, isoNow()).run();

  const claimed = await db.prepare(`
    UPDATE trade_commands
    SET status = 'RECEIVED',
        acknowledged_at = ?
    WHERE id = (
      SELECT id
      FROM trade_commands
      WHERE device_id = ?
        AND user_uid = ?
        AND status = 'PENDING'
        AND expires_at > ?
      ORDER BY created_at ASC
      LIMIT 1
    )
    AND status = 'PENDING'
    AND expires_at > ?
    RETURNING id, command_type, payload, created_at, expires_at
  `).bind(
    isoNow(),
    device.id,
    device.user_uid,
    isoNow(),
    isoNow()
  ).first();

  if (!claimed) {
    return json({
      success: true,
      command: null,
      executionMode: "DEMO",
      message: "No pending command."
    });
  }

  let payload;
  try {
    payload = JSON.parse(claimed.payload);
  } catch {
    await db.prepare(`
      UPDATE trade_commands
      SET status = 'FAILED', completed_at = ?, result = ?
      WHERE id = ? AND device_id = ? AND status = 'RECEIVED'
    `).bind(
      isoNow(),
      JSON.stringify({ error: "Stored command payload is invalid." }),
      claimed.id,
      device.id
    ).run();

    return errorResponse("Stored trade command is invalid.", 500);
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    await db.prepare(`
      UPDATE trade_commands
      SET status = 'FAILED', completed_at = ?, result = ?
      WHERE id = ? AND device_id = ? AND status = 'RECEIVED'
    `).bind(
      isoNow(),
      JSON.stringify({ error: "Stored command payload must be a JSON object." }),
      claimed.id,
      device.id
    ).run();
    return errorResponse("Stored trade command is invalid.", 500);
  }

  const freshDevice = await getDeviceById(db, device.id, device.user_uid);
  const settings = await getBotSettings(db, device.user_uid);
  const connection = getBrokerConnectionStatus(freshDevice);
  const metrics = freshDevice ? getBrokerMetrics(freshDevice) : {};

  let blockReason = "";
  const payloadDirection = String(payload.direction || "").toUpperCase();
  const payloadEntry = number(payload.entryReference);
  const payloadStop = number(payload.stopLoss);
  const payloadTarget = number(payload.takeProfit);
  const payloadVolume = number(payload.volume);
  const payloadExpiry = toUnixSeconds(payload.expiresAt);
  const dbExpiry = toUnixSeconds(claimed.expires_at);
  const payloadRR = payloadEntry !== null && payloadStop !== null &&
    payloadTarget !== null && Math.abs(payloadEntry - payloadStop) > 0
      ? Math.abs(payloadTarget - payloadEntry) / Math.abs(payloadEntry - payloadStop)
      : null;

  if (claimed.command_type !== "OPEN_MARKET") {
    blockReason = "Unsupported trade command type.";
  } else if (
    payload.commandId !== claimed.id ||
    payload.action !== "OPEN_MARKET" ||
    payload.symbol !== SYMBOL ||
    payload.accountMode !== "DEMO" ||
    !["BUY", "SELL"].includes(payloadDirection) ||
    payloadVolume === null || payloadVolume <= 0 ||
    payloadEntry === null || payloadEntry <= 0 ||
    payloadStop === null || payloadStop <= 0 ||
    payloadTarget === null || payloadTarget <= 0 ||
    payloadExpiry === null || dbExpiry === null ||
    payloadExpiry <= unixNow() || dbExpiry <= unixNow() ||
    Math.abs(payloadExpiry - dbExpiry) > 2 ||
    payloadRR === null ||
    payloadRR < number(settings.minimum_risk_reward, DEFAULT_SETTINGS.minimum_risk_reward)
  ) {
    blockReason = "Trade command payload failed strict validation.";
  } else if (
    (payloadDirection === "BUY" && !(payloadStop < payloadEntry && payloadTarget > payloadEntry)) ||
    (payloadDirection === "SELL" && !(payloadStop > payloadEntry && payloadTarget < payloadEntry))
  ) {
    blockReason = "Trade command price levels are inconsistent with its direction.";
  } else if (!freshDevice) {
    blockReason = "Paired device no longer exists.";
  } else if (!validateDemoAccount(freshDevice)) {
    blockReason = "Account is not an Exness DEMO account.";
  } else if (
    number(settings.automation_enabled, 0) !== 1 ||
    String(settings.execution_mode || "").toUpperCase() !== "DEMO"
  ) {
    blockReason = "Automation was disabled or execution mode is not DEMO.";
  } else if (!connection.connected || !connection.quoteFresh) {
    blockReason = connection.reason || "MT5 connection or quote is stale.";
  } else if (
    !metrics.accountTradeAllowed ||
    !metrics.symbolTradeAllowed ||
    !metrics.terminalConnected
  ) {
    blockReason = "Terminal, account or symbol trading permission is disabled.";
  } else if (
    metrics.spreadPoints === null ||
    metrics.spreadPoints > MAX_SPREAD_POINTS
  ) {
    blockReason = "Spread is missing or exceeds the server limit.";
  }

  if (blockReason) {
    await db.prepare(`
      UPDATE trade_commands
      SET status = 'FAILED',
          completed_at = ?,
          result = ?
      WHERE id = ?
        AND device_id = ?
        AND status = 'RECEIVED'
    `).bind(
      isoNow(),
      JSON.stringify({ error: blockReason }),
      claimed.id,
      device.id
    ).run();

    return json({
      success: true,
      command: null,
      executionMode: "BLOCKED",
      reason: blockReason
    });
  }

  return json({
    success: true,
    command: {
      id: claimed.id,
      type: claimed.command_type,
      payload,
      createdAt: claimed.created_at,
      expiresAt: claimed.expires_at
    },
    executionMode: "DEMO"
  });
}
// ------------------------------------------------------------
// MT5 COMMAND ACKNOWLEDGEMENT
// ------------------------------------------------------------

async function mt5AcknowledgeCommand(request, env) {
  const device = await requireDevice(request, env);
  const body = await readJsonBody(request);

  if (!body) {
    return errorResponse("Invalid acknowledgement payload.");
  }

  const commandId = String(body.commandId || body.id || "");
  const status = String(body.status || "").toUpperCase();

  if (!/^[a-f0-9]{32}$/i.test(commandId)) {
    return errorResponse("Invalid command ID.");
  }

  if (!["COMPLETED", "FAILED"].includes(status)) {
    return errorResponse("Invalid command status.");
  }

  const db = requireDatabase(env);

  const result = await db.prepare(`
    UPDATE trade_commands
    SET
      status = ?,
      completed_at = ?,
      result = ?
    WHERE id = ?
      AND user_uid = ?
      AND device_id = ?
      AND status = 'RECEIVED'
  `).bind(
    status,
    isoNow(),
    JSON.stringify(body.result || {}),
    commandId,
    device.user_uid,
    device.id
  ).run();

  if (number(result.meta?.changes, 0) !== 1) {
    return errorResponse(
      "Command not found, not claimed by this device, or already completed.",
      409
    );
  }

  return json({
    success: true,
    acknowledged: true,
    commandId,
    status
  });
}

// ------------------------------------------------------------
// MT5 TRADE REPORT
// ------------------------------------------------------------

async function mt5SubmitReport(request, env) {
  const device = await requireDevice(request, env);
  const body = await readJsonBody(request);

  if (!body) return errorResponse("Invalid trade report.");

  const db = requireDatabase(env);
  const eventType = String(body.eventType || "COMMAND_REPORT").toUpperCase();
  const rawStatus = String(body.status || "").toUpperCase();
  const direction = String(body.direction || "").toUpperCase();

  if (!["BUY", "SELL"].includes(direction)) {
    return errorResponse("Invalid trade direction.");
  }

  const allowedStatuses = [
    "OPEN", "PLACED", "EXECUTED", "CLOSED", "PARTIAL_CLOSED",
    "FAILED", "CANCELLED"
  ];
  const allowedEvents = ["COMMAND_REPORT", "POSITION_SNAPSHOT", "DEAL_EXIT"];

  if (!allowedStatuses.includes(rawStatus)) {
    return errorResponse("Invalid trade report status.");
  }
  if (!allowedEvents.includes(eventType)) {
    return errorResponse("Unsupported trade report event type.");
  }

  let commandId = body.commandId ? String(body.commandId).trim() : null;
  const commandIdPrefix = body.commandIdPrefix
    ? String(body.commandIdPrefix).trim().toLowerCase()
    : null;

  if (commandId && !/^[a-f0-9]{32}$/i.test(commandId)) {
    return errorResponse("Invalid trade command ID.");
  }

  if (!commandId && commandIdPrefix) {
    if (!/^[a-f0-9]{12,32}$/.test(commandIdPrefix)) {
      return errorResponse("Invalid trade command ID prefix.");
    }

    const matches = await db.prepare(`
      SELECT id
      FROM trade_commands
      WHERE user_uid = ?
        AND device_id = ?
        AND id LIKE ?
      LIMIT 2
    `).bind(
      device.user_uid,
      device.id,
      `${commandIdPrefix}%`
    ).all();

    const found = matches.results || [];
    if (found.length > 1) {
      return errorResponse("Trade command prefix is ambiguous.", 409);
    }
    if (found.length === 1) commandId = found[0].id;
  }

  if (commandId) {
    const command = await db.prepare(`
      SELECT id
      FROM trade_commands
      WHERE id = ?
        AND user_uid = ?
        AND device_id = ?
      LIMIT 1
    `).bind(commandId, device.user_uid, device.id).first();

    if (!command) {
      return errorResponse("Trade command does not belong to this device.", 403);
    }
  }

  const volumeRaw = number(body.volume);
  const entryRaw = number(body.entryPrice);
  const stopRaw = number(body.stopLoss);
  const targetRaw = number(body.takeProfit);
  const exitRaw = number(body.exitPrice);
  const profit = number(body.profit);

  if (
    (volumeRaw !== null && volumeRaw < 0) ||
    (entryRaw !== null && entryRaw < 0) ||
    (stopRaw !== null && stopRaw < 0) ||
    (targetRaw !== null && targetRaw < 0) ||
    (exitRaw !== null && exitRaw < 0) ||
    (profit !== null && !Number.isFinite(profit))
  ) {
    return errorResponse("Trade report contains invalid numeric values.");
  }

  // Zero is used by the EA when a closed position no longer has a live SL/TP.
  // Treat it as missing so the last valid protective levels remain in D1.
  const volume = volumeRaw !== null && volumeRaw > 0 ? volumeRaw : null;
  const entryPrice = entryRaw !== null && entryRaw > 0 ? entryRaw : null;
  const stopLoss = stopRaw !== null && stopRaw > 0 ? stopRaw : null;
  const takeProfit = targetRaw !== null && targetRaw > 0 ? targetRaw : null;
  const exitPrice = exitRaw !== null && exitRaw > 0 ? exitRaw : null;

  const brokerTicket = String(body.brokerTicket || "").trim().slice(0, 80) || null;
  const positionId = String(body.positionId || "").trim().slice(0, 80) || null;

  if (
    (eventType === "POSITION_SNAPSHOT" || eventType === "DEAL_EXIT") &&
    !brokerTicket && !positionId
  ) {
    return errorResponse("Position reports require brokerTicket or positionId.");
  }

  const dealId = String(
    body.dealId || body.dealTicket || body.deal_ticket || ""
  ).trim().slice(0, 100) || null;

  if (eventType === "DEAL_EXIT" && !dealId) {
    return errorResponse(
      "DEAL_EXIT requires a unique dealId or dealTicket for duplicate-safe profit accounting.",
      422
    );
  }

  const reportJson = {
    ...body,
    commandId,
    eventType,
    positionId,
    brokerTicket,
    dealId,
    floatingProfit: eventType === "POSITION_SNAPSHOT" ? profit : null,
    receivedAt: isoNow()
  };

  let existing = null;

  // 1. The command ID links the initial PLACED acknowledgement to the
  // later position snapshot even when MT5 order ticket != position ticket.
  if (commandId) {
    existing = await db.prepare(`
      SELECT id, status, profit, report_json
      FROM trade_reports
      WHERE user_uid = ?
        AND device_id = ?
        AND command_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).bind(device.user_uid, device.id, commandId).first();
  }

  // 2. Older EA reports may not carry a command ID; use the stable MT5
  // POSITION_IDENTIFIER stored in report_json.
  if (!existing && positionId) {
    const rows = await db.prepare(`
      SELECT id, status, profit, report_json
      FROM trade_reports
      WHERE user_uid = ?
        AND device_id = ?
      ORDER BY created_at DESC
      LIMIT 500
    `).bind(device.user_uid, device.id).all();

    for (const row of rows.results || []) {
      try {
        const saved = JSON.parse(row.report_json || "{}");
        if (String(saved.positionId || "") === positionId) {
          existing = row;
          break;
        }
      } catch {
        // Ignore malformed historical report JSON.
      }
    }
  }

  // 3. Last-resort fallback for command reports and older MT5 tickets.
  if (!existing && brokerTicket) {
    existing = await db.prepare(`
      SELECT id, status, profit, report_json
      FROM trade_reports
      WHERE user_uid = ?
        AND device_id = ?
        AND broker_ticket = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).bind(device.user_uid, device.id, brokerTicket).first();
  }

  let storedStatus = rawStatus;
  if (
    existing &&
    eventType === "POSITION_SNAPSHOT" &&
    String(existing.status || "").toUpperCase() === "PARTIAL_CLOSED" &&
    rawStatus === "OPEN"
  ) {
    storedStatus = "PARTIAL_CLOSED";
  }

  // Floating snapshots never overwrite realized P/L. Each broker deal is
  // added once; retries with the same deal identifier are ignored.
  let profitToStore = profit;
  let duplicateDeal = false;
  if (eventType === "POSITION_SNAPSHOT") {
    profitToStore = null;
  } else if (eventType === "DEAL_EXIT") {
    let previousReport = {};
    try {
      previousReport = JSON.parse(existing?.report_json || "{}");
    } catch {
      previousReport = {};
    }
    const processedDealIds = Array.isArray(previousReport.processedDealIds)
      ? previousReport.processedDealIds.map(String)
      : [];
    if (processedDealIds.includes(dealId)) {
      duplicateDeal = true;
      profitToStore = number(existing?.profit, 0);
      reportJson.processedDealIds = processedDealIds;
    } else {
      reportJson.processedDealIds = [...processedDealIds, dealId].slice(-200);
      profitToStore = number(existing?.profit, 0) + number(profit, 0);
    }
  }

  if (existing && duplicateDeal) {
    return json({
      success: true,
      saved: true,
      updated: false,
      duplicate: true,
      reportId: existing.id,
      eventType,
      status: existing.status,
      profit: number(existing.profit, 0)
    });
  }

  if (existing) {
    await db.prepare(`
      UPDATE trade_reports
      SET
        command_id = COALESCE(?, command_id),
        broker_ticket = COALESCE(?, broker_ticket),
        symbol = ?,
        direction = ?,
        volume = COALESCE(?, volume),
        entry_price = COALESCE(?, entry_price),
        stop_loss = COALESCE(?, stop_loss),
        take_profit = COALESCE(?, take_profit),
        exit_price = COALESCE(?, exit_price),
        profit = COALESCE(?, profit),
        status = ?,
        report_json = ?,
        created_at = ?
      WHERE id = ?
        AND user_uid = ?
        AND device_id = ?
    `).bind(
      commandId,
      brokerTicket,
      SYMBOL,
      direction,
      volume,
      entryPrice,
      stopLoss,
      takeProfit,
      exitPrice,
      profitToStore,
      storedStatus,
      JSON.stringify(reportJson),
      isoNow(),
      existing.id,
      device.user_uid,
      device.id
    ).run();

    return json({
      success: true,
      saved: true,
      updated: true,
      reportId: existing.id,
      commandLinked: Boolean(commandId),
      eventType,
      status: storedStatus
    });
  }

  const reportId = randomHex(16);
  await db.prepare(`
    INSERT INTO trade_reports (
      id, user_uid, device_id, command_id, broker_ticket, symbol,
      direction, volume, entry_price, stop_loss, take_profit,
      exit_price, profit, status, report_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    reportId,
    device.user_uid,
    device.id,
    commandId,
    brokerTicket,
    SYMBOL,
    direction,
    volume,
    entryPrice,
    stopLoss,
    takeProfit,
    exitPrice,
    profitToStore,
    storedStatus,
    JSON.stringify(reportJson),
    isoNow()
  ).run();

  return json({
    success: true,
    saved: true,
    updated: false,
    reportId,
    commandLinked: Boolean(commandId),
    eventType,
    status: storedStatus
  });
}
// ------------------------------------------------------------
// BOT SETTINGS
// ------------------------------------------------------------

async function getSettingsRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);
  const settings = await getBotSettings(db, user.uid);

  return json({
    success: true,
    settings
  });
}

async function updateSettingsRoute(request, env) {
  const user = await requireUser(request);
  const body = await readJsonBody(request);

  if (!body) {
    return errorResponse("Invalid settings payload.");
  }

  const db = requireDatabase(env);

  const riskPercent = number(
    body.risk_percent,
    DEFAULT_SETTINGS.risk_percent
  );

  const dailyLossLimit = number(
    body.daily_loss_limit_percent,
    DEFAULT_SETTINGS.daily_loss_limit_percent
  );

  const maxPositions = number(
    body.max_open_positions,
    DEFAULT_SETTINGS.max_open_positions
  );

  const minimumRR = number(
    body.minimum_risk_reward,
    DEFAULT_SETTINGS.minimum_risk_reward
  );

  if (
    riskPercent < 0.01 ||
    riskPercent > MAX_RISK_PERCENT
  ) {
    return errorResponse(
      `Risk must be between 0.01% and ${MAX_RISK_PERCENT}%.`
    );
  }

  if (
    dailyLossLimit < 0.1 ||
    dailyLossLimit > MAX_DAILY_LOSS_PERCENT
  ) {
    return errorResponse(
      `Daily loss limit must be between 0.1% and ${MAX_DAILY_LOSS_PERCENT}%.`
    );
  }

  if (
    !Number.isInteger(maxPositions) ||
    maxPositions < 1 ||
    maxPositions > MAX_OPEN_POSITIONS
  ) {
    return errorResponse(
      `Maximum open positions must be between 1 and ${MAX_OPEN_POSITIONS}.`
    );
  }

  if (minimumRR < 1.5 || minimumRR > 5) {
    return errorResponse(
      "Minimum risk-to-reward must be between 1.5 and 5."
    );
  }

  const automationEnabled =
    body.automation_enabled === true ||
    number(body.automation_enabled, 0) === 1
      ? 1
      : 0;

  const executionMode = automationEnabled ? "DEMO" : "DISABLED";

  // Automation can be enabled as a setting, but a trade is only
  // created when a paired DEMO device passes all execution checks.
  await db.prepare(`
    INSERT INTO bot_settings (
      user_uid,
      automation_enabled,
      execution_mode,
      risk_percent,
      daily_loss_limit_percent,
      max_open_positions,
      minimum_risk_reward,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_uid)
    DO UPDATE SET
      automation_enabled = excluded.automation_enabled,
      execution_mode = excluded.execution_mode,
      risk_percent = excluded.risk_percent,
      daily_loss_limit_percent = excluded.daily_loss_limit_percent,
      max_open_positions = excluded.max_open_positions,
      minimum_risk_reward = excluded.minimum_risk_reward,
      updated_at = CURRENT_TIMESTAMP
  `).bind(
    user.uid,
    automationEnabled,
    executionMode,
    riskPercent,
    dailyLossLimit,
    maxPositions,
    minimumRR
  ).run();

  return json({
    success: true,
    settings: {
      automation_enabled: automationEnabled,
      execution_mode: executionMode,
      risk_percent: riskPercent,
      daily_loss_limit_percent: dailyLossLimit,
      max_open_positions: maxPositions,
      minimum_risk_reward: minimumRR
    }
  });
}

// ------------------------------------------------------------
// DEVICES
// ------------------------------------------------------------

async function listDevicesRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);

  const result = await db.prepare(`
    SELECT
      id,
      device_name,
      broker,
      symbol,
      status,
      last_seen,
      paired_at,
      account_trade_mode,
      account_currency,
      account_balance,
      account_equity,
      quote_bid,
      quote_ask,
      quote_time,
      symbol_trade_allowed
    FROM bot_devices
    WHERE user_uid = ?
    ORDER BY created_at DESC
  `).bind(user.uid).all();

  return json({
    success: true,
    devices: (result.results || []).map(device => ({
      ...device,
      connection: getBrokerConnectionStatus(device)
    }))
  });
}

// ------------------------------------------------------------
// ANALYSIS AND HISTORY
// ------------------------------------------------------------

async function saveAnalysisHistory(db, userUid, analysis) {
  const id = randomHex(16);

  await db.prepare(`
    INSERT INTO analysis_history (
      id,
      user_uid,
      symbol,
      timeframe,
      range,
      signal,
      trend,
      analysis_json,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id,
    userUid,
    SYMBOL,
    analysis.timeframe || "multi-timeframe",
    analysis.range || "2d",
    analysis.signal || "WAIT",
    analysis.trend || "UNKNOWN",
    JSON.stringify(analysis),
    isoNow()
  ).run();

  return id;
}

async function getAnalysisHistory(db, userUid) {
  const result = await db.prepare(`
    SELECT
      id,
      symbol,
      timeframe,
      range,
      signal,
      trend,
      analysis_json,
      created_at
    FROM analysis_history
    WHERE user_uid = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).bind(userUid, MAX_HISTORY_ITEMS).all();

  return (result.results || []).map(row => {
    let analysis = {};

    try {
      analysis = JSON.parse(row.analysis_json);
    } catch {
      analysis = {};
    }

    return {
      id: row.id,
      symbol: row.symbol,
      timeframe: row.timeframe,
      range: row.range,
      signal: row.signal,
      trend: row.trend,
      createdAt: row.created_at,
      analysis
    };
  });
}

function isExpectedBrokerTradingTimestamp(timestamp, sessions, offsetSeconds) {
  if (!Array.isArray(sessions) || !sessions.length || !Number.isFinite(offsetSeconds)) {
    const day = new Date(timestamp * 1000).getUTCDay();
    return day !== 0 && day !== 6;
  }
  const brokerDate = new Date((timestamp + offsetSeconds) * 1000);
  const day = brokerDate.getUTCDay();
  const seconds = brokerDate.getUTCHours() * 3600 +
    brokerDate.getUTCMinutes() * 60 + brokerDate.getUTCSeconds();
  const today = sessions.filter(item => item.day === day);
  const yesterday = sessions.filter(item => item.day === ((day + 6) % 7));
  const inSameDaySession = item => item.fromSeconds < item.toSeconds
    ? seconds >= item.fromSeconds && seconds < item.toSeconds
    : seconds >= item.fromSeconds;
  return today.some(inSameDaySession) ||
    yesterday.some(item => item.fromSeconds > item.toSeconds && seconds < item.toSeconds);
}

function buildAnalysisDataIntegrity(marketData, device = null) {
  const now = unixNow();
  const brokerStatus = parseStatusJson(device);
  const sessions = Array.isArray(brokerStatus.tradingSessions)
    ? brokerStatus.tradingSessions : [];
  const offsetSeconds = number(brokerStatus.brokerUtcOffsetSeconds);
  const hasBrokerSessions = sessions.length > 0 && offsetSeconds !== null;
  const rows = Object.entries(marketData || {}).map(([timeframe, item]) => {
    const candles = Array.isArray(item?.candles) ? item.candles : [];
    const interval = intervalSeconds(timeframe);
    const timestamps = [...new Set(candles
      .map(candle => toUnixSeconds(candle?.time))
      .filter(value => value !== null))].sort((a, b) => a - b);
    const first = timestamps.length ? timestamps[0] : null;
    const last = timestamps.length ? timestamps[timestamps.length - 1] : null;
    const age = last === null ? null : Math.max(0, now - last);
    const coverage = first === null || last === null || !interval
      ? 0 : Math.max(0, (last - first + interval) / 3600);

    const timestampSet = new Set(timestamps);
    let expected = 0, actual = 0, missing = 0, gapCount = 0;
    let currentGap = null, largestGapMinutes = 0;
    const gaps = [];
    if (first !== null && last !== null && interval && last >= first) {
      for (let timestamp = first; timestamp <= last; timestamp += interval) {
        if (!isExpectedBrokerTradingTimestamp(timestamp, sessions, offsetSeconds)) continue;
        expected++;
        if (timestampSet.has(timestamp)) {
          actual++;
          if (currentGap) {
            const durationMinutes = round(currentGap.missingCandles * interval / 60, 1);
            largestGapMinutes = Math.max(largestGapMinutes, durationMinutes);
            gapCount++;
            if (gaps.length < 12) gaps.push({
              start: new Date(currentGap.start).toISOString(),
              end: new Date(currentGap.end).toISOString(),
              missingCandles: currentGap.missingCandles,
              durationMinutes
            });
            currentGap = null;
          }
        } else {
          missing++;
          if (!currentGap) currentGap = { start: timestamp * 1000, end: timestamp * 1000, missingCandles: 0 };
          currentGap.end = timestamp * 1000;
          currentGap.missingCandles++;
        }
      }
      if (currentGap) {
        const durationMinutes = round(currentGap.missingCandles * interval / 60, 1);
        largestGapMinutes = Math.max(largestGapMinutes, durationMinutes);
        gapCount++;
        if (gaps.length < 12) gaps.push({
          start: new Date(currentGap.start).toISOString(),
          end: new Date(currentGap.end).toISOString(),
          missingCandles: currentGap.missingCandles,
          durationMinutes
        });
      }
    }

    const continuity = expected > 0 ? Math.min(100, actual / expected * 100) : 0;
    const freshnessStatus = age === null || !interval ? "unavailable"
      : age <= interval * 2 ? "fresh" : age <= interval * 3 ? "aging" : "stale";
    const valid = item?.indicators?.valid === true && candles.length >= 60;
    const continuityAdequate = continuity >= 80;
    return {
      timeframe,
      candleCount: candles.length,
      uniqueCandleCount: timestamps.length,
      expectedCandleCount: expected,
      missingCandleCount: missing,
      gapCount,
      largestGapMinutes: round(largestGapMinutes, 1),
      gaps,
      continuityMethod: hasBrokerSessions
        ? "MT5 broker symbol sessions with reported UTC offset"
        : "UTC weekdays fallback; exact broker sessions not yet received",
      brokerSessionScheduleAvailable: hasBrokerSessions,
      coverageHours: round(coverage, 2),
      latestSampleAgeSeconds: age,
      continuityPercent: round(continuity, 1),
      continuityAdequate,
      valid,
      fresh: freshnessStatus === "fresh",
      freshnessStatus,
      latestCandleTime: last
    };
  });

  const total = rows.reduce((sum, row) => sum + row.candleCount, 0);
  const maxCoverage = rows.length ? Math.max(...rows.map(row => row.coverageHours)) : 0;
  const ages = rows.map(row => row.latestSampleAgeSeconds).filter(value => value !== null);
  const latestAge = ages.length ? Math.max(...ages) : null;
  const continuityScore = rows.length
    ? rows.reduce((sum, row) => sum + row.continuityPercent, 0) / rows.length : 0;
  const freshnessScore = rows.length
    ? rows.reduce((sum, row) => sum + (row.freshnessStatus === "fresh" ? 100 :
      row.freshnessStatus === "aging" ? 50 : 0), 0) / rows.length : 0;
  const validityScore = rows.length
    ? rows.filter(row => row.valid && row.continuityAdequate).length / rows.length * 100 : 0;
  const score = Math.round(continuityScore * 0.4 + freshnessScore * 0.3 + validityScore * 0.3);
  const allValid = rows.length > 0 && rows.every(row => row.valid);
  const allFresh = rows.length > 0 && rows.every(row => row.fresh);
  const allContinuous = rows.length > 0 && rows.every(row => row.continuityAdequate);
  const anyStale = rows.some(row => row.freshnessStatus === "stale");
  const anyUnavailable = rows.some(row => row.freshnessStatus === "unavailable");
  let dataState = "Validated · fresh";
  if (!allValid || !allContinuous || anyStale || anyUnavailable) dataState = "Incomplete · review required";
  else if (!allFresh) dataState = "Aging · refresh recommended";

  return {
    dataIntegrity: {
      completedCandleCount: rows.reduce((sum, row) => sum + (row.valid ? row.candleCount : 0), 0),
      totalCandleCount: total,
      coverageHours: round(maxCoverage, 2),
      latestSampleAgeSeconds: latestAge,
      continuityMethod: hasBrokerSessions
        ? "MT5-reported Exness symbol sessions; current broker UTC offset applied"
        : "UTC weekday fallback until MT5 session telemetry is received",
      brokerSessionScheduleAvailable: hasBrokerSessions,
      priceAlignment: allValid
        ? "OHLC checks passed; cross-timeframe price parity is not inferred"
        : "One or more timeframes need valid candle data",
      dataState,
      continuityThresholdPercent: 80,
      timeframes: rows
    },
    dataQualityScore: score
  };
}

function evaluateExecutionDataQuality(marketData, device = null) {
  const integrity = buildAnalysisDataIntegrity(marketData, device);
  const rows = integrity.dataIntegrity.timeframes || [];
  const required = STRATEGY_TIMEFRAMES;
  const failures = [];

  for (const timeframe of required) {
    const row = rows.find(item =>
      String(item.timeframe).toLowerCase() === timeframe
    );

    if (!row) {
      failures.push(`${timeframe.toUpperCase()}: timeframe data is missing.`);
      continue;
    }

    if (!row.valid) {
      failures.push(`${timeframe.toUpperCase()}: candle data failed validation.`);
    }

    if (!row.fresh || row.freshnessStatus !== "fresh") {
      failures.push(
        `${timeframe.toUpperCase()}: data is ${row.freshnessStatus}; fresh data is required.`
      );
    }

    if (!row.continuityAdequate || row.continuityPercent < 80) {
      failures.push(
        `${timeframe.toUpperCase()}: continuity is ${row.continuityPercent}% (minimum 80%).`
      );
    }
  }

  return {
    approved: failures.length === 0,
    failures,
    dataIntegrity: integrity.dataIntegrity,
    dataQualityScore: integrity.dataQualityScore
  };
}

function brokerSessionIsOpenNow(status) {
  const sessions = Array.isArray(status?.tradingSessions) ? status.tradingSessions : [];
  const offset = number(status?.brokerUtcOffsetSeconds);
  if (!sessions.length || offset === null) return null;
  const local = new Date((unixNow() + offset) * 1000);
  const day = local.getUTCDay();
  const seconds = local.getUTCHours() * 3600 + local.getUTCMinutes() * 60 + local.getUTCSeconds();
  const today = sessions.filter(item => item.day === day);
  const yesterday = sessions.filter(item => item.day === ((day + 6) % 7));
  const activeToday = today.some(item => item.fromSeconds < item.toSeconds
    ? seconds >= item.fromSeconds && seconds < item.toSeconds
    : seconds >= item.fromSeconds);
  const activeOvernight = yesterday.some(item =>
    item.fromSeconds > item.toSeconds && seconds < item.toSeconds
  );
  return activeToday || activeOvernight;
}

async function automationDataQualityDiagnosticRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);
  const device = await getLatestDevice(db, user.uid);
  if (!device) return errorResponse("No paired MT5 device found.", 404);

  const marketData = {};
  for (const timeframe of STRATEGY_TIMEFRAMES) {
    marketData[timeframe] = await getBrokerMarketData(db, device, timeframe, MAX_ANALYSIS_CANDLES);
  }
  const quality = evaluateExecutionDataQuality(marketData, device);
  const connection = getBrokerConnectionStatus(device);
  const status = parseStatusJson(device);
  const metrics = getBrokerMetrics(device);
  const settings = await getBotSettings(db, user.uid);
  const automationEnabled = number(settings.automation_enabled, 0) === 1;
  const executionMode = String(settings.execution_mode || "").toUpperCase();
  const maxPositions = clamp(Math.floor(number(settings.max_open_positions, DEFAULT_SETTINGS.max_open_positions)), 1, MAX_OPEN_POSITIONS);
  const dailyLimit = clamp(number(settings.daily_loss_limit_percent, DEFAULT_SETTINGS.daily_loss_limit_percent), 0.1, MAX_DAILY_LOSS_PERCENT);
  const equity = number(device.account_equity);
  // Read-only lookup: never create or update a daily-risk row from this audit.
  const dailyRecord = await db.prepare(`
    SELECT starting_equity, current_equity
    FROM bot_daily_risk
    WHERE user_uid = ? AND device_id = ? AND trading_day = ?
    LIMIT 1
  `).bind(device.user_uid, device.id, utcTradingDay()).first();
  const daily = calculateDailyDrawdown(dailyRecord, equity);
  const openPositions = await countOpenTradeReports(db, device);
  const activeCommand = await hasActiveCommand(db, device);
  const cooldownSince = new Date(Date.now() - MIN_COMMAND_COOLDOWN_SECONDS * 1000).toISOString();
  const recentCommand = await db.prepare(`
    SELECT id FROM trade_commands
    WHERE user_uid = ? AND device_id = ?
      AND command_type = 'OPEN_MARKET' AND created_at > ?
    LIMIT 1
  `).bind(device.user_uid, device.id, cooldownSince).first();
  const aggregate = await calculateAggregateOpenRisk(db, device, metrics);
  const aggregateCap = equity !== null && equity > 0
    ? equity * MAX_AGGREGATE_RISK_PERCENT / 100 : null;
  const sessionOpen = brokerSessionIsOpenNow(status);
  const healthAlerts = [];

  if (!connection.connected) healthAlerts.push({ severity: "critical", code: "MT5_DISCONNECTED", message: connection.reason || "MT5 heartbeat is not current." });
  if (!connection.quoteFresh) healthAlerts.push({ severity: "warning", code: "QUOTE_STALE", message: "Broker quote is stale or unavailable." });
  for (const row of quality.dataIntegrity.timeframes) {
    if (row.freshnessStatus === "stale" || row.freshnessStatus === "unavailable") {
      healthAlerts.push({ severity: "critical", code: "CANDLE_DATA_STALE", timeframe: row.timeframe, message: row.timeframe.toUpperCase() + " candle feed is " + row.freshnessStatus + "." });
    } else if (row.freshnessStatus === "aging") {
      healthAlerts.push({ severity: "warning", code: "CANDLE_DATA_AGING", timeframe: row.timeframe, message: row.timeframe.toUpperCase() + " candle feed is aging." });
    }
    if (row.continuityPercent < 80) healthAlerts.push({ severity: "warning", code: "CONTINUITY_BELOW_80", timeframe: row.timeframe, message: row.timeframe.toUpperCase() + " continuity is " + row.continuityPercent + "%." });
  }

  const checks = [
    { name: "Account type", pass: validateDemoAccount(device), detail: validateDemoAccount(device) ? "Verified Exness DEMO" : "Exness DEMO verification failed" },
    { name: "Execution mode", pass: executionMode === "DEMO", detail: executionMode || "Not configured" },
    { name: "Automation switch", pass: !automationEnabled, detail: automationEnabled ? "ON — safety lock is not active" : "OFF — safety lock active" },
    { name: "MT5 heartbeat", pass: connection.connected, detail: connection.connected ? "Connected" : connection.reason },
    { name: "Live quote", pass: connection.quoteFresh, detail: connection.quoteFresh ? "Fresh" : "Stale or unavailable" },
    { name: "Terminal/account/symbol permissions", pass: metrics.terminalConnected && metrics.terminalTradeAllowed && metrics.accountTradeAllowed && metrics.symbolTradeAllowed, detail: metrics.terminalConnected && metrics.terminalTradeAllowed && metrics.accountTradeAllowed && metrics.symbolTradeAllowed ? "All permissions enabled" : "One or more permissions disabled" },
    { name: "EA local execution switch", pass: !metrics.eaExecutionEnabled, detail: metrics.eaExecutionEnabled ? "ON — local execution safety lock is not active" : "OFF — local execution safety lock active" },
    { name: "Live spread", pass: metrics.spreadPoints !== null && metrics.spreadPoints <= MAX_SPREAD_POINTS, detail: metrics.spreadPoints === null ? "Missing" : metrics.spreadPoints + " points; limit " + MAX_SPREAD_POINTS },
    { name: "M5/M15/M30 data quality", pass: quality.approved, detail: quality.approved ? "All required timeframes valid, fresh and >=80%" : quality.failures.join(" ") },
    { name: "Broker trading session", pass: sessionOpen === true, detail: sessionOpen === null ? "Waiting for MT5 session telemetry" : sessionOpen ? "Inside reported MT5 trading session" : "Outside reported MT5 trading session" },
    { name: "Daily loss guard", pass: daily.valid && daily.drawdownPercent < dailyLimit, detail: daily.valid ? daily.drawdownPercent + "% drawdown; limit " + dailyLimit + "%" : daily.reason },
    { name: "Open-position limit", pass: openPositions < maxPositions, detail: openPositions + " open; maximum " + maxPositions },
    { name: "Active command lock", pass: !activeCommand, detail: activeCommand ? "An active command exists" : "No active command" },
    { name: "Five-minute cooldown", pass: !recentCommand, detail: recentCommand ? "Cooldown is active" : "No recent command in cooldown window" },
    { name: "Aggregate open risk", pass: aggregate.valid && aggregateCap !== null && aggregate.totalRisk <= aggregateCap, detail: aggregate.valid ? aggregate.totalRisk + " risk; ceiling " + round(aggregateCap, 2) : aggregate.reason },
    { name: "Strategy candidate and minimum R:R", pass: false, detail: "Not evaluated by this read-only audit; requires a fresh strategy assessment." },
    { name: "Gemini confirmation", pass: false, detail: "Not evaluated by this read-only audit; no AI trade approval is requested." },
    { name: "DEMO-only policy", pass: true, detail: "Worker rejects REAL-account execution" }
  ];

  return json({
    success: true,
    diagnosticOnly: true,
    readOnly: true,
    approvedForTrading: false,
    executionPermission: "NOT_GRANTED",
    symbol: SYMBOL,
    healthAlerts,
    safetyAudit: { checks, allChecksPass: checks.every(check => check.pass), automationEnabled },
    execution: quality.approved ? "PASS_DIAGNOSTIC_ONLY" : "BLOCKED_DATA_QUALITY",
    dataIntegrity: quality.dataIntegrity,
    dataQualityScore: quality.dataQualityScore,
    failures: quality.failures,
    requiredContinuityPercent: 80,
    brokerSessionTelemetry: {
      available: Array.isArray(status.tradingSessions) &&
        status.tradingSessions.length > 0 &&
        number(status.brokerUtcOffsetSeconds) !== null,
      sessionCount: Array.isArray(status.tradingSessions) ? status.tradingSessions.length : 0,
      brokerUtcOffsetSeconds: number(status.brokerUtcOffsetSeconds),
      lastHeartbeat: device.last_seen || null,
      method: quality.dataIntegrity.continuityMethod
    },
    note: "Read-only audit. It never evaluates a trade or creates a trade command. A passing audit is not trade permission.",
    strategyVersion: STRATEGY_VERSION,
    timestamp: isoNow()
  });
}


async function chartImageAnalysisRoute(request, env) {
  const user = await requireUser(request);
  if (!env.GEMINI_API_KEY) {
    return errorResponse("Gemini is not configured.", 503);
  }

  const body = await readJsonBody(request);
  if (!body) return errorResponse("A valid JSON request is required.");

  const timeframe = String(body.timeframe || "").toLowerCase().trim();
  if (!["1m", "5m", "15m", "30m"].includes(timeframe)) {
    return errorResponse("Only M1, M5, M15 and M30 scalping chart uploads are supported.");
  }

  const symbol = String(body.symbol || "").toUpperCase().trim();
  if (!["XAUUSD", "XAUUSDM"].includes(symbol)) {
    return errorResponse("This chart-analysis module is restricted to XAUUSD.");
  }

  let mimeType = String(body.mimeType || "").toLowerCase().trim();
  let imageData = String(body.imageBase64 || "").trim();
  const dataUri = imageData.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([a-z0-9+/=]+)$/i);
  if (dataUri) {
    mimeType = dataUri[1] === "image/jpg" ? "image/jpeg" : dataUri[1].toLowerCase();
    imageData = dataUri[2];
  }
  if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
    return errorResponse("Use a JPG, PNG or WEBP chart screenshot.");
  }
  if (!imageData || imageData.length > 1400000 || !/^[a-z0-9+/]+={0,2}$/i.test(imageData)) {
    return errorResponse("The chart image is empty, invalid or too large. Upload a compressed image under the size limit.");
  }

  const prompt = `
You are a cautious technical chart analyst focused exclusively on XAUUSD gold.
Analyze the attached screenshot as a chart image, not as live market data.
Uploaded timeframe: ${timeframe.toUpperCase()}.
Requested instrument: XAUUSD / XAUUSDm.

Rules:
- Read only visible evidence. Never invent prices, candles, indicators, dates or chart labels.
- If the symbol/timeframe cannot be verified from visible chart information, say so in chartQuality/reasons and return WAIT.
- If price scale or candles are too blurry/cropped to read, set levelsReliable=false and return WAIT.
- Detect trend/market structure, swing highs/lows, support/resistance, momentum and volatility only when visible.
- Classify marketCondition as TRENDING, RANGING, HIGH_VOLATILITY, CHOPPY, or UNCLEAR.
- If conditions are choppy, ranging without a clean edge, unusually volatile, or unclear, return WAIT and explain why.
- M30 is immediate short-term direction context; M15 is setup confirmation; M5 is entry structure and momentum; M1 is precise entry timing.
- Treat every upload as one part of the same short-term scalping assessment. Do not introduce swing-trading or higher-timeframe context.
- Only the M15 upload may propose an entry zone, stop loss and three ordered targets, and only when the visible chart supports defensible price levels. Other timeframes should report directional/structural evidence without inventing trade levels.
- Do not promise accuracy, certainty, profit or a win rate. Confidence is a qualitative evidence score, NOT a probability of profit.
- Never claim this screenshot gives current live price. Include screenshot-based analysis limitation.
- No trade execution, order placement or automation permission.

Return JSON only, with exactly these keys:
{
 "signal":"BUY|SELL|WAIT",
 "confidence":0,
 "confidenceBasis":"short evidence-based explanation",
 "chartQuality":"GOOD|FAIR|POOR",
 "levelsReliable":true,
 "symbolVisible":true,
 "timeframeVisible":true,
 "marketCondition":"TRENDING|RANGING|HIGH_VOLATILITY|CHOPPY|UNCLEAR",
 "trend":"BULLISH|BEARISH|SIDEWAYS|UNCLEAR",
 "structure":"short description",
 "supportResistance":["visible price levels or descriptive zones"],
 "entryLow":null,
 "entryHigh":null,
 "stopLoss":null,
 "tp1":null,
 "tp2":null,
 "tp3":null,
 "invalidation":"what would invalidate the idea",
 "riskReward":null,
 "reasons":["evidence item"],
 "cautions":["risk or uncertainty"],
 "summary":"concise conclusion"
}
For M30, M5 and M1, leave entryLow, entryHigh, stopLoss, tp1, tp2, tp3 and riskReward null. For WAIT, all trade levels must be null.
`;

  let lastError = null;
  let parsed = null;
  let usedModel = null;

  for (const model of modelList(env)) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
      const response = await fetchJSON(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{
            role: "user",
            parts: [
              { text: prompt },
              { inlineData: { mimeType, data: imageData } }
            ]
          }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
            maxOutputTokens: 1400
          }
        })
      }, 30000);

      const raw = extractGeminiText(response);
      const cleaned = String(raw || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      parsed = JSON.parse(cleaned);
      usedModel = model;
      break;
    } catch (error) {
      lastError = error;
    }
  }

  if (!parsed) {
    return errorResponse(`Chart analysis failed: ${lastError?.message || "Gemini returned no valid analysis."}`, 502);
  }

  let signal = String(parsed.signal || "WAIT").toUpperCase();
  if (!["BUY", "SELL", "WAIT"].includes(signal)) signal = "WAIT";
  const chartQuality = ["GOOD", "FAIR", "POOR"].includes(String(parsed.chartQuality || "").toUpperCase())
    ? String(parsed.chartQuality).toUpperCase() : "POOR";
  const marketCondition = ["TRENDING", "RANGING", "HIGH_VOLATILITY", "CHOPPY", "UNCLEAR"].includes(String(parsed.marketCondition || "").toUpperCase())
    ? String(parsed.marketCondition).toUpperCase() : "UNCLEAR";
  const levels = {
    entryLow: number(parsed.entryLow),
    entryHigh: number(parsed.entryHigh),
    stopLoss: number(parsed.stopLoss),
    tp1: number(parsed.tp1),
    tp2: number(parsed.tp2),
    tp3: number(parsed.tp3)
  };
  let levelsReliable = parsed.levelsReliable === true;
  let validatedRiskReward = null;

  if (timeframe === "15m" && signal !== "WAIT") {
    const entryMid = levels.entryLow !== null && levels.entryHigh !== null
      ? (levels.entryLow + levels.entryHigh) / 2 : null;
    const directionalLevelsValid = signal === "BUY"
      ? levels.stopLoss !== null && entryMid !== null && levels.stopLoss < entryMid &&
        levels.tp1 !== null && levels.tp2 !== null && levels.tp3 !== null &&
        levels.tp1 > entryMid && levels.tp2 > levels.tp1 && levels.tp3 > levels.tp2
      : levels.stopLoss !== null && entryMid !== null && levels.stopLoss > entryMid &&
        levels.tp1 !== null && levels.tp2 !== null && levels.tp3 !== null &&
        levels.tp1 < entryMid && levels.tp2 < levels.tp1 && levels.tp3 < levels.tp2;
    if (!directionalLevelsValid || levels.entryLow > levels.entryHigh) levelsReliable = false;
    if (directionalLevelsValid && levelsReliable) {
      const riskDistance = Math.abs(entryMid - levels.stopLoss);
      const rewardDistance = Math.abs(levels.tp1 - entryMid);
      validatedRiskReward = riskDistance > 0 ? round(rewardDistance / riskDistance, 2) : null;
      if (validatedRiskReward === null || validatedRiskReward < 1.5) levelsReliable = false;
    }
  } else {
    levelsReliable = false;
  }

  if (
    chartQuality === "POOR" ||
    marketCondition === "CHOPPY" ||
    marketCondition === "RANGING" ||
    marketCondition === "HIGH_VOLATILITY" ||
    marketCondition === "UNCLEAR" ||
    parsed.symbolVisible !== true ||
    parsed.timeframeVisible !== true ||
    number(parsed.confidence, 0) < 70 ||
    (timeframe === "15m" && signal !== "WAIT" && !levelsReliable)
  ) {
    signal = "WAIT";
  }

  const result = {
    success: true,
    analysisType: timeframe === "15m" ? "SCALP_SETUP_CONFIRMATION" : "SCALP_TIMEFRAME_EVIDENCE",
    symbol: "XAUUSD",
    timeframe,
    signal,
    confidence: Math.round(clamp(number(parsed.confidence, 0), 0, 100)),
    confidenceBasis: String(parsed.confidenceBasis || "").slice(0, 500),
    chartQuality,
    symbolVisible: parsed.symbolVisible === true,
    timeframeVisible: parsed.timeframeVisible === true,
    marketCondition,
    trend: String(parsed.trend || "UNCLEAR").toUpperCase(),
    structure: String(parsed.structure || "").slice(0, 1000),
    supportResistance: Array.isArray(parsed.supportResistance) ? parsed.supportResistance.slice(0, 8).map(x => String(x).slice(0, 120)) : [],
    entryLow: signal === "BUY" || signal === "SELL" ? levels.entryLow : null,
    entryHigh: signal === "BUY" || signal === "SELL" ? levels.entryHigh : null,
    stopLoss: signal === "BUY" || signal === "SELL" ? levels.stopLoss : null,
    tp1: signal === "BUY" || signal === "SELL" ? levels.tp1 : null,
    tp2: signal === "BUY" || signal === "SELL" ? levels.tp2 : null,
    tp3: signal === "BUY" || signal === "SELL" ? levels.tp3 : null,
    levelsReliable: signal !== "WAIT" && levelsReliable,
    invalidation: String(parsed.invalidation || "No reliable invalidation level supplied.").slice(0, 500),
    riskReward: signal !== "WAIT" ? validatedRiskReward : null,
    reasons: Array.isArray(parsed.reasons) ? parsed.reasons.slice(0, 8).map(x => String(x).slice(0, 300)) : [],
    cautions: Array.isArray(parsed.cautions) ? parsed.cautions.slice(0, 8).map(x => String(x).slice(0, 300)) : [],
    summary: String(parsed.summary || "No reliable setup identified.").slice(0, 1000),
    model: usedModel,
    imageStored: false,
    executionAllowed: false,
    tradeCommandCreated: false,
    generatedAt: isoNow(),
    note: timeframe === "4h"
      ? "4H is directional context only. Wait for a separate 15M confirmation before considering a scalp."
      : "Screenshot-based analysis only. Confirm all levels against a fresh Exness MT5 quote. No trade execution is authorized."
  };

  return json(result);
}

async function analyzeRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);

  const device = await getLatestDevice(db, user.uid);

  if (!device) {
    return errorResponse("No paired MT5 device found.", 404);
  }

  const marketData = {};

  for (const timeframe of STRATEGY_TIMEFRAMES) {
    marketData[timeframe] = await getBrokerMarketData(
      db,
      device,
      timeframe,
      MAX_ANALYSIS_CANDLES,
      { allowStale: true }
    );
  }

  const candidate = buildTechnicalCandidate(marketData);

  const primaryIndicators = marketData["15m"]?.indicators || {};
  const candidateEntry = number(candidate.entryReference);
  const candidateStop = number(candidate.stopLoss);
  const candidateTarget = number(candidate.takeProfit);
  const calculatedRiskReward =
    candidateEntry !== null && candidateStop !== null && candidateTarget !== null &&
    Math.abs(candidateEntry - candidateStop) > 0
      ? Math.abs(candidateTarget - candidateEntry) / Math.abs(candidateEntry - candidateStop)
      : null;

  const marketStatus = getMarketSessionStatus(device, marketData);
  const integrity = buildAnalysisDataIntegrity(marketData, device);
  const result = {
    success: true,
    symbol: SYMBOL,
    timeframe: "15m",
    marketStatus,
    dataFreshness: marketStatus.timeframes,
    dataIntegrity: integrity.dataIntegrity,
    dataQualityScore: integrity.dataQualityScore,
    signal: candidate.signal,
    trend: primaryIndicators.valid ? primaryIndicators.trend : "UNKNOWN",
    reason: candidate.reason,
    // Flat aliases keep older dashboard clients compatible.
    entry: candidateEntry,
    stopLoss: candidateStop,
    takeProfit1: candidateTarget,
    takeProfit2: null,
    riskReward: calculatedRiskReward === null ? null : round(calculatedRiskReward, 2),
    indicators: primaryIndicators,
    candidate,
    marketData: Object.fromEntries(
      Object.entries(marketData).map(([timeframe, item]) => [
        timeframe,
        {
          valid: item.indicators.valid,
          indicators: item.indicators
        }
      ])
    ),
    executionAllowed: false,
    executionMode: "DEMO_ONLY",
    strategyVersion: STRATEGY_VERSION
  };

  await saveAnalysisHistory(db, user.uid, result);

  return json(result);
}

async function historyRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);

  return json({
    success: true,
    history: await getAnalysisHistory(db, user.uid)
  });
}

// ------------------------------------------------------------
// AUTOMATION CYCLE ROUTE
// The dashboard or a scheduled trigger may invoke this route.
// A paired device is required.
// ------------------------------------------------------------

async function automationCycleRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);

  const device = await getLatestDevice(db, user.uid);

  if (!device) {
    return errorResponse("No paired MT5 device found.", 404);
  }

  const result = await runAutomatedTradingCycle(
    env,
    user.uid,
    device
  );

  return json(result);
}

// ------------------------------------------------------------
// CHART DATA ROUTE
// ------------------------------------------------------------

async function chartRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);

  const url = new URL(request.url);
  const timeframe = normalizeTimeframe(
    url.searchParams.get("interval") ||
    url.searchParams.get("timeframe") ||
    "15m"
  );

  const range = normalizeRange(
    url.searchParams.get("range") || "2d"
  );

  if (!timeframe) {
    return errorResponse("Unsupported chart timeframe.");
  }

  const device = await getLatestDevice(db, user.uid);

  if (!device) {
    return errorResponse("No paired MT5 device found.", 404);
  }

  const candles = await getLatestBrokerCandles(
    db,
    device,
    timeframe,
    chartLimitFor(timeframe, range)
  );

  return json({
    success: true,
    symbol: SYMBOL,
    timeframe,
    range,
    source: "EXNESS_MT5",
    candles
  });
}

// ------------------------------------------------------------
// DIAGNOSTICS
// ------------------------------------------------------------

async function diagnosticsRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);

  const device = await getLatestDevice(db, user.uid);
  const settings = await getBotSettings(db, user.uid);

  const candleStatus = {};

  if (device) {
    for (const timeframe of Object.keys(TIMEFRAMES)) {
      const candles = await getLatestBrokerCandles(
        db,
        device,
        timeframe,
        100
      );

      candleStatus[timeframe] = {
        count: candles.length,
        latestTime: candles.at(-1)?.time || null,
        valid: validateClosedCandles(candles, timeframe).valid
      };
    }
  }

  return json({
    success: true,
    checks: {
      firebase: true,
      database: Boolean(env.BOT_DB),
      geminiConfigured: Boolean(env.GEMINI_API_KEY),
        liveQuoteRelayConfigured: Boolean(env.LIVE_QUOTES),
      devicePaired: Boolean(device),
      broker: device
        ? getBrokerConnectionStatus(device)
        : null,
      accountDemo: device
        ? validateDemoAccount(device)
        : false,
      candles: candleStatus,
      marketStatus: getMarketSessionStatus(device, {}),
      riskControls: {
        riskPercent: number(settings.risk_percent, DEFAULT_SETTINGS.risk_percent),
        dailyLossLimitPercent: number(settings.daily_loss_limit_percent, DEFAULT_SETTINGS.daily_loss_limit_percent),
        maxOpenPositions: number(settings.max_open_positions, DEFAULT_SETTINGS.max_open_positions),
        minimumRiskReward: number(settings.minimum_risk_reward, DEFAULT_SETTINGS.minimum_risk_reward),
        maximumRiskPercent: MAX_RISK_PERCENT,
        maximumDailyLossPercent: MAX_DAILY_LOSS_PERCENT,
        aggregateOpenRiskCeilingPercent: MAX_AGGREGATE_RISK_PERCENT,
        executionPolicy: "DEMO_ONLY",
        realAccountExecution: false
      },
      automationEnabled:
        number(settings.automation_enabled, 0) === 1,
      executionMode: settings.execution_mode || "DISABLED",
      realAccountExecution: false,
      strategyVersion: STRATEGY_VERSION
    }
  });
}

// ------------------------------------------------------------
// OPTIONAL SPOT ENDPOINT
// Informational only. NEVER used for trade decisions.
// ------------------------------------------------------------

function extractSpotPrice(payload) {
  const priceKeys = ["price", "spot", "spot_price", "gold_price", "value", "rate"];
  const queue = [payload];
  const seen = new Set();
  let visited = 0;

  while (queue.length && visited < 100) {
    const item = queue.shift();
    visited++;
    if (item === null || item === undefined) continue;
    if (typeof item === "number" && Number.isFinite(item) && item > 0) return item;
    if (typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);

    for (const key of priceKeys) {
      const value = item[key];
      const parsed = typeof value === "number" ? value : Number(value);
      if (value !== null && value !== undefined && value !== "" &&
          Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    for (const value of Object.values(item)) {
      if (value && typeof value === "object") queue.push(value);
    }
  }
  return null;
}

async function spotRoute() {
  try {
    const data = await fetchJSON(SPOT_URL, {}, 10000);
    const price = extractSpotPrice(data);

    if (price === null) {
      return errorResponse("XAUS provider responded but no valid USD/oz spot price was found.", 502);
    }

    return json({
      success: true,
      source: "XAUS_INFORMATIONAL_ONLY",
      price,
      timestamp: data?.timestamp || data?.updatedAt || data?.updated_at || null,
      stale: Boolean(data?.stale),
      data
    });
  } catch (error) {
    return errorResponse(
      `Spot data unavailable: ${error.message}`,
      502
    );
  }
}

// ------------------------------------------------------------

/* ------------------------------------------------------------
   FOREX INTELLIGENCE FEEDS — authenticated, read-only.
   These routes never create trade commands or alter execution.
------------------------------------------------------------ */
function xmlValue(block, tag) {
  const match = block.match(new RegExp("<(?:[A-Za-z0-9_.-]+:)?" + tag + "(?:\\s[^>]*)?>([\s\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?" + tag + ">", "i"));
  return match ? match[1].replace(/<[^>]+>/g, "").trim() : null;
}

async function treasuryYieldFeed() {
  const year = new Date().getUTCFullYear();
  const url = "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?data=daily_treasury_yield_curve&field_tdr_date_value=" + year;
  const response = await fetch(url, {
    headers: { "Accept": "application/atom+xml, application/xml, text/xml" },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error("Treasury feed HTTP " + response.status);
  const xml = await response.text();
  const entries = [...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)].map(m => m[0]);
  const rows = entries.map(entry => ({
    date: xmlValue(entry, "NEW_DATE"),
    twoYear: number(xmlValue(entry, "BC_2YEAR")),
    fiveYear: number(xmlValue(entry, "BC_5YEAR")),
    tenYear: number(xmlValue(entry, "BC_10YEAR")),
    thirtyYear: number(xmlValue(entry, "BC_30YEAR"))
  })).filter(row => row.date && (row.twoYear !== null || row.tenYear !== null));
  rows.sort((a,b) => Date.parse(b.date) - Date.parse(a.date));
  if (!rows.length) throw new Error("Treasury feed returned no parsable yield observations.");
  return {
    status: "connected",
    source: "U.S. Treasury Daily Par Yield Curve",
    sourceUrl: "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?type=daily_treasury_yield_curve",
    asOf: rows[0].date,
    latest: rows[0],
    previous: rows[1] || null,
    observations: rows.length
  };
}

function cleanNewsText(value, maxLength = 1800) {
  return String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ").trim().slice(0, maxLength);
}

async function finnhubForexNews(env) {
  if (!env.FINNHUB_API_KEY) {
    return { status: "not_configured", source: "Finnhub", items: [], message: "Add FINNHUB_API_KEY as a Worker secret to enable Forex news." };
  }
  const response = await fetch("https://finnhub.io/api/v1/news?category=forex", {
    headers: { "X-Finnhub-Token": env.FINNHUB_API_KEY, "Accept": "application/json" },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error("Finnhub news HTTP " + response.status);
  const raw = await response.json();
  if (!Array.isArray(raw)) throw new Error("Finnhub returned an unexpected news payload.");
  const now = unixNow();
  const items = raw.slice(0, 30).map(item => ({
    id: String(item.id || ""),
    headline: cleanNewsText(item.headline, 500),
    summary: cleanNewsText(item.summary, 1800),
    source: cleanNewsText(item.source || "Finnhub", 120),
    url: String(item.url || ""),
    publishedAt: number(item.datetime),
    ageSeconds: item.datetime ? Math.max(0, now - number(item.datetime, now)) : null,
    category: String(item.category || "forex")
  })).filter(item => item.headline && item.url && /^https?:\/\//i.test(item.url));
  return { status: "connected", source: "Finnhub Forex News", asOf: isoNow(), count: items.length, items };
}

async function readMt5CalendarSnapshot(db, userUid, device) {
  const row = await db.prepare(`
    SELECT events_json, updated_at FROM mt5_calendar_snapshots
    WHERE user_uid = ? AND device_id = ? LIMIT 1
  `).bind(userUid, device.id).first().catch(() => null);
  if (!row) return {
    status: "not_connected", source: "MetaTrader 5 native economic calendar",
    events: [], message: "The MT5 calendar bridge has not uploaded an event snapshot. Update and attach the calendar-enabled MentorForexBot EA."
  };
  let raw = [];
  try { raw = JSON.parse(row.events_json || "[]"); } catch { raw = []; }
  const updatedAt = toUnixSeconds(row.updated_at);
  const ageSeconds = updatedAt === null ? null : Math.max(0, unixNow() - updatedAt);
  const fresh = ageSeconds !== null && ageSeconds <= 3600;
  const events = (Array.isArray(raw) ? raw : [])
    .filter(item => number(item.eventTime) !== null &&
      number(item.eventTime) >= unixNow() - 86400 &&
      number(item.eventTime) <= unixNow() + 14 * 86400)
    .map(item => ({ ...item, countdownSeconds: Math.max(0, number(item.eventTime, unixNow()) - unixNow()), isPast: number(item.eventTime, 0) < unixNow() }))
    .sort((a, b) => number(a.eventTime, 0) - number(b.eventTime, 0));
  return {
    status: fresh && events.length ? "connected" : fresh ? "connected_no_upcoming_events" : "stale",
    source: "MetaTrader 5 native economic calendar", updatedAt: row.updated_at || null,
    ageSeconds, count: events.length, events,
    message: !fresh
      ? "The last MT5 calendar snapshot is older than one hour. Check that the paired EA is running and can read the terminal calendar."
      : events.length
        ? "Events are supplied by the MT5 terminal calendar. Times are normalized to UTC."
        : "The MT5 calendar is connected, but it returned no events in the selected display window."
  };
}

async function mt5CalendarUploadRoute(request, env) {
  const device = await getAuthenticatedDevice(request, env);
  const body = await readJsonBody(request);
  if (!body || !Array.isArray(body.events)) return errorResponse("Calendar upload must contain an events array.", 400);
  const events = body.events.slice(0, 200).map(item => ({
    eventId: String(item.eventId || "").slice(0, 80),
    eventTime: number(item.eventTime),
    name: String(item.name || "").slice(0, 240),
    currency: String(item.currency || "").slice(0, 8).toUpperCase(),
    country: String(item.country || "").slice(0, 80),
    impact: String(item.impact || "NONE").toUpperCase(),
    actual: item.actual === null || item.actual === undefined ? null : number(item.actual),
    forecast: item.forecast === null || item.forecast === undefined ? null : number(item.forecast),
    previous: item.previous === null || item.previous === undefined ? null : number(item.previous),
    unit: String(item.unit || "").slice(0, 32),
    source: "MetaTrader 5 native economic calendar"
  })).filter(item => item.eventId && item.eventTime !== null && item.name &&
    item.eventTime >= unixNow() - 86400 && item.eventTime <= unixNow() + 14 * 86400 &&
    ["LOW", "MEDIUM", "HIGH"].includes(item.impact));
  if (!events.length) return errorResponse("No valid upcoming or recent MT5 calendar events were supplied.", 422);
  const db = requireDatabase(env);
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS mt5_calendar_snapshots (
      user_uid TEXT NOT NULL, device_id TEXT NOT NULL, events_json TEXT NOT NULL,
      updated_at TEXT NOT NULL, PRIMARY KEY (user_uid, device_id)
    )
  `).run();
  await db.prepare(`
    INSERT INTO mt5_calendar_snapshots (user_uid, device_id, events_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_uid, device_id) DO UPDATE SET
      events_json = excluded.events_json, updated_at = excluded.updated_at
  `).bind(device.user_uid, device.id, JSON.stringify(events), isoNow()).run();
  return json({ success: true, accepted: events.length, source: "MetaTrader 5 native economic calendar", updatedAt: isoNow(), readOnly: true, executionPolicy: "DEMO_ONLY" });
}

async function fredDailySeries(seriesId, label) {
  const response = await fetch("https://fred.stlouisfed.org/graph/fredgraph.csv?id=" + encodeURIComponent(seriesId) + "&cosd=2025-01-01", {
    headers: { "Accept": "text/csv,text/plain;q=0.9,*/*;q=0.8", "User-Agent": "MentorForexBot/1.0" }, signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("FRED " + seriesId + " HTTP " + response.status);
  const csv = await response.text();
  if (/^\s*</.test(csv) || /error|not found|forbidden/i.test(csv.slice(0, 300))) throw new Error("FRED returned a non-CSV or error response.");
  const rows = csv.trim().split(/\r?\n/).slice(1)
    .map(line => line.split(","))
    .filter(parts => parts.length >= 2 && /^\d{4}-\d{2}-\d{2}$/.test(parts[0]) && parts[1] && parts[1] !== "." && number(parts[1]) !== null);
  if (!rows.length) throw new Error("FRED returned no observations for " + seriesId + ".");
  const latest = rows[rows.length - 1], previous = rows.length > 1 ? rows[rows.length - 2] : null;
  return { status: "connected", label, seriesId, asOf: latest[0], value: number(latest[1]),
    previousValue: previous ? number(previous[1]) : null, previousDate: previous ? previous[0] : null,
    frequency: "Daily", source: "Federal Reserve Bank of St. Louis FRED" };
}

async function fredBroadDollarIndex() {
  const response = await fetch("https://fred.stlouisfed.org/graph/fredgraph.csv?id=DTWEXBGS&cosd=2025-01-01", {
    headers: { "Accept": "text/csv,text/plain;q=0.9,*/*;q=0.8", "User-Agent": "MentorForexBot/1.0" }, signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("FRED broad-dollar series HTTP " + response.status);
  const csv = await response.text();
  if (/^\s*</.test(csv) || /error|not found|forbidden/i.test(csv.slice(0, 300))) throw new Error("FRED returned a non-CSV or error response.");
  const rows = csv.trim().split(/\r?\n/).slice(1)
    .map(line => line.split(","))
    .filter(parts => parts.length >= 2 && /^\d{4}-\d{2}-\d{2}$/.test(parts[0]) && parts[1] && parts[1] !== "." && number(parts[1]) !== null);
  if (!rows.length) throw new Error("FRED returned no usable broad-dollar observations.");
  const latest = rows[rows.length - 1], previous = rows.length > 1 ? rows[rows.length - 2] : null;
  return {
    status: "connected", source: "Federal Reserve Bank of St. Louis FRED · DTWEXBGS",
    label: "Nominal Broad U.S. Dollar Index", symbol: "DTWEXBGS", asOf: latest[0],
    value: number(latest[1]), previousValue: previous ? number(previous[1]) : null,
    previousDate: previous ? previous[0] : null, frequency: "Daily",
    note: "This is the Federal Reserve broad trade-weighted dollar index, not the ICE DXY index. It is a daily macro reference, not a live quote."
  };
}

async function intelligenceFeedsRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);
  const device = await getLatestDevice(db, user.uid);
  const [newsResult, yieldsResult, dollarResult, sp500Result, vixResult, oilResult] = await Promise.allSettled([
    finnhubForexNews(env), treasuryYieldFeed(), fredBroadDollarIndex(),
    fredDailySeries("SP500", "S&P 500 Index"),
    fredDailySeries("VIXCLS", "CBOE Volatility Index (VIX)"),
    fredDailySeries("DCOILWTICO", "WTI Crude Oil Spot Price")
  ]);
  const news = newsResult.status === "fulfilled" ? newsResult.value :
    { status: "error", source: "Finnhub", items: [], message: String(newsResult.reason?.message || newsResult.reason) };
  const treasury = yieldsResult.status === "fulfilled" ? yieldsResult.value :
    { status: "error", source: "U.S. Treasury", message: String(yieldsResult.reason?.message || yieldsResult.reason) };
  const broadDollar = dollarResult.status === "fulfilled" ? dollarResult.value :
    { status: "error", source: "FRED", message: String(dollarResult.reason?.message || dollarResult.reason) };
  const macroSeries = {
    sp500: sp500Result.status === "fulfilled" ? sp500Result.value : { status: "error", message: String(sp500Result.reason?.message || sp500Result.reason) },
    vix: vixResult.status === "fulfilled" ? vixResult.value : { status: "error", message: String(vixResult.reason?.message || vixResult.reason) },
    wtiCrude: oilResult.status === "fulfilled" ? oilResult.value : { status: "error", message: String(oilResult.reason?.message || oilResult.reason) }
  };
  const calendar = device ? await readMt5CalendarSnapshot(db, user.uid, device) :
    { status: "no_paired_device", source: "MetaTrader 5 native economic calendar", events: [], message: "Pair the MT5 Expert Advisor before calendar events can be uploaded." };
  return json({
    success: true, readOnly: true, executionPolicy: "DEMO_ONLY", generatedAt: isoNow(),
    feeds: { forexNews: news, treasuryYields: treasury }, calendar,
    marketData: {
      status: "partial", authoritativeGoldQuote: "Paired Exness MT5 XAUUSDm",
      broadDollarIndex: broadDollar,
      macroSeries,
      comexGoldFutures: {
        status: "not_configured", source: null,
        message: "A licensed COMEX futures data entitlement is not configured. No third-party or synthetic price is substituted for broker XAUUSDm."
      }
    }
  });
}

// ------------------------------------------------------------
// READ-ONLY SEVEN-TIMEFRAME MARKET SCANNER
// Uses paired Exness MT5 candles only. Never creates trade commands.
// ------------------------------------------------------------


function nextBrokerSessionOpen(status, nowSeconds = unixNow()) {
  const sessions = Array.isArray(status?.tradingSessions) ? status.tradingSessions : [];
  const offset = number(status?.brokerUtcOffsetSeconds);
  if (!sessions.length || offset === null) return null;
  const brokerNow = new Date((nowSeconds + offset) * 1000);
  const brokerMidnight = Date.UTC(
    brokerNow.getUTCFullYear(), brokerNow.getUTCMonth(), brokerNow.getUTCDate()
  ) / 1000;
  let next = null;
  for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
    const day = (brokerNow.getUTCDay() + dayOffset) % 7;
    for (const session of sessions.filter(item => item.day === day)) {
      const from = number(session.fromSeconds);
      if (from === null || from < 0 || from >= 86400) continue;
      const candidate = brokerMidnight + dayOffset * 86400 + from - offset;
      if (candidate > nowSeconds && (next === null || candidate < next)) next = candidate;
    }
  }
  return next === null ? null : new Date(next * 1000).toISOString();
}

function getWeekendGap(candles) {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  let found = null;
  for (let i = 1; i < candles.length; i++) {
    const gapSeconds = candles[i].time - candles[i - 1].time;
    // A gap of at least 24 hours identifies a weekend or extended
    // broker-market closure without assuming the broker's server timezone.
    if (gapSeconds < 24 * 3600) continue;
    {
      found = {
        index: i,
        gapSeconds,
        previousClose: candles[i - 1].close,
        firstOpen: candles[i].open,
        gapPrice: round(candles[i].open - candles[i - 1].close, 3),
        previousCandleTime: new Date(candles[i - 1].time * 1000).toISOString(),
        firstCandleTime: new Date(candles[i].time * 1000).toISOString()
      };
    }
  }
  return found;
}


/* ------------------------------------------------------------
 * INDEPENDENT XAUUSD MARKET INTELLIGENCE
 * Read-only external feed. Never creates or queues MT5 orders.
 * Primary public source: biquote XAUUSD (indicative, non-Exness).
 * ------------------------------------------------------------ */

const EXTERNAL_GOLD_API = "https://biquote.io/api";

function normalizeExternalGoldBars(payload, timeframe) {
  const interval = intervalSeconds(timeframe);
  const raw = Array.isArray(payload?.bars) ? payload.bars : [];
  const byTime = new Map();

  for (const bar of raw) {
    if (!bar || bar.isOpen === true) continue;
    const time = toUnixSeconds(bar.openTime ?? bar.time ?? bar.timestamp);
    const open = number(bar.open);
    const high = number(bar.high);
    const low = number(bar.low);
    const close = number(bar.close);
    if (
      time === null || interval === null ||
      open === null || high === null || low === null || close === null ||
      high < low || high < Math.max(open, close) ||
      low > Math.min(open, close) ||
      time % interval !== 0
    ) continue;
    byTime.set(time, {
      time, open, high, low, close,
      volume: number(bar.tickVolume ?? bar.volume, 0),
      spread: 0,
      source: "biquote"
    });
  }

  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

function externalSwingLevels(candles, lookback = 90) {
  const sample = candles.slice(-lookback);
  const highs = [];
  const lows = [];
  for (let i = 2; i < sample.length - 2; i++) {
    const c = sample[i];
    if (
      c.high > sample[i - 1].high && c.high > sample[i - 2].high &&
      c.high >= sample[i + 1].high && c.high >= sample[i + 2].high
    ) highs.push({ price: c.high, time: c.time });
    if (
      c.low < sample[i - 1].low && c.low < sample[i - 2].low &&
      c.low <= sample[i + 1].low && c.low <= sample[i + 2].low
    ) lows.push({ price: c.low, time: c.time });
  }
  return {
    swingHigh: highs.at(-1) || null,
    previousSwingHigh: highs.at(-2) || null,
    swingLow: lows.at(-1) || null,
    previousSwingLow: lows.at(-2) || null
  };
}

function externalStructureAnalysis(candles) {
  const sample = candles.slice(-180);
  const swings = externalSwingLevels(sample, 150);
  const latest = sample.at(-1);
  const prior = sample.at(-2);
  if (!latest || !prior) {
    return {
      marketStructure: "UNAVAILABLE", trendSequence: "UNAVAILABLE",
      bos: "NONE", choch: "NONE", liquiditySweep: "NONE",
      fairValueGap: null, orderBlock: null, dealingRange: null,
      premiumDiscount: "UNAVAILABLE", swings: {}
    };
  }

  const highNow = swings.swingHigh?.price ?? null;
  const highPrev = swings.previousSwingHigh?.price ?? null;
  const lowNow = swings.swingLow?.price ?? null;
  const lowPrev = swings.previousSwingLow?.price ?? null;
  const higherHigh = highNow !== null && highPrev !== null && highNow > highPrev;
  const lowerHigh = highNow !== null && highPrev !== null && highNow < highPrev;
  const higherLow = lowNow !== null && lowPrev !== null && lowNow > lowPrev;
  const lowerLow = lowNow !== null && lowPrev !== null && lowNow < lowPrev;
  const trendSequence = higherHigh && higherLow ? "HH_HL_BULLISH" :
    lowerHigh && lowerLow ? "LH_LL_BEARISH" :
    higherHigh && lowerLow ? "EXPANDING_RANGE" :
    lowerHigh && higherLow ? "CONTRACTING_RANGE" : "MIXED_STRUCTURE";

  const priorTrend = sample.length >= 20
    ? (sample.at(-10).close > sample.at(-20).close ? "BULLISH" : "BEARISH")
    : "UNKNOWN";
  const bosUp = highNow !== null && latest.close > highNow;
  const bosDown = lowNow !== null && latest.close < lowNow;
  const bos = bosUp ? "BULLISH_BOS" : bosDown ? "BEARISH_BOS" : "NONE";
  const choch = bosUp && priorTrend === "BEARISH" ? "BULLISH_CHOCH" :
    bosDown && priorTrend === "BULLISH" ? "BEARISH_CHOCH" : "NONE";
  const liquiditySweep = highNow !== null &&
      latest.high > highNow && latest.close < highNow
    ? "BUY_SIDE_LIQUIDITY_SWEPT"
    : lowNow !== null && latest.low < lowNow && latest.close > lowNow
      ? "SELL_SIDE_LIQUIDITY_SWEPT" : "NONE";

  let fairValueGap = null;
  if (sample.length >= 3) {
    for (let i = sample.length - 1; i >= Math.max(2, sample.length - 35); i--) {
      const a = sample[i - 2], impulse = sample[i - 1], c = sample[i];
      let zone = null;
      if (c.low > a.high && impulse.close > impulse.open) {
        zone = { type: "BULLISH_FVG", low: a.high, high: c.low, formedAt: c.time };
      } else if (c.high < a.low && impulse.close < impulse.open) {
        zone = { type: "BEARISH_FVG", low: c.high, high: a.low, formedAt: c.time };
      }
      if (!zone) continue;
      const later = sample.slice(i + 1);
      const touched = later.some(bar => bar.low <= zone.high && bar.high >= zone.low);
      const fullyMitigated = zone.type === "BULLISH_FVG"
        ? later.some(bar => bar.low <= zone.low)
        : later.some(bar => bar.high >= zone.high);
      fairValueGap = {
        ...zone,
        low: round(zone.low, 3), high: round(zone.high, 3),
        status: fullyMitigated ? "MITIGATED" : touched ? "PARTIALLY_MITIGATED" : "UNMITIGATED"
      };
      break;
    }
  }

  let orderBlock = null;
  if (bosUp || bosDown) {
    const direction = bosUp ? "BULLISH" : "BEARISH";
    for (let i = sample.length - 2; i >= Math.max(0, sample.length - 12); i--) {
      const candle = sample[i];
      const opposite = direction === "BULLISH" ? candle.close < candle.open : candle.close > candle.open;
      if (!opposite) continue;
      orderBlock = {
        direction,
        low: round(candle.low, 3),
        high: round(candle.high, 3),
        formedAt: new Date(candle.time * 1000).toISOString(),
        status: sample.slice(i + 1).some(bar => bar.low <= candle.high && bar.high >= candle.low)
          ? "RETESTED" : "UNTESTED"
      };
      break;
    }
  }

  const dealingHigh = highNow;
  const dealingLow = lowNow;
  const dealingMid = dealingHigh !== null && dealingLow !== null
    ? (dealingHigh + dealingLow) / 2 : null;
  const premiumDiscount = dealingMid === null ? "UNAVAILABLE" :
    latest.close > dealingMid ? "PREMIUM" :
    latest.close < dealingMid ? "DISCOUNT" : "EQUILIBRIUM";

  return {
    marketStructure: bosUp ? "BULLISH_BREAK" : bosDown ? "BEARISH_BREAK" : trendSequence,
    trendSequence, bos, choch, liquiditySweep, fairValueGap, orderBlock,
    dealingRange: dealingMid === null ? null : {
      high: round(dealingHigh, 3), low: round(dealingLow, 3),
      equilibrium: round(dealingMid, 3)
    },
    premiumDiscount,
    swings: {
      swingHigh: highNow === null ? null : round(highNow, 3),
      previousSwingHigh: highPrev === null ? null : round(highPrev, 3),
      swingLow: lowNow === null ? null : round(lowNow, 3),
      previousSwingLow: lowPrev === null ? null : round(lowPrev, 3)
    }
  };
}

async function externalWeekendReopenIntelligenceRoute(request) {
  await requireUser(request);

  const intervals = [
    ["1m", "1m", 300],
    ["5m", "5m", 288],
    ["15m", "15m", 192],
    ["30m", "30m", 192]
  ];

  let tick;
  let frames;
  try {
    const responses = await Promise.all([
      fetchJSON(`${EXTERNAL_GOLD_API}/XAUUSD?allowStale=true`, {}, 10000),
      ...intervals.map(([, interval, limit]) =>
        fetchJSON(
          `${EXTERNAL_GOLD_API}/XAUUSD/ohlc?interval=${interval}&limit=${limit}`,
          {},
          12000
        )
      )
    ]);
    tick = responses[0];
    frames = {};
    intervals.forEach(([timeframe], index) => {
      const candles = normalizeExternalGoldBars(responses[index + 1], timeframe);
      const indicators = calculateTimeframeIndicators(
        candles,
        timeframe,
        { allowStale: true }
      );
      const latest = candles.at(-1) || null;
      const intervalSecondsValue = intervalSeconds(timeframe);
      const ageSinceClose = latest
        ? Math.max(0, unixNow() - (latest.time + intervalSecondsValue))
        : null;
      const fresh = ageSinceClose !== null &&
        ageSinceClose <= intervalSecondsValue * 3;
      frames[timeframe] = {
        candles, indicators, fresh,
        ageSeconds: ageSinceClose,
        source: responses[index + 1]?.source || "biquote"
      };
    });
  } catch (error) {
    return json({
      success: false,
      readOnly: true,
      executionPolicy: "NO_AUTOMATED_EXECUTION",
      dataSource: "biquote",
      status: "EXTERNAL_DATA_UNAVAILABLE",
      error: "Independent gold market data could not be retrieved.",
      details: error?.message || "Provider request failed.",
      generatedAt: isoNow()
    }, 502);
  }

  const generatedAt = isoNow();
  const quoteTime = toUnixSeconds(tick?.timestamp);
  const quoteAgeSeconds = quoteTime === null
    ? null
    : Math.max(0, unixNow() - quoteTime);
  const bid = number(tick?.bid);
  const ask = number(tick?.ask);
  const mid = number(tick?.mid, bid !== null && ask !== null ? (bid + ask) / 2 : null);
  const quoteFresh = tick?.stale !== true &&
    quoteAgeSeconds !== null && quoteAgeSeconds <= 120 &&
    bid !== null && ask !== null && ask >= bid && mid !== null;

  // Secondary indicative spot-price cross-check. It is deliberately not
  // treated as a broker quote and cannot independently qualify an entry.
  let secondaryQuote = null;
  try {
    const secondary = await fetchJSON("https://api.gold-api.com/price/XAU", {}, 7000);
    const secondaryPrice = number(secondary?.price);
    const secondaryTime = toUnixSeconds(secondary?.updatedAt);
    const secondaryAge = secondaryTime === null ? null : Math.max(0, unixNow() - secondaryTime);
    if (secondaryPrice !== null && secondaryPrice > 0 && secondaryAge !== null) {
      const divergencePercent = mid !== null
        ? Math.abs(secondaryPrice - mid) / mid * 100 : null;
      secondaryQuote = {
        provider: "Gold-API.com",
        price: round(secondaryPrice, 3),
        timestamp: secondary.updatedAt || null,
        ageSeconds: secondaryAge,
        fresh: secondaryAge <= 180,
        divergencePercent: divergencePercent === null ? null : round(divergencePercent, 4),
        agrees: divergencePercent !== null && divergencePercent <= 0.25
      };
    }
  } catch (error) {
    secondaryQuote = {
      provider: "Gold-API.com", available: false,
      error: String(error?.message || "Secondary quote unavailable.")
    };
  }
  const marketState = String(tick?.marketState || "unknown").toLowerCase();
  const marketOpen = marketState === "open";
  const marketClosed = marketState === "closed";

  const m1 = frames["1m"], m5 = frames["5m"];
  const m15 = frames["15m"], m30 = frames["30m"];
  const coreFrames = [m30, m15, m5];
  const coreValid = coreFrames.every(x => x.indicators.valid && x.fresh);
  const alignedBuy = coreValid &&
    coreFrames.every(x => x.indicators.trend === "BULLISH");
  const alignedSell = coreValid &&
    coreFrames.every(x => x.indicators.trend === "BEARISH");
  const alignedDirection = alignedBuy ? "BUY" : alignedSell ? "SELL" : "WAIT";

  const candidateData = Object.fromEntries(
    Object.entries(frames).map(([tf, item]) => [tf, item])
  );
  const technicalCandidate = buildTechnicalCandidate(candidateData);
  const direction = alignedDirection;
  const m1Confirmed = m1.indicators.valid && m1.fresh &&
    direction !== "WAIT" &&
    m1.indicators.trend === (direction === "BUY" ? "BULLISH" : "BEARISH");
  const latestM1 = m1.candles.at(-1) || null;
  const priorM1 = m1.candles.at(-2) || null;

  const gap = getWeekendGap(m1.candles);
  const gapIsRecent = Boolean(gap && m1.candles.length - gap.index <= 180);
  const openingCandles = gapIsRecent ? m1.candles.slice(gap.index) : [];
  const openingBars = openingCandles.length;
  const openingRangeReady = openingBars >= 15;
  const openingRange = openingRangeReady ? {
    high: round(Math.max(...openingCandles.slice(0, 15).map(c => c.high)), 3),
    low: round(Math.min(...openingCandles.slice(0, 15).map(c => c.low)), 3),
    bars: 15,
    completedAt: new Date(openingCandles[14].time * 1000).toISOString()
  } : null;

  let breakout = "NOT_READY";
  if (openingRangeReady && latestM1 && priorM1) {
    breakout = latestM1.close > openingRange.high && priorM1.close > openingRange.high
      ? "UP"
      : latestM1.close < openingRange.low && priorM1.close < openingRange.low
        ? "DOWN"
        : "NO_CONFIRMED_BREAKOUT";
  }

  const m1Atr = m1.indicators.valid ? number(m1.indicators.atr14) : null;
  const m15Atr = m15.indicators.valid ? number(m15.indicators.atr14) : null;
  const m5Indicators = m5.indicators;
  const lateEntry = direction !== "WAIT" && m5Indicators.valid &&
    m15Atr !== null && m15Atr > 0 &&
    Math.abs(m5Indicators.price - m5Indicators.ema20) > m15Atr * 1.5;
  const spread = number(tick?.spread, bid !== null && ask !== null ? ask - bid : null);
  const spreadToAtr = spread !== null && m1Atr !== null && m1Atr > 0
    ? spread / m1Atr
    : null;
  const spreadAcceptable = spreadToAtr !== null && spreadToAtr <= 0.35;
  const sourceCrossCheckPassed = secondaryQuote?.fresh === true &&
    secondaryQuote?.agrees === true;
  const sourceCrossCheckRequired = true;
  const quoteReady = quoteFresh && marketOpen && spreadAcceptable &&
    sourceCrossCheckPassed;

  const reopenWindow = gapIsRecent && openingBars <= 180;
  const expectedBreakout = direction === "BUY" ? "UP" :
    direction === "SELL" ? "DOWN" : "NONE";
  const openingBreakoutConfirmed = openingRangeReady &&
    breakout === expectedBreakout && direction !== "WAIT";
  const regularStructureConfirmed = m5.indicators.valid &&
    (direction === "BUY"
      ? m5.indicators.structure.direction === "BULLISH" || m5.indicators.structure.bullishEngulfing
      : direction === "SELL"
        ? m5.indicators.structure.direction === "BEARISH" || m5.indicators.structure.bearishEngulfing
        : false);

  const candidateApproved = technicalCandidate.signal === direction &&
    direction !== "WAIT";
  const qualified = quoteReady && coreValid && m1Confirmed &&
    candidateApproved && !lateEntry &&
    (reopenWindow
      ? openingRangeReady && openingBreakoutConfirmed
      : regularStructureConfirmed);

  const setupStage = qualified ? "CONFIRMED_ENTRY" :
    (marketClosed || !quoteFresh) ? "DATA_INVALIDATED" :
    direction !== "WAIT" && coreValid && candidateApproved && m1Confirmed
      ? "DEVELOPING_SETUP"
      : direction !== "WAIT" && coreValid
        ? "POTENTIAL_EARLY_SETUP"
        : "WAIT_FOR_ALIGNMENT";

  const entry = qualified ? (direction === "BUY" ? ask : bid) : null;
  const stopDistance = qualified && m15Atr !== null ? m15Atr * 1.2 : null;
  const stopLoss = entry !== null && stopDistance !== null
    ? (direction === "BUY" ? entry - stopDistance : entry + stopDistance)
    : null;
  const targets = entry !== null && stopLoss !== null
    ? [1, 1.5, 2].map(r => round(
        direction === "BUY"
          ? entry + stopDistance * r
          : entry - stopDistance * r,
        3
      ))
    : [null, null, null];

  const structure = externalStructureAnalysis(m5.candles);
  const blockers = [];
  if (!quoteFresh) blockers.push("External XAUUSD quote is stale or incomplete; no entry can be qualified.");
  if (!secondaryQuote?.fresh) blockers.push("Secondary spot-price cross-check is unavailable or stale; source agreement cannot be verified.");
  else if (!sourceCrossCheckPassed) blockers.push("Primary and secondary indicative gold prices diverge by more than 0.25%; wait for source agreement.");
  if (marketClosed) blockers.push("The external provider reports that the gold market is closed. Showing reference analysis only.");
  else if (!marketOpen) blockers.push("External provider has not confirmed that the market is open.");
  if (!coreValid) blockers.push("Fresh, valid M30, M15 and M5 candles are required.");
  if (!m1.indicators.valid || !m1.fresh) blockers.push("Fresh, valid M1 candles are required for entry timing.");
  if (direction === "WAIT") blockers.push("M30, M15 and M5 are not aligned in one direction.");
  if (technicalCandidate.signal !== direction) blockers.push(technicalCandidate.reason || "The technical candidate did not pass RSI and M5 structure filters.");
  if (!m1Confirmed) blockers.push("M1 has not confirmed the aligned higher-timeframe direction.");
  if (!spreadAcceptable) blockers.push("External spread is missing or excessive relative to M1 ATR.");
  if (lateEntry) blockers.push("Price is extended from M5 EMA20; do not chase the move.");
  if (reopenWindow && !openingRangeReady) blockers.push("The first 15 completed M1 candles after the reopening gap are still building.");
  if (reopenWindow && openingRangeReady && !openingBreakoutConfirmed) blockers.push("Two consecutive completed M1 closes have not confirmed a break beyond the opening range.");
  if (!reopenWindow && !regularStructureConfirmed) blockers.push("M5 candle structure does not confirm the regular-session direction.");

  const priorM30 = gapIsRecent
    ? m30.candles.filter(c => c.time < m1.candles[gap.index].time).slice(-48)
    : m30.candles.slice(-48);
  const priorSessionRange = priorM30.length ? {
    high: round(Math.max(...priorM30.map(c => c.high)), 3),
    low: round(Math.min(...priorM30.map(c => c.low)), 3),
    label: gapIsRecent ? "Pre-reopen external M30 range" : "Recent external M30 reference range"
  } : null;

  const timeframeEvidence = {};
  for (const tf of ["30m", "15m", "5m", "1m"]) {
    const item = frames[tf];
    timeframeEvidence[tf] = {
      trend: item.indicators.valid ? item.indicators.trend : "UNAVAILABLE",
      fresh: item.fresh,
      ageSeconds: item.ageSeconds,
      candleCount: item.candles.length,
      latestCandleAt: item.candles.length
        ? new Date(item.candles.at(-1).time * 1000).toISOString()
        : null,
      ema20: item.indicators.valid ? round(item.indicators.ema20, 3) : null,
      ema50: item.indicators.valid ? round(item.indicators.ema50, 3) : null,
      rsi14: item.indicators.valid ? round(item.indicators.rsi14, 2) : null,
      atr14: item.indicators.valid ? round(item.indicators.atr14, 3) : null,
      support: item.indicators.valid ? round(item.indicators.support, 3) : null,
      resistance: item.indicators.valid ? round(item.indicators.resistance, 3) : null,
      candleStructure: item.indicators.valid ? item.indicators.structure : null
    };
  }

  const score = Math.min(100,
    (coreValid ? 25 : 0) +
    (direction !== "WAIT" ? 15 : 0) +
    (candidateApproved ? 10 : 0) +
    (m1Confirmed ? 10 : 0) +
    (quoteFresh ? 10 : 0) +
    (spreadAcceptable ? 5 : 0) +
    (structure.bos !== "NONE" || structure.choch !== "NONE" ? 10 : 0) +
    (structure.liquiditySweep !== "NONE" ? 5 : 0) +
    (reopenWindow && openingRangeReady && openingBreakoutConfirmed ? 10 : 0)
  );

  return json({
    success: true,
    readOnly: true,
    executionPolicy: "NO_AUTOMATED_EXECUTION",
    symbol: "XAUUSD",
    symbolType: "EXTERNAL_SPOT_REFERENCE",
    generatedAt,
    status: qualified ? "QUALIFIED_SETUP" :
      marketClosed ? "MARKET_CLOSED_REFERENCE_ONLY" :
      marketOpen ? "WAIT_FOR_CONFIRMATION" : "SESSION_UNCONFIRMED",
    sessionStatus: marketOpen ? (reopenWindow ? "WEEKEND_REOPEN_WINDOW" : "REGULAR_SESSION") :
      marketClosed ? "MARKET_CLOSED" : "SESSION_UNKNOWN",
    brokerSessionOpen: marketOpen,
    nextOpenAt: null,
    dataSource: {
      provider: "biquote",
      quoteSource: tick?.source || "External MT5-derived indicative feed",
      quoteTimestamp: tick?.timestamp || null,
      quoteAgeSeconds,
      quoteFresh,
      marketState,
      indicative: true,
      brokerEquivalent: false,
      secondaryCrossCheck: secondaryQuote,
      crossCheckRequired: true,
      crossCheckPassed: sourceCrossCheckPassed,
      note: "External XAUUSD reference data, not the user's Exness XAUUSDm quote. Prices, spread and session boundaries can differ. Secondary spot cross-check is indicative and not an execution feed."
    },
    connection: {
      connected: true,
      quoteFresh,
      bid, ask, mid,
      spread,
      spreadToM1Atr: spreadToAtr,
      quoteAgeSeconds
    },
    weekendReopen: {
      detected: gapIsRecent,
      detectionConfidence: gapIsRecent ? "OBSERVED_IN_RETURNED_M1_HISTORY" : "NOT_PROVEN",
      historyBars: m1.candles.length,
      historyStart: m1.candles.length ? new Date(m1.candles[0].time * 1000).toISOString() : null,
      historyEnd: m1.candles.length ? new Date(m1.candles.at(-1).time * 1000).toISOString() : null,
      gap: gapIsRecent ? gap : null,
      openingBars,
      openingRange,
      breakout,
      priorSessionRange
    },
    marketDirection: direction,
    directionLabel: direction === "BUY" ? "BULLISH" :
      direction === "SELL" ? "BEARISH" : "MIXED / UNCONFIRMED",
    timeframeEvidence,
    technicalStructure: structure,
    structureDiagnostics: {
      method: "Confirmed 5-bar swing pivots; last two swing highs/lows; close-based BOS; heuristic CHoCH; FVG touch/mitigation; candidate last-opposite-candle order block; swing-range premium/discount.",
      trendSequence: structure.trendSequence,
      orderBlock: structure.orderBlock,
      dealingRange: structure.dealingRange,
      premiumDiscount: structure.premiumDiscount
    },
    openingMovement: gapIsRecent
      ? (gap.gapPrice > 0 ? "GAP_UP" : gap.gapPrice < 0 ? "GAP_DOWN" : "FLAT")
      : "NOT_DETECTED",
    openingGapPrice: gapIsRecent ? round(gap.gapPrice, 3) : null,
    openingRange,
    priorSessionRange,
    breakout,
    entryStatus: qualified ? "QUALIFIED_SETUP" :
      marketClosed ? "MARKET_CLOSED_REFERENCE_ONLY" :
      reopenWindow && !openingRangeReady ? "BUILDING_OPENING_RANGE" :
      "WAIT_FOR_CONFIRMATION",
    setupStage,
    qualified,
    entryReference: entry === null ? null : round(entry, 3),
    stopLoss: stopLoss === null ? null : round(stopLoss, 3),
    takeProfit1: targets[0],
    takeProfit2: targets[1],
    takeProfit3: targets[2],
    riskReward: qualified ? 2 : null,
    evidenceScore: score,
    blockers,
    nextStep: qualified
      ? "External-feed confluence passed. This is a read-only reference setup, not an Exness execution price or an order."
      : blockers.join(" "),
    note: "Read-only external market analysis. Uses completed XAUUSD M1/M5/M15/M30 candles, EMA20/50, RSI14, ATR14, confirmed swing pivots, HH/HL/LH/LL sequence, BOS/CHoCH heuristics, liquidity sweeps, FVG mitigation, candidate order blocks, premium/discount, opening-gap/range checks, quote freshness and a secondary indicative spot cross-check. These are rule-based heuristics, not institutional order-flow data or a validated profitable strategy. External feeds are not Exness XAUUSDm. Evidence score is not win probability. No trade command is created."
  });
}

async function weekendReopenIntelligenceRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);
  const device = await getLatestDevice(db, user.uid);
  const generatedAt = isoNow();
  if (!device) {
    return json({
      success: true, readOnly: true, executionPolicy: "DEMO_ONLY",
      status: "NO_PAIRED_DEVICE", marketDirection: "UNKNOWN",
      entryStatus: "BLOCKED", message: "Pair the MT5 EA to prepare the weekend reopening analysis."
    });
  }

  const statusTelemetry = parseStatusJson(device);
  const connection = getBrokerConnectionStatus(device);
  const sessionOpen = brokerSessionIsOpenNow(statusTelemetry);
  const nextOpenAt = sessionOpen === false
    ? nextBrokerSessionOpen(statusTelemetry)
    : null;

  const frames = {};
  for (const tf of ["1m", "5m", "15m", "30m"]) {
    const candles = await getLatestBrokerCandles(db, device, tf, tf === "30m" ? 500 : 300);
    const indicators = calculateTimeframeIndicators(candles, tf, { allowStale: true });
    const latest = candles.at(-1) || null;
    const interval = intervalSeconds(tf);
    const ageSeconds = latest ? Math.max(0, unixNow() - latest.time) : null;
    frames[tf] = {
      candles, indicators,
      fresh: ageSeconds !== null && interval !== null && ageSeconds <= interval * 3,
      ageSeconds
    };
  }

  const m1 = frames["1m"], m5 = frames["5m"], m15 = frames["15m"], m30 = frames["30m"];
  const gap = getWeekendGap(m1.candles);
  const gapIsRecent = Boolean(gap && m1.candles.length - gap.index <= 90);
  const openingCandles = gapIsRecent ? m1.candles.slice(gap.index) : [];
  const openingBars = openingCandles.length;
  const openingRangeReady = openingBars >= 15;
  const openingRange = openingRangeReady ? {
    high: round(Math.max(...openingCandles.slice(0, 15).map(c => c.high)), 3),
    low: round(Math.min(...openingCandles.slice(0, 15).map(c => c.low)), 3),
    bars: 15,
    completedAt: new Date(openingCandles[14].time * 1000).toISOString()
  } : null;

  const coreValid = [m30, m15, m5].every(x => x.indicators.valid && x.fresh);
  const coreTrends = coreValid ? [m30, m15, m5].map(x => x.indicators.trend) : [];
  const alignedBuy = coreValid && coreTrends.every(x => x === "BULLISH");
  const alignedSell = coreValid && coreTrends.every(x => x === "BEARISH");
  const direction = alignedBuy ? "BUY" : alignedSell ? "SELL" : "WAIT";
  const m1Confirms = m1.indicators.valid && m1.fresh &&
    m1.indicators.trend === (direction === "BUY" ? "BULLISH" : "BEARISH");

  const latestM1 = m1.candles.at(-1) || null;
  const priorM1 = m1.candles.at(-2) || null;
  const quoteBid = number(device.quote_bid), quoteAsk = number(device.quote_ask);
  const spreadPoints = number(statusTelemetry.spreadPoints);
  const quoteReady = connection.connected && connection.quoteFresh &&
    quoteBid !== null && quoteAsk !== null && quoteAsk >= quoteBid &&
    spreadPoints !== null && spreadPoints <= MAX_SPREAD_POINTS;

  let breakout = "NOT_READY";
  if (openingRangeReady && latestM1 && priorM1) {
    if (latestM1.close > openingRange.high && priorM1.close > openingRange.high) breakout = "UP";
    else if (latestM1.close < openingRange.low && priorM1.close < openingRange.low) breakout = "DOWN";
    else breakout = "NO_CONFIRMED_BREAKOUT";
  }

  const atrValue = m15.indicators.valid ? number(m15.indicators.atr14) : null;
  const lateEntry = direction !== "WAIT" && m5.indicators.valid && atrValue > 0 &&
    Math.abs(m5.indicators.price - m5.indicators.ema20) > atrValue * 1.5;
  const expectedBreakoutDirection = direction === "BUY" ? "UP" : direction === "SELL" ? "DOWN" : "NONE";
  const isReopenWindow = gapIsRecent && openingBars <= 90;
  const reopenConditions = sessionOpen === true && isReopenWindow &&
    openingRangeReady && breakout === expectedBreakoutDirection &&
    direction !== "WAIT" && m1Confirms && quoteReady && !lateEntry &&
    atrValue !== null && atrValue > 0;

  const regularQualified = !isReopenWindow && sessionOpen === true &&
    direction !== "WAIT" && m1Confirms && quoteReady && !lateEntry &&
    m5.indicators.valid && m5.indicators.structure &&
    (direction === "BUY"
      ? m5.indicators.structure.direction === "BULLISH" || m5.indicators.structure.bullishEngulfing
      : m5.indicators.structure.direction === "BEARISH" || m5.indicators.structure.bearishEngulfing);
  const qualified = reopenConditions || regularQualified;

  const entry = qualified ? (direction === "BUY" ? quoteAsk : quoteBid) : null;
  const stopDistance = qualified ? atrValue * 1.2 : null;
  const stopLoss = qualified ? (direction === "BUY" ? entry - stopDistance : entry + stopDistance) : null;
  const targets = qualified ? [1, 1.5, 2].map(r =>
    round(direction === "BUY" ? entry + stopDistance * r : entry - stopDistance * r, 3)
  ) : [null, null, null];

  const blockers = [];
  if (sessionOpen !== true) blockers.push(sessionOpen === false
    ? "Exness reports the XAUUSDm trading session is closed."
    : "Exact MT5 trading-session schedule is unavailable.");
  if (!connection.connected) blockers.push("MT5 heartbeat/account telemetry is not current.");
  if (!connection.quoteFresh) blockers.push("A fresh Exness quote is required.");
  if (spreadPoints === null || spreadPoints > MAX_SPREAD_POINTS) blockers.push("Spread is missing or above the configured limit.");
  if (!coreValid) blockers.push("Fresh valid M30, M15 and M5 broker candles are required.");
  if (direction === "WAIT") blockers.push("M30, M15 and M5 do not agree on one direction.");
  if (!m1Confirms) blockers.push("M1 has not confirmed the higher-timeframe direction.");
  if (isReopenWindow && !openingRangeReady) blockers.push("The first 15 completed M1 candles are still building the opening range.");
  if (isReopenWindow && openingRangeReady && breakout !== expectedBreakoutDirection) blockers.push("Two consecutive M1 closes have not confirmed a breakout in the aligned direction.");
  if (lateEntry) blockers.push("Price is extended from M5 EMA20; do not chase the move.");

  const priorSessionCandles = gapIsRecent && m30.candles.length
    ? m30.candles.slice(Math.max(0, gap.index > 0 ? m30.candles.findIndex(c => c.time >= m1.candles[gap.index - 1].time) - 48 : 0),
        Math.max(0, m30.candles.findIndex(c => c.time >= m1.candles[gap.index].time)))
    : [];
  const priorRangeCandles = priorSessionCandles.length ? priorSessionCandles : m30.candles.slice(-48);
  const priorSessionRange = priorRangeCandles.length ? {
    high: round(Math.max(...priorRangeCandles.map(c => c.high)), 3),
    low: round(Math.min(...priorRangeCandles.map(c => c.low)), 3),
    label: gapIsRecent ? "Pre-reopen broker candles (available history)" : "Recent M30 reference range"
  } : null;

  const sessionLabel = sessionOpen === true
    ? (isReopenWindow ? "WEEKEND_REOPEN_WINDOW" : "REGULAR_SESSION")
    : sessionOpen === false ? "MARKET_CLOSED" : "SESSION_UNKNOWN";
  const entryStatus = qualified ? "QUALIFIED_SETUP" :
    sessionOpen !== true ? "WAIT_MARKET_OPEN" :
    isReopenWindow && !openingRangeReady ? "BUILDING_OPENING_RANGE" :
    "WAIT_FOR_CONFIRMATION";

  return json({
    success: true, readOnly: true, executionPolicy: "DEMO_ONLY",
    symbol: SYMBOL, generatedAt, sessionStatus: sessionLabel,
    brokerSessionOpen: sessionOpen, nextOpenAt,
    connection: {
      connected: connection.connected, quoteFresh: connection.quoteFresh,
      bid: quoteBid, ask: quoteAsk, spreadPoints,
      quoteAgeSeconds: connection.quoteAgeSeconds
    },
    weekendReopen: {
      detected: gapIsRecent,
      gap: gapIsRecent ? gap : null,
      openingBars,
      openingRange,
      breakout,
      priorSessionRange
    },
    marketDirection: direction,
    directionLabel: direction === "BUY" ? "BULLISH" : direction === "SELL" ? "BEARISH" : "MIXED / UNCONFIRMED",
    timeframeEvidence: Object.fromEntries(["30m", "15m", "5m", "1m"].map(tf => {
      const item = frames[tf];
      return [tf, {
        trend: item.indicators.valid ? item.indicators.trend : "UNAVAILABLE",
        fresh: item.fresh, ageSeconds: item.ageSeconds,
        rsi14: item.indicators.valid ? round(item.indicators.rsi14, 2) : null,
        atr14: item.indicators.valid ? round(item.indicators.atr14, 3) : null,
        structure: item.indicators.valid ? item.indicators.structure : null
      }];
    })),
    openingMovement: gapIsRecent ? (gap.gapPrice > 0 ? "GAP_UP" : gap.gapPrice < 0 ? "GAP_DOWN" : "FLAT") : "NOT_DETECTED",
    openingGapPrice: gapIsRecent ? gap.gapPrice : null,
    openingRange, priorSessionRange,
    breakout, entryStatus, qualified,
    entryReference: entry === null ? null : round(entry, 3),
    stopLoss: stopLoss === null ? null : round(stopLoss, 3),
    takeProfit1: targets[0], takeProfit2: targets[1], takeProfit3: targets[2],
    riskReward: qualified ? 2 : null,
    evidenceScore: Math.min(100,
      (coreValid ? 35 : 0) + (direction !== "WAIT" ? 20 : 0) +
      (m1Confirms ? 15 : 0) + (quoteReady ? 15 : 0) +
      (isReopenWindow && openingRangeReady && breakout === expectedBreakoutDirection ? 15 : 0)),
    blockers,
    nextStep: qualified
      ? "A broker-data setup passed the opening/regular-session filters. It remains read-only and is not an order or a guarantee."
      : blockers.join(" "),
    note: "Uses Exness MT5 candles, quote and broker-reported trading sessions. The weekend gap is detected from the timestamp discontinuity between broker candles. The first 15 completed M1 candles define the opening range; two consecutive M1 closes are required beyond that range. Evidence score is not a win probability. No trade command is created."
  });
}

async function liveMultiTimeframeScanRoute(request, env) {
  const user = await requireUser(request);
  const db = requireDatabase(env);
  const device = await getLatestDevice(db, user.uid);
  if (!device) {
    return json({ success:true, readOnly:true, executionPolicy:"DEMO_ONLY",
      status:"NO_PAIRED_DEVICE", message:"Pair the MT5 Expert Advisor to scan broker candles.", timeframes:{} });
  }

  const connection = getBrokerConnectionStatus(device);
  // Scalping workflow intentionally uses only M1/M5/M15/M30.
  const frames = ["1m", "5m", "15m", "30m"];
  const timeframes = {};
  for (const timeframe of frames) {
    const candles = await getLatestBrokerCandles(db, device, timeframe, 300);
    const indicators = calculateTimeframeIndicators(candles, timeframe, { allowStale:true });
    const interval = intervalSeconds(timeframe);
    const latestTime = candles.length ? number(candles[candles.length - 1].time) : null;
    const ageSeconds = latestTime === null ? null : Math.max(0, unixNow() - latestTime);
    const fresh = ageSeconds !== null && ageSeconds <= interval * 3;
    timeframes[timeframe] = {
      timeframe, available:candles.length>0, valid:indicators.valid===true, fresh,
      ageSeconds, candleCount:candles.length, latestCandleTime:latestTime,
      trend:indicators.valid?indicators.trend:"UNAVAILABLE",
      price:indicators.valid?round(indicators.price,3):null,
      ema20:indicators.valid?round(indicators.ema20,3):null,
      ema50:indicators.valid?round(indicators.ema50,3):null,
      rsi14:indicators.valid?round(indicators.rsi14,2):null,
      atr14:indicators.valid?round(indicators.atr14,3):null,
      support:indicators.valid?round(indicators.support,3):null,
      resistance:indicators.valid?round(indicators.resistance,3):null,
      structure:indicators.valid?indicators.structure:null,
      reason:!candles.length?"No MT5 candles uploaded.":!indicators.valid?indicators.reason:!fresh?"Latest candle is stale.":"Validated broker candles."
    };
  }

  const coreFrames=["5m","15m","30m"];
  const coreReady=coreFrames.every(tf=>timeframes[tf].valid&&timeframes[tf].fresh);
  const m1=timeframes["1m"], m5=timeframes["5m"], m15=timeframes["15m"], m30=timeframes["30m"];
  const coreTrends=coreReady?coreFrames.map(tf=>timeframes[tf].trend):[];
  const bullish=coreReady&&coreTrends.every(t=>t==="BULLISH");
  const bearish=coreReady&&coreTrends.every(t=>t==="BEARISH");
  const coreAligned=bullish||bearish;
  const direction=bullish?"BUY":bearish?"SELL":"WAIT";
  const quote={
    connected:connection.connected, quoteFresh:connection.quoteFresh,
    bid:connection.bid, ask:connection.ask,
    spreadPoints:number(parseStatusJson(device).spreadPoints),
    quoteAgeSeconds:connection.quoteAgeSeconds, symbol:connection.symbol||SYMBOL
  };
  const quoteReady=quote.connected===true&&quote.quoteFresh===true&&
    number(quote.bid)!==null&&number(quote.ask)!==null&&
    number(quote.ask)>=number(quote.bid)&&
    (quote.spreadPoints!==null&&quote.spreadPoints<=MAX_SPREAD_POINTS);
  const m1Confirms=Boolean(m1.valid&&m1.fresh&&m1.trend===(direction==="BUY"?"BULLISH":"BEARISH"));
  const momentumReady=coreAligned&&
    (direction==="BUY" ? m5.rsi14>=45&&m5.rsi14<=72&&m15.rsi14>=48&&m15.rsi14<=70
                       : m5.rsi14>=28&&m5.rsi14<=55&&m15.rsi14>=30&&m15.rsi14<=52);
  const structureReady=coreAligned&&m5.structure&&
    (direction==="BUY" ? (m5.structure.direction==="BULLISH"||m5.structure.bullishEngulfing)
                       : (m5.structure.direction==="BEARISH"||m5.structure.bearishEngulfing));
  const atr=m15.valid?number(m15.atr14):null;
  const entry=quoteReady?(direction==="BUY"?number(quote.ask):number(quote.bid)):null;
  const stopDistance=atr!==null&&atr>0?atr*1.2:null;
  let stopLoss=null,tp1=null,tp2=null,tp3=null,riskReward=null;
  if(coreAligned&&entry!==null&&stopDistance!==null&&stopDistance>0){
    stopLoss=direction==="BUY"?entry-stopDistance:entry+stopDistance;
    tp1=direction==="BUY"?entry+stopDistance:entry-stopDistance;
    tp2=direction==="BUY"?entry+stopDistance*1.5:entry-stopDistance*1.5;
    tp3=direction==="BUY"?entry+stopDistance*2:entry-stopDistance*2;
    riskReward=2;
  }
  const lateEntry=coreAligned&&m5.valid&&m5.atr14>0&&
    Math.abs(m5.price-m5.ema20)>m5.atr14*1.5;
  const blockers=[];
  if(!coreReady)blockers.push("M5, M15 and M30 must all contain valid, fresh broker candles.");
  if(!coreAligned)blockers.push("M5/M15/M30 are not aligned in one direction.");
  if(!m1.valid||!m1.fresh)blockers.push("M1 entry-timing candles are missing, invalid or stale.");
  else if(!m1Confirms)blockers.push("M1 has not confirmed the M5/M15/M30 direction.");
  if(!quoteReady)blockers.push("A fresh Exness quote is required and spread must be within the configured limit.");
  if(coreAligned&&!momentumReady)blockers.push("RSI momentum is outside the scalp-entry filter.");
  if(coreAligned&&!structureReady)blockers.push("M5 candle structure has not confirmed the setup.");
  if(lateEntry)blockers.push("Price is extended from M5 EMA20; avoid chasing a late entry.");
  const qualified=coreAligned&&m1Confirms&&quoteReady&&momentumReady&&structureReady&&!lateEntry;
  const scalpDecision=qualified?direction:"WAIT";
  const confidenceScore=Math.min(100,
    (coreAligned?40:0)+(m1Confirms?25:0)+(momentumReady?20:0)+(structureReady?15:0));
  const reasons=[];
  if(coreAligned)reasons.push("M5/M15/M30 trend alignment: "+direction);
  if(m1Confirms)reasons.push("M1 confirms entry timing");
  if(momentumReady)reasons.push("RSI momentum is within the directional filter");
  if(structureReady)reasons.push("M5 candle structure supports the setup");
  if(quoteReady)reasons.push("Fresh Exness bid/ask and acceptable spread");
  const status=qualified?"SCALP_SETUP_QUALIFIED":
    !coreReady?"INCOMPLETE_SCALP_DATA":
    !coreAligned?"MIXED_SCALP_DIRECTION":
    !quoteReady?"QUOTE_OR_SPREAD_BLOCK":
    lateEntry?"ENTRY_TOO_EXTENDED":"WAIT_FOR_CONFIRMATION";

  return json({
    success:true, readOnly:true, executionPolicy:"DEMO_ONLY", generatedAt:isoNow(),
    symbol:SYMBOL, strategy:"XAUUSDm_SCALPING_M1_M5_M15_M30", status,
    marketBias:coreAligned?(direction==="BUY"?"BULLISH":"BEARISH"):"MIXED",
    scalpDecision, confidenceScore,
    confidenceMeaning:"Transparent evidence score, not a win probability and not trade permission.",
    coreReady, coreAligned, m1Confirms, momentumReady, structureReady, quoteReady, lateEntry,
    entryReference:qualified?round(entry,3):null,
    entryType:qualified?"Market reference using current ask for BUY / bid for SELL":null,
    stopLoss:qualified?round(stopLoss,3):null,
    takeProfit1:qualified?round(tp1,3):null,
    takeProfit2:qualified?round(tp2,3):null,
    takeProfit3:qualified?round(tp3,3):null,
    riskReward:qualified?riskReward:null,
    riskDistance:qualified?round(stopDistance,3):null,
    quote, timeframes, reasons, blockers,
    summary:qualified
      ?"Four-timeframe scalp conditions align. Review the displayed entry, stop and targets against the live chart before making any decision."
      :blockers.join(" "),
    note:"M30 establishes immediate direction; M15 confirms the setup; M5 checks momentum and structure; M1 times the entry. Levels are ATR-based references, not guaranteed fills. No trade command is created."
  });
}

// MAIN ROUTER
// ------------------------------------------------------------

async function handleRequest(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: CORS_HEADERS
    });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  try {
    if (method === "GET" && path === "/") {
      return json({
        success: true,
        name: "MentorForexBot",
        version: STRATEGY_VERSION,
        status: "online",
        symbol: SYMBOL,
        executionPolicy: "DEMO_ONLY",
        realExecution: false
      });
    }

    if (method === "GET" && path === "/api/health") {
      return json({
        success: true,
        status: "healthy",
        database: Boolean(env.BOT_DB),
        geminiConfigured: Boolean(env.GEMINI_API_KEY),
        strategyVersion: STRATEGY_VERSION,
        executionPolicy: "DEMO_ONLY",
        timestamp: isoNow()
      });
    }

    if (method === "GET" && path === "/api/spot") {
      return spotRoute();
    }
    
    if (method === "GET" && path === "/api/intelligence/feeds") {
      return intelligenceFeedsRoute(request, env);
    }

    if (method === "POST" && path === "/api/mt5/calendar") {
      return mt5CalendarUploadRoute(request, env);
    }

    if (method === "GET" && path === "/api/intelligence/weekend-reopen") {
      return weekendReopenIntelligenceRoute(request, env);
    }

    if (method === "GET" && path === "/api/intelligence/weekend-reopen/external") {
      return externalWeekendReopenIntelligenceRoute(request);
    }

    if (method === "GET" && path === "/api/intelligence/scan") {
      return liveMultiTimeframeScanRoute(request, env);
    }

    if (method === "POST" && path === "/api/mt5/pair-code") {
      return createPairCode(request, env);
    }

    if (method === "POST" && path === "/api/mt5/pair") {
      return mt5Pair(request, env);
    }

    if (method === "POST" && path === "/api/mt5/live-quote") {
      return mt5LiveQuoteRoute(request, env);
    }

    if (method === "GET" && path === "/api/market/live-quote") {
      return marketLiveQuoteRoute(request, env);
    }

    if (method === "POST" && path === "/api/mt5/heartbeat") {
      return mt5Heartbeat(request, env);
    }

    if (method === "POST" && path === "/api/mt5/candles") {
      return mt5UploadCandles(request, env);
    }

    if (method === "GET" && path === "/api/mt5/commands") {
      return mt5GetCommands(request, env);
    }

    if (method === "POST" && path === "/api/mt5/commands/ack") {
      return mt5AcknowledgeCommand(request, env);
    }

    if (method === "POST" && path === "/api/mt5/reports") {
      return mt5SubmitReport(request, env);
    }

    if (method === "GET" && path === "/api/mt5/devices") {
      return listDevicesRoute(request, env);
    }

    if (method === "GET" && path === "/api/bot/settings") {
      return getSettingsRoute(request, env);
    }

    if (method === "POST" && path === "/api/bot/settings") {
      return updateSettingsRoute(request, env);
    }

    if (method === "GET" && path === "/api/diagnostics") {
      return diagnosticsRoute(request, env);
    }

    if (method === "GET" && path === "/api/candles") {
      return chartRoute(request, env);
    }

    if (method === "POST" && path === "/api/chart-analysis") {
      return chartImageAnalysisRoute(request, env);
    }

    if ((method === "GET" || method === "POST") && path === "/api/analyze") {
      return analyzeRoute(request, env);
    }

    if (method === "GET" && path === "/api/analysis/history") {
      return historyRoute(request, env);
    }

    if (method === "GET" && path === "/api/automation/data-quality") {
      return automationDataQualityDiagnosticRoute(request, env);
    }

    if (method === "POST" && path === "/api/automation/run") {
      return automationCycleRoute(request, env);
    }

    return errorResponse("Endpoint not found.", 404);

  } catch (error) {
    const message = String(error?.message || error);

    if (message.startsWith("AUTH:")) {
      return errorResponse(message.slice(5), 401);
    }

    if (message.startsWith("DEVICE:")) {
      return errorResponse(message.slice(7), 401);
    }

    return errorResponse(
      message || "Internal server error.",
      500
    );
  }
}

// ------------------------------------------------------------
// CLOUDFLARE WORKER ENTRY POINT
// ------------------------------------------------------------

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env);
  },

  async scheduled(event, env, ctx) {
    const task = (async () => {
      const db = requireDatabase(env);
      const result = await db.prepare(`
        SELECT user_uid
        FROM bot_settings
        WHERE automation_enabled = 1
          AND UPPER(execution_mode) = 'DEMO'
        ORDER BY updated_at DESC
        LIMIT ?
      `).bind(MAX_SCHEDULED_USERS).all();

      const users = result.results || [];
      for (const row of users) {
        const userUid = String(row.user_uid || "");
        if (!userUid) continue;

        try {
          const device = await getLatestDevice(db, userUid);
          if (!device) continue;
          await runAutomatedTradingCycle(env, userUid, device);
        } catch (error) {
          // A failure for one user/device must not stop other scheduled cycles.
          console.error("[MFB SCHEDULED] Cycle failed:", userUid, error?.message || error);
        }
      }
    })();

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  }
};

export class LiveQuoteHub {
  constructor(state, env) { this.state = state; this.env = env; this.latestQuote = null; }
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/publish") {
      let quote; try { quote = await request.json(); } catch { quote = null; }
      if (!quote || quote.symbol !== SYMBOL || !Number.isFinite(Number(quote.bid)) ||
          !Number.isFinite(Number(quote.ask)) || Number(quote.bid) <= 0 ||
          Number(quote.ask) <= Number(quote.bid) || !Number.isFinite(Number(quote.quoteTimeMs))) {
        return json({ success: false, error: "Invalid live quote." }, 400);
      }
      if (this.latestQuote && Number(quote.quoteTimeMs) <= Number(this.latestQuote.quoteTimeMs)) {
        return json({ success: true, accepted: false, reason: "Duplicate or older quote." });
      }
      this.latestQuote = { ...quote, receivedAtMs: Date.now() };
      return json({ success: true, accepted: true, symbol: SYMBOL, receivedAtMs: this.latestQuote.receivedAtMs });
    }
    if (request.method === "GET" && url.pathname === "/latest") {
      if (!this.latestQuote) return json({ success: false, available: false, error: "Waiting for the first live MT5 tick." }, 503);
      const ageMs = Math.max(0, Date.now() - Number(this.latestQuote.quoteTimeMs));
      return json({ ...this.latestQuote, success: true, available: true, ageMs, stale: ageMs > 5000 });
    }
    return json({ success: false, error: "Live quote relay route not found." }, 404);
  }
}

// ============================================================
// END OF WORKER.JS — VERSION 1.76 + LIVE QUOTE RELAY
// ============================================================
