import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRICE_ALERTS_KEY,
  countPriceAlerts,
  evaluatePriceAlerts,
  loadPriceAlerts,
  parseAlertPrice,
  rearmPriceAlert,
  removePriceAlert,
  savePriceAlerts,
  setPriceAlert,
  validateAlertTarget,
} from '../public/alerts.js';

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { data.set(key, String(value)); },
  };
}

test('parseAlertPrice accepts positive decimals and rounds to quote precision', () => {
  assert.equal(parseAlertPrice('1800.5', 2), 1800.5);
  assert.equal(parseAlertPrice(' 12.3456 ', 3), 12.346);
  assert.equal(parseAlertPrice('.5', 2), 0.5);
  assert.equal(parseAlertPrice('0005.230', 3), 5.23);
  for (const raw of ['', ' ', '0', '0.000', '-1', 'abc', '12abc', '1e3', 'Infinity', 'NaN', null, undefined, '0.004']) {
    assert.equal(parseAlertPrice(raw, 2), null, `rejects ${String(raw)}`);
  }
});

test('validateAlertTarget requires a strictly reachable side', () => {
  assert.equal(validateAlertTarget('upper', 10.01, 10), null);
  assert.equal(validateAlertTarget('lower', 9.99, 10), null);
  assert.equal(validateAlertTarget('upper', 10, 10), 'upper_not_above');
  assert.equal(validateAlertTarget('upper', 9.99, 10), 'upper_not_above');
  assert.equal(validateAlertTarget('lower', 10, 10), 'lower_not_below');
  assert.equal(validateAlertTarget('lower', 10.01, 10), 'lower_not_below');
  assert.equal(validateAlertTarget('upper', 0, 10), 'invalid_price');
  assert.equal(validateAlertTarget('lower', NaN, 10), 'invalid_price');
  assert.equal(validateAlertTarget('upper', 11, 0), 'no_market_price');
  assert.equal(validateAlertTarget('sideways', 11, 10), 'invalid_direction');
});

test('setPriceAlert creates, replaces and resets one side without mutating the input', () => {
  const empty = Object.freeze({});
  const one = setPriceAlert(empty, '600519', 'upper', 1800.126, 2);
  assert.deepEqual(empty, {});
  assert.deepEqual(one['600519'].upper, {
    price: 1800.13, decimals: 2, triggeredAt: null, triggeredPrice: null,
  });
  assert.equal(one['600519'].lower, null);
  const other = setPriceAlert(one, '000001', 'lower', 9.876, 3);
  assert.deepEqual(one, setPriceAlert(empty, '600519', 'upper', 1800.126, 2));
  assert.equal(other['000001'].lower.price, 9.876);
  assert.equal(other['600519'].upper.price, 1800.13);

  const fired = evaluatePriceAlerts(one['600519'], 1801, 1234);
  assert.equal(fired.hits.length, 1);
  const firedMap = { ...other, '600519': fired.entry };
  const rearmed = rearmPriceAlert(firedMap, '600519', 'upper', 1790);
  assert.equal(rearmed['600519'].upper.triggeredAt, null);
  const replaced = setPriceAlert(firedMap, '600519', 'upper', 1810, 2);
  assert.equal(replaced['600519'].upper.triggeredAt, null);
  assert.equal(replaced['600519'].upper.price, 1810);
  assert.equal(firedMap['600519'].upper.triggeredAt, 1234);
  assert.throws(() => setPriceAlert(empty, '600519', 'middle', 10, 2), TypeError);
  assert.throws(() => setPriceAlert(empty, 'bad symbol', 'upper', 10, 2), TypeError);
  assert.throws(() => setPriceAlert(empty, '600519', 'upper', 0, 2), TypeError);
});

