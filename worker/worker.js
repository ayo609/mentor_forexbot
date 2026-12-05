const PROJECT_ID = "forexbot-d5dd6";
const FIREBASE_ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const FIREBASE_JWKS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const SPOT_URL = "https://xaus.com/api/v1/spot?currency=USD&unit=oz&compact=1";

const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";

const MAX_TELEMETRY_AGE_SECONDS = 120;
const MAX_CANDLE_BATCH_SIZE = 200;
const MAX_CANDLE_AGE_SECONDS = 365 * 24 * 60 * 60;
const MAX_ANALYSIS_CANDLES = 3000;
const MAX_CHART_CANDLES = 50000;
const MAX_HISTORY_ITEMS = 50;

const TIMEFRAMES = Object.freeze({
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "30m": 1800
});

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
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" }
  });
}

function errorResponse(message, status = 500) {
  return json({ success: false, error: message }, status);
}

function number(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value, digits = 2) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

function randomHex(bytes = 32) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map(b => b.toString(16).padStart(2, "0")).join("");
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
    return value > 100000000000 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "string") {
    const v = value.trim();
    if (/^\d+(\.\d+)?$/.test(v)) return toUnixSeconds(Number(v));
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return null;
}

function calculateAgeSeconds(timestamp) {
  const seconds = toUnixSeconds(timestamp);
  return seconds === null ? null : Math.floor(Date.now() / 1000) - seconds;
}

async function fetchJSON(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Provider returned HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonBody(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new Error("A valid JSON request body is required.");
  }
}

function requireDatabase(env) {
  if (!env.BOT_DB) throw new Error("BOT_DB D1 binding is missing.");
}

function normalizeTimeframe(value) {
  const key = String(value || "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TIMEFRAMES, key) ? key : null;
}

function intervalSeconds(interval) {
  return TIMEFRAMES[normalizeTimeframe(interval)] || null;
}

function normalizeRange(value) {
  const raw = String(value || "").trim().toLowerCase();
  const aliases = {
    "1m": "1mo", "1month": "1mo", "1mo": "1mo",
    "3m": "3mo", "3month": "3mo", "3months": "3mo", "3mo": "3mo",
    "6m": "6mo", "6month": "6mo", "6months": "6mo", "6mo": "6mo",
    "1y": "1y", "12m": "1y", "1year": "1y",
    "1d": "1d", "2d": "2d", "5d": "5d"
  };
  return aliases[raw] || null;
}

function secondsForRange(range) {
  const normalized = normalizeRange(range);
  const days = {
    "1d": 1, "2d": 2, "5d": 5,
    "1mo": 30, "3mo": 90, "6mo": 180, "1y": 365
  };
  return normalized ? days[normalized] * 86400 : null;
}

function chartLimitFor(interval) {
  return MAX_CHART_CANDLES;
}

// ==================================================
// GOLD SPOT REFERENCE (INFORMATIONAL ONLY)
// ==================================================

function extractSpotPrice(data) {
  const candidates = [
    data?.spot_usd_oz,
    data?.data?.spot_usd_oz,
    data?.xau?.price,
    data?.data?.xau?.price
  ];
  for (const candidate of candidates) {
    const n = number(candidate);
    if (n !== null && n > 0) return n;
  }
  return null;
}

function getSpotTimestamp(data) {
  return data?.price_as_of || data?.data?.price_as_of ||
    data?.data_state?.as_of || data?.dataState?.as_of ||
    data?.timestamp || data?.updated_at || data?.updatedAt || null;
}

async function getSpot() {
  const data = await fetchJSON(SPOT_URL);
  const price = extractSpotPrice(data);
  if (price === null) throw new Error("XAUS did not return a valid USD Gold spot price.");
  const timestamp = getSpotTimestamp(data);
  const ageSeconds = calculateAgeSeconds(timestamp);
  const stale = ageSeconds === null || ageSeconds < 0 || ageSeconds > 300;
  return {
    success: true, price, symbol: "XAU/USD",
    instrument: "External Gold spot reference",
    currency: "USD", unit: "troy ounce", source: "xaus.com",
    timestamp, updatedAt: new Date().toISOString(), ageSeconds, stale,
    tradableQuote: false, brokerFeedConnected: false,
    note: "Informational reference only. Not used by broker analysis."
  };
}

// ==================================================
// FIREBASE AUTHENTICATION
// ==================================================

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function getFirebaseKeys(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && jwksCache && now - jwksCacheTime < 3600000) return jwksCache;
  const response = await fetch(FIREBASE_JWKS);
  if (!response.ok) throw new Error("Could not retrieve Firebase public keys.");
  const data = await response.json();
  jwksCache = data.keys || [];
  jwksCacheTime = now;
  return jwksCache;
}

async function verifyFirebaseToken(token) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid Firebase ID token.");

  const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
  const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1])));
  if (header.alg !== "RS256" || !header.kid) throw new Error("Unsupported token signing algorithm.");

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
  ) throw new Error("Firebase token claims are invalid or expired.");

  let keys = await getFirebaseKeys();
  let jwk = keys.find(key => key.kid === header.kid);
  if (!jwk) {
    keys = await getFirebaseKeys(true);
    jwk = keys.find(key => key.kid === header.kid);
  }
  if (!jwk) throw new Error("Firebase signing key was not found.");

  const publicKey = await crypto.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", publicKey, decodeBase64Url(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) throw new Error("Firebase token signature is invalid.");
  return payload;
}

async function getAuthenticatedUser(request) {
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) throw new Error("Firebase authentication is required.");
  return verifyFirebaseToken(authorization.slice(7));
}

// ==================================================
// DEVICE SECURITY
// ==================================================

