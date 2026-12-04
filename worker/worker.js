
const PROJECT_ID = "forexbot-d5dd6";

const FIREBASE_ISSUER =
  `https://securetoken.google.com/${PROJECT_ID}`;

const FIREBASE_JWKS =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const SPOT_URL =
  "https://xaus.com/api/v1/spot?currency=USD&unit=oz&compact=1";

const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";

const MAX_TELEMETRY_AGE_SECONDS = 120;

const BROKER_CANDLE_TIMEFRAME = "15m";
const BROKER_CANDLE_SECONDS = 900;

const MAX_CANDLE_BATCH_SIZE = 200;
const MAX_CANDLE_AGE_SECONDS = 30 * 24 * 60 * 60;
const MAX_ANALYSIS_CANDLES = 3000;

const MAX_HISTORY_ITEMS = 50;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store"
};

let jwksCache = null;
let jwksCacheTime = 0;

// ==================================================
// GENERAL UTILITIES
// ==================================================

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json"
    }
  });
}

function errorResponse(message, status = 500) {
  return json({
    success: false,
    error: message
  }, status);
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

function randomHex(bytes = 32) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));

  return [...data]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function modelList(env) {
  return [...new Set([
    env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    GEMINI_FALLBACK_MODEL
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

  return Math.floor(Date.now() / 1000) - seconds;
}

async function fetchJSON(url, timeoutMs = 15000) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs
  );

  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json"
      },
      signal: controller.signal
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

async function readJsonBody(request) {
  try {
    const body = await request.json();

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      throw new Error();
    }

    return body;
  } catch {
    throw new Error(
      "A valid JSON request body is required."
    );
  }
}

function requireDatabase(env) {
  if (!env.BOT_DB) {
    throw new Error("BOT_DB D1 binding is missing.");
  }
}

// ==================================================
// GOLD SPOT REFERENCE
// This endpoint is informational only.
// It is NOT used for broker analysis.
// ==================================================

function extractSpotPrice(data) {
  const direct = number(data?.spot_usd_oz);

  if (direct !== null && direct > 0) return direct;

  const nested = number(data?.data?.spot_usd_oz);

  if (nested !== null && nested > 0) return nested;

  const xauPrice =
    number(data?.xau?.price) ??
    number(data?.data?.xau?.price);

  if (xauPrice !== null && xauPrice > 0) {
    return xauPrice;
  }

  return null;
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
  const ageSeconds = calculateAgeSeconds(timestamp);

  const stale =
    ageSeconds === null ||
    ageSeconds < 0 ||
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
    updatedAt: new Date().toISOString(),
    ageSeconds,
    stale,
    tradableQuote: false,
    brokerFeedConnected: false,
    note: "Informational reference only. Not used by broker analysis."
  };
}

// ==================================================
// TIMEFRAME AND RANGE UTILITIES
// ==================================================

function intervalSeconds(interval) {
  return ({
    "15m": 900,
    "30m": 1800,
    "1h": 3600,
    "4h": 14400,
    "1d": 86400
  })[interval] || null;
}

function hoursForRange(range) {
  const mapping = {
    "1d": 24,
    "2d": 48,
    "5d": 120,
    "1mo": 720,
    "3mo": 720,
    "6mo": 720,
    "1y": 720
  };

  return mapping[range] || null;
}

// ==================================================
// FIREBASE AUTHENTICATION
// ==================================================

function decodeBase64Url(value) {
  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded =
    base64 + "=".repeat((4 - base64.length % 4) % 4);

  const binary = atob(padded);

  return Uint8Array.from(
    binary,
    c => c.charCodeAt(0)
  );
}

async function getFirebaseKeys(forceRefresh = false) {
  const now = Date.now();

  if (
    !forceRefresh &&
    jwksCache &&
    now - jwksCacheTime < 3600000
  ) {
    return jwksCache;
  }

  const response = await fetch(FIREBASE_JWKS);

  if (!response.ok) {
    throw new Error(
      "Could not retrieve Firebase public keys."
    );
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
    new TextDecoder().decode(
      decodeBase64Url(parts[0])
    )
  );

  const payload = JSON.parse(
    new TextDecoder().decode(
      decodeBase64Url(parts[1])
    )
  );

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error(
      "Unsupported token signing algorithm."
    );
  }

  const now = Math.floor(Date.now() / 1000);

  if (
    payload.aud !== PROJECT_ID ||
    payload.iss !== FIREBASE_ISSUER ||
    typeof payload.sub !== "string" ||
    !payload.sub ||
    payload.sub.length > 128 ||
    !Number.isFinite(payload.exp) ||
    !Number.isFinite(payload.iat) ||
    !Number.isFinite(payload.auth_time) ||
    payload.exp <= now ||
    payload.iat > now + 60 ||
    payload.auth_time > now + 60
  ) {
    throw new Error(
      "Firebase token claims are invalid or expired."
    );
  }

  let keys = await getFirebaseKeys();

  let jwk = keys.find(
    key => key.kid === header.kid
  );

  if (!jwk) {
    keys = await getFirebaseKeys(true);

    jwk = keys.find(
      key => key.kid === header.kid
    );
  }

  if (!jwk) {
    throw new Error(
      "Firebase signing key was not found."
    );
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

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    decodeBase64Url(parts[2]),
    new TextEncoder().encode(
      `${parts[0]}.${parts[1]}`
    )
  );

  if (!valid) {
    throw new Error(
      "Firebase token signature is invalid."
    );
  }

  return payload;
}

async function getAuthenticatedUser(request) {
  const authorization =
    request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    throw new Error(
      "Firebase authentication is required."
    );
  }

  return verifyFirebaseToken(
    authorization.slice(7)
  );
}

// ==================================================
// DEVICE SECURITY
// ==================================================

