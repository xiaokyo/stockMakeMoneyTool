// Local, one-shot price alerts. No DOM or network access: safe to test in Node.
export const PRICE_ALERTS_KEY = 'stockt.priceAlerts.v1';
export const ALERT_DIRECTIONS = Object.freeze(['upper', 'lower']);
const MAX_PRICE_ALERTS = 80;
const ALERT_SYMBOL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampDecimals(value) {
  const decimals = Number(value);
  return Number.isInteger(decimals) && decimals >= 0 && decimals <= 4 ? decimals : 2;
}

/** Round a quote target to the instrument's displayed precision. */
export function normalizeAlertPrice(price, decimals = 2) {
  if (!Number.isFinite(price) || price <= 0) return NaN;
  const places = clampDecimals(decimals);
  return Number(price.toFixed(places));
}

/** Parse a strictly positive decimal entered by the user. Returns null when invalid. */
export function parseAlertPrice(raw, decimals = 2) {
  const text = String(raw ?? '').trim();
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return null;
  const normalized = normalizeAlertPrice(value, decimals);
  return Number.isFinite(normalized) && normalized > 0 ? normalized : null;
}

/**
 * A target must be reachable from the current price: upper strictly above,
 * lower strictly below. The same rule is used before arming and before re-arming.
 */
export function validateAlertTarget(direction, target, lastPrice) {
  if (!ALERT_DIRECTIONS.includes(direction)) return 'invalid_direction';
  if (!Number.isFinite(target) || target <= 0) return 'invalid_price';
  if (!Number.isFinite(lastPrice) || lastPrice <= 0) return 'no_market_price';
  if (direction === 'upper' && target <= lastPrice) return 'upper_not_above';
  if (direction === 'lower' && target >= lastPrice) return 'lower_not_below';
  return null;
}

/** Return the entry for a symbol without exposing a mutable fallback. */
export function getPriceAlertEntry(alerts, symbol) {
  if (!isRecord(alerts) || typeof symbol !== 'string') return null;
  const entry = alerts[symbol];
  return isRecord(entry) ? entry : null;
}

/** Arm (or replace) one side of a symbol's alert pair. Replacing resets triggered state. */
export function setPriceAlert(alerts, symbol, direction, price, decimals = 2) {
  if (typeof symbol !== 'string' || !ALERT_SYMBOL_RE.test(symbol)) {
    throw new TypeError('Invalid symbol for price alert');
  }
  if (!ALERT_DIRECTIONS.includes(direction)) {
    throw new TypeError('Invalid price alert direction');
  }
  const places = clampDecimals(decimals);
  const normalized = normalizeAlertPrice(Number(price), places);
  if (!Number.isFinite(normalized) || normalized <= 0) {
    throw new TypeError('Invalid price alert target');
  }
  const existing = getPriceAlertEntry(alerts, symbol);
  const entry = existing ? { ...existing } : { upper: null, lower: null };
  entry[direction] = {
    price: normalized,
    decimals: places,
    triggeredAt: null,
    triggeredPrice: null,
  };
  return { ...(isRecord(alerts) ? alerts : {}), [symbol]: entry };
}

/** Remove one alert side. Empty symbol entries are dropped from the map. */
export function removePriceAlert(alerts, symbol, direction) {
  const existing = getPriceAlertEntry(alerts, symbol);
  if (!existing || !existing[direction]) return isRecord(alerts) ? alerts : {};
  const next = { ...alerts };
  const entry = { ...existing, [direction]: null };
  if (!entry.upper && !entry.lower) delete next[symbol];
  else next[symbol] = entry;
  return next;
}

export function countPriceAlerts(entry) {
  let armed = 0;
  let triggered = 0;
  for (const direction of ALERT_DIRECTIONS) {
    const alert = isRecord(entry) ? entry[direction] : null;
    if (!isRecord(alert)) continue;
    if (alert.triggeredAt == null) armed += 1;
    else triggered += 1;
  }
  return { armed, triggered, total: armed + triggered };
}

/**
 * Evaluate both sides against one price tick.
 * Pure: entries and their alerts are never mutated. A hit stays triggered,
 * even if later ticks come back across the target, until explicitly re-armed.
 */