async function hashDeviceValue(value, env) {
  if (!env.EA_SHARED_SECRET) throw new Error("EA_SHARED_SECRET is missing.");
  const input = new TextEncoder().encode(`${env.EA_SHARED_SECRET}:${value}`);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function getAuthenticatedDevice(request, env) {
  requireDatabase(env);
  if (!env.EA_SHARED_SECRET) throw new Error("EA_SHARED_SECRET is missing.");
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) throw new Error("MT5 device token is required.");
  const token = authorization.slice(7).trim();
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error("Invalid MT5 device token.");

  const tokenHash = await hashDeviceValue(token, env);
  const device = await env.BOT_DB.prepare(`
    SELECT id, user_uid, device_name, broker, symbol, status
    FROM bot_devices WHERE token_hash = ?
  `).bind(tokenHash).first();

  if (!device || device.status !== "paired") {
    throw new Error("MT5 device is not paired or has been disabled.");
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
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  await env.BOT_DB.prepare(`
    INSERT INTO device_pair_codes (id, user_uid, code_hash, expires_at)
    VALUES (?, ?, ?, ?)
  `).bind(id, user.sub, codeHash, expiresAt).run();

  return json({
    success: true, pairingCode: code, expiresAt,
    instructions: "Enter this one-time code into your MT5 Expert Advisor. It expires in 10 minutes."
  });
}

async function pairMT5Device(request, env) {
  requireDatabase(env);
  const body = await readJsonBody(request);
  const code = String(body.code || "").trim();
  const deviceName = String(body.deviceName || "MT5 Terminal").trim();

  if (!/^[a-f0-9]{64}$/i.test(code)) return errorResponse("Invalid pairing code.", 400);
  if (!deviceName || deviceName.length > 80) return errorResponse("Invalid device name.", 400);

  const codeHash = await hashDeviceValue(code, env);
  const pairRecord = await env.BOT_DB.prepare(`
    UPDATE device_pair_codes SET used_at = CURRENT_TIMESTAMP
    WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
    RETURNING id, user_uid
  `).bind(codeHash, new Date().toISOString()).first();

  if (!pairRecord) return errorResponse("Pairing code is invalid, expired or already used.", 401);

  const deviceId = randomHex(16);
  const deviceToken = randomHex(32);
  const tokenHash = await hashDeviceValue(deviceToken, env);

  try {
    await env.BOT_DB.prepare(`
      INSERT INTO bot_devices
      (id, user_uid, device_name, broker, symbol, status,
       token_hash, token_last4, paired_at, last_seen)
      VALUES (?, ?, ?, 'Exness', 'XAUUSDm', 'paired', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).bind(deviceId, pairRecord.user_uid, deviceName, tokenHash, deviceToken.slice(-4)).run();
  } catch {
    return errorResponse("Device registration failed. Generate a new pairing code.", 500);
  }

  return json({
    success: true, deviceId, deviceToken, broker: "Exness", symbol: "XAUUSDm",
    message: "Device paired. Save this token securely; it will not be shown again."
  });
}

// ==================================================
// MT5 BROKER CANDLE VALIDATION AND STORAGE
// ==================================================

function validateBrokerCandle(candle, timeframe, nowSeconds) {
  if (!candle || typeof candle !== "object" || Array.isArray(candle)) {
    throw new Error("Invalid candle object.");
  }
  const seconds = intervalSeconds(timeframe);
  if (!seconds) throw new Error("Unsupported candle timeframe.");

  const time = toUnixSeconds(candle.time ?? candle.candle_time);
  const open = number(candle.open);
  const high = number(candle.high);
  const low = number(candle.low);
  const close = number(candle.close);
  const tickVolume = number(candle.tickVolume ?? candle.tick_volume ?? 0);
  const spread = number(candle.spread ?? 0);
  const realVolume = number(candle.realVolume ?? candle.real_volume ?? 0);

  if (time === null || !Number.isInteger(time) || time <= 0) {
    throw new Error("Candle timestamp must be a valid Unix timestamp in seconds.");
  }
  if (time % seconds !== 0) {
    throw new Error(`Candle timestamp is not aligned to a ${timeframe} boundary.`);
  }
  if (time + seconds > nowSeconds) {
    throw new Error(`Only fully closed ${timeframe} candles are accepted.`);
  }
  if (time < nowSeconds - MAX_CANDLE_AGE_SECONDS) {
    throw new Error("Candle is older than the permitted 365-day history window.");
  }
  if ([open, high, low, close].some(v => v === null || v <= 0)) {
    throw new Error("Candle OHLC values must be positive finite numbers.");
  }
  if (high < Math.max(open, close, low) || low > Math.min(open, close, high)) {
    throw new Error("Candle OHLC price relationships are invalid.");
  }
  for (const [name, value] of [
    ["tickVolume", tickVolume], ["spread", spread], ["realVolume", realVolume]
  ]) {
    if (value === null || !Number.isInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative integer.`);
    }
  }
  return { time, open, high, low, close, tickVolume, spread, realVolume };
}