test('removePriceAlert removes only selected side and drops empty symbol entries', () => {
  const map = setPriceAlert(setPriceAlert({}, '600519', 'upper', 1801, 2), '600519', 'lower', 1751, 2);
  const upperOnly = removePriceAlert(map, '600519', 'lower');
  assert.equal(upperOnly['600519'].lower, null);
  assert.equal(upperOnly['600519'].upper.price, 1801);
  assert.equal(map['600519'].lower.price, 1751);
  const none = removePriceAlert(upperOnly, '600519', 'upper');
  assert.deepEqual(none, {});
  const missing = removePriceAlert(none, '600519', 'upper');
  assert.equal(missing, none);
});

test('countPriceAlerts counts armed and fired sides independently', () => {
  assert.deepEqual(countPriceAlerts(null), { armed: 0, triggered: 0, total: 0 });
  let entry = setPriceAlert({}, '600519', 'upper', 1800, 2)['600519'];
  entry = setPriceAlert({ '600519': entry }, '600519', 'lower', 1750, 2)['600519'];
  assert.deepEqual(countPriceAlerts(entry), { armed: 2, triggered: 0, total: 2 });
  const firedEntry = evaluatePriceAlerts(entry, 1800, 100).entry;
  assert.deepEqual(countPriceAlerts(firedEntry), { armed: 1, triggered: 1, total: 2 });
});

test('evaluatePriceAlerts crosses inclusively, triggers one-shot, and never mutates', () => {
  const entry = setPriceAlert(
    setPriceAlert({}, '600519', 'upper', 1800, 2),
    '600519', 'lower', 1750, 2,
  )['600519'];
  const before = JSON.parse(JSON.stringify(entry));
  for (const price of [0, -1, NaN, Infinity]) {
    const bad = evaluatePriceAlerts(entry, price, 100);
    assert.equal(bad.entry, entry);
    assert.deepEqual(bad.hits, []);
  }
  const unchanged = evaluatePriceAlerts(entry, 1799.99, 100);
  assert.equal(unchanged.entry, entry);
  assert.deepEqual(unchanged.hits, []);

  const upper = evaluatePriceAlerts(entry, 1800, 1000);
  assert.deepEqual(entry, before);
  assert.equal(upper.hits.length, 1);
  assert.deepEqual(upper.hits[0], {
    direction: 'upper', target: 1800, price: 1800, triggeredAt: 1000, decimals: 2,
  });
  assert.deepEqual(upper.entry.upper, {
    price: 1800, decimals: 2, triggeredAt: 1000, triggeredPrice: 1800,
  });
  assert.equal(upper.entry.lower.triggeredAt, null);

  // Already fired side is one-shot, even after price falls back and then crosses again.
  const retreat = evaluatePriceAlerts(upper.entry, 1700, 2000);
  assert.deepEqual(retreat.hits.map(h => h.direction), ['lower']);
  assert.deepEqual(retreat.entry.upper, upper.entry.upper);
  const rightAtLower = evaluatePriceAlerts(upper.entry, 1750, 1500);
  assert.deepEqual(rightAtLower.hits[0], {
    direction: 'lower', target: 1750, price: 1750, triggeredAt: 1500, decimals: 2,
  });
  const stillFired = evaluatePriceAlerts(retreat.entry, 2000, 3000);
  assert.equal(stillFired.entry, retreat.entry);
  assert.deepEqual(stillFired.hits, []);
  assert.equal(stillFired.entry.upper.triggeredAt, 1000);
  assert.equal(stillFired.entry.lower.triggeredAt, 2000);
});