export function evaluatePriceAlerts(entry, lastPrice, now = Date.now()) {
  if (!isRecord(entry) || !Number.isFinite(lastPrice) || lastPrice <= 0 || !Number.isFinite(now)) {
    return { entry, hits: [] };
  }
  let next = entry;
  const hits = [];
  for (const direction of ALERT_DIRECTIONS) {
    const alert = next[direction];
    if (!isRecord(alert) || alert.triggeredAt != null) continue;
    if (!Number.isFinite(alert.price) || alert.price <= 0) continue;
    const crossed = direction === 'upper' ? lastPrice >= alert.price : lastPrice <= alert.price;
    if (!crossed) continue;
    if (next === entry) next = { ...entry };
    const triggeredPrice = lastPrice;
    next[direction] = { ...alert, triggeredAt: now, triggeredPrice };
    hits.push({
      direction,
      target: alert.price,
      price: triggeredPrice,
      triggeredAt: now,
      decimals: clampDecimals(alert.decimals),
    });
  }
  return { entry: next, hits };
}

/**
 * Re-arm a fired alert only when price is back on the correct side of its target.
 * Returns the original map when re-arming is unsafe or the alert is not triggered.
 */
export function rearmPriceAlert(alerts, symbol, direction, lastPrice) {
  const existing = getPriceAlertEntry(alerts, symbol);
  const alert = existing ? existing[direction] : null;
  if (!isRecord(alert) || alert.triggeredAt == null) return alerts;
  if (validateAlertTarget(direction, alert.price, lastPrice)) return alerts;
  const entry = {
    ...existing,
    [direction]: {
      price: alert.price,
      decimals: clampDecimals(alert.decimals),
      triggeredAt: null,
      triggeredPrice: null,
    },
  };
  return { ...alerts, [symbol]: entry };
}

/** Keep only valid alert records from untrusted persisted JSON. */
export function sanitizePriceAlerts(raw) {
  if (!isRecord(raw)) return {};
  const clean = {};
  let symbols = 0;
  for (const [symbol, rawEntry] of Object.entries(raw)) {
    if (!ALERT_SYMBOL_RE.test(symbol) || !isRecord(rawEntry)) continue;
    const entry = { upper: null, lower: null };
    for (const direction of ALERT_DIRECTIONS) {
      const rawAlert = rawEntry[direction];
      if (!isRecord(rawAlert)) continue;
      const places = clampDecimals(rawAlert.decimals);
      const price = normalizeAlertPrice(Number(rawAlert.price), places);
      if (!Number.isFinite(price) || price <= 0) continue;
      let triggeredAt = null;
      let triggeredPrice = null;
      if (rawAlert.triggeredAt != null) {
        // A malformed "fired" record must not silently become an armed alert.
        if (
          typeof rawAlert.triggeredAt !== 'number'
          || !Number.isFinite(rawAlert.triggeredAt)
          || rawAlert.triggeredAt <= 0
        ) {
          continue;
        }
        triggeredAt = rawAlert.triggeredAt;
        const firedAt = Number(rawAlert.triggeredPrice);
        triggeredPrice = Number.isFinite(firedAt) && firedAt > 0 ? firedAt : null;
      }
      entry[direction] = { price, decimals: places, triggeredAt, triggeredPrice };
    }
    if (!entry.upper && !entry.lower) continue;
    if (symbols >= MAX_PRICE_ALERTS) break;
    clean[symbol] = entry;
    symbols += 1;
  }
  return clean;
}

/** Read persisted alerts. Corrupt JSON or unavailable storage yields an empty map. */
export function loadPriceAlerts(storage = globalThis.localStorage) {
  try {
    if (!storage) return {};
    const raw = storage.getItem(PRICE_ALERTS_KEY);
    if (!raw) return {};
    return sanitizePriceAlerts(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** Persist sanitized alerts. Storage failures never break live monitoring. */
export function savePriceAlerts(alerts, storage = globalThis.localStorage) {
  try {
    if (!storage) return false;
    storage.setItem(PRICE_ALERTS_KEY, JSON.stringify(sanitizePriceAlerts(alerts)));
    return true;
  } catch {
    return false;
  }
}