async function mt5ReceiveCandles(request, env) {
  const device = await getAuthenticatedDevice(request, env);
  if (device.symbol !== "XAUUSDm") return errorResponse("This device is not paired to XAUUSDm.", 403);

  let body;
  try { body = await readJsonBody(request); }
  catch (error) { return errorResponse(error.message, 400); }

  const symbol = String(body.symbol || "");
  const timeframe = normalizeTimeframe(body.timeframe);
  const candles = body.candles;

  if (symbol !== "XAUUSDm") return errorResponse("Only XAUUSDm candles are accepted.", 400);
  if (!timeframe) return errorResponse("Accepted timeframes are 1m, 5m, 15m and 30m.", 400);
  if (!Array.isArray(candles) || candles.length < 1 || candles.length > MAX_CANDLE_BATCH_SIZE) {
    return errorResponse(`Candles must contain between 1 and ${MAX_CANDLE_BATCH_SIZE} records.`, 400);
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const validated = [];
  const seen = new Set();
  try {
    for (const candle of candles) {
      const item = validateBrokerCandle(candle, timeframe, nowSeconds);
      if (!seen.has(item.time)) {
        seen.add(item.time);
        validated.push(item);
      }
    }
  } catch (error) {
    return errorResponse(error.message, 400);
  }
  if (!validated.length) return errorResponse("No unique valid candles were supplied.", 400);

  const statements = validated.map(candle => env.BOT_DB.prepare(`
    INSERT INTO market_candles
    (device_id, user_uid, symbol, timeframe, candle_time,
     open, high, low, close, tick_volume, spread, real_volume, received_at)
    VALUES (?, ?, 'XAUUSDm', ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(device_id, symbol, timeframe, candle_time)
    DO UPDATE SET
      user_uid = excluded.user_uid,
      open = excluded.open, high = excluded.high, low = excluded.low,
      close = excluded.close, tick_volume = excluded.tick_volume,
      spread = excluded.spread, real_volume = excluded.real_volume,
      received_at = CURRENT_TIMESTAMP
  `).bind(
    device.id, device.user_uid, timeframe, candle.time,
    candle.open, candle.high, candle.low, candle.close,
    candle.tickVolume, candle.spread, candle.realVolume
  ));

  await env.BOT_DB.batch(statements);

  return json({
    success: true,
    symbol: "XAUUSDm",
    timeframe,
    received: validated.length,
    firstCandleTime: Math.min(...validated.map(c => c.time)),
    lastCandleTime: Math.max(...validated.map(c => c.time)),
    storedAt: new Date().toISOString()
  });
}
// ==================================================
// BROKER CONNECTION STATUS
// ==================================================

async function getBrokerConnectionStatus(env, userUid = null) {
  const disconnected = {
    brokerConnection: false, brokerStatus: "DISCONNECTED",
    deviceId: null, deviceName: null, accountTradeMode: "UNKNOWN",
    quoteFresh: false, telemetryReceived: false, heartbeatFresh: false,
    lastSeen: null, quoteTime: null, quoteAgeSeconds: null,
    bid: null, ask: null, reason: "No recent valid MT5 telemetry was found."
  };
  if (!env.BOT_DB) return disconnected;

  try {
    const sql = userUid ? `
      SELECT id, user_uid, device_name, broker, symbol, status, last_seen,
        account_trade_mode, account_balance, account_equity,
        quote_bid, quote_ask, quote_time, symbol_trade_allowed, last_status_json
      FROM bot_devices WHERE user_uid = ? AND status = 'paired' AND symbol = 'XAUUSDm'
      ORDER BY last_seen DESC LIMIT 1
    ` : `
      SELECT id, user_uid, device_name, broker, symbol, status, last_seen,
        account_trade_mode, account_balance, account_equity,
        quote_bid, quote_ask, quote_time, symbol_trade_allowed, last_status_json
      FROM bot_devices WHERE status = 'paired' AND symbol = 'XAUUSDm'
      ORDER BY last_seen DESC LIMIT 1
    `;
    const statement = env.BOT_DB.prepare(sql);
    const device = userUid ? await statement.bind(userUid).first() : await statement.first();
    if (!device) return { ...disconnected, reason: "No paired XAUUSDm MT5 device was found." };

    let telemetry = null;
    try { telemetry = device.last_status_json ? JSON.parse(device.last_status_json) : null; }
    catch { telemetry = null; }

    const lastSeenAge = calculateAgeSeconds(device.last_seen);
    const quoteAge = calculateAgeSeconds(device.quote_time);
    const heartbeatFresh = lastSeenAge !== null && lastSeenAge >= 0 &&
      lastSeenAge <= MAX_TELEMETRY_AGE_SECONDS;
    const bid = number(device.quote_bid);
    const ask = number(device.quote_ask);
    const balance = number(device.account_balance);
    const equity = number(device.account_equity);

    const telemetryReceived = Boolean(telemetry) &&
      device.account_trade_mode !== "UNKNOWN" &&
      balance !== null && balance >= 0 &&
      equity !== null && equity >= 0 &&
      bid !== null && bid > 0 && ask !== null && ask >= bid &&
      Boolean(device.quote_time);
    const quoteFresh = quoteAge !== null && quoteAge >= 0 &&
      quoteAge <= MAX_TELEMETRY_AGE_SECONDS;
   // Broker connection depends on heartbeat and valid telemetry.
// Quote freshness is tracked separately because the market can be closed.
const connected = heartbeatFresh && telemetryReceived;

let reason = "Broker connected. Fresh MT5 heartbeat received.";

if (!heartbeatFresh) {
  reason = "The MT5 heartbeat is missing or outdated.";
} else if (!telemetryReceived) {
  reason = "Account or Gold quote telemetry is incomplete.";
} else if (!quoteFresh) {
  reason = "Broker connected. Latest quote is stale; market may be closed.";
}

    return {
      brokerConnection: connected, brokerStatus: connected ? "CONNECTED" : "DISCONNECTED",
      deviceId: device.id, deviceName: device.device_name,
      broker: device.broker, symbol: device.symbol,
      accountTradeMode: device.account_trade_mode || "UNKNOWN",
      quoteFresh, telemetryReceived, heartbeatFresh,
      lastSeen: device.last_seen, lastSeenAgeSeconds: lastSeenAge,
      quoteTime: device.quote_time, quoteAgeSeconds: quoteAge,
      bid, ask, accountBalance: balance, accountEquity: equity,
      symbolTradeAllowed: device.symbol_trade_allowed === 1, reason
    };
  } catch (error) {
    return { ...disconnected, reason: `Broker status check failed: ${error.message}` };
  }
}

// ==================================================
// GET STORED BROKER CANDLES
// ==================================================

async function getLatestBrokerCandles(request, env) {
  requireDatabase(env);
  const user = await getAuthenticatedUser(request);
  const url = new URL(request.url);
  const timeframe = normalizeTimeframe(url.searchParams.get("timeframe") || "15m");
  if (!timeframe) return errorResponse("Accepted timeframes are 1m, 5m, 15m and 30m.", 400);

  const requestedLimit = Number(url.searchParams.get("limit") || 100);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(chartLimitFor(timeframe), Math.max(1, Math.floor(requestedLimit)))
    : 100;

  const device = await env.BOT_DB.prepare(`
    SELECT id, device_name, broker, symbol, last_seen FROM bot_devices
    WHERE user_uid = ? AND status = 'paired' AND symbol = 'XAUUSDm'
    ORDER BY last_seen DESC LIMIT 1
  `).bind(user.sub).first();

  if (!device) {
    return json({ success: true, connected: false, timeframe, count: 0, candles: [],
      message: "No paired XAUUSDm MT5 device was found." });
  }

  const result = await env.BOT_DB.prepare(`
    SELECT candle_time, open, high, low, close, tick_volume, spread, real_volume, received_at
    FROM market_candles
    WHERE user_uid = ? AND device_id = ? AND symbol = 'XAUUSDm' AND timeframe = ?
    ORDER BY candle_time DESC LIMIT ?
  `).bind(user.sub, device.id, timeframe, limit).all();

  const candles = (result.results || []).reverse().map(row => ({
    time: row.candle_time, open: row.open, high: row.high, low: row.low,
    close: row.close, tickVolume: row.tick_volume, spread: row.spread,
    realVolume: row.real_volume, receivedAt: row.received_at, complete: true
  }));

  const latest = candles.length ? candles[candles.length - 1] : null;
  const ageSeconds = latest ? calculateAgeSeconds(latest.time) : null;
  const fresh = ageSeconds !== null && ageSeconds >= 0 &&
    ageSeconds <= intervalSeconds(timeframe) * 2;

  return json({
    success: true,
    device: { id: device.id, name: device.device_name, broker: device.broker,
      symbol: device.symbol, lastSeen: device.last_seen },
    symbol: "XAUUSDm", timeframe, count: candles.length, candles,
    latestCandleTime: latest?.time ?? null,
    latestCandleClose: latest?.close ?? null,
    latestCandleAgeSeconds: ageSeconds,
    candleFeedFresh: fresh,
    brokerCandleFeedConnected: candles.length > 0 && fresh,
    source: "Exness MT5 broker candles",
    executionAllowed: false, executionMode: "DISABLED"
  });
}

// ==================================================
// BROKER MARKET DATA FOR ANALYSIS / CHARTS
// Uses exact timeframe uploaded by MT5; no synthetic candles.
// ==================================================

function validCandle(candle) {
  return Number.isFinite(candle.time) &&
    Number.isFinite(candle.open) && Number.isFinite(candle.high) &&
    Number.isFinite(candle.low) && Number.isFinite(candle.close) &&
    candle.open > 0 &&
    candle.high >= Math.max(candle.open, candle.close, candle.low) &&
    candle.low <= Math.min(candle.open, candle.close, candle.high);
}

async function getBrokerMarketData(env, userUid, interval, range, options = {}) {
  requireDatabase(env);
  const timeframe = normalizeTimeframe(interval);
  const normalizedRange = normalizeRange(range);
  const seconds = intervalSeconds(timeframe);
  const rangeSeconds = secondsForRange(normalizedRange);
  if (!seconds || !rangeSeconds) throw new Error("Unsupported interval or historical range.");

  const broker = await getBrokerConnectionStatus(env, userUid);
  const deviceId = broker.deviceId;
  const cutoff = Math.floor(Date.now() / 1000) - rangeSeconds;
  const requestedLimit = Number(options.limit);
  const defaultLimit = options.forAnalysis ? MAX_ANALYSIS_CANDLES : chartLimitFor(timeframe);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(MAX_CHART_CANDLES, Math.max(1, Math.floor(requestedLimit)))
    : defaultLimit;

  if (!deviceId) {
    return {
      success: false, connected: false, symbol: "XAUUSDm", timeframe,
      range: normalizedRange, broker, quote: null, candles: [],
      count: 0, usableCount: 0, dataStale: true,
      candleFeedFresh: false, quoteFresh: false,
      coverageHours: 0, availableFrom: null, availableTo: null,
      error: broker.reason, source: "Exness MT5 broker data",
      executionAllowed: false, executionMode: "DISABLED"
    };
  }

  const result = await env.BOT_DB.prepare(`
    SELECT candle_time, open, high, low, close, tick_volume, spread, real_volume
    FROM market_candles
    WHERE user_uid = ? AND device_id = ? AND symbol = 'XAUUSDm'
      AND timeframe = ? AND candle_time >= ?
    ORDER BY candle_time DESC LIMIT ?
  `).bind(userUid, deviceId, timeframe, cutoff, limit).all();

  const candles = (result.results || []).reverse().map(row => ({
    time: Number(row.candle_time), open: Number(row.open),
    high: Number(row.high), low: Number(row.low), close: Number(row.close),
    tickVolume: Number(row.tick_volume || 0), spread: Number(row.spread || 0),
    realVolume: Number(row.real_volume || 0), complete: true
  })).filter(validCandle);

  const latest = candles.length ? candles[candles.length - 1] : null;
  const earliest = candles.length ? candles[0] : null;
  const candleAge = latest ? calculateAgeSeconds(latest.time) : null;
  const candleFeedFresh = candleAge !== null && candleAge >= 0 &&
    candleAge <= seconds * 2;

  const quoteValid = broker.bid !== null && broker.ask !== null &&
    broker.ask >= broker.bid && broker.bid > 0;
  const quote = quoteValid ? {
    symbol: "XAUUSDm", bid: broker.bid, ask: broker.ask,
    price: (broker.bid + broker.ask) / 2,
    timestamp: broker.quoteTime, ageSeconds: broker.quoteAgeSeconds,
    fresh: broker.quoteFresh, source: "Exness MT5 live quote"
  } : null;

  const quoteFresh = Boolean(quote && broker.quoteFresh);
  const dataStale = !broker.brokerConnection || !quoteFresh || !candleFeedFresh;

  const actualCoverageHours = earliest && latest
    ? round((latest.time - earliest.time) / 3600, 2) : 0;

  return {
    success: true, connected: broker.brokerConnection,
    symbol: "XAUUSDm", timeframe, range: normalizedRange,
    broker, quote, candles, count: candles.length, usableCount: candles.length,
    latestCandleTime: latest?.time ?? null,
    latestCandleClose: latest?.close ?? null,
    latestCandleAgeSeconds: candleAge,
    candleFeedFresh, quoteFresh, dataStale,
    source: "Exness MT5 broker data",
    sourceType: `Broker-provided closed ${timeframe} OHLC candles`,
    volumeAvailable: true,
    requestedRangeSeconds: rangeSeconds,
    requestedRangeDays: Math.round(rangeSeconds / 86400),
    availableFrom: earliest?.time ?? null,
    availableTo: latest?.time ?? null,
    coverageHours: actualCoverageHours,
    returnedCount: candles.length,
    resultLimit: limit,
    possiblyLimited: candles.length >= limit,
    executionAllowed: false, executionMode: "DISABLED"
  };
}

// ==================================================
// ==================================================
// TECHNICAL INDICATORS
// ==================================================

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
  let gains = 0, losses = 0;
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
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function calculateATR(candles, period = 14) {
  if (candles.length <= period) return null;
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    const current = candles[i], previous = candles[i - 1];
    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }
  const recent = ranges.slice(-period);
  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

// ==================================================
// BROKER TECHNICAL ANALYSIS
// ==================================================

function calculateAnalysis(candleData, interval, range) {
  const sourceCandles = Array.isArray(candleData.candles) ? candleData.candles : [];
  const usable = sourceCandles.filter(c => c.complete && validCandle(c));
  const closes = usable.map(c => c.close);

  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const rsi14 = calculateRSI(closes, 14);
  const atr14 = calculateATR(usable, 14);
  const recent = usable.slice(-20);
  const support = recent.length ? Math.min(...recent.map(c => c.low)) : null;
  const resistance = recent.length ? Math.max(...recent.map(c => c.high)) : null;
  const latestClose = usable.length ? usable[usable.length - 1].close : null;

  const broker = candleData.broker || {};
  const quote = candleData.quote || {};
  const quotePrice = number(quote.price);
  const quoteAsk = number(quote.ask);
  const quoteBid = number(quote.bid);

  const trend = ema20 !== null && ema50 !== null
    ? ema20 > ema50 ? "BULLISH" : ema20 < ema50 ? "BEARISH" : "NEUTRAL"
    : "UNAVAILABLE";

  const checks = {
    brokerConnected: Boolean(candleData.connected),
    quoteFresh: Boolean(candleData.quoteFresh && quotePrice !== null),
    candleFeedFresh: Boolean(candleData.candleFeedFresh),
    enoughCompletedCandles: usable.length >= 50,
    indicatorsAvailable: ema20 !== null && ema50 !== null && rsi14 !== null && atr14 !== null
  };

  let action = "WAIT";
  let reason = "Market conditions do not meet the selected signal rules.";

  if (!Object.values(checks).every(Boolean)) {
    reason = "Broker connection, quote freshness, candle history or indicator checks failed. Trading signals are blocked.";
  } else if (
    trend === "BULLISH" && latestClose > ema20 && quotePrice > ema20 &&
    rsi14 >= 50 && rsi14 <= 68
  ) {
    action = "BUY";
    reason = "Bullish EMA alignment, broker price above EMA20 and RSI within the selected range.";
  } else if (
    trend === "BEARISH" && latestClose < ema20 && quotePrice < ema20 &&
    rsi14 <= 50 && rsi14 >= 32
  ) {
    action = "SELL";
    reason = "Bearish EMA alignment, broker price below EMA20 and RSI within the selected range.";
  }

  let entry = null, stopLoss = null, takeProfit1 = null, takeProfit2 = null, takeProfit3 = null;
  if (action !== "WAIT" && atr14 !== null && quoteAsk !== null && quoteBid !== null) {
    const riskDistance = atr14 * 1.5;
    entry = action === "BUY" ? quoteAsk : quoteBid;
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

  const dataQualityScore = Math.round([
    checks.brokerConnected, checks.quoteFresh, checks.candleFeedFresh,
    checks.enoughCompletedCandles, checks.indicatorsAvailable,
    trend !== "NEUTRAL" && trend !== "UNAVAILABLE"
  ].filter(Boolean).length / 6 * 100);

  const roundedEntry = round(entry);
  const roundedStopLoss = round(stopLoss);
  const roundedTP1 = round(takeProfit1);
  const roundedTP2 = round(takeProfit2);
  const roundedTP3 = round(takeProfit3);

  return {
    success: true, symbol: "XAUUSDm",
    marketReference: "Exness MT5 live broker quote and broker-provided candles",
    brokerFeedConnected: Boolean(candleData.connected),
    tradableQuote: Boolean(candleData.quoteFresh),
    action, signal: action, reason, reasons: [reason], trend,
    entry: roundedEntry, stopLoss: roundedStopLoss,
    takeProfit1: roundedTP1, takeProfit2: roundedTP2, takeProfit3: roundedTP3,
    confidence: dataQualityScore, dataQualityScore,
    signalDetails: {
      action, entry: roundedEntry, stopLoss: roundedStopLoss,
      takeProfit1: roundedTP1, takeProfit2: roundedTP2, takeProfit3: roundedTP3,
      riskReward: action === "WAIT" ? null : "1:2 / 1:3 / 1:4",
      dataQualityScore,
      confidenceType: "Data-quality score, not probability of profit",
      executionStatus: "Reference analysis only. Not executable."
    },
    indicators: {
      ema20: round(ema20), ema50: round(ema50), rsi14: round(rsi14),
      atr14: round(atr14, 4), support: round(support), resistance: round(resistance),
      lastCompletedCandleClose: round(latestClose),
      brokerBid: round(quoteBid), brokerAsk: round(quoteAsk),
      brokerMidPrice: round(quotePrice)
    },
    brokerData: {
      broker: broker.broker || null, symbol: "XAUUSDm", deviceId: broker.deviceId || null,
      bid: broker.bid ?? null, ask: broker.ask ?? null,
      quoteTime: broker.quoteTime ?? null, quoteAgeSeconds: broker.quoteAgeSeconds ?? null,
      candleCount: candleData.count || 0,
      latestCandleTime: candleData.latestCandleTime ?? null,
      latestCandleAgeSeconds: candleData.latestCandleAgeSeconds ?? null,
      candleFeedFresh: Boolean(candleData.candleFeedFresh)
    },
    dataIntegrity: {
      checks, completedCandleCount: usable.length,
      totalCandleCount: candleData.count || 0,
      coverageHours: candleData.coverageHours || 0,
      availableFrom: candleData.availableFrom ?? null,
      availableTo: candleData.availableTo ?? null,
      source: "Exness MT5", timeframe: interval,
      possiblyLimited: Boolean(candleData.possiblyLimited)
    },
    timeframe: interval, range, generatedAt: new Date().toISOString(),
    tradePermission: "NO_TRADE", executionAllowed: false, executionMode: "DISABLED",
    limitations: [
      "Broker analysis uses stored Exness MT5 XAUUSDm data.",
      `Only closed ${interval} broker candles are used for this analysis.`,
      "Historical coverage depends on candles actually uploaded by the MT5 terminal.",
      "The Worker does not synthesize missing candles or substitute external spot prices.",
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

async function saveAnalysisHistory(env, userUid, analysis, type = "TECHNICAL") {
  requireDatabase(env);
  if (!userUid) throw new Error("Authenticated user is required to save analysis.");

  const id = randomHex(16);
  const generatedAt = analysis.generatedAt || new Date().toISOString();
  const signal = String(analysis.signal || analysis.action || "WAIT").toUpperCase();
  const safeSignal = ["BUY", "SELL", "WAIT"].includes(signal) ? signal : "WAIT";

  await env.BOT_DB.prepare(`
    INSERT INTO analysis_history
    (id, user_uid, symbol, timeframe, "range", signal, trend, analysis_json, created_at)
    VALUES (?, ?, 'XAUUSDm', ?, ?, ?, ?, ?, ?)
  `).bind(
    id, userUid, analysis.timeframe || analysis.interval || null,
    analysis.range || null, safeSignal, analysis.trend || null,
    JSON.stringify({ type, ...analysis, signal: safeSignal, tradePermission: "NO_TRADE", executionAllowed: false }),
    generatedAt
  ).run();

  return { id, saved: true, createdAt: generatedAt };
}

async function getAnalysisHistory(request, env) {
  requireDatabase(env);
  const user = await getAuthenticatedUser(request);
  const url = new URL(request.url);
  const requestedLimit = Number(url.searchParams.get("limit") || 20);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(MAX_HISTORY_ITEMS, Math.max(1, Math.floor(requestedLimit))) : 20;

  const result = await env.BOT_DB.prepare(`
    SELECT id, symbol, timeframe, "range", signal, trend, analysis_json, created_at
    FROM analysis_history WHERE user_uid = ? ORDER BY created_at DESC LIMIT ?
  `).bind(user.sub, limit).all();

  const history = (result.results || []).map(row => {
    let analysis = null;
    try { analysis = JSON.parse(row.analysis_json); } catch { analysis = null; }
    return {
      id: row.id, symbol: row.symbol, timeframe: row.timeframe,
      range: row.range, signal: row.signal, trend: row.trend,
      createdAt: row.created_at, analysis
    };
  });
  return json({ success: true, count: history.length, history });
}

async function getAnalysisHistoryItem(request, env, id) {
  requireDatabase(env);
  const user = await getAuthenticatedUser(request);
  const row = await env.BOT_DB.prepare(`
    SELECT id, symbol, timeframe, "range", signal, trend, analysis_json, created_at
    FROM analysis_history WHERE id = ? AND user_uid = ?
  `).bind(id, user.sub).first();

  if (!row) return errorResponse("Analysis history item was not found.", 404);
  let analysis;
  try { analysis = JSON.parse(row.analysis_json); }
  catch { return errorResponse("Saved analysis data could not be decoded.", 500); }

  return json({
    success: true,
    item: {
      id: row.id, symbol: row.symbol, timeframe: row.timeframe,
      range: row.range, signal: row.signal, trend: row.trend,
      createdAt: row.created_at, analysis
    }
  });
}

// ==================================================
// GEMINI AI
// ==================================================

async function callGemini(model, apiKey, prompt) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let lastError = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 1200 }
        })
      });

      if (response.ok) {
        const result = await response.json();
        const text = result?.candidates?.[0]?.content?.parts
          ?.map(part => part.text || "").join("\n").trim();
        if (!text) throw new Error("Gemini returned an empty response.");
        return { success: true, model, text };
      }

      const detail = await response.text();
      lastError = new Error(`Gemini HTTP ${response.status}: ${detail.slice(0, 250)}`);
      if (![429, 500, 502, 503, 504].includes(response.status)) break;
    } catch (error) {
      lastError = error;
    }
    if (attempt < 2) await sleep(1000 * attempt);
  }
  throw lastError || new Error("Gemini request failed.");
}