test('rearmPriceAlert only re-arms a fired alert when price is back on the correct side', () => {
  let map = setPriceAlert(setPriceAlert({}, '600519', 'upper', 1800, 2), '600519', 'lower', 1750, 2);
  const upperFired = evaluatePriceAlerts(map['600519'], 1801, 1000);
  map = { ...map, '600519': upperFired.entry };
  assert.equal(rearmPriceAlert(map, '600519', 'upper', 1810), map);
  assert.equal(rearmPriceAlert(map, '600519', 'upper', 1800), map);
  assert.equal(rearmPriceAlert(map, '600519', 'lower', 1700), map);
  assert.equal(rearmPriceAlert(map, '600519', 'upper', NaN), map);
  assert.equal(rearmPriceAlert(map, 'missing', 'upper', 1700), map);
  const rearmed = rearmPriceAlert(map, '600519', 'upper', 1799.99);
  assert.notEqual(rearmed, map);
  assert.deepEqual(rearmed['600519'].upper, {
    price: 1800, decimals: 2, triggeredAt: null, triggeredPrice: null,
  });
  assert.deepEqual(rearmed['600519'].lower, map['600519'].lower);
  assert.equal(map['600519'].upper.triggeredAt, 1000);
  const again = evaluatePriceAlerts(rearmed['600519'], 1801, 5000);
  assert.equal(again.hits.length, 1);
  assert.equal(again.entry.upper.triggeredAt, 5000);

  let lowerMap = setPriceAlert({}, '000001', 'lower', 10, 2);
  lowerMap = { '000001': evaluatePriceAlerts(lowerMap['000001'], 9.99, 100).entry };
  assert.equal(rearmPriceAlert(lowerMap, '000001', 'lower', 9.5), lowerMap);
  const lowerBack = rearmPriceAlert(lowerMap, '000001', 'lower', 10.01);
  assert.equal(lowerBack['000001'].lower.triggeredAt, null);
});

test('load/save alerts survive round trips and reject corrupt or unsafe data', () => {
  const storage = memoryStorage();
  let map = setPriceAlert(setPriceAlert({}, '600519', 'upper', 1801.236, 3), '000001', 'lower', 9.5, 2);
  map = { ...map, '600519': evaluatePriceAlerts(map['600519'], 1802.01, 1700000000000).entry };
  assert.equal(savePriceAlerts(map, storage), true);
  assert.equal(storage.data.has(PRICE_ALERTS_KEY), true);
  assert.deepEqual(loadPriceAlerts(storage), map);
  assert.deepEqual(loadPriceAlerts(memoryStorage({ [PRICE_ALERTS_KEY]: '{broken' })), {});
  assert.deepEqual(loadPriceAlerts({ getItem() { throw new Error('denied'); } }), {});
  assert.equal(savePriceAlerts(map, { setItem() { throw new Error('quota'); } }), false);

  const raw = {
    '600519': {
      upper: { price: '1801.2359', decimals: 3, triggeredAt: null },
      lower: { price: -1, decimals: 2 },
    },
    '000001': { lower: { price: 9.5, decimals: 99, triggeredAt: 123, triggeredPrice: '9.49' } },
    'bad symbol': { upper: { price: 10 } },
    '300750': { upper: { price: 'NaN' }, lower: null },
    '601318': { upper: { price: 50, triggeredAt: 'yesterday' } },
  };
  assert.deepEqual(loadPriceAlerts(memoryStorage({ [PRICE_ALERTS_KEY]: JSON.stringify(raw) })), {
    '600519': {
      upper: { price: 1801.236, decimals: 3, triggeredAt: null, triggeredPrice: null },
      lower: null,
    },
    '000001': {
      upper: null,
      lower: { price: 9.5, decimals: 2, triggeredAt: 123, triggeredPrice: 9.49 },
    },
  });
  assert.deepEqual(loadPriceAlerts(memoryStorage({ [PRICE_ALERTS_KEY]: '[]' })), {});
  assert.deepEqual(loadPriceAlerts(null), {});
  assert.equal(savePriceAlerts(map, null), false);
});

test('loadPriceAlerts caps persisted symbols defensively', () => {
  const raw = {};
  for (let i = 0; i < 85; i += 1) {
    raw[String(600000 + i)] = { upper: { price: 10 + i, decimals: 2 } };
  }
  const loaded = loadPriceAlerts(memoryStorage({ [PRICE_ALERTS_KEY]: JSON.stringify(raw) }));
  assert.equal(Object.keys(loaded).length, 80);
  assert.equal(loadPriceAlerts(memoryStorage({ [PRICE_ALERTS_KEY]: 'null' })).constructor, Object);
});