async function hashDeviceValue(value, env) {
  const input = new TextEncoder().encode(
    `${env.EA_SHARED_SECRET}:${value}`
  );

  const digest = await crypto.subtle.digest(
    "SHA-256",
    input
  );

  return [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function getAuthenticatedDevice(request, env) {
  requireDatabase(env);

  if (!env.EA_SHARED_SECRET) {
    throw new Error("EA_SHARED_SECRET is missing.");
  }

  const authorization =
    request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    throw new Error(
      "MT5 device token is required."
    );
  }

  const token = authorization
    .slice(7)
    .trim();

  if (!/^[a-f0-9]{64}$/i.test(token)) {
    throw new Error(
      "Invalid MT5 device token."
    );
  }

  const tokenHash = await hashDeviceValue(
    token,
    env
  );

  const device = await env.BOT_DB.prepare(`
    SELECT
      id,
      user_uid,
      device_name,
      broker,
      symbol,
      status
    FROM bot_devices
    WHERE token_hash = ?
  `).bind(tokenHash).first();

  if (
    !device ||
    device.status !== "paired"
  ) {
    throw new Error(
      "MT5 device is not paired or has been disabled."
    );
  }

  return device;
}

// ==================================================
// MT5 PAIRING
// ==================================================

async function createPairCode(request, env) {
  requireDatabase(env);

  const user = await getAuthenticatedUser(request);

  const code = randomHex(32);
  const codeHash = await hashDeviceValue(code, env);

  const id = randomHex(16);

  const expiresAt = new Date(
    Date.now() + 10 * 60 * 1000
  ).toISOString();

  await env.BOT_DB.prepare(`
    INSERT INTO device_pair_codes
      (id, user_uid, code_hash, expires_at)
    VALUES (?, ?, ?, ?)
  `).bind(
    id,
    user.sub,
    codeHash,
    expiresAt
  ).run();

  return json({
    success: true,
    pairingCode: code,
    expiresAt,
    instructions:
      "Enter this one-time code into your MT5 Expert Advisor. It expires in 10 minutes."
  });
}

async function pairMT5Device(request, env) {
  requireDatabase(env);

  const body = await readJsonBody(request);

  const code = String(body.code || "").trim();

  const deviceName = String(
    body.deviceName || "MT5 Terminal"
  ).trim();

  if (!/^[a-f0-9]{64}$/i.test(code)) {
    return errorResponse(
      "Invalid pairing code.",
      400
    );
  }

  if (!deviceName || deviceName.length > 80) {
    return errorResponse(
      "Invalid device name.",
      400
    );
  }

  const codeHash = await hashDeviceValue(
    code,
    env
  );

  const pairRecord = await env.BOT_DB.prepare(`
    UPDATE device_pair_codes
    SET used_at = CURRENT_TIMESTAMP
    WHERE code_hash = ?
      AND used_at IS NULL
      AND expires_at > ?
    RETURNING id, user_uid
  `).bind(
    codeHash,
    new Date().toISOString()
  ).first();

  if (!pairRecord) {
    return errorResponse(
      "Pairing code is invalid, expired or already used.",
      401
    );
  }

  const deviceId = randomHex(16);
  const deviceToken = randomHex(32);

  const tokenHash = await hashDeviceValue(
    deviceToken,
    env
  );

  try {
    await env.BOT_DB.prepare(`
      INSERT INTO bot_devices
        (id, user_uid, device_name, broker, symbol, status,
         token_hash, token_last4, paired_at, last_seen)
      VALUES (?, ?, ?, 'Exness', 'XAUUSDm', 'paired',
              ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).bind(
      deviceId,
      pairRecord.user_uid,
      deviceName,
      tokenHash,
      deviceToken.slice(-4)
    ).run();
  } catch {
    return errorResponse(
      "Device registration failed. Generate a new pairing code.",
      500
    );
  }

  return json({
    success: true,
    deviceId,
    deviceToken,
    broker: "Exness",
    symbol: "XAUUSDm",
    message:
      "Device paired. Save this token securely; it will not be shown again."
  });
}

// ==================================================
// MT5 BROKER CANDLE VALIDATION
// ==================================================

function validateBrokerCandle(candle, nowSeconds) {
  if (
    !candle ||
    typeof candle !== "object" ||
    Array.isArray(candle)
  ) {
    throw new Error("Invalid candle object.");
  }

  const time = toUnixSeconds(
    candle.time ?? candle.candle_time
  );

  const open = number(candle.open);
  const high = number(candle.high);
  const low = number(candle.low);
  const close = number(candle.close);

  const tickVolume = number(
    candle.tickVolume ??
    candle.tick_volume ??
    0
  );

  const spread = number(candle.spread ?? 0);

  const realVolume = number(
    candle.realVolume ??
    candle.real_volume ??
    0
  );

  if (
    time === null ||
    !Number.isInteger(time) ||
    time <= 0
  ) {
    throw new Error(
      "Candle timestamp must be a valid Unix timestamp in seconds."
    );
  }

  if (time % BROKER_CANDLE_SECONDS !== 0) {
    throw new Error(
      "Candle timestamp is not aligned to a 15-minute boundary."
    );
  }

  if (
    time + BROKER_CANDLE_SECONDS > nowSeconds
  ) {
    throw new Error(
      "Only fully closed 15-minute candles are accepted."
    );
  }

  if (
    time < nowSeconds - MAX_CANDLE_AGE_SECONDS
  ) {
    throw new Error(
      "Candle is older than the permitted 30-day history window."
    );
  }

  if (
    open === null ||
    high === null ||
    low === null ||
    close === null ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0
  ) {
    throw new Error(
      "Candle OHLC values must be positive finite numbers."
    );
  }

  if (
    high < Math.max(open, close, low) ||
    low > Math.min(open, close, high)
  ) {
    throw new Error(
      "Candle OHLC price relationships are invalid."
    );
  }

  for (const [name, value] of [
    ["tickVolume", tickVolume],
    ["spread", spread],
    ["realVolume", realVolume]
  ]) {
    if (
      value === null ||
      !Number.isInteger(value) ||
      value < 0
    ) {
      throw new Error(
        `${name} must be a non-negative integer.`
      );
    }
  }

  return {
    time,
    open,
    high,
    low,
    close,
    tickVolume,
    spread,
    realVolume
  };
}

// ==================================================
// RECEIVE MT5 BROKER CANDLES
// POST /api/mt5/candles
// ==================================================

async function mt5ReceiveCandles(request, env) {
  const device = await getAuthenticatedDevice(
    request,
    env
  );

  if (device.symbol !== "XAUUSDm") {
    return errorResponse(
      "This device is not paired to XAUUSDm.",
      403
    );
  }

  let body;

  try {
    body = await readJsonBody(request);
  } catch (error) {
    return errorResponse(error.message, 400);
  }

  const symbol = String(body.symbol || "");
  const timeframe = String(body.timeframe || "");

  const candles = body.candles;

  if (symbol !== "XAUUSDm") {
    return errorResponse(
      "Only XAUUSDm candles are accepted.",
      400
    );
  }

  if (timeframe !== BROKER_CANDLE_TIMEFRAME) {
    return errorResponse(
      "Only 15-minute candles are currently accepted.",
      400
    );
  }

  if (
    !Array.isArray(candles) ||
    candles.length < 1 ||
    candles.length > MAX_CANDLE_BATCH_SIZE
  ) {
    return errorResponse(
      `Candles must contain between 1 and ${MAX_CANDLE_BATCH_SIZE} records.`,
      400
    );
  }

  const nowSeconds = Math.floor(
    Date.now() / 1000
  );

  const validated = [];
  const seen = new Set();

  try {
    for (const candle of candles) {
      const item = validateBrokerCandle(
        candle,
        nowSeconds
      );

      if (seen.has(item.time)) continue;

      seen.add(item.time);
      validated.push(item);
    }
  } catch (error) {
    return errorResponse(error.message, 400);
  }

  if (!validated.length) {
    return errorResponse(
      "No unique valid candles were supplied.",
      400
    );
  }

  const statements = validated.map(candle =>
    env.BOT_DB.prepare(`
      INSERT INTO market_candles
        (device_id, user_uid, symbol, timeframe, candle_time,
         open, high, low, close, tick_volume, spread, real_volume,
         received_at)
      VALUES (?, ?, 'XAUUSDm', '15m', ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(device_id, symbol, timeframe, candle_time)
      DO UPDATE SET
        user_uid = excluded.user_uid,
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        tick_volume = excluded.tick_volume,
        spread = excluded.spread,
        real_volume = excluded.real_volume,
        received_at = CURRENT_TIMESTAMP
    `).bind(
      device.id,
      device.user_uid,
      candle.time,
      candle.open,
      candle.high,
      candle.low,
      candle.close,
      candle.tickVolume,
      candle.spread,
      candle.realVolume
    )
  );

  try {
    await env.BOT_DB.batch(statements);
  } catch (error) {
    return errorResponse(
      `Broker candles could not be saved: ${error.message}`,
      500
    );
  }

  const latest = validated.reduce(
    (a, b) => a.time > b.time ? a : b
  );

  return json({
    success: true,
    message: "MT5 broker candles received and stored.",
    deviceId: device.id,
    broker: device.broker,
    symbol: "XAUUSDm",
    timeframe: "15m",
    receivedCount: validated.length,
    latestCandleTime: latest.time,
    latestCandleClose: latest.close,
    receivedAt: new Date().toISOString(),
    executionAllowed: false,
    executionMode: "DISABLED"
  });
}

// ==================================================
// BROKER CONNECTION STATUS
// Always scoped to the authenticated user when supplied.
// ==================================================

async function getBrokerConnectionStatus(env, userUid = null) {
  const disconnected = {
    brokerConnection: false,
    brokerStatus: "DISCONNECTED",
    deviceId: null,
    deviceName: null,
    accountTradeMode: "UNKNOWN",
    quoteFresh: false,
    telemetryReceived: false,
    heartbeatFresh: false,
    lastSeen: null,
    quoteTime: null,
    quoteAgeSeconds: null,
    bid: null,
    ask: null,
    reason: "No recent valid MT5 telemetry was found."
  };

  if (!env.BOT_DB) return disconnected;

  try {
    const sql = userUid
      ? `
        SELECT
          id, user_uid, device_name, broker, symbol,
          status, last_seen, account_trade_mode,
          account_balance, account_equity,
          quote_bid, quote_ask, quote_time,
          symbol_trade_allowed, last_status_json
        FROM bot_devices
        WHERE user_uid = ?
          AND status = 'paired'
          AND symbol = 'XAUUSDm'
        ORDER BY last_seen DESC
        LIMIT 1
      `
      : `
        SELECT
          id, user_uid, device_name, broker, symbol,
          status, last_seen, account_trade_mode,
          account_balance, account_equity,
          quote_bid, quote_ask, quote_time,
          symbol_trade_allowed, last_status_json
        FROM bot_devices
        WHERE status = 'paired'
          AND symbol = 'XAUUSDm'
        ORDER BY last_seen DESC
        LIMIT 1
      `;

    const statement = env.BOT_DB.prepare(sql);

    const device = userUid
      ? await statement.bind(userUid).first()
      : await statement.first();

    if (!device) {
      return {
        ...disconnected,
        reason: "No paired XAUUSDm MT5 device was found."
      };
    }

    let telemetry = null;

    try {
      telemetry = device.last_status_json
        ? JSON.parse(device.last_status_json)
        : null;
    } catch {
      telemetry = null;
    }

    const lastSeenAge = calculateAgeSeconds(
      device.last_seen
    );

    const quoteAge = calculateAgeSeconds(
      device.quote_time
    );

    const heartbeatFresh =
      lastSeenAge !== null &&
      lastSeenAge >= 0 &&
      lastSeenAge <= MAX_TELEMETRY_AGE_SECONDS;

    const validBid = number(device.quote_bid);
    const validAsk = number(device.quote_ask);

    const validBalance = number(
      device.account_balance
    );

    const validEquity = number(
      device.account_equity
    );

    const telemetryReceived =
      Boolean(telemetry) &&
      device.account_trade_mode !== "UNKNOWN" &&
      validBalance !== null &&
      validBalance >= 0 &&
      validEquity !== null &&
      validEquity >= 0 &&
      validBid !== null &&
      validBid > 0 &&
      validAsk !== null &&
      validAsk >= validBid &&
      Boolean(device.quote_time);

    const quoteFresh =
      quoteAge !== null &&
      quoteAge >= 0 &&
      quoteAge <= MAX_TELEMETRY_AGE_SECONDS;

    const connected =
      heartbeatFresh &&
      telemetryReceived &&
      quoteFresh;

    let reason =
      "Fresh MT5 telemetry received and stored.";

    if (!heartbeatFresh) {
      reason =
        "The MT5 heartbeat is missing or outdated.";
    } else if (!telemetryReceived) {
      reason =
        "Account or Gold quote telemetry is incomplete.";
    } else if (!quoteFresh) {
      reason =
        "The latest MT5 Gold quote is stale.";
    }

    return {
      brokerConnection: connected,
      brokerStatus: connected
        ? "CONNECTED"
        : "DISCONNECTED",

      deviceId: device.id,
      deviceName: device.device_name,
      broker: device.broker,
      symbol: device.symbol,

      accountTradeMode:
        device.account_trade_mode || "UNKNOWN",

      quoteFresh,
      telemetryReceived,
      heartbeatFresh,

      lastSeen: device.last_seen,
      lastSeenAgeSeconds: lastSeenAge,

      quoteTime: device.quote_time,
      quoteAgeSeconds: quoteAge,

      bid: validBid,
      ask: validAsk,

      accountBalance: validBalance,
      accountEquity: validEquity,

      symbolTradeAllowed:
        device.symbol_trade_allowed === 1,

      reason
    };
  } catch (error) {
    return {
      ...disconnected,
      reason:
        `Broker status check failed: ${error.message}`
    };
  }
}

// ==================================================
// GET STORED BROKER CANDLES
// ==================================================

async function getLatestBrokerCandles(request, env) {
  requireDatabase(env);

  const user = await getAuthenticatedUser(request);

  const url = new URL(request.url);

  const requestedLimit = Number(
    url.searchParams.get("limit") || 100
  );

  const limit = Number.isFinite(requestedLimit)
    ? Math.min(
        MAX_ANALYSIS_CANDLES,
        Math.max(1, Math.floor(requestedLimit))
      )
    : 100;

  const device = await env.BOT_DB.prepare(`
    SELECT id, device_name, broker, symbol, last_seen
    FROM bot_devices
    WHERE user_uid = ?
      AND status = 'paired'
      AND symbol = 'XAUUSDm'
    ORDER BY last_seen DESC
    LIMIT 1
  `).bind(user.sub).first();

  if (!device) {
    return json({
      success: true,
      connected: false,
      count: 0,
      candles: [],
      message:
        "No paired XAUUSDm MT5 device was found."
    });
  }

  const result = await env.BOT_DB.prepare(`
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
      AND symbol = 'XAUUSDm'
      AND timeframe = '15m'
    ORDER BY candle_time DESC
    LIMIT ?
  `).bind(
    user.sub,
    device.id,
    limit
  ).all();

  const candles = (result.results || [])
    .reverse()
    .map(row => ({
      time: row.candle_time,
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      tickVolume: row.tick_volume,
      spread: row.spread,
      realVolume: row.real_volume,
      receivedAt: row.received_at,
      complete: true
    }));

  const latest = candles.length
    ? candles[candles.length - 1]
    : null;

  const ageSeconds = latest
    ? calculateAgeSeconds(latest.time)
    : null;

  const candleFeedFresh =
    ageSeconds !== null &&
    ageSeconds >= 0 &&
    ageSeconds <= BROKER_CANDLE_SECONDS * 2;

  return json({
    success: true,

    device: {
      id: device.id,
      name: device.device_name,
      broker: device.broker,
      symbol: device.symbol,
      lastSeen: device.last_seen
    },

    symbol: "XAUUSDm",
    timeframe: "15m",

    count: candles.length,
    candles,

    latestCandleTime: latest?.time ?? null,
    latestCandleClose: latest?.close ?? null,
    latestCandleAgeSeconds: ageSeconds,

    candleFeedFresh,

    brokerCandleFeedConnected:
      candles.length > 0 && candleFeedFresh,

    source: "Exness MT5 broker candles",

    executionAllowed: false,
    executionMode: "DISABLED"
  });
}

// ==================================================
// AGGREGATE REAL MT5 15-MINUTE CANDLES
// ==================================================

function aggregateBrokerCandles(
  candles,
  interval
) {
  const targetSeconds = intervalSeconds(interval);

  if (!targetSeconds) {
    throw new Error("Unsupported candle interval.");
  }

  const expectedCount =
    targetSeconds / BROKER_CANDLE_SECONDS;

  const buckets = new Map();

  for (const candle of candles) {
    const bucketTime =
      Math.floor(candle.time / targetSeconds) *
      targetSeconds;

    if (!buckets.has(bucketTime)) {
      buckets.set(bucketTime, []);
    }

    buckets.get(bucketTime).push(candle);
  }

  const output = [];

  for (const [bucketTime, items] of buckets) {
    items.sort((a, b) => a.time - b.time);

    if (items.length !== expectedCount) {
      continue;
    }

    let contiguous = true;

    for (let i = 1; i < items.length; i++) {
      if (
        items[i].time - items[i - 1].time !==
        BROKER_CANDLE_SECONDS
      ) {
        contiguous = false;
        break;
      }
    }

    if (!contiguous) continue;

    if (
      items[0].time !== bucketTime ||
      items[items.length - 1].time +
        BROKER_CANDLE_SECONDS !==
        bucketTime + targetSeconds
    ) {
      continue;
    }

    const volume = items.reduce(
      (sum, item) => sum + item.tickVolume,
      0
    );

    const realVolume = items.reduce(
      (sum, item) => sum + item.realVolume,
      0
    );

    output.push({
      time: bucketTime,
      open: items[0].open,
      high: Math.max(...items.map(c => c.high)),
      low: Math.min(...items.map(c => c.low)),
      close: items[items.length - 1].close,
      tickVolume: volume,
      realVolume,
      spread: Math.max(...items.map(c => c.spread)),
      complete: true,
      source: "Exness MT5"
    });
  }

  return output.sort(
    (a, b) => a.time - b.time
  );
}

// ==================================================
// BROKER MARKET DATA FOR ANALYSIS
// No XAUS candle fallback.
// ==================================================

async function getBrokerMarketData(
  env,
  userUid,
  interval,
  range
) {
  requireDatabase(env);

  const targetSeconds = intervalSeconds(interval);
  const hours = hoursForRange(range);

  if (!targetSeconds || !hours) {
    throw new Error(
      "Unsupported interval or historical range."
    );
  }

  const broker = await getBrokerConnectionStatus(
    env,
    userUid
  );

  if (!broker.brokerConnection) {
    return {
      success: false,
      connected: false,
      broker,
      candles: [],
      count: 0,
      usableCount: 0,
      dataStale: true,
      error: broker.reason
    };
  }

  const deviceId = broker.deviceId;

  const result = await env.BOT_DB.prepare(`
    SELECT
      candle_time,
      open,
      high,
      low,
      close,
      tick_volume,
      spread,
      real_volume
    FROM market_candles
    WHERE user_uid = ?
      AND device_id = ?
      AND symbol = 'XAUUSDm'
      AND timeframe = '15m'
    ORDER BY candle_time DESC
    LIMIT ?
  `).bind(
    userUid,
    deviceId,
    MAX_ANALYSIS_CANDLES
  ).all();

  const rawCandles = (result.results || [])
    .reverse()
    .map(row => ({
      time: Number(row.candle_time),
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      tickVolume: Number(row.tick_volume || 0),
      spread: Number(row.spread || 0),
      realVolume: Number(row.real_volume || 0),
      complete: true
    }))
    .filter(candle => (
      Number.isFinite(candle.time) &&
      Number.isFinite(candle.open) &&
      Number.isFinite(candle.high) &&
      Number.isFinite(candle.low) &&
      Number.isFinite(candle.close)
    ));

  const latestRaw = rawCandles.length
    ? rawCandles[rawCandles.length - 1]
    : null;

  const candleAge = latestRaw
    ? calculateAgeSeconds(latestRaw.time)
    : null;

  const candleFeedFresh =
    candleAge !== null &&
    candleAge >= 0 &&
    candleAge <= BROKER_CANDLE_SECONDS * 2;

  const allAggregated = aggregateBrokerCandles(
    rawCandles,
    interval
  );

  const cutoff =
    Math.floor(Date.now() / 1000) -
    hours * 3600;

  const candles = allAggregated.filter(
    candle => candle.time >= cutoff
  );

  const validCandles = candles.filter(
    validCandle
  );

  const midPrice =
    (broker.bid + broker.ask) / 2;

  const quote = {
    symbol: "XAUUSDm",
    bid: broker.bid,
    ask: broker.ask,
    price: midPrice,
    timestamp: broker.quoteTime,
    ageSeconds: broker.quoteAgeSeconds,
    fresh: broker.quoteFresh,
    source: "Exness MT5 live quote"
  };

  const dataStale =
    !broker.brokerConnection ||
    !broker.quoteFresh ||
    !candleFeedFresh;

  return {
    success: true,
    connected: broker.brokerConnection,

    symbol: "XAUUSDm",
    timeframe: interval,
    range,

    broker,
    quote,

    candles: validCandles,
    count: validCandles.length,
    usableCount: validCandles.length,

    rawM15Count: rawCandles.length,

    latestCandleTime:
      latestRaw?.time ?? null,

    latestCandleClose:
      latestRaw?.close ?? null,

    latestCandleAgeSeconds: candleAge,

    candleFeedFresh,
    quoteFresh: broker.quoteFresh,

    dataStale,

    source: "Exness MT5 broker data",
    sourceType:
      "Broker-provided closed 15-minute OHLC candles",

    volumeAvailable: true,

    coverageHours: rawCandles.length
      ? round(
          (
            rawCandles[rawCandles.length - 1].time -
            rawCandles[0].time
          ) / 3600,
          2
        )
      : 0,

    executionAllowed: false,
    executionMode: "DISABLED"
  };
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

// ==================================================
// TECHNICAL INDICATORS
// ==================================================

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let result = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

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
    const change =
      values[i] - values[i - 1];

    if (change >= 0) {
      gains += change;
    } else {
      losses -= change;
    }
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (
    let i = period + 1;
    i < values.length;
    i++
  ) {
    const change =
      values[i] - values[i - 1];

    avgGain = (
      avgGain * (period - 1) +
      Math.max(change, 0)
    ) / period;

    avgLoss = (
      avgLoss * (period - 1) +
      Math.max(-change, 0)
    ) / period;
  }

  if (avgLoss === 0) return 100;

  return 100 - 100 / (
    1 + avgGain / avgLoss
  );
}

function calculateATR(candles, period = 14) {
  if (candles.length <= period) return null;

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(
        current.high - previous.close
      ),
      Math.abs(
        current.low - previous.close
      )
    ));
  }

  const recent = ranges.slice(-period);

  return recent.reduce(
    (a, b) => a + b,
    0
  ) / recent.length;
}

// ==================================================
// BROKER TECHNICAL ANALYSIS
// ==================================================

function calculateAnalysis(
  candleData,
  interval,
  range
) {
  const usable = candleData.candles.filter(
    candle =>
      candle.complete &&
      validCandle(candle)
  );

  const closes = usable.map(
    candle => candle.close
  );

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

  const latestClose = usable.length
    ? usable[usable.length - 1].close
    : null;

  const broker = candleData.broker;
  const quote = candleData.quote;

  const trend =
    ema20 !== null && ema50 !== null
      ? ema20 > ema50
        ? "BULLISH"
        : ema20 < ema50
          ? "BEARISH"
          : "NEUTRAL"
      : "UNAVAILABLE";

  const checks = {
    brokerConnected:
      Boolean(candleData.connected),

    quoteFresh:
      Boolean(candleData.quoteFresh),

    candleFeedFresh:
      Boolean(candleData.candleFeedFresh),

    enoughCompletedCandles:
      usable.length >= 50,

    indicatorsAvailable:
      ema20 !== null &&
      ema50 !== null &&
      rsi14 !== null &&
      atr14 !== null
  };

  let action = "WAIT";

  let reason =
    "Market conditions do not meet the selected signal rules.";

  if (!Object.values(checks).every(Boolean)) {
    reason =
      "Broker connection, quote freshness, candle history or indicator checks failed. Trading signals are blocked.";
  } else if (
    trend === "BULLISH" &&
    latestClose > ema20 &&
    quote.price > ema20 &&
    rsi14 >= 50 &&
    rsi14 <= 68
  ) {
    action = "BUY";

    reason =
      "Bullish EMA alignment, broker price above EMA20 and RSI within the selected range.";
  } else if (
    trend === "BEARISH" &&
    latestClose < ema20 &&
    quote.price < ema20 &&
    rsi14 <= 50 &&
    rsi14 >= 32
  ) {
    action = "SELL";

    reason =
      "Bearish EMA alignment, broker price below EMA20 and RSI within the selected range.";
  }

  let entry = null;
  let stopLoss = null;

  let takeProfit1 = null;
  let takeProfit2 = null;
  let takeProfit3 = null;

  if (action !== "WAIT" && atr14 !== null) {
    const riskDistance = atr14 * 1.5;

    entry = action === "BUY"
      ? quote.ask
      : quote.bid;

    if (action === "BUY") {
      stopLoss = entry - riskDistance;

      takeProfit1 =
        entry + riskDistance * 2;

      takeProfit2 =
        entry + riskDistance * 3;

      takeProfit3 =
        entry + riskDistance * 4;
    } else {
      stopLoss = entry + riskDistance;

      takeProfit1 =
        entry - riskDistance * 2;

      takeProfit2 =
        entry - riskDistance * 3;

      takeProfit3 =
        entry - riskDistance * 4;
    }
  }

  const scoreChecks = [
    checks.brokerConnected,
    checks.quoteFresh,
    checks.candleFeedFresh,
    checks.enoughCompletedCandles,
    checks.indicatorsAvailable,
    trend !== "NEUTRAL" &&
      trend !== "UNAVAILABLE"
  ];

  const dataQualityScore = Math.round(
    scoreChecks.filter(Boolean).length /
    scoreChecks.length * 100
  );

  const roundedEntry = round(entry);
  const roundedStopLoss = round(stopLoss);

  const roundedTP1 = round(takeProfit1);
  const roundedTP2 = round(takeProfit2);
  const roundedTP3 = round(takeProfit3);

  return {
    success: true,

    symbol: "XAUUSDm",

    marketReference:
      "Exness MT5 live broker quote and broker-provided candles",

    brokerFeedConnected:
      Boolean(candleData.connected),

    tradableQuote:
      Boolean(candleData.quoteFresh),

    action,
    signal: action,

    reason,
    reasons: [reason],

    trend,

    entry: roundedEntry,
    stopLoss: roundedStopLoss,

    takeProfit1: roundedTP1,
    takeProfit2: roundedTP2,
    takeProfit3: roundedTP3,

    confidence: dataQualityScore,
    dataQualityScore,

    signalDetails: {
      action,

      entry: roundedEntry,
      stopLoss: roundedStopLoss,

      takeProfit1: roundedTP1,
      takeProfit2: roundedTP2,
      takeProfit3: roundedTP3,

      riskReward:
        action === "WAIT"
          ? null
          : "1:2 / 1:3 / 1:4",

      dataQualityScore,

      confidenceType:
        "Data-quality score, not probability of profit",

      executionStatus:
        "Reference analysis only. Not executable."
    },

    indicators: {
      ema20: round(ema20),
      ema50: round(ema50),

      rsi14: round(rsi14),
      atr14: round(atr14, 4),

      support: round(support),
      resistance: round(resistance),

      lastCompletedCandleClose:
        round(latestClose),

      brokerBid: round(quote.bid),
      brokerAsk: round(quote.ask),
      brokerMidPrice: round(quote.price)
    },

    brokerData: {
      broker: broker.broker,
      symbol: "XAUUSDm",

      deviceId: broker.deviceId,

      bid: broker.bid,
      ask: broker.ask,

      quoteTime: broker.quoteTime,
      quoteAgeSeconds: broker.quoteAgeSeconds,

      candleCount: candleData.count,
      rawM15Count: candleData.rawM15Count,

      latestCandleTime:
        candleData.latestCandleTime,

      latestCandleAgeSeconds:
        candleData.latestCandleAgeSeconds,

      candleFeedFresh:
        candleData.candleFeedFresh
    },

    dataIntegrity: {
      checks,

      completedCandleCount: usable.length,

      totalCandleCount: candleData.count,

      coverageHours: candleData.coverageHours,

      source: "Exness MT5",

      timeframe: interval
    },

    timeframe: interval,
    range,

    generatedAt: new Date().toISOString(),

    tradePermission: "NO_TRADE",

    executionAllowed: false,
    executionMode: "DISABLED",

    limitations: [
      "Broker analysis uses stored Exness MT5 XAUUSDm data.",
      "Only closed 15-minute broker candles are accepted.",
      "Higher timeframes are aggregated from complete consecutive 15-minute broker candles.",
      "Missing historical candles can make higher-timeframe candles unavailable.",
      "Market signals are rule-based technical observations, not guaranteed predictions.",
      "The data-quality score is not a probability of profit.",
      "Spread, slippage and execution conditions can change after analysis.",
      "Automatic trade execution is disabled."
    ]
  };
}

// ==================================================
// ANALYSIS HISTORY
// ==================================================

async function saveAnalysisHistory(
  env,
  userUid,
  analysis,
  type = "TECHNICAL"
) {
  requireDatabase(env);

  if (!userUid) {
    throw new Error(
      "Authenticated user is required to save analysis."
    );
  }

  const id = randomHex(16);

  const generatedAt =
    analysis.generatedAt ||
    new Date().toISOString();

  const signal = String(
    analysis.signal ||
    analysis.action ||
    "WAIT"
  ).toUpperCase();

  const safeSignal = [
    "BUY",
    "SELL",
    "WAIT"
  ].includes(signal)
    ? signal
    : "WAIT";

  const timeframe =
    analysis.timeframe ||
    analysis.interval ||
    null;

  const range = analysis.range || null;
  const trend = analysis.trend || null;

  await env.BOT_DB.prepare(`
    INSERT INTO analysis_history
      (id, user_uid, symbol, timeframe, "range",
       signal, trend, analysis_json, created_at)
    VALUES (?, ?, 'XAUUSDm', ?, ?, ?, ?, ?, ?)
  `).bind(
    id,
    userUid,
    timeframe,
    range,
    safeSignal,
    trend,
    JSON.stringify({
      type,
      ...analysis,
      signal: safeSignal,
      tradePermission: "NO_TRADE",
      executionAllowed: false
    }),
    generatedAt
  ).run();

  return {
    id,
    saved: true,
    createdAt: generatedAt
  };
}

async function getAnalysisHistory(request, env) {
  requireDatabase(env);

  const user = await getAuthenticatedUser(request);
  const url = new URL(request.url);

  const requestedLimit = Number(
    url.searchParams.get("limit") || 20
  );

  const limit = Number.isFinite(requestedLimit)
    ? Math.min(
        MAX_HISTORY_ITEMS,
        Math.max(1, Math.floor(requestedLimit))
      )
    : 20;

  const result = await env.BOT_DB.prepare(`
    SELECT
      id,
      symbol,
      timeframe,
      "range",
      signal,
      trend,
      analysis_json,
      created_at
    FROM analysis_history
    WHERE user_uid = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).bind(
    user.sub,
    limit
  ).all();

  const history = (result.results || []).map(row => {
    let analysis = null;

    try {
      analysis = JSON.parse(row.analysis_json);
    } catch {
      analysis = null;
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

  return json({
    success: true,
    count: history.length,
    history
  });
}

async function getAnalysisHistoryItem(
  request,
  env,
  id
) {
  requireDatabase(env);

  const user = await getAuthenticatedUser(request);

  const row = await env.BOT_DB.prepare(`
    SELECT
      id,
      symbol,
      timeframe,
      "range",
      signal,
      trend,
      analysis_json,
      created_at
    FROM analysis_history
    WHERE id = ?
      AND user_uid = ?
  `).bind(
    id,
    user.sub
  ).first();

  if (!row) {
    return errorResponse(
      "Analysis history item was not found.",
      404
    );
  }

  let analysis = null;

  try {
    analysis = JSON.parse(row.analysis_json);
  } catch {
    return errorResponse(
      "Saved analysis data could not be decoded.",
      500
    );
  }

  return json({
    success: true,
    item: {
      id: row.id,
      symbol: row.symbol,
      timeframe: row.timeframe,
      range: row.range,
      signal: row.signal,
      trend: row.trend,
      createdAt: row.created_at,
      analysis
    }
  });
}

// ==================================================
// GEMINI AI
// ==================================================

async function callGemini(
  model,
  apiKey,
  prompt
) {
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  let lastError = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          contents: [{
            parts: [{
              text: prompt
            }]
          }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 1200
          }
        })
      });

      if (response.ok) {
        const result = await response.json();

        const text = result
          ?.candidates?.[0]?.content?.parts
          ?.map(part => part.text || "")
          .join("\n")
          .trim();

        if (!text) {
          throw new Error(
            "Gemini returned an empty response."
          );
        }

        return {
          success: true,
          model,
          text
        };
      }

      const detail = await response.text();

      lastError = new Error(
        `Gemini HTTP ${response.status}: ${detail.slice(0, 250)}`
      );

      if (
        ![429, 500, 502, 503, 504].includes(
          response.status
        )
      ) {
        break;
      }
    } catch (error) {
      lastError = error;
    }

    if (attempt < 2) {
      await sleep(1000 * attempt);
    }
  }

  throw lastError ||
    new Error("Gemini request failed.");
}