async function runGemini(env, prompt) {
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY secret is missing.");
  const models = modelList(env);
  const failures = [];
  for (const model of models) {
    try {
      const result = await callGemini(model, env.GEMINI_API_KEY, prompt);
      return { ...result, fallbackUsed: model !== models[0] };
    } catch (error) {
      failures.push(`${model}: ${error.message}`);
    }
  }
  throw new Error("All Gemini models failed: " + failures.join(" | "));
}

async function handleAI(request, env) {
  if (!env.GEMINI_API_KEY) return errorResponse("Gemini API key is not configured.", 503);

  let user, body;
  try { user = await getAuthenticatedUser(request); }
  catch (error) { return errorResponse(`Authentication failed: ${error.message}`, 401); }
  try { body = await readJsonBody(request); }
  catch (error) { return errorResponse(error.message, 400); }

  const interval = normalizeTimeframe(body.interval || "15m");
  const range = normalizeRange(body.range || "2d");
  if (!interval || !range) return errorResponse("Unsupported interval or historical range.", 400);

  try {
    const candleData = await getBrokerMarketData(env, user.sub, interval, range, { forAnalysis: true });
    const technicalAnalysis = calculateAnalysis(candleData, interval, range);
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
    const result = await runGemini(env, prompt);
    const generatedAt = new Date().toISOString();
    const aiAssessment = {
      type: "AI", symbol: "XAUUSDm", timeframe: interval, range,
      signal: technicalAnalysis.signal, action: technicalAnalysis.action,
      trend: technicalAnalysis.trend, tradePermission: "NO_TRADE",
      executionAllowed: false, model: result.model,
      fallbackUsed: result.fallbackUsed, analysis: result.text,
      technicalAnalysis, generatedAt
    };

    let historyRecord;
    try {
      historyRecord = await saveAnalysisHistory(env, user.sub, aiAssessment, "AI");
    } catch (historyError) {
      return json({
        success: true, model: result.model, fallbackUsed: result.fallbackUsed,
        enforcedAction: technicalAnalysis.action, tradePermission: "NO_TRADE",
        executionAllowed: false, analysis: result.text, technicalAnalysis,
        generatedAt, historySaved: false, historyError: historyError.message
      });
    }

    return json({
      success: true, model: result.model, fallbackUsed: result.fallbackUsed,
      enforcedAction: technicalAnalysis.action, tradePermission: "NO_TRADE",
      executionAllowed: false, analysis: result.text, technicalAnalysis,
      generatedAt, historySaved: true, historyId: historyRecord.id
    });
  } catch (error) {
    return errorResponse(error.message, 503);
  }
}

// ==================================================// ==================================================
// MT5 HEARTBEAT AND TELEMETRY
// ==================================================

async function mt5Heartbeat(request, env) {
  const device = await getAuthenticatedDevice(request, env);
  let body;
  try { body = await readJsonBody(request); }
  catch (error) { return errorResponse(error.message, 400); }

  const allowedModes = ["DEMO", "REAL", "CONTEST", "UNKNOWN"];
  const accountTradeMode = String(body.accountTradeMode || "UNKNOWN").toUpperCase();
  if (!allowedModes.includes(accountTradeMode)) return errorResponse("Invalid account trade mode.", 400);

  const accountCurrency = body.accountCurrency == null
    ? null : String(body.accountCurrency).trim().toUpperCase();
  if (accountCurrency !== null && !/^[A-Z]{3,8}$/.test(accountCurrency)) {
    return errorResponse("Invalid account currency.", 400);
  }

  const numericFields = [
    "accountBalance", "accountEquity", "bid", "ask", "digits", "point",
    "tickSize", "tickValue", "volumeMin", "volumeMax", "volumeStep",
    "stopsLevel", "freezeLevel", "spreadPoints"
  ];
  const values = {};
  for (const field of numericFields) {
    const raw = body[field];
    values[field] = raw === undefined || raw === null ? null : number(raw);
    if (raw !== undefined && raw !== null && values[field] === null) {
      return errorResponse(`Invalid numeric field: ${field}`, 400);
    }
  }

  if (values.accountBalance !== null && values.accountBalance < 0) return errorResponse("Invalid account balance.", 400);
  if (values.accountEquity !== null && values.accountEquity < 0) return errorResponse("Invalid account equity.", 400);
  if (values.bid !== null && values.bid <= 0) return errorResponse("Invalid Gold Bid price.", 400);
  if (values.ask !== null && values.ask <= 0) return errorResponse("Invalid Gold Ask price.", 400);
  if (values.bid !== null && values.ask !== null && values.ask < values.bid) {
    return errorResponse("Gold Ask cannot be below Bid.", 400);
  }

  let quoteTime = null, quoteAgeSeconds = null;
  if (body.quoteTime !== undefined && body.quoteTime !== null) {
    quoteTime = String(body.quoteTime).trim();
    const parsedTime = Date.parse(quoteTime);
    if (!Number.isFinite(parsedTime)) return errorResponse("Invalid quote timestamp.", 400);
    quoteAgeSeconds = Math.floor((Date.now() - parsedTime) / 1000);
    if (quoteAgeSeconds < -60) return errorResponse("Quote timestamp is in the future.", 400);
  }

  const symbol = String(body.symbol || device.symbol);
  if (symbol !== "XAUUSDm" || symbol !== device.symbol) {
    return errorResponse("Only the paired XAUUSDm symbol is accepted.", 400);
  }

  const symbolTradeAllowed = body.symbolTradeAllowed === true;
  const telemetry = {
    accountTradeMode, accountCurrency,
    accountBalance: values.accountBalance, accountEquity: values.accountEquity,
    accountCompany: String(body.accountCompany || body.broker || "").slice(0, 100),
    accountServer: String(body.accountServer || body.server || "").slice(0, 100),
    symbol, symbolTradeAllowed, bid: values.bid, ask: values.ask,
    quoteTime, quoteAgeSeconds, digits: values.digits, point: values.point,
    tickSize: values.tickSize, tickValue: values.tickValue,
    volumeMin: values.volumeMin, volumeMax: values.volumeMax,
    volumeStep: values.volumeStep, stopsLevel: values.stopsLevel,
    freezeLevel: values.freezeLevel, spreadPoints: values.spreadPoints,
    receivedAt: new Date().toISOString()
  };

  const telemetryReceived = telemetry.accountTradeMode !== "UNKNOWN" &&
    telemetry.accountBalance !== null && telemetry.accountEquity !== null &&
    telemetry.bid !== null && telemetry.ask !== null && telemetry.quoteTime !== null;
  const quoteFresh = quoteAgeSeconds !== null && quoteAgeSeconds >= 0 &&
    quoteAgeSeconds <= MAX_TELEMETRY_AGE_SECONDS;
  const telemetryStatus = !telemetryReceived ? "INCOMPLETE" :
    quoteFresh ? "RECEIVED" : "STALE_QUOTE";

  const update = await env.BOT_DB.prepare(`
    UPDATE bot_devices SET
      last_seen = CURRENT_TIMESTAMP, account_trade_mode = ?,
      account_currency = ?, account_balance = ?, account_equity = ?,
      quote_bid = ?, quote_ask = ?, quote_time = ?,
      symbol_trade_allowed = ?, last_status_json = ?
    WHERE id = ? AND user_uid = ? AND status = 'paired'
  `).bind(
    telemetry.accountTradeMode, telemetry.accountCurrency,
    telemetry.accountBalance, telemetry.accountEquity,
    telemetry.bid, telemetry.ask, telemetry.quoteTime,
    symbolTradeAllowed ? 1 : 0, JSON.stringify(telemetry),
    device.id, device.user_uid
  ).run();

  if (!update.meta || update.meta.changes !== 1) {
    return errorResponse("Telemetry could not be saved for the paired device.", 500);
  }

  const settings = await env.BOT_DB.prepare(`
    SELECT automation_enabled, execution_mode, risk_percent,
      daily_loss_limit_percent, max_open_positions, minimum_risk_reward
    FROM bot_settings WHERE user_uid = ?
  `).bind(device.user_uid).first();

  const connection = await getBrokerConnectionStatus(env, device.user_uid);
  return json({
    success: true, connected: connection.brokerConnection,
    brokerConnection: connection.brokerConnection,
    brokerStatus: connection.brokerStatus, connectionReason: connection.reason,
    deviceId: device.id, broker: device.broker, symbol: device.symbol,
    telemetryReceived, telemetryStatus, quoteFresh,
    account: {
      tradeMode: telemetry.accountTradeMode, currency: telemetry.accountCurrency,
      balance: telemetry.accountBalance, equity: telemetry.accountEquity,
      company: telemetry.accountCompany, server: telemetry.accountServer
    },
    market: {
      symbol: telemetry.symbol, bid: telemetry.bid, ask: telemetry.ask,
      quoteTime: telemetry.quoteTime, quoteAgeSeconds,
      symbolTradeAllowed, spreadPoints: telemetry.spreadPoints
    },
    symbolSpecifications: {
      digits: telemetry.digits, point: telemetry.point,
      tickSize: telemetry.tickSize, tickValue: telemetry.tickValue,
      volumeMin: telemetry.volumeMin, volumeMax: telemetry.volumeMax,
      volumeStep: telemetry.volumeStep, stopsLevel: telemetry.stopsLevel,
      freezeLevel: telemetry.freezeLevel
    },
    automationEnabled: false, executionMode: "DISABLED", executionAllowed: false,
    settings: settings || {
      automation_enabled: 0, execution_mode: "DISABLED",
      risk_percent: 0.25, daily_loss_limit_percent: 1.5,
      max_open_positions: 1, minimum_risk_reward: 1.5
    },
    serverTime: new Date().toISOString()
  });
}