async function runGemini(env, prompt) {
  if (!env.GEMINI_API_KEY) {
    throw new Error(
      "GEMINI_API_KEY secret is missing."
    );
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
        fallbackUsed: model !== models[0]
      };
    } catch (error) {
      failures.push(
        `${model}: ${error.message}`
      );
    }
  }

  throw new Error(
    "All Gemini models failed: " +
    failures.join(" | ")
  );
}

// ==================================================
// AUTHENTICATED AI ANALYSIS
// ==================================================

async function handleAI(request, env) {
  if (!env.GEMINI_API_KEY) {
    return errorResponse(
      "Gemini API key is not configured.",
      503
    );
  }

  let user;

  try {
    user = await getAuthenticatedUser(request);
  } catch (error) {
    return errorResponse(
      `Authentication failed: ${error.message}`,
      401
    );
  }

  let body;

  try {
    body = await readJsonBody(request);
  } catch (error) {
    return errorResponse(error.message, 400);
  }

  const interval = String(
    body.interval || "15m"
  );

  const range = String(
    body.range || "2d"
  );

  if (
    !intervalSeconds(interval) ||
    !hoursForRange(range)
  ) {
    return errorResponse(
      "Unsupported interval or historical range.",
      400
    );
  }

  try {
    const candleData = await getBrokerMarketData(
      env,
      user.sub,
      interval,
      range
    );

    const technicalAnalysis = calculateAnalysis(
      candleData,
      interval,
      range
    );

    const prompt = `
You are the AI interpretation component of mentor_forexbot.

The system focuses exclusively on Gold, specifically Exness XAUUSDm.

STRICT RULES:
- Use only the supplied broker technical analysis.
- Never invent prices, candles, indicators, news or economic events.
- Never claim that a disconnected broker is connected.
- Never treat external XAUS prices as Exness broker prices.
- Never recommend executing a trade.
- Trade permission is always NO_TRADE.
- Never promise profitable trades.
- Never call a data-quality score a win probability.
- Explain missing or stale data clearly.
- Automatic trade execution is disabled.

Explain:
1. Gold technical trend.
2. EMA20 and EMA50.
3. RSI and ATR.
4. Support and resistance.
5. Broker quote and candle freshness.
6. BUY, SELL or WAIT observation, if any.
7. Why execution is not authorized.
8. Risk and invalidation conditions.
9. Limitations of the available broker data.

ANALYSIS DATA:
${JSON.stringify(technicalAnalysis)}
`;

    const result = await runGemini(
      env,
      prompt
    );

    const generatedAt =
      new Date().toISOString();

    const aiAssessment = {
      type: "AI",
      symbol: "XAUUSDm",
      timeframe: interval,
      range,
      signal: technicalAnalysis.signal,
      action: technicalAnalysis.action,
      trend: technicalAnalysis.trend,
      tradePermission: "NO_TRADE",
      executionAllowed: false,
      model: result.model,
      fallbackUsed: result.fallbackUsed,
      analysis: result.text,
      technicalAnalysis,
      generatedAt
    };

    let historyRecord;

    try {
      historyRecord = await saveAnalysisHistory(
        env,
        user.sub,
        aiAssessment,
        "AI"
      );
    } catch (historyError) {
      return json({
        success: true,
        model: result.model,
        fallbackUsed: result.fallbackUsed,
        enforcedAction: technicalAnalysis.action,
        tradePermission: "NO_TRADE",
        analysis: result.text,
        technicalAnalysis,
        generatedAt,
        historySaved: false,
        historyError: historyError.message
      });
    }

    return json({
      success: true,
      model: result.model,
      fallbackUsed: result.fallbackUsed,
      enforcedAction: technicalAnalysis.action,
      tradePermission: "NO_TRADE",
      executionAllowed: false,
      analysis: result.text,
      technicalAnalysis,
      generatedAt,
      historySaved: true,
      historyId: historyRecord.id
    });
  } catch (error) {
    return errorResponse(
      error.message,
      503
    );
  }
}