// ==================================================
// MT5 COMMANDS AND REPORTS
// ==================================================

async function mt5GetCommands(request, env) {
  const device = await getAuthenticatedDevice(request, env);
  await env.BOT_DB.prepare(`
    UPDATE trade_commands SET status = 'EXPIRED'
    WHERE device_id = ? AND status = 'PENDING' AND expires_at <= ?
  `).bind(device.id, new Date().toISOString()).run();
  return json({ success: true, command: null, executionAllowed: false, executionMode: "DISABLED" });
}

async function mt5AcknowledgeCommand(request, env) {
  const device = await getAuthenticatedDevice(request, env);
  const body = await readJsonBody(request);
  const commandId = String(body.commandId || "");
  const status = String(body.status || "").toUpperCase();

  if (!/^[a-f0-9]{32}$/i.test(commandId)) return errorResponse("Invalid command ID.", 400);
  if (!["RECEIVED", "COMPLETED", "FAILED"].includes(status)) {
    return errorResponse("Invalid acknowledgement status.", 400);
  }

  const resultText = body.result === undefined ? null : JSON.stringify(body.result).slice(0, 5000);
  const update = await env.BOT_DB.prepare(`
    UPDATE trade_commands SET
      status = ?,
      acknowledged_at = CASE WHEN ? = 'RECEIVED' THEN CURRENT_TIMESTAMP ELSE acknowledged_at END,
      completed_at = CASE WHEN ? IN ('COMPLETED', 'FAILED') THEN CURRENT_TIMESTAMP ELSE completed_at END,
      result = COALESCE(?, result)
    WHERE id = ? AND device_id = ? AND user_uid = ?
      AND status IN ('PENDING', 'RECEIVED')
  `).bind(status, status, status, resultText, commandId, device.id, device.user_uid).run();

  if (!update.meta || update.meta.changes !== 1) {
    return errorResponse("Command not found or no longer awaiting acknowledgement.", 404);
  }
  return json({ success: true, commandId, status });
}