// ==================================================
// MT5 HEARTBEAT AND TELEMETRY
// ==================================================

async function mt5Heartbeat(request, env) {
  const device = await getAuthenticatedDevice(
    request,
    env
  );

  let body;

  try {
    body = await readJsonBody(request);
  } catch (error) {
    return errorResponse(error.message, 400);
  }

  const allowedModes = [
    "DEMO",
    "REAL",
    "CONTEST",
    "UNKNOWN"
  ];

  const accountTradeMode = String(
    body.accountTradeMode || "UNKNOWN"
  ).toUpperCase();

  if (!allowedModes.includes(accountTradeMode)) {
    return errorResponse(
      "Invalid account trade mode.",
      400
    );
  }

  const accountCurrency =
    body.accountCurrency == null
      ? null
      : String(body.accountCurrency)
          .trim()
          .toUpperCase();

  if (
    accountCurrency !== null &&
    !/^[A-Z]{3,8}$/.test(accountCurrency)
  ) {
    return errorResponse(
      "Invalid account currency.",
      400
    );
  }

  const numericFields = [
    "accountBalance",
    "accountEquity",
    "bid",
    "ask",
    "digits",
    "point",
    "tickSize",
    "tickValue",
    "volumeMin",
    "volumeMax",
    "volumeStep",
    "stopsLevel",
    "freezeLevel",
    "spreadPoints"
  ];

  const values = {};

  for (const field of numericFields) {
    const raw = body[field];

    values[field] =
      raw === undefined || raw === null
        ? null
        : number(raw);

    if (
      raw !== undefined &&
      raw !== null &&
      values[field] === null
    ) {
      return errorResponse(
        `Invalid numeric field: ${field}`,
        400
      );
    }
  }

  if (
    values.accountBalance !== null &&
    values.accountBalance < 0
  ) {
    return errorResponse(
      "Invalid account balance.",
      400
    );
  }

  if (
    values.accountEquity !== null &&
    values.accountEquity < 0
  ) {
    return errorResponse(
      "Invalid account equity.",
      400
    );
  }

  if (
    values.bid !== null &&
    values.bid <= 0
  ) {
    return errorResponse(
      "Invalid Gold Bid price.",
      400
    );
  }

  if (
    values.ask !== null &&
    values.ask <= 0
  ) {
    return errorResponse(
      "Invalid Gold Ask price.",
      400
    );
  }

  if (
    values.bid !== null &&
    values.ask !== null &&
    values.ask < values.bid
  ) {
    return errorResponse(
      "Gold Ask cannot be below Bid.",
      400
    );
  }

  let quoteTime = null;
  let quoteAgeSeconds = null;

  if (
    body.quoteTime !== undefined &&
    body.quoteTime !== null
  ) {
    quoteTime = String(body.quoteTime).trim();

    const parsedTime = Date.parse(quoteTime);

    if (!Number.isFinite(parsedTime)) {
      return errorResponse(
        "Invalid quote timestamp.",
        400
      );
    }

    quoteAgeSeconds = Math.floor(
      (Date.now() - parsedTime) / 1000
    );

    if (quoteAgeSeconds < -60) {
      return errorResponse(
        "Quote timestamp is in the future.",
        400
      );
    }
  }

  const symbol = String(
    body.symbol || device.symbol
  );

  if (
    symbol !== "XAUUSDm" ||
    symbol !== device.symbol
  ) {
    return errorResponse(
      "Only the paired XAUUSDm symbol is accepted.",
      400
    );
  }

  const symbolTradeAllowed =
    body.symbolTradeAllowed === true;

  const accountCompany = String(
    body.accountCompany ||
    body.broker ||
    ""
  ).slice(0, 100);

  const accountServer = String(
    body.accountServer ||
    body.server ||
    ""
  ).slice(0, 100);

  const telemetry = {
    accountTradeMode,
    accountCurrency,
    accountBalance: values.accountBalance,
    accountEquity: values.accountEquity,
    accountCompany,
    accountServer,
    symbol,
    symbolTradeAllowed,
    bid: values.bid,
    ask: values.ask,
    quoteTime,
    quoteAgeSeconds,
    digits: values.digits,
    point: values.point,
    tickSize: values.tickSize,
    tickValue: values.tickValue,
    volumeMin: values.volumeMin,
    volumeMax: values.volumeMax,
    volumeStep: values.volumeStep,
    stopsLevel: values.stopsLevel,
    freezeLevel: values.freezeLevel,
    spreadPoints: values.spreadPoints,
    receivedAt: new Date().toISOString()
  };

  const telemetryReceived =
    telemetry.accountTradeMode !== "UNKNOWN" &&
    telemetry.accountBalance !== null &&
    telemetry.accountEquity !== null &&
    telemetry.bid !== null &&
    telemetry.ask !== null &&
    telemetry.quoteTime !== null;

  const quoteFresh =
    quoteAgeSeconds !== null &&
    quoteAgeSeconds >= 0 &&
    quoteAgeSeconds <= MAX_TELEMETRY_AGE_SECONDS;

  const telemetryStatus =
    !telemetryReceived
      ? "INCOMPLETE"
      : quoteFresh
        ? "RECEIVED"
        : "STALE_QUOTE";

  const update = await env.BOT_DB.prepare(`
    UPDATE bot_devices
    SET
      last_seen = CURRENT_TIMESTAMP,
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
      AND status = 'paired'
  `).bind(
    telemetry.accountTradeMode,
    telemetry.accountCurrency,
    telemetry.accountBalance,
    telemetry.accountEquity,
    telemetry.bid,
    telemetry.ask,
    telemetry.quoteTime,
    symbolTradeAllowed ? 1 : 0,
    JSON.stringify(telemetry),
    device.id,
    device.user_uid
  ).run();

  if (
    !update.meta ||
    update.meta.changes !== 1
  ) {
    return errorResponse(
      "Telemetry could not be saved for the paired device.",
      500
    );
  }

  const settings = await env.BOT_DB.prepare(`
    SELECT
      automation_enabled,
      execution_mode,
      risk_percent,
      daily_loss_limit_percent,
      max_open_positions,
      minimum_risk_reward
    FROM bot_settings
    WHERE user_uid = ?
  `).bind(device.user_uid).first();

  const connection = await getBrokerConnectionStatus(
    env,
    device.user_uid
  );

  return json({
    success: true,

    connected: connection.brokerConnection,

    brokerConnection: connection.brokerConnection,
    brokerStatus: connection.brokerStatus,

    connectionReason: connection.reason,

    deviceId: device.id,
    broker: device.broker,
    symbol: device.symbol,

    telemetryReceived,
    telemetryStatus,
    quoteFresh,

    account: {
      tradeMode: telemetry.accountTradeMode,
      currency: telemetry.accountCurrency,
      balance: telemetry.accountBalance,
      equity: telemetry.accountEquity,
      company: telemetry.accountCompany,
      server: telemetry.accountServer
    },

    market: {
      symbol: telemetry.symbol,
      bid: telemetry.bid,
      ask: telemetry.ask,
      quoteTime: telemetry.quoteTime,
      quoteAgeSeconds,
      symbolTradeAllowed,
      spreadPoints: telemetry.spreadPoints
    },

    symbolSpecifications: {
      digits: telemetry.digits,
      point: telemetry.point,
      tickSize: telemetry.tickSize,
      tickValue: telemetry.tickValue,
      volumeMin: telemetry.volumeMin,
      volumeMax: telemetry.volumeMax,
      volumeStep: telemetry.volumeStep,
      stopsLevel: telemetry.stopsLevel,
      freezeLevel: telemetry.freezeLevel
    },

    automationEnabled: false,
    executionMode: "DISABLED",
    executionAllowed: false,

    settings: settings || {
      automation_enabled: 0,
      execution_mode: "DISABLED",
      risk_percent: 0.25,
      daily_loss_limit_percent: 1.5,
      max_open_positions: 1,
      minimum_risk_reward: 1.5
    },

    serverTime: new Date().toISOString()
  });
}

// ==================================================
// MT5 COMMAND POLLING
// ==================================================

async function mt5GetCommands(request, env) {
  const device = await getAuthenticatedDevice(
    request,
    env
  );

  const now = new Date().toISOString();

  await env.BOT_DB.prepare(`
    UPDATE trade_commands
    SET status = 'EXPIRED'
    WHERE device_id = ?
      AND status = 'PENDING'
      AND expires_at <= ?
  `).bind(
    device.id,
    now
  ).run();

  return json({
    success: true,
    command: null,
    executionAllowed: false,
    executionMode: "DISABLED"
  });
}

async function mt5AcknowledgeCommand(request, env) {
  const device = await getAuthenticatedDevice(
    request,
    env
  );

  const body = await readJsonBody(request);

  const commandId = String(
    body.commandId || ""
  );

  const status = String(
    body.status || ""
  ).toUpperCase();

  if (!/^[a-f0-9]{32}$/i.test(commandId)) {
    return errorResponse(
      "Invalid command ID.",
      400
    );
  }

  if (
    !["RECEIVED", "COMPLETED", "FAILED"].includes(status)
  ) {
    return errorResponse(
      "Invalid acknowledgement status.",
      400
    );
  }

  const resultText =
    body.result === undefined
      ? null
      : JSON.stringify(body.result).slice(0, 5000);

  const update = await env.BOT_DB.prepare(`
    UPDATE trade_commands
    SET
      status = ?,
      acknowledged_at = CASE
        WHEN ? = 'RECEIVED'
        THEN CURRENT_TIMESTAMP
        ELSE acknowledged_at
      END,
      completed_at = CASE
        WHEN ? IN ('COMPLETED', 'FAILED')
        THEN CURRENT_TIMESTAMP
        ELSE completed_at
      END,
      result = COALESCE(?, result)
    WHERE id = ?
      AND device_id = ?
      AND user_uid = ?
      AND status IN ('PENDING', 'RECEIVED')
  `).bind(
    status,
    status,
    status,
    resultText,
    commandId,
    device.id,
    device.user_uid
  ).run();

  if (
    !update.meta ||
    update.meta.changes !== 1
  ) {
    return errorResponse(
      "Command not found or no longer awaiting acknowledgement.",
      404
    );
  }

  return json({
    success: true,
    commandId,
    status
  });
}