async function mt5SubmitReport(request, env) {
  const device = await getAuthenticatedDevice(request, env);
  const body = await readJsonBody(request);
  const symbol = String(body.symbol || "");
  const direction = String(body.direction || "").toUpperCase();
  const status = String(body.status || "").toUpperCase();

  if (symbol !== "XAUUSDm") return errorResponse("Only XAUUSDm reports are accepted.", 400);
  if (!["BUY", "SELL"].includes(direction)) return errorResponse("Invalid trade direction.", 400);
  if (!["OPEN", "CLOSED", "REJECTED", "FAILED"].includes(status)) {
    return errorResponse("Invalid trade report status.", 400);
  }

  const fields = ["volume", "entryPrice", "stopLoss", "takeProfit", "exitPrice", "profit"];
  const values = {};
  for (const field of fields) {
    const raw = body[field];
    values[field] = raw === null || raw === undefined ? null : number(raw);
    if (raw !== null && raw !== undefined && values[field] === null) {
      return errorResponse(`Invalid numeric field: ${field}`, 400);
    }
  }

  const reportId = randomHex(16);
  await env.BOT_DB.prepare(`
    INSERT INTO trade_reports
    (id, user_uid, device_id, command_id, broker_ticket, symbol, direction,
     volume, entry_price, stop_loss, take_profit, exit_price, profit, status, report_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    reportId, device.user_uid, device.id,
    body.commandId ? String(body.commandId).slice(0, 100) : null,
    body.brokerTicket ? String(body.brokerTicket).slice(0, 100) : null,
    symbol, direction, values.volume, values.entryPrice, values.stopLoss,
    values.takeProfit, values.exitPrice, values.profit, status,
    JSON.stringify(body).slice(0, 10000)
  ).run();

  return json({ success: true, reportId });
}

// ==================================================
// DEVICE LIST AND BOT SETTINGS
// ==================================================

async function listMT5Devices(request, env) {
  requireDatabase(env);
  const user = await getAuthenticatedUser(request);
  const result = await env.BOT_DB.prepare(`
    SELECT id, device_name, broker, symbol, status, last_seen, paired_at,
      token_last4, account_trade_mode, account_currency, account_balance,
      account_equity, quote_bid, quote_ask, quote_time, symbol_trade_allowed,
      last_status_json
    FROM bot_devices WHERE user_uid = ? ORDER BY created_at DESC
  `).bind(user.sub).all();

  const devices = (result.results || []).map(device => {
    let telemetry = null;
    try { telemetry = device.last_status_json ? JSON.parse(device.last_status_json) : null; }
    catch { telemetry = null; }
    const quoteAgeSeconds = calculateAgeSeconds(device.quote_time);
    const lastSeenAgeSeconds = calculateAgeSeconds(device.last_seen);
    return {
      ...device, telemetry, quoteAgeSeconds, lastSeenAgeSeconds,
      quoteFresh: quoteAgeSeconds !== null && quoteAgeSeconds >= 0 &&
        quoteAgeSeconds <= MAX_TELEMETRY_AGE_SECONDS,
      heartbeatFresh: lastSeenAgeSeconds !== null && lastSeenAgeSeconds >= 0 &&
        lastSeenAgeSeconds <= MAX_TELEMETRY_AGE_SECONDS
    };
  });
  return json({ success: true, devices });
}

async function getBotSettings(request, env) {
  requireDatabase(env);
  const user = await getAuthenticatedUser(request);
  const settings = await env.BOT_DB.prepare(`
    SELECT automation_enabled, execution_mode, risk_percent,
      daily_loss_limit_percent, max_open_positions, minimum_risk_reward, updated_at
    FROM bot_settings WHERE user_uid = ?
  `).bind(user.sub).first();

  return json({
    success: true,
    settings: settings || {
      automation_enabled: 0, execution_mode: "DISABLED",
      risk_percent: 0.25, daily_loss_limit_percent: 1.5,
      max_open_positions: 1, minimum_risk_reward: 1.5
    },
    executionAllowed: false
  });
}

async function updateBotSettings(request, env) {
  requireDatabase(env);
  const user = await getAuthenticatedUser(request);
  const body = await readJsonBody(request);
  const risk = number(body.risk_percent ?? 0.25);
  const dailyLoss = number(body.daily_loss_limit_percent ?? 1.5);
  const maxPositions = number(body.max_open_positions ?? 1);
  const minimumRR = number(body.minimum_risk_reward ?? 1.5);

  if (
    risk === null || risk <= 0 || risk > 0.5 ||
    dailyLoss === null || dailyLoss <= 0 || dailyLoss > 2 ||
    maxPositions !== 1 || minimumRR === null || minimumRR < 1.5 || minimumRR > 10
  ) return errorResponse("Settings outside the permitted conservative configuration.", 400);

  await env.BOT_DB.prepare(`
    INSERT INTO bot_settings
    (user_uid, automation_enabled, execution_mode, risk_percent,
     daily_loss_limit_percent, max_open_positions, minimum_risk_reward, updated_at)
    VALUES (?, 0, 'DISABLED', ?, ?, 1, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_uid) DO UPDATE SET
      automation_enabled = 0, execution_mode = 'DISABLED',
      risk_percent = excluded.risk_percent,
      daily_loss_limit_percent = excluded.daily_loss_limit_percent,
      max_open_positions = 1,
      minimum_risk_reward = excluded.minimum_risk_reward,
      updated_at = CURRENT_TIMESTAMP
  `).bind(user.sub, risk, dailyLoss, minimumRR).run();

  return json({
    success: true, executionAllowed: false,
    message: "Settings saved. Automated execution remains disabled."
  });
}

// ==================================================
// DIAGNOSTICS
// ==================================================

async function getDiagnostics(env, request, userUid) {
  const checks = [];
  const addCheck = (name, status, details) => checks.push({ name, status, details });

  addCheck("Firebase authentication", "PASS", "Authenticated Firebase user supplied.");
  addCheck("D1 database", env.BOT_DB ? "PASS" : "FAIL",
    env.BOT_DB ? "Existing BOT_DB binding is available." : "BOT_DB binding is missing.");

  const broker = await getBrokerConnectionStatus(env, userUid);
  addCheck("Exness broker connection", broker.brokerConnection ? "PASS" : "WARNING", {
    brokerStatus: broker.brokerStatus, quoteFresh: broker.quoteFresh,
    heartbeatFresh: broker.heartbeatFresh, telemetryReceived: broker.telemetryReceived,
    quoteAgeSeconds: broker.quoteAgeSeconds, reason: broker.reason
  });

  if (broker.deviceId && env.BOT_DB) {
    for (const timeframe of Object.keys(TIMEFRAMES)) {
      try {
        const latest = await env.BOT_DB.prepare(`
          SELECT candle_time, close, received_at FROM market_candles
          WHERE user_uid = ? AND device_id = ? AND symbol = 'XAUUSDm' AND timeframe = ?
          ORDER BY candle_time DESC LIMIT 1
        `).bind(userUid, broker.deviceId, timeframe).first();

        const countRow = await env.BOT_DB.prepare(`
          SELECT COUNT(*) AS total, MIN(candle_time) AS oldest, MAX(candle_time) AS newest
          FROM market_candles
          WHERE user_uid = ? AND device_id = ? AND symbol = 'XAUUSDm' AND timeframe = ?
        `).bind(userUid, broker.deviceId, timeframe).first();

        const ageSeconds = latest ? calculateAgeSeconds(latest.candle_time) : null;
        const fresh = ageSeconds !== null && ageSeconds >= 0 &&
          ageSeconds <= TIMEFRAMES[timeframe] * 2;

        addCheck(`Exness ${timeframe} candles`, fresh ? "PASS" : "WARNING", {
          received: Boolean(latest), count: Number(countRow?.total || 0),
          latestCandleTime: latest?.candle_time ?? null,
          latestClose: latest?.close ?? null, ageSeconds, fresh,
          oldestCandleTime: countRow?.oldest ?? null,
          newestCandleTime: countRow?.newest ?? null
        });
      } catch (error) {
        addCheck(`Exness ${timeframe} candles`, "FAIL", error.message);
      }
    }
  } else {
    addCheck("Exness broker candles", "WARNING", "No paired MT5 device is available.");
  }

  addCheck("Gemini AI", env.GEMINI_API_KEY ? "CONFIGURED" : "WARNING",
    env.GEMINI_API_KEY ? "Gemini API key secret is configured." : "GEMINI_API_KEY secret is missing.");

  if (new URL(request.url).searchParams.get("deep") === "1") {
    try {
      const result = await runGemini(env, "Reply with the single word OK.");
      addCheck("Gemini live test", "PASS", {
        respondingModel: result.model, fallbackUsed: result.fallbackUsed
      });
    } catch (error) {
      addCheck("Gemini live test", "FAIL", error.message);
    }
  }

  addCheck("Trade execution", "INFO", "Execution remains disabled. No trade commands are authorized.");
  const failure = checks.some(c => c.status === "FAIL");
  const warning = checks.some(c => c.status === "WARNING");

   return {
    success: true,
    service: "mentor_forexbot",
    overall: failure ? "FAIL" : warning ? "WARNING" : "PASS",

    brokerConnection: broker.brokerConnection,
    brokerDetails: broker,
    brokerSymbol: broker.symbol,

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
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/api/health" && request.method === "GET") {
        return json({
          success: true, service: "mentor_forexbot", status: "online",
          timestamp: new Date().toISOString(), project: PROJECT_ID,
          market: "Gold only", brokerSymbol: "XAUUSDm",
          d1Configured: Boolean(env.BOT_DB),
          deviceSecretConfigured: Boolean(env.EA_SHARED_SECRET),
          aiConfigured: Boolean(env.GEMINI_API_KEY),
          aiPrimaryModel: env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
          aiFallbackModel: GEMINI_FALLBACK_MODEL,
          acceptedBrokerCandleTimeframes: Object.keys(TIMEFRAMES),
          maximumHistoricalCoverageDays: 365,
          maximumCandleBatchSize: MAX_CANDLE_BATCH_SIZE,
          candleProvider: "Exness MT5 broker candles",
          analysisProvider: "Exness MT5 live quote and broker candles",
          brokerTelemetryEndpoint: "/api/mt5/heartbeat",
          brokerCandleUploadEndpoint: "/api/mt5/candles",
          brokerCandleReadEndpoint: "/api/mt5/candles/latest",
          authentication: "Firebase ID token and paired MT5 device token",
          execution: "Disabled. No trade execution is authorized."
        });
      }

      if (path === "/api/diagnostics" && request.method === "GET") {
        try {
          const user = await getAuthenticatedUser(request);
          return json(await getDiagnostics(env, request, user.sub));
        } catch (error) {
          return errorResponse(`Authentication failed: ${error.message}`, 401);
        }
      }

      if (path === "/api/spot" && request.method === "GET") {
        try { return json(await getSpot()); }
        catch (error) { return errorResponse(error.message, 503); }
      }

      if (path === "/api/candles" && request.method === "GET") {
        try {
          const user = await getAuthenticatedUser(request);
          const interval = normalizeTimeframe(url.searchParams.get("interval") || "15m");
          const range = normalizeRange(url.searchParams.get("range") || "5d");
          if (!interval || !range) return errorResponse("Unsupported interval or historical range.", 400);
          const limitParam = url.searchParams.get("limit");
          const data = await getBrokerMarketData(env, user.sub, interval, range, {
            limit: limitParam === null ? undefined : Number(limitParam)
          });
          return json(data);
        } catch (error) {
          return errorResponse(`Could not retrieve broker candles: ${error.message}`,
            error.message.includes("authentication") ? 401 : 500);
        }
      }

      if (path === "/api/analyze" && request.method === "GET") {
        try {
          const user = await getAuthenticatedUser(request);
          const interval = normalizeTimeframe(url.searchParams.get("interval") || "15m");
          const range = normalizeRange(url.searchParams.get("range") || "5d");
          if (!interval || !range) return errorResponse("Unsupported interval or historical range.", 400);

          const candleData = await getBrokerMarketData(env, user.sub, interval, range, { forAnalysis: true });
          const analysis = calculateAnalysis(candleData, interval, range);

          try {
            const saved = await saveAnalysisHistory(env, user.sub, analysis, "TECHNICAL");
            return json({ ...analysis, historySaved: true, historyId: saved.id });
          } catch (historyError) {
            return json({ ...analysis, historySaved: false, historyError: historyError.message });
          }
        } catch (error) {
          return errorResponse(error.message, error.message.includes("authentication") ? 401 : 500);
        }
      }

      if (path === "/api/analysis/history" && request.method === "GET") {
        try { return await getAnalysisHistory(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      const historyItemMatch = path.match(/^\/api\/analysis\/history\/([a-f0-9]{32})$/i);
      if (historyItemMatch && request.method === "GET") {
        try { return await getAnalysisHistoryItem(request, env, historyItemMatch[1]); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/ai" && request.method === "POST") return await handleAI(request, env);

      if (path === "/api/mt5/pair-code" && request.method === "POST") {
        try { return await createPairCode(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/mt5/pair" && request.method === "POST") {
        try { return await pairMT5Device(request, env); }
        catch (error) { return errorResponse(error.message, 400); }
      }

      if (path === "/api/mt5/devices" && request.method === "GET") {
        try { return await listMT5Devices(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/mt5/heartbeat" && request.method === "POST") {
        try { return await mt5Heartbeat(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/mt5/candles" && request.method === "POST") {
        try { return await mt5ReceiveCandles(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/mt5/candles/latest" && request.method === "GET") {
        try { return await getLatestBrokerCandles(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/mt5/commands" && request.method === "GET") {
        try { return await mt5GetCommands(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/mt5/commands/ack" && request.method === "POST") {
        try { return await mt5AcknowledgeCommand(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/mt5/reports" && request.method === "POST") {
        try { return await mt5SubmitReport(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/bot/settings" && request.method === "GET") {
        try { return await getBotSettings(request, env); }
        catch (error) { return errorResponse(error.message, 401); }
      }

      if (path === "/api/bot/settings" && request.method === "POST") {
        try { return await updateBotSettings(request, env); }
        catch (error) { return errorResponse(error.message, 400); }
      }

      return errorResponse("Endpoint not found.", 404);
    } catch (error) {
      return errorResponse(error.message || "Internal server error.", 500);
    }
  }
};