// ==================================================
// MT5 TRADE REPORTS
// ==================================================

async function mt5SubmitReport(request, env) {
  const device = await getAuthenticatedDevice(
    request,
    env
  );

  const body = await readJsonBody(request);

  const symbol = String(
    body.symbol || ""
  );

  const direction = String(
    body.direction || ""
  ).toUpperCase();

  const status = String(
    body.status || ""
  ).toUpperCase();

  if (symbol !== "XAUUSDm") {
    return errorResponse(
      "Only XAUUSDm reports are accepted.",
      400
    );
  }

  if (!["BUY", "SELL"].includes(direction)) {
    return errorResponse(
      "Invalid trade direction.",
      400
    );
  }

  if (
    !["OPEN", "CLOSED", "REJECTED", "FAILED"].includes(status)
  ) {
    return errorResponse(
      "Invalid trade report status.",
      400
    );
  }

  const fields = [
    "volume",
    "entryPrice",
    "stopLoss",
    "takeProfit",
    "exitPrice",
    "profit"
  ];

  const values = {};

  for (const field of fields) {
    const raw = body[field];

    values[field] =
      raw === null || raw === undefined
        ? null
        : number(raw);

    if (
      raw !== null &&
      raw !== undefined &&
      values[field] === null
    ) {
      return errorResponse(
        `Invalid numeric field: ${field}`,
        400
      );
    }
  }

  const reportId = randomHex(16);

  await env.BOT_DB.prepare(`
    INSERT INTO trade_reports
      (id, user_uid, device_id, command_id, broker_ticket,
       symbol, direction, volume, entry_price, stop_loss,
       take_profit, exit_price, profit, status, report_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    reportId,
    device.user_uid,
    device.id,
    body.commandId
      ? String(body.commandId).slice(0, 100)
      : null,
    body.brokerTicket
      ? String(body.brokerTicket).slice(0, 100)
      : null,
    symbol,
    direction,
    values.volume,
    values.entryPrice,
    values.stopLoss,
    values.takeProfit,
    values.exitPrice,
    values.profit,
    status,
    JSON.stringify(body).slice(0, 10000)
  ).run();

  return json({
    success: true,
    reportId
  });
}

// ==================================================
// DEVICE LIST
// ==================================================

async function listMT5Devices(request, env) {
  requireDatabase(env);

  const user = await getAuthenticatedUser(request);

  const result = await env.BOT_DB.prepare(`
    SELECT
      id,
      device_name,
      broker,
      symbol,
      status,
      last_seen,
      paired_at,
      token_last4,
      account_trade_mode,
      account_currency,
      account_balance,
      account_equity,
      quote_bid,
      quote_ask,
      quote_time,
      symbol_trade_allowed,
      last_status_json
    FROM bot_devices
    WHERE user_uid = ?
    ORDER BY created_at DESC
  `).bind(user.sub).all();

  const devices = (result.results || []).map(
    device => {
      let telemetry = null;

      try {
        telemetry = device.last_status_json
          ? JSON.parse(device.last_status_json)
          : null;
      } catch {
        telemetry = null;
      }

      const quoteAgeSeconds =
        calculateAgeSeconds(device.quote_time);

      const lastSeenAgeSeconds =
        calculateAgeSeconds(device.last_seen);

      return {
        ...device,
        telemetry,
        quoteAgeSeconds,
        lastSeenAgeSeconds,

        quoteFresh:
          quoteAgeSeconds !== null &&
          quoteAgeSeconds >= 0 &&
          quoteAgeSeconds <= MAX_TELEMETRY_AGE_SECONDS,

        heartbeatFresh:
          lastSeenAgeSeconds !== null &&
          lastSeenAgeSeconds >= 0 &&
          lastSeenAgeSeconds <= MAX_TELEMETRY_AGE_SECONDS
      };
    }
  );

  return json({
    success: true,
    devices
  });
}

// ==================================================
// BOT SETTINGS
// ==================================================

async function getBotSettings(request, env) {
  requireDatabase(env);

  const user = await getAuthenticatedUser(request);

  const settings = await env.BOT_DB.prepare(`
    SELECT
      automation_enabled,
      execution_mode,
      risk_percent,
      daily_loss_limit_percent,
      max_open_positions,
      minimum_risk_reward,
      updated_at
    FROM bot_settings
    WHERE user_uid = ?
  `).bind(user.sub).first();

  return json({
    success: true,

    settings: settings || {
      automation_enabled: 0,
      execution_mode: "DISABLED",
      risk_percent: 0.25,
      daily_loss_limit_percent: 1.5,
      max_open_positions: 1,
      minimum_risk_reward: 1.5
    },

    executionAllowed: false
  });
}

async function updateBotSettings(request, env) {
  requireDatabase(env);

  const user = await getAuthenticatedUser(request);
  const body = await readJsonBody(request);

  const risk = number(
    body.risk_percent ?? 0.25
  );

  const dailyLoss = number(
    body.daily_loss_limit_percent ?? 1.5
  );

  const maxPositions = number(
    body.max_open_positions ?? 1
  );

  const minimumRR = number(
    body.minimum_risk_reward ?? 1.5
  );

  if (
    risk === null ||
    risk <= 0 ||
    risk > 0.5 ||
    dailyLoss === null ||
    dailyLoss <= 0 ||
    dailyLoss > 2 ||
    maxPositions !== 1 ||
    minimumRR === null ||
    minimumRR < 1.5 ||
    minimumRR > 10
  ) {
    return errorResponse(
      "Settings outside the permitted conservative configuration.",
      400
    );
  }

  await env.BOT_DB.prepare(`
    INSERT INTO bot_settings
      (user_uid, automation_enabled, execution_mode,
       risk_percent, daily_loss_limit_percent,
       max_open_positions, minimum_risk_reward, updated_at)
    VALUES (?, 0, 'DISABLED', ?, ?, 1, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_uid) DO UPDATE SET
      automation_enabled = 0,
      execution_mode = 'DISABLED',
      risk_percent = excluded.risk_percent,
      daily_loss_limit_percent = excluded.daily_loss_limit_percent,
      max_open_positions = 1,
      minimum_risk_reward = excluded.minimum_risk_reward,
      updated_at = CURRENT_TIMESTAMP
  `).bind(
    user.sub,
    risk,
    dailyLoss,
    minimumRR
  ).run();

  return json({
    success: true,
    executionAllowed: false,
    message:
      "Settings saved. Automated execution remains disabled."
  });
}

// ==================================================
// DIAGNOSTICS
// Authenticated only.
// ==================================================

async function getDiagnostics(
  env,
  request,
  userUid
) {
  const checks = [];

  function addCheck(name, status, details) {
    checks.push({
      name,
      status,
      details
    });
  }

  addCheck(
    "Firebase authentication",
    "PASS",
    "Authenticated Firebase user supplied."
  );

  addCheck(
    "D1 database",
    env.BOT_DB ? "PASS" : "FAIL",
    env.BOT_DB
      ? "Existing BOT_DB binding is available."
      : "BOT_DB binding is missing."
  );

  const broker = await getBrokerConnectionStatus(
    env,
    userUid
  );

  addCheck(
    "Exness broker connection",
    broker.brokerConnection
      ? "PASS"
      : "WARNING",
    {
      brokerStatus: broker.brokerStatus,
      quoteFresh: broker.quoteFresh,
      heartbeatFresh: broker.heartbeatFresh,
      telemetryReceived: broker.telemetryReceived,
      quoteAgeSeconds: broker.quoteAgeSeconds,
      reason: broker.reason
    }
  );

  if (broker.deviceId && env.BOT_DB) {
    try {
      const latest = await env.BOT_DB.prepare(`
        SELECT candle_time, close, received_at
        FROM market_candles
        WHERE user_uid = ?
          AND device_id = ?
          AND symbol = 'XAUUSDm'
          AND timeframe = '15m'
        ORDER BY candle_time DESC
        LIMIT 1
      `).bind(
        userUid,
        broker.deviceId
      ).first();

      const ageSeconds = latest
        ? calculateAgeSeconds(latest.candle_time)
        : null;

      const fresh =
        ageSeconds !== null &&
        ageSeconds >= 0 &&
        ageSeconds <= BROKER_CANDLE_SECONDS * 2;

      addCheck(
        "Exness broker candles",
        fresh ? "PASS" : "WARNING",
        {
          received: Boolean(latest),
          latestCandleTime:
            latest?.candle_time ?? null,
          latestClose:
            latest?.close ?? null,
          ageSeconds,
          fresh
        }
      );
    } catch (error) {
      addCheck(
        "Exness broker candles",
        "FAIL",
        error.message
      );
    }
  } else {
    addCheck(
      "Exness broker candles",
      "WARNING",
      "No connected paired MT5 device is available."
    );
  }

  addCheck(
    "Gemini AI",
    env.GEMINI_API_KEY
      ? "CONFIGURED"
      : "WARNING",
    env.GEMINI_API_KEY
      ? "Gemini API key secret is configured."
      : "GEMINI_API_KEY secret is missing."
  );

  if (
    new URL(request.url).searchParams.get("deep") === "1"
  ) {
    try {
      const result = await runGemini(
        env,
        "Reply with the single word OK."
      );

      addCheck(
        "Gemini live test",
        "PASS",
        {
          respondingModel: result.model,
          fallbackUsed: result.fallbackUsed
        }
      );
    } catch (error) {
      addCheck(
        "Gemini live test",
        "FAIL",
        error.message
      );
    }
  }

  addCheck(
    "Trade execution",
    "INFO",
    "Execution remains disabled. No trade commands are authorized."
  );

  const failure = checks.some(
    check => check.status === "FAIL"
  );

  const warning = checks.some(
    check => check.status === "WARNING"
  );

  return {
    success: true,
    service: "mentor_forexbot",

    overall: failure
      ? "FAIL"
      : warning
        ? "WARNING"
        : "PASS",

    brokerConnection: broker.brokerConnection,

    testedAt: new Date().toISOString(),

    checks,

    tradingPermission: "NO_TRADE",
    executionAllowed: false
  };
}

// ==================================================
// MAIN CLOUDFLARE WORKER
// ==================================================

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
      // ------------------------------------------
      // PUBLIC HEALTH
      // Does not expose account details or device IDs.
      // ------------------------------------------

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

          d1Configured: Boolean(env.BOT_DB),

          deviceSecretConfigured:
            Boolean(env.EA_SHARED_SECRET),

          aiConfigured:
            Boolean(env.GEMINI_API_KEY),

          aiPrimaryModel:
            env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,

          aiFallbackModel:
            GEMINI_FALLBACK_MODEL,

          brokerCandleTimeframe:
            BROKER_CANDLE_TIMEFRAME,

          maximumHistoricalCoverageDays: 30,

          candleProvider:
            "Exness MT5 broker candles",

          analysisProvider:
            "Exness MT5 live quote and broker candles",

          brokerTelemetryEndpoint:
            "/api/mt5/heartbeat",

          brokerCandleUploadEndpoint:
            "/api/mt5/candles",

          brokerCandleReadEndpoint:
            "/api/mt5/candles/latest",

          authentication:
            "Firebase ID token and paired MT5 device token",

          execution:
            "Disabled. No trade execution is authorized."
        });
      }

      // ------------------------------------------
      // AUTHENTICATED DIAGNOSTICS
      // ------------------------------------------

      if (
        path === "/api/diagnostics" &&
        request.method === "GET"
      ) {
        try {
          const user = await getAuthenticatedUser(request);

          return json(
            await getDiagnostics(
              env,
              request,
              user.sub
            )
          );
        } catch (error) {
          return errorResponse(
            `Authentication failed: ${error.message}`,
            401
          );
        }
      }

      // ------------------------------------------
      // EXTERNAL GOLD SPOT REFERENCE
      // Not used by technical analysis.
      // ------------------------------------------

      if (
        path === "/api/spot" &&
        request.method === "GET"
      ) {
        return json(await getSpot());
      }

      // ------------------------------------------
      // BROKER CANDLES
      // Firebase authentication required.
      // ------------------------------------------

      if (
        path === "/api/candles" &&
        request.method === "GET"
      ) {
        const user = await getAuthenticatedUser(request);

        const interval =
          url.searchParams.get("interval") || "15m";

        const range =
          url.searchParams.get("range") || "5d";

        const data = await getBrokerMarketData(
          env,
          user.sub,
          interval,
          range
        );

        return json(data);
      }

      // ------------------------------------------
      // BROKER TECHNICAL ANALYSIS
      // Firebase authentication required.
      // ------------------------------------------

      if (
        path === "/api/analyze" &&
        request.method === "GET"
      ) {
        const user = await getAuthenticatedUser(request);

        const interval =
          url.searchParams.get("interval") || "15m";

        const range =
          url.searchParams.get("range") || "5d";

        if (
          !intervalSeconds(interval) ||
          !hoursForRange(range)
        ) {
          return errorResponse(
            "Unsupported interval or historical range.",
            400
          );
        }

        const candleData = await getBrokerMarketData(
          env,
          user.sub,
          interval,
          range
        );

        const analysis = calculateAnalysis(
          candleData,
          interval,
          range
        );

        let historySaved = false;
        let historyId = null;

        try {
          const saved = await saveAnalysisHistory(
            env,
            user.sub,
            analysis,
            "TECHNICAL"
          );

          historySaved = true;
          historyId = saved.id;
        } catch (historyError) {
          return json({
            ...analysis,
            historySaved: false,
            historyError: historyError.message
          });
        }

        return json({
          ...analysis,
          historySaved,
          historyId
        });
      }

      // ------------------------------------------
      // ANALYSIS HISTORY
      // ------------------------------------------

      if (
        path === "/api/analysis/history" &&
        request.method === "GET"
      ) {
        try {
          return await getAnalysisHistory(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      const historyItemMatch = path.match(
        /^\/api\/analysis\/history\/([a-f0-9]{32})$/i
      );

      if (
        historyItemMatch &&
        request.method === "GET"
      ) {
        try {
          return await getAnalysisHistoryItem(
            request,
            env,
            historyItemMatch[1]
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      // ------------------------------------------
      // GEMINI AI
      // ------------------------------------------

      if (
        path === "/api/ai" &&
        request.method === "POST"
      ) {
        return await handleAI(
          request,
          env
        );
      }

      // ------------------------------------------
      // MT5 PAIRING
      // ------------------------------------------

      if (
        path === "/api/mt5/pair-code" &&
        request.method === "POST"
      ) {
        try {
          return await createPairCode(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      if (
        path === "/api/mt5/pair" &&
        request.method === "POST"
      ) {
        try {
          return await pairMT5Device(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            400
          );
        }
      }

      // ------------------------------------------
      // MT5 DEVICE LIST
      // ------------------------------------------

      if (
        path === "/api/mt5/devices" &&
        request.method === "GET"
      ) {
        try {
          return await listMT5Devices(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      // ------------------------------------------
      // MT5 HEARTBEAT
      // ------------------------------------------

      if (
        path === "/api/mt5/heartbeat" &&
        request.method === "POST"
      ) {
        try {
          return await mt5Heartbeat(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      // ------------------------------------------
      // MT5 CANDLE UPLOAD
      // ------------------------------------------

      if (
        path === "/api/mt5/candles" &&
        request.method === "POST"
      ) {
        try {
          return await mt5ReceiveCandles(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      // ------------------------------------------
      // MT5 CANDLE RETRIEVAL
      // ------------------------------------------

      if (
        path === "/api/mt5/candles/latest" &&
        request.method === "GET"
      ) {
        try {
          return await getLatestBrokerCandles(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      // ------------------------------------------
      // MT5 COMMANDS
      // ------------------------------------------

      if (
        path === "/api/mt5/commands" &&
        request.method === "GET"
      ) {
        try {
          return await mt5GetCommands(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      if (
        path === "/api/mt5/commands/ack" &&
        request.method === "POST"
      ) {
        try {
          return await mt5AcknowledgeCommand(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      // ------------------------------------------
      // MT5 TRADE REPORTS
      // ------------------------------------------

      if (
        path === "/api/mt5/reports" &&
        request.method === "POST"
      ) {
        try {
          return await mt5SubmitReport(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      // ------------------------------------------
      // BOT SETTINGS
      // ------------------------------------------

      if (
        path === "/api/bot/settings" &&
        request.method === "GET"
      ) {
        try {
          return await getBotSettings(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            401
          );
        }
      }

      if (
        path === "/api/bot/settings" &&
        request.method === "POST"
      ) {
        try {
          return await updateBotSettings(
            request,
            env
          );
        } catch (error) {
          return errorResponse(
            error.message,
            400
          );
        }
      }

      return errorResponse(
        "Endpoint not found.",
        404
      );

    } catch (error) {
      return errorResponse(
        error.message || "Internal server error.",
        500
      );
    }
  }
};
