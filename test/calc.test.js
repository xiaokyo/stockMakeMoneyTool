import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TIME_SLOTS,
  SLOTS_5M,
  normalizeBias,
  normalizeMoney,
  dailyOpsLimit,
  limitSignalsByDay,
  buildTradePairs,
  settleIntradayTrades,
  formatSignedMoney,
  MIN_TRADE_AMOUNT,
  DEFAULT_COMMISSION_RATE,
  DEFAULT_MIN_COMMISSION,
  isEtfSecurity,
  biasSignals,
  movingAverage,
  klineSignals,
  detectPriceZones,
  tradesToCsv,
  compareVersions,
  tradeStats,
  detectChanPoints,
  analyzeChan,
  classifyChanRegimes,
  forecastChanStroke,
  latestPriceZone,
  adaptiveBiasThreshold,
  adaptiveZoneThreshold,
  historicalBiasThresholds,
  computeIntradayAxis,
  computeFreeAxis,
  computeKlineAxis,
  ema,
  macd,
  computeMacdAxis,
  computeVolumeAxis,
  sessionMinutes,
  filterNearSignals,
  barSequence,
  formatPrice,
  formatSigned,
  changePct,
  amplitudePct,
  formatVolume,
  formatAmount,
  formatCompact,
  nextSessionOpenDelay,
  isUsMarketDst,
  isGlobalMarketOpen,
  nextGlobalMarketOpenDelay,
} from '../public/calc.js';

test('normalizeBias 校验范围并保留两位小数', () => {
  assert.equal(normalizeBias('1'), 1);
  assert.equal(normalizeBias('2.345'), 2.35);
  assert.equal(normalizeBias(0.01), 0.01);
  assert.equal(normalizeBias(50), 50);
  assert.equal(normalizeBias(''), null);
  assert.equal(normalizeBias('abc'), null);
  assert.equal(normalizeBias(0), null);
  assert.equal(normalizeBias(-1), null);
  assert.equal(normalizeBias(50.01), null);
  assert.equal(normalizeBias(Infinity), null);
});

test('biasSignals：低于阈值标 B、高于阈值标 S，越线一次只标一次', () => {
  const vals = [
    { price: 100, base: 100 }, // 0%
    { price: 98.9, base: 100 }, // -1.1% → B
    { price: 98.5, base: 100 }, // 仍在阈值下方，不重复标
    { price: 99.5, base: 100 }, // 回到区间内，重置
    { price: 98.9, base: 100 }, // 再次越线 → B
    null,
    { price: 101.2, base: 100 }, // +1.2% → S
    { price: 101.5, base: 100 }, // 持续超阈值，不重复标
    { price: 100.5, base: 100 }, // 重置
    { price: 101.0, base: 100 }, // 恰好等于阈值，算越线 → S
  ];
  const sigs = biasSignals(vals, 1);
  assert.deepEqual(
    sigs.map((s) => [s.index, s.side, s.price]),
    [
      [1, 'B', 98.9],
      [4, 'B', 98.9],
      [6, 'S', 101.2],
      [9, 'S', 101],
    ],
  );
  assert.ok(Math.abs(sigs[0].bias - -1.1) < 1e-9);
  assert.ok(Math.abs(sigs[2].bias - 1.2) < 1e-9);
});

test('biasSignals：从一侧直接冲到另一侧会触发反向信号', () => {
  const sigs = biasSignals(
    [
      { price: 98.5, base: 100 },
      { price: 101.5, base: 100 },
    ],
    1,
  );
  assert.deepEqual(sigs.map((s) => s.side), ['B', 'S']);
  assert.deepEqual(sigs.map((s) => s.index), [0, 1]);
});

test('latestPriceZone：取时间最靠后的有效重复区间', () => {
  const zones = [
    { startIndex: 0, endIndex: 10, low: 9, high: 10 },
    { startIndex: 30, endIndex: 55, low: 10, high: 11 },
    { startIndex: 12, endIndex: 28, low: 8, high: 9.5 },
    { startIndex: 60, endIndex: 70, low: 5, high: 5 },
  ];
  assert.equal(latestPriceZone(zones).endIndex, 55);
  assert.equal(latestPriceZone([]), null);
  assert.equal(latestPriceZone(null), null);
});

test('adaptiveBiasThreshold：按当前均价把重复区间上下沿折算为 S/B 乖离阈值', () => {
  const zone = { low: 10, high: 11 };
  const t = adaptiveBiasThreshold(zone, 10.5);
  assert.ok(Math.abs(t.upper - (0.5 / 10.5) * 100) < 1e-9);
  assert.ok(Math.abs(t.lower - (0.5 / 10.5) * 100) < 1e-9);
  const t2 = adaptiveBiasThreshold(zone, 10.8);
  assert.ok(Math.abs(t2.upper - (0.2 / 10.8) * 100) < 1e-9);
  assert.ok(Math.abs(t2.lower - (0.8 / 10.8) * 100) < 1e-9);
  assert.equal(adaptiveBiasThreshold(zone, 0), null);
  assert.equal(adaptiveBiasThreshold(null, 10), null);
});

test('adaptiveZoneThreshold：基准越过箱体时按最近边界折算，另一侧回退默认阈值', () => {
  const zone = { low: 10, high: 11 };
  const inside = adaptiveZoneThreshold(zone, 10.5, 1);
  assert.ok(Math.abs(inside.upper - (0.5 / 10.5) * 100) < 1e-9);
  assert.ok(Math.abs(inside.lower - (0.5 / 10.5) * 100) < 1e-9);
  // 基准高于上沿（向上突破）：回踩上沿 high 是最近支撑 → B；S 回退到 1%
  const rawAbove = adaptiveBiasThreshold(zone, 12);
  assert.equal(rawAbove.upper, null);
  assert.ok(Math.abs(rawAbove.lower - (1 / 12) * 100) < 1e-9);
  const above = adaptiveZoneThreshold(zone, 12, 1);
  assert.equal(above.upper, 1);
  assert.ok(Math.abs(above.lower - (1 / 12) * 100) < 1e-9);
  // 基准低于下沿：反抽下沿 low 是最近阻力 → S；B 回退到 1%
  const rawBelow = adaptiveBiasThreshold(zone, 9);
  assert.ok(Math.abs(rawBelow.upper - (1 / 9) * 100) < 1e-9);
  assert.equal(rawBelow.lower, null);
  const below = adaptiveZoneThreshold(zone, 9, 1);
  assert.ok(Math.abs(below.upper - (1 / 9) * 100) < 1e-9);
  assert.equal(below.lower, 1);
});

test('biasSignals：自适应阈值随均价变化，区间内触及上下沿、突破后回踩上沿触发', () => {
  const zone = { low: 10, high: 11 };
  const values = [
    { price: 10.5, base: 10.5 },
    { price: 10.0, base: 10.6 }, // 区间内触及下沿 → B
    { price: 10.5, base: 10.5 }, // 回到区间内，重置
    { price: 11.0, base: 10.6 }, // 区间内触及上沿 → S
    { price: 11.2, base: 12.0 }, // 均价高于上沿，价格仍在上沿上方 → 重置
    { price: 11.0, base: 12.0 }, // 回踩区间上沿 → B
  ];
  const sigs = biasSignals(values, (v) => adaptiveZoneThreshold(zone, v.base, 1));
  assert.deepEqual(sigs.map((s) => [s.index, s.side]), [
    [1, 'B'],
    [3, 'S'],
    [5, 'B'],
  ]);
});

test('movingAverage 滑动平均与预热期', () => {
  assert.deepEqual(movingAverage([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
  assert.deepEqual(movingAverage([1, 2], 3), [null, null]);
  assert.deepEqual(movingAverage([], 3), []);
});

test('klineSignals 以收盘价对 MA 的乖离触发', () => {
  const bars = [
    ['t0', 10, 10, 10, 10, 1, 1],
    ['t1', 10, 10, 10, 10, 1, 1],
    ['t2', 10, 10, 10, 10, 1, 1],
    ['t3', 10, 10, 10, 8.5, 1, 1], // MA3=9.5, bias=-10.53% → B
    ['t4', 10, 10, 10, 8.4, 1, 1], // 仍低于阈值，不重复
    ['t5', 10, 10, 10, 13, 1, 1], // MA3≈9.97, bias=+30.4% → S
  ];
  const sigs = klineSignals(bars, 3, 2);
  assert.deepEqual(sigs.map((s) => [s.index, s.side, s.time]), [
    [3, 'B', 't3'],
    [5, 'S', 't5'],
  ]);
  assert.ok(Math.abs(sigs[0].bias - ((8.5 - 9.5) / 9.5) * 100) < 1e-9);
  assert.equal(sigs[0].ma, sigs[0].base);
});

test('klineSignals：支持按重复区间自适应的动态阈值', () => {
  const bars = [
    ['t0', 10, 10, 10, 10, 1, 1],
    ['t1', 10, 10, 10, 10, 1, 1],
    ['t2', 10, 10, 10, 10, 1, 1],
    ['t3', 10, 10, 8.4, 8.5, 1, 1], // MA3=9.5，收盘 8.5 未到区间下沿 8.4，不标
    ['t4', 10, 10, 8.3, 8.3, 1, 1], // MA3≈8.93，收盘跌破下沿 8.4 → B
    ['t5', 10, 10, 10.2, 10.2, 1, 1], // MA3=9.0，收盘触及上沿 10 → S
  ];
  const zone = { low: 8.4, high: 10 };
  const sigs = klineSignals(bars, 3, (v) => adaptiveZoneThreshold(zone, v.base, 2));
  assert.deepEqual(sigs.map((s) => [s.index, s.side, s.time]), [
    [4, 'B', 't4'],
    [5, 'S', 't5'],
  ]);
});

test('historicalBiasThresholds：只用此前样本，当前点不影响自身阈值', () => {
  const values = [
    { price: 100.2, base: 100 },
    { price: 99.8, base: 100 },
    { price: 100.4, base: 100 },
    { price: 99.6, base: 100 },
    { price: 120, base: 100 },
    { price: 100, base: 100 },
  ];
  const thresholds = historicalBiasThresholds(values, {
    minSamples: 3,
    lookback: 60,
    percentile: 1,
    fallback: 1,
  });
  assert.deepEqual(thresholds.slice(0, 3), [1, 1, 1]);
  // 第 4 个点只看前 3 个点：max(|0.2|, |0.2|, |0.4|) = 0.4，当前点的 20% 尚未参与
  assert.ok(Math.abs(thresholds[3] - 0.4) < 1e-9);
  // 第 5 个点的 20% 不参与自身，只影响第 6 个点（默认上限 4 倍 fallback，因此钳制到 4）
  assert.ok(Math.abs(thresholds[4] - 0.4) < 1e-9);
  assert.equal(thresholds[5], 4);
});

test('historicalBiasThresholds：窗口、上下限和无效样本', () => {
  const values = [
    { price: 110, base: 100 },
    null,
    { price: 110, base: 100 },
    { price: 100.5, base: 100 },
    { price: 100.2, base: 100 },
    { price: 100.1, base: 100 },
  ];
  const thresholds = historicalBiasThresholds(values, {
    lookback: 2,
    minSamples: 2,
    percentile: 0.5,
    fallback: 1,
    min: 0.3,
    max: 4,
  });
  assert.deepEqual(thresholds.slice(0, 3), [1, 1, 1]);
  // 第 4 个点此前只有两个有效点（10、10），并被上限 4 钳制
  assert.equal(thresholds[3], 4);
  // 第 5 个点窗口为 [10, 0.5]，中位数按最近秩取 0.5
  assert.equal(thresholds[4], 0.5);
  // 第 6 个点窗口为 [0.5, 0.2]，中位数取 0.2，受下限 0.3 钳制
  assert.equal(thresholds[5], 0.3);
  // 空输入、非法选项安全回退
  assert.deepEqual(historicalBiasThresholds([], {}), []);
  assert.deepEqual(historicalBiasThresholds(null, {}), []);
  assert.deepEqual(historicalBiasThresholds([{ price: 100, base: 0 }], { minSamples: 1, fallback: 1 }), [1]);
});

test('detectChanPoints：识别一/二/三买卖点并给出详细理由', () => {
  const mulberry32 = (seed) => {
    let t = seed >>> 0;
    return () => {
      t += 0x6d2b79f5;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
  };
  const r = mulberry32(181);
  let p = 10;
  const closes = [];
  for (let i = 0; i < 260; i++) {
    const regime = Math.floor(i / 45) % 4;
    const drift = [0.02, -0.03, 0.05, -0.05][regime];
    p += (r() - 0.5) * 0.4 + drift;
    closes.push(Math.max(2, p));
  }
  const bars = closes.map((cl, i) => [`t${i}`, cl, cl + 0.12, cl - 0.12, cl, 1000, 1_000_000]);
  const pts = detectChanPoints(bars, { decimals: 2 });
  assert.ok(pts.length >= 6);
  const types = new Set(pts.map((x) => x.type));
  for (const t of ['1B', '2B', '3B', '1S', '2S', '3S']) assert.ok(types.has(t), `应包含 ${t}`);
  assert.deepEqual(pts.map((x) => x.index), pts.map((x) => x.index).slice().sort((a, b) => a - b));
  for (const pt of pts) {
    assert.equal(pt.side, pt.type.endsWith('B') ? 'B' : 'S');
    assert.equal(pt.time, bars[pt.index][0]);
    assert.ok(Number.isFinite(pt.price) && pt.price > 0);
    assert.ok(pt.reason.length > 30);
  }
  const reasonOf = (t) => pts.find((x) => x.type === t).reason;
  assert.match(reasonOf('1B'), /底背驰.*MACD 绿柱面积/);
  assert.match(reasonOf('2B'), /高于一买低点/);
  assert.match(reasonOf('3B'), /高于中枢上沿/);
  assert.match(reasonOf('1S'), /顶背驰.*MACD 红柱面积/);
  assert.match(reasonOf('2S'), /低于一卖高点/);
  assert.match(reasonOf('3S'), /低于中枢下沿/);
  assert.deepEqual(detectChanPoints([]), []);
  assert.deepEqual(detectChanPoints(bars.slice(0, 8)), []);
});

test('analyzeChan：同时输出笔、线段与中枢结构', () => {
  const mulberry32 = (seed) => {
    let t = seed >>> 0;
    return () => {
      t += 0x6d2b79f5;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
  };
  const r = mulberry32(181);
  let p = 10;
  const closes = [];
  for (let i = 0; i < 260; i++) {
    const regime = Math.floor(i / 45) % 4;
    const drift = [0.02, -0.03, 0.05, -0.05][regime];
    p += (r() - 0.5) * 0.4 + drift;
    closes.push(Math.max(2, p));
  }
  const bars = closes.map((cl, i) => [`t${i}`, cl, cl + 0.12, cl - 0.12, cl, 1000, 1_000_000]);
  const analysis = analyzeChan(bars, { decimals: 2 });
  assert.ok(analysis.strokes.length >= 5);
  for (let i = 0; i < analysis.strokes.length; i++) {
    const s = analysis.strokes[i];
    assert.ok(s.endIdx > s.startIdx);
    assert.equal(s.startPrice, i === 0 ? s.startPrice : analysis.strokes[i - 1].endPrice);
    if (i > 0) assert.notEqual(s.dir, analysis.strokes[i - 1].dir);
  }
  assert.ok(analysis.segments.length >= 1);
  for (const seg of analysis.segments) {
    assert.ok(seg.strokeCount >= 3);
    assert.ok(seg.endIdx > seg.startIdx);
    assert.ok(Number.isFinite(seg.startPrice) && Number.isFinite(seg.endPrice));
  }
  assert.ok(analysis.centers.length >= 1);
  for (const c of analysis.centers) {
    assert.ok(c.zg > c.zd);
    assert.ok(c.strokeCount >= 3);
    assert.ok(c.endIdx >= c.startIdx);
  }
  assert.deepEqual(analysis.points, detectChanPoints(bars, { decimals: 2 }));
  const divDirs = new Set(analysis.divergences.map((d) => d.direction));
  assert.ok(divDirs.has('上涨背驰'), '应识别上涨背驰（顶背驰）');
  assert.ok(divDirs.has('下跌背驰'), '应识别下跌背驰（底背驰）');
  const divKeys = new Set();
  for (const d of analysis.divergences) {
    assert.ok(d.side === 'S' ? d.type === 'top' && d.label === '顶背驰' : d.type === 'bottom' && d.label === '底背驰');
    assert.equal(d.time, bars[d.index][0]);
    assert.ok(Number.isFinite(d.price) && d.price > 0);
    assert.ok(d.prevMomentum > 0 && d.curMomentum < d.prevMomentum);
    assert.match(d.reason, /背驰|一买|一卖/);
    const key = `${d.index}:${d.side}`;
    assert.ok(!divKeys.has(key), '背驰点不应重复');
    divKeys.add(key);
  }
  for (const p of analysis.points.filter((x) => x.type === '1B' || x.type === '1S')) {
    assert.ok(analysis.divergences.some((d) => d.index === p.index && d.side === p.side), `${p.type} 必须有对应背驰提醒`);
  }
  assert.ok(analysis.regimes.length >= 1);
  const regimeDirs = new Set(analysis.regimes.map((r) => r.label));
  assert.ok(regimeDirs.has('上涨趋势'));
  assert.ok(regimeDirs.has('下跌趋势'));
  const seenCenters = new Set();
  for (const r of analysis.regimes) {
    assert.ok(r.centerCount >= 1);
    for (let k = r.centerStart; k <= r.centerEnd; k++) {
      assert.ok(!seenCenters.has(k), '同一中枢不能同时归入两个结构');
      seenCenters.add(k);
      assert.equal(analysis.centers[k].regimeLabel, r.label);
    }
  }
  assert.equal(seenCenters.size, analysis.centers.length);
});

test('classifyChanRegimes：同向不重叠至少两中枢才是趋势，其余为盘整', () => {
  const mk = (zd, zg, i) => ({ zd, zg, startIdx: i, endIdx: i + 1, startTime: `t${i}`, endTime: `t${i + 1}` });
  const up = classifyChanRegimes([mk(10, 11, 0), mk(12, 13, 2), mk(14, 15, 4)]);
  assert.equal(up.length, 1);
  assert.equal(up[0].label, '上涨趋势');
  assert.equal(up[0].direction, 'up');
  assert.equal(up[0].centerCount, 3);
  assert.equal(up[0].zd, 10);
  assert.equal(up[0].zg, 15);

  const down = classifyChanRegimes([mk(14, 15, 0), mk(12, 13, 2), mk(10, 11, 4)]);
  assert.equal(down[0].label, '下跌趋势');
  assert.equal(down[0].direction, 'down');

  const single = classifyChanRegimes([mk(10, 11, 0)]);
  assert.equal(single.length, 1);
  assert.equal(single[0].label, '盘整');
  assert.equal(single[0].centerCount, 1);

  const overlap = classifyChanRegimes([mk(10, 12, 0), mk(11, 13, 2)]);
  assert.equal(overlap.length, 1);
  assert.equal(overlap[0].label, '盘整');
  assert.equal(overlap[0].centerCount, 2);

  // 先上涨后下跌，边界中枢不能同时算入两个结构。
  const mixed = classifyChanRegimes([mk(10, 11, 0), mk(12, 13, 2), mk(8, 9, 4), mk(6, 7, 6)]);
  assert.deepEqual(mixed.map((r) => [r.label, r.centerCount]), [['上涨趋势', 2], ['下跌趋势', 2]]);
  assert.deepEqual(classifyChanRegimes([]), []);
  assert.deepEqual(classifyChanRegimes(null), []);
});

test('forecastChanStroke：按笔方向交替预测下一笔，虚线段从最后笔终点到最新价', () => {
  const upLast = [{ dir: 'down', endIdx: 4, endPrice: 10 }, { dir: 'up', endIdx: 8, endPrice: 12 }];
  const down = forecastChanStroke(upLast, 10, 11.2);
  assert.equal(down.direction, 'down');
  assert.equal(down.label, '预测笔 ↓');
  assert.equal(down.startIdx, 8);
  assert.equal(down.endIdx, 10);
  assert.equal(down.startPrice, 12);
  assert.equal(down.endPrice, 11.2);

  const downLast = [{ dir: 'up', endIdx: 4, endPrice: 12 }, { dir: 'down', endIdx: 8, endPrice: 10 }];
  const up = forecastChanStroke(downLast, 10, 11.2);
  assert.equal(up.direction, 'up');
  assert.equal(up.label, '预测笔 ↑');
  assert.equal(up.startPrice, 10);
  assert.equal(up.endPrice, 11.2);

  assert.equal(forecastChanStroke(upLast, 10, 12.5), null, '价格未按反向运行时不出预测');
  assert.equal(forecastChanStroke(upLast, 8, 11), null, '最后笔终点就是最新点时没有可画的段');
  assert.equal(forecastChanStroke([], 10, 11), null);
  assert.equal(forecastChanStroke(upLast, 10, NaN), null);
});

test('detectPriceZones：四次穿越重叠区的震荡会被画框', () => {
  const seq = [10, 11, 12, 11, 10, 9, 10, 11, 12, 11, 10, 9, 10, 11, 12, 11, 10];
  const bars = seq.map((p, i) => [`t${i}`, p, p, p, p, 100, 1000]);
  const zones = detectPriceZones(bars, { pivotStrength: 1 });
  assert.equal(zones.length, 1);
  const z = zones[0];
  assert.equal(z.low, 9);
  assert.equal(z.high, 12);
  assert.equal(z.midLow, 9);
  assert.equal(z.midHigh, 12);
  assert.equal(z.crossings, 4);
  assert.equal(z.ups, 2);
  assert.equal(z.downs, 2);
  assert.equal(z.startIndex, 2);
  assert.equal(z.endIndex, 14);
  assert.equal(z.startTime, 't2');
  assert.equal(z.endTime, 't14');
});

test('detectPriceZones：只有 2 次穿越不画框，单边趋势不画框', () => {
  const twoLegs = [10, 11, 12, 11, 10, 9, 10, 11, 12, 11, 10].map((p, i) => [`t${i}`, p, p, p, p, 1, 1]);
  assert.equal(detectPriceZones(twoLegs, { pivotStrength: 1 }).length, 0);

  const trend = Array.from({ length: 40 }, (_, i) => {
    const p = 10 + i * 0.5;
    return [`t${i}`, p, p, p, p, 1, 1];
  });
  assert.equal(detectPriceZones(trend).length, 0);
});

test('detectPriceZones：框的价格上下沿只框中间交集，不含突破/跌破部分', () => {
  // 摆动点：H12, L9, H13, L10, H12, L9, H13 → 交集 [10, 12]，突破到 13、跌破到 9 的部分不框入
  const seq = [10.5, 12, 9, 13, 10, 12, 9, 13, 10.5];
  const bars = seq.map((p, i) => [`t${i}`, p, p, p, p, 1, 1]);
  const zones = detectPriceZones(bars, { pivotStrength: 1 });
  assert.equal(zones.length, 1);
  const z = zones[0];
  assert.equal(z.low, 10);
  assert.equal(z.high, 12);
  assert.equal(z.midLow, 10);
  assert.equal(z.midHigh, 12);
  assert.equal(z.outerLow, 9);
  assert.equal(z.outerHigh, 13);
  assert.equal(z.startIndex, 1);
  assert.equal(z.endIndex, 7);
  assert.ok(z.low > z.outerLow && z.high < z.outerHigh);
});

test('detectPriceZones：重叠交集过窄或为负时不画框', () => {
  // 高点 12,14,16；低点 10,12,13：交集 [max lows=13, min highs=12] 为空
  const seq = [10, 11, 12, 10, 11, 13, 14, 13, 12, 13, 14, 15, 16, 15, 14, 13, 14, 15];
  const bars = seq.map((p, i) => [`t${i}`, p, p, p, p, 1, 1]);
  const zones = detectPriceZones(bars, { pivotStrength: 1 });
  assert.ok(zones.every((z) => z.midLow < z.midHigh));
});

test('detectPriceZones：在波动序列上输出合法且时间不重叠的区间', () => {
  const bars = [];
  let prev = 50;
  for (let i = 0; i < 160; i++) {
    const target = 50 + 6 * Math.sin(i / 4.2) + 0.03 * i;
    const o = prev;
    const c = target;
    bars.push([`t${i}`, o, Math.max(o, c) + 0.3, Math.min(o, c) - 0.3, c, 100, 1000]);
    prev = target;
  }
  const zones = detectPriceZones(bars);
  assert.ok(zones.length >= 1 && zones.length <= 6);
  let prevEnd = -1;
  for (const z of zones) {
    assert.ok(z.crossings >= 3);
    assert.ok(z.ups > 0 && z.downs > 0);
    assert.ok(z.low <= z.midLow && z.midLow < z.midHigh && z.midHigh <= z.high);
    assert.ok(z.startIndex > prevEnd && z.endIndex >= z.startIndex);
    assert.equal(z.startTime, bars[z.startIndex][0]);
    assert.equal(z.endTime, bars[z.endIndex][0]);
    prevEnd = z.endIndex;
  }
});

test('computeIntradayAxis：至少 ±1%，自动留白取整', () => {
  const a = computeIntradayAxis(10, 2, [9.98, 10.01]);
  assert.equal(a.min, 9.8);
  assert.equal(a.max, 10.2);
  assert.equal(a.interval, 0.1);
  assert.ok(Math.abs(a.pctMax - 2) < 1e-9);
  assert.ok(Math.abs(a.pctInterval - 1) < 1e-9);

  const b = computeIntradayAxis(1486.4, 2, [1490, 1521, 1486.6]);
  assert.equal(b.min, 1446.4);
  assert.equal(b.max, 1526.4);
  assert.equal(b.interval, 20);

  const c = computeIntradayAxis(4.069, 3, [4.097, 4.053]);
  assert.equal(c.min, 4.019);
  assert.equal(c.max, 4.119);
  assert.equal(c.interval, 0.025);
});

test('computeIntradayAxis：纵轴不超出涨跌停价（主板 10%、ST 5%、创业板 20%）', () => {
  // 主板 10%：数据留白后超出 ±10%，钳制到涨跌停
  const main = computeIntradayAxis(10, 2, [10.92], { upper: 11, lower: 9 });
  assert.equal(main.max, 11);
  assert.equal(main.min, 9);
  assert.equal(main.interval, 0.5);

  // ST 5%：上限 10.4 / 下限 9.6，数据接近涨停时落在 [9.6, 10.4]
  const st = computeIntradayAxis(10, 2, [10.32], { upper: 10.4, lower: 9.6 });
  assert.equal(st.max, 10.4);
  assert.equal(st.min, 9.6);
  assert.equal(st.interval, 0.2);
  assert.ok(Math.abs(st.pctMax - 4) < 1e-9);

  // 创业板 20%：未接近涨跌停时仍按走势自动缩放，不会铺满 ±20%
  const gem = computeIntradayAxis(20, 2, [21.2], { upper: 24, lower: 16 });
  assert.equal(gem.min, 18);
  assert.equal(gem.max, 22);
  assert.ok(gem.max < 24 && gem.min > 16);
  assert.ok(gem.max >= 21.2);

  // 数据本身超出给定的涨跌停价时不强行钳制
  const out = computeIntradayAxis(10, 2, [10.5], { upper: 10.4, lower: 9.6 });
  assert.ok(out.max > 10.5);
});

test('computeKlineAxis：按高低点与均线取整，并在上下留出标记空间', () => {
  const bar = (lo, hi) => [['t', lo, hi, lo, hi, 1, 1]];
  const a = computeKlineAxis(bar(100, 150), [], 2);
  assert.deepEqual(a, { min: 80, max: 160, interval: 20 });
  assert.ok(a.min < 100 && a.max > 150);

  const b = computeKlineAxis(bar(140, 150), [], 2);
  assert.deepEqual(b, { min: 137.5, max: 152.5, interval: 2.5 });
  assert.ok(b.min < 140 && b.max > 150);

  const c = computeKlineAxis(bar(4.0, 4.2), [], 3);
  assert.deepEqual(c, { min: 3.95, max: 4.25, interval: 0.05 });

  // 均线超出 K 线高低点时也纳入范围
  const d = computeKlineAxis(
    [
      ['a', 1200, 1330, 1125, 1300, 1, 1],
      ['b', 1300, 1533, 1290, 1516, 1, 1],
    ],
    [1200, 1300, 1400],
    2,
  );
  assert.deepEqual(d, { min: 1000, max: 1600, interval: 100 });
  assert.equal(computeKlineAxis([], [], 2), null);
});

test('ema / macd：标准 12/26/9 与柱值 2×(DIF-DEA)', () => {
  const e = ema([1, 2, 3], 2);
  assert.ok(Math.abs(e[0] - 1) < 1e-12 && Math.abs(e[1] - 5 / 3) < 1e-12 && Math.abs(e[2] - 23 / 9) < 1e-12);
  const flat = macd(Array(40).fill(10));
  assert.ok(flat.dif.every((v) => Math.abs(v) < 1e-12));
  assert.ok(flat.dea.every((v) => Math.abs(v) < 1e-12));
  assert.ok(flat.hist.every((v) => Math.abs(v) < 1e-12));

  const vals = [1, 2, 3];
  const m = macd(vals, 2, 3, 2);
  const expectedDif = ema(vals, 2).map((v, i) => v - ema(vals, 3)[i]);
  const expectedDea = ema(expectedDif, 2);
  const expectedHist = expectedDif.map((v, i) => 2 * (v - expectedDea[i]));
  for (let i = 0; i < vals.length; i++) {
    assert.ok(Math.abs(m.dif[i] - expectedDif[i]) < 1e-12);
    assert.ok(Math.abs(m.dea[i] - expectedDea[i]) < 1e-12);
    assert.ok(Math.abs(m.hist[i] - expectedHist[i]) < 1e-12);
  }
  assert.ok(Math.abs(m.dif[2] - (23 / 9 - 9 / 4)) < 1e-12);
  assert.ok(m.dif[2] > 0 && m.hist[2] > 0);

  // 单边上涨：DIF > 0
  const up = macd(Array.from({ length: 60 }, (_, i) => 10 + i));
  assert.ok(up.dif[59] > 0 && up.dea[59] > 0);
  assert.equal(macd([]).dif.length, 0);
});

test('computeMacdAxis：以 0 为中心取干净刻度', () => {
  const a = computeMacdAxis({ dif: [-32, 12], dea: [5, 20], hist: [-10, 3] }, 2);
  assert.deepEqual(a, { min: -40, max: 40, interval: 40 });
  const b = computeMacdAxis({ dif: [0], dea: [0], hist: [0] }, 3);
  assert.deepEqual(b, { min: -0.001, max: 0.001, interval: 0.001 });
  const c = computeMacdAxis({ dif: [0.018], dea: [0.01], hist: [0.02] }, 3);
  assert.deepEqual(c, { min: -0.025, max: 0.025, interval: 0.025 });
});

test('computeVolumeAxis：只取 0 / 中值 / 上限 3 个刻度', () => {
  assert.deepEqual(computeVolumeAxis(2283), { min: 0, max: 2500, interval: 1250 });
  assert.deepEqual(computeVolumeAxis(361566), { min: 0, max: 400000, interval: 200000 });
  assert.deepEqual(computeVolumeAxis(40000), { min: 0, max: 50000, interval: 25000 });
  assert.deepEqual(computeVolumeAxis(0), { min: 0, max: 2, interval: 1 });
  assert.deepEqual(computeVolumeAxis(0.4), { min: 0, max: 2, interval: 1 });
});

test('sessionMinutes 映射交易分钟（午休不计时）', () => {
  assert.equal(sessionMinutes('09:30'), 0);
  assert.equal(sessionMinutes('10:30'), 60);
  assert.equal(sessionMinutes('11:30'), 120);
  assert.equal(sessionMinutes('13:00'), 120);
  assert.equal(sessionMinutes('13:01'), 121);
  assert.equal(sessionMinutes('13:05'), 125);
  assert.equal(sessionMinutes('14:00'), 180);
  assert.equal(sessionMinutes('15:00'), 240);
  assert.ok(Number.isNaN(sessionMinutes('abc')));
});

test('filterNearSignals：同组同向间隔不足忽略后者，反向与跨组不受影响', () => {
  const sigs = [
    { side: 'S', t: '14:50', g: 'd1' },
    { side: 'S', t: '14:53', g: 'd1' }, // 3 分钟后，同向 → 忽略
    { side: 'B', t: '14:54', g: 'd1' }, // 反向 → 保留
    { side: 'S', t: '15:00', g: 'd1' }, // 10 分钟后，保留
    { side: 'S', t: '15:05', g: 'd1' }, // 5 分钟后 → 忽略
    { side: 'S', t: '09:31', g: 'd2' }, // 新交易日重置 → 保留
  ];
  const out = filterNearSignals(sigs, 10, (s) => ({ group: s.g, pos: sessionMinutes(s.t) }));
  assert.deepEqual(out.map((s) => `${s.g}:${s.t}:${s.side}`), ['d1:14:50:S', 'd1:14:54:B', 'd1:15:00:S', 'd2:09:31:S']);

  // 跨午休按交易分钟计算：11:25 与 13:05 只差 10 分钟，5 分钟冷却下仍满足 >=5 保留
  const lunch = filterNearSignals(
    [
      { side: 'S', t: '11:25', g: 'd' },
      { side: 'S', t: '11:30', g: 'd' }, // diff 5 → 满足 5 分钟，保留
      { side: 'S', t: '13:01', g: 'd' }, // diff 1 → 忽略
    ],
    5,
    (s) => ({ group: s.g, pos: sessionMinutes(s.t) }),
  );
  assert.deepEqual(lunch.map((s) => s.t), ['11:25', '11:30']);

  // 日 K：按根数冷却，3 根以内忽略
  const daily = [0, 1, 2, 3, 5].map((index) => ({ side: 'B', index }));
  const outDaily = filterNearSignals(daily, 3, (s) => ({ group: 'all', pos: s.index }));
  assert.deepEqual(outDaily.map((s) => s.index), [0, 3]);
});

test('barSequence：每个交易日重新从 1 开始', () => {
  const times = ['2026-12-17 14:55', '2026-12-17 15:00', '2026-12-18 09:35', '2026-12-18 09:40', '2026-12-18 09:45'];
  assert.deepEqual(barSequence(times), [1, 2, 1, 2, 3]);
  assert.deepEqual(barSequence([]), []);
});

test('computeFreeAxis：多日分时以基准价对称缩放', () => {
  const a = computeFreeAxis(10, 2, [10.15, 9.9]);
  assert.equal(a.min, 9.8);
  assert.equal(a.max, 10.2);
  assert.equal(a.interval, 0.1);
  assert.ok(Math.abs(a.pctMin + 2) < 1e-9);
  assert.ok(Math.abs(a.pctMax - 2) < 1e-9);
  assert.ok(Math.abs(a.pctInterval - 1) < 1e-9);
});

test('格式化函数', () => {
  assert.equal(formatPrice(10.3, 2), '10.30');
  assert.equal(formatPrice(NaN, 2), '--');
  assert.equal(formatSigned(2.081, 2, '%'), '+2.08%');
  assert.equal(formatSigned(-0.681, 2, '%'), '-0.68%');
  assert.equal(formatSigned(0.001, 2, '%'), '0.00%');
  assert.equal(formatSigned(-0.001, 2, '%'), '0.00%');
  assert.equal(formatSigned(0, 2), '0.00');
  assert.ok(Math.abs(changePct(10.2, 10) - 2) < 1e-9);
  assert.ok(Number.isNaN(changePct(10, 0)));
  // 振幅 = (高 − 低) / 昨收 × 100；昨收非正或价格非法返回 NaN
  assert.ok(Math.abs(amplitudePct(10.5, 9.5, 10) - 10) < 1e-9);
  assert.equal(amplitudePct(10.5, 10.5, 10), 0);
  assert.ok(Number.isNaN(amplitudePct(10, 9, 0)));
  assert.ok(Number.isNaN(amplitudePct(NaN, 9, 10)));
  assert.equal(formatVolume(33470), '3.35万手');
  assert.equal(formatVolume(1040), '1,040手');
  assert.equal(formatVolume(0), '--');
  assert.equal(formatAmount(5044425977), '50.44亿');
  assert.equal(formatAmount(12345), '1.23万');
  assert.equal(formatCompact(0), '0');
  assert.equal(formatCompact(10000), '1万');
  assert.equal(formatCompact(15000), '1.5万');
  assert.equal(formatCompact(100000000), '1亿');
});

test('normalizeMoney 校验金额与两位小数', () => {
  assert.equal(normalizeMoney('50000'), 50000);
  assert.equal(normalizeMoney(' 1234.567 '), 1234.57);
  assert.equal(normalizeMoney(0), 0);
  assert.equal(normalizeMoney('', { min: 0 }), null);
  assert.equal(normalizeMoney('   '), null);
  assert.equal(normalizeMoney('abc'), null);
  assert.equal(normalizeMoney(-1), null);
  assert.equal(normalizeMoney(-0.01, { min: 0 }), null);
  assert.equal(normalizeMoney(99.99, { min: MIN_TRADE_AMOUNT }), null);
  assert.equal(normalizeMoney(100, { min: MIN_TRADE_AMOUNT }), 100);
  assert.equal(normalizeMoney(1e13), null);
  assert.equal(normalizeMoney(Infinity), null);
});

test('dailyOpsLimit：底仓 ÷ 单次T金额向下取整', () => {
  assert.equal(dailyOpsLimit(100000, 50000), 2);
  assert.equal(dailyOpsLimit(120000, 50000), 2);
  assert.equal(dailyOpsLimit(49999.99, 50000), 0);
  assert.equal(dailyOpsLimit(50000, 50000), 1);
  assert.equal(dailyOpsLimit(30000, 10000), 3);
  assert.equal(dailyOpsLimit(0, 50000), 0);
  assert.equal(dailyOpsLimit(100000, 0), 0);
  assert.equal(dailyOpsLimit(NaN, 50000), 0);
  assert.equal(dailyOpsLimit(100000, -1), 0);
});

test('limitSignalsByDay：每个交易日 B、S 各自限制次数', () => {
  const sigs = [
    { side: 'B', date: '2026-12-18', price: 10, time: '09:40' },
    { side: 'S', date: '2026-12-18', price: 11, time: '09:50' },
    { side: 'B', date: '2026-12-18', price: 10.2, time: '10:10' },
    { side: 'B', date: '2026-12-18', price: 10.4, time: '10:40' },
    { side: 'S', date: '2026-12-18', price: 11.2, time: '11:00' },
    { side: 'S', date: '2026-12-18', price: 11.4, time: '13:30' },
    { side: 'B', date: '2026-12-17', price: 9.8, time: '09:40' },
    { side: 'B', date: '2026-12-17', price: 9.6, time: '10:30' },
    { side: 'B', date: '2026-12-17', price: 9.4, time: '13:30' },
  ];
  const kept = limitSignalsByDay(sigs, 2, (s) => s.date);
  assert.equal(kept.length, 6);
  assert.deepEqual(
    kept.map((s) => `${s.date} ${s.side} ${s.price}`),
    [
      '2026-12-18 B 10',
      '2026-12-18 S 11',
      '2026-12-18 B 10.2',
      '2026-12-18 S 11.2',
      '2026-12-17 B 9.8',
      '2026-12-17 B 9.6',
    ],
  );
  assert.equal(limitSignalsByDay(sigs, 0, (s) => s.date).length, 0);
  // K 线按时间字段取日期
  const kSigs = [
    { side: 'S', time: '2026-12-18 10:00', price: 12 },
    { side: 'S', time: '2026-12-18 10:20', price: 12.2 },
    { side: 'S', time: '2026-12-17 14:00', price: 11.8 },
  ];
  assert.deepEqual(
    limitSignalsByDay(kSigs, 1).map((s) => s.time),
    ['2026-12-18 10:00', '2026-12-17 14:00'],
  );
});

test('buildTradePairs：B/S 配对、差价与预估收益', () => {
  const mk = (side, price, date, time) => ({ side, price, date, time });
  // 先买后卖 / 先卖后买 / 同向排队 FIFO
  const signals = [
    mk('S', 102, '2026-12-18', '09:40'),
    mk('B', 100, '2026-12-18', '09:50'),
    mk('B', 98, '2026-12-18', '10:20'),
    mk('B', 99, '2026-12-18', '11:00'),
    mk('S', 105, '2026-12-18', '13:10'),
  ];
  const { trades, open } = buildTradePairs(signals, { perTradeAmount: 50000, dateOf: (s) => s.date });
  assert.equal(trades.length, 2);
  assert.equal(open.length, 1);
  assert.equal(open[0].signal, signals[3]);
  // 第 1 次：S 102 先卖（反T），B 100 买回 → 差价 2；每股数 = 50000/102
  assert.equal(trades[0].seq, 1);
  assert.equal(trades[0].first, signals[0]);
  assert.equal(trades[0].second, signals[1]);
  assert.equal(trades[0].sell, signals[0]);
  assert.equal(trades[0].buy, signals[1]);
  assert.equal(trades[0].kind, '反T');
  assert.ok(Math.abs(trades[0].diff - 2) < 1e-9);
  assert.ok(Math.abs(trades[0].pct - (2 / 102) * 100) < 1e-9, '反T幅度按首腿卖出价折算');
  assert.ok(Math.abs(trades[0].grossProfit - (50000 * 2) / 102) < 1e-9);
  assert.ok(Math.abs(trades[0].commission - 10) < 1e-9);
  assert.equal(trades[0].profit, 970.39);
  // 第 2 次：B 98（先挂单的 B）→ S 105，差价 7，收益 50000×7/98
  assert.equal(trades[1].seq, 2);
  assert.equal(trades[1].buy, signals[2]);
  assert.equal(trades[1].sell, signals[4]);
  assert.equal(trades[1].kind, '正T');
  assert.ok(Math.abs(trades[1].diff - 7) < 1e-9);
  assert.ok(Math.abs(trades[1].pct - (7 / 98) * 100) < 1e-9, '正T幅度按首腿买入价折算');
  assert.ok(Math.abs(trades[1].grossProfit - (50000 * 7) / 98) < 1e-6);
  assert.ok(Math.abs(trades[1].commission - 10) < 1e-9);
  assert.equal(trades[1].profit, 3561.43);

  // 同一交易日独立配对、序号各自从 1 开始
  const multi = [
    mk('B', 10, '2026-12-17', '09:40'),
    mk('S', 10.5, '2026-12-17', '10:10'),
    mk('B', 20, '2026-12-18', '09:40'),
    mk('B', 21, '2026-12-18', '10:10'),
  ];
  const res = buildTradePairs(multi, { perTradeAmount: 10000, dateOf: (s) => s.date });
  assert.equal(res.trades.length, 1);
  assert.equal(res.trades[0].seq, 1);
  assert.equal(res.trades[0].day, '2026-12-17');
  assert.equal(res.open.length, 2);
  assert.equal(res.open[0].signal, multi[2]);

  // 跨日配对（日/周 K）：B 与下一交易日的 S 配成一次，序号递增
  const cross = [
    mk('B', 10, '2026-12-15', ''),
    mk('B', 11, '2026-12-16', ''),
    mk('S', 12, '2026-12-17', ''),
    mk('S', 13, '2026-12-18', ''),
  ];
  const res2 = buildTradePairs(cross, { perTradeAmount: 10000, dateOf: (s) => s.date, sameDayOnly: false });
  assert.equal(res2.trades.length, 2);
  assert.equal(res2.open.length, 0);
  assert.deepEqual(res2.trades.map((t) => [t.seq, t.buy.price, t.sell.price]), [[1, 10, 12], [2, 11, 13]]);
  assert.ok(Math.abs(res2.trades[0].grossProfit - 10000 * 0.2) < 1e-9);
  assert.ok(Math.abs(res2.trades[0].profit - (10000 * 0.2 - 10)) < 1e-9);

  // 单次T金额无效或首腿价格无效时收益为 NaN（不抛错）
  const bad = buildTradePairs([mk('B', 0, '2026-12-18', '09:40'), mk('S', 12, '2026-12-18', '10:00')], { perTradeAmount: 50000, dateOf: (s) => s.date });
  assert.ok(Number.isNaN(bad.trades[0].profit));
});

test('默认佣金万分之0.86、双边各计、普通最低5元、ETF免五', () => {
  assert.ok(Math.abs(DEFAULT_COMMISSION_RATE - 0.000086) < 1e-12);
  assert.equal(DEFAULT_MIN_COMMISSION, 5);
  assert.equal(isEtfSecurity('510300', '沪深300ETF'), true);
  assert.equal(isEtfSecurity('sh510300', ''), true);
  assert.equal(isEtfSecurity('159915', '创业板ETF'), true);
  assert.equal(isEtfSecurity('600519', '贵州茅台'), false);
  assert.equal(isEtfSecurity('000001', '平安银行'), false);

  const mk = (side, price, time) => ({ side, price, date: '2026-12-18', time });
  const normal = buildTradePairs([mk('B', 100, '09:40'), mk('S', 110, '10:30')], {
    perTradeAmount: 50000,
    dateOf: (s) => s.date,
  }).trades[0];
  assert.ok(Math.abs(normal.shares - 500) < 1e-9);
  assert.ok(Math.abs(normal.buyCommission - 5) < 1e-9);
  assert.ok(Math.abs(normal.sellCommission - 5) < 1e-9);
  assert.ok(Math.abs(normal.commission - 10) < 1e-9);
  assert.ok(Math.abs(normal.grossProfit - 5000) < 1e-9);
  assert.ok(Math.abs(normal.profit - 4990) < 1e-9);

  const etf = buildTradePairs([mk('B', 100, '09:40'), mk('S', 110, '10:30')], {
    perTradeAmount: 50000,
    dateOf: (s) => s.date,
    waiveMinimum: true,
  }).trades[0];
  assert.ok(Math.abs(etf.buyCommission - 4.3) < 1e-9);
  assert.ok(Math.abs(etf.sellCommission - 4.73) < 1e-9);
  assert.ok(Math.abs(etf.commission - 9.03) < 1e-9);
  assert.ok(Math.abs(etf.profit - 4990.97) < 1e-9);

  // 成交金额较大时按费率收费，不再触发最低佣金；先卖后买（反T）卖出腿金额更高
  const reverse = buildTradePairs([mk('S', 110, '09:40'), mk('B', 100, '10:30')], {
    perTradeAmount: 100000,
    dateOf: (s) => s.date,
  }).trades[0];
  assert.equal(reverse.kind, '反T');
  assert.ok(Math.abs(reverse.shares - 100000 / 110) < 1e-9);
  assert.equal(reverse.sellCommission, 8.6);
  assert.equal(reverse.buyCommission, 7.82);
  assert.equal(reverse.commission, 16.42);
  assert.equal(reverse.grossProfitCents, 909091);
  assert.equal(reverse.profit, 9074.49);
});

test('settleIntradayTrades：正T反T都结算，未配对腿过期，日内净持仓为0', () => {
  const mk = (side, price, date, time) => ({ side, price, date, time });
  const signals = [
    mk('S', 102, '2026-12-17', '09:40'),
    mk('S', 101, '2026-12-17', '09:50'),
    mk('B', 100, '2026-12-17', '10:00'),
    mk('B', 99, '2026-12-17', '10:10'),
    mk('B', 98, '2026-12-17', '10:20'),
    mk('B', 10, '2026-12-18', '09:40'),
    mk('S', 11, '2026-12-18', '10:00'),
    mk('S', 12, '2026-12-18', '10:30'),
  ];
  const result = settleIntradayTrades(signals, { perTradeAmount: 50000, dateOf: (s) => s.date });
  assert.equal(result.trades.length, 3);
  assert.deepEqual(result.trades.map((t) => t.kind), ['反T', '反T', '正T']);
  assert.equal(result.expired.length, 2);
  assert.deepEqual(result.expired.map((e) => [e.signal.side, e.signal.price]), [['B', 98], ['S', 12]]);
  assert.equal(result.matchedSignals.length, 6);
  for (const day of ['2026-12-17', '2026-12-18']) {
    const dayTrades = result.trades.filter((t) => t.day === day);
    const buyQty = dayTrades.filter((t) => t.first.side === 'B').reduce((n, t) => n + t.shares, 0) +
      dayTrades.filter((t) => t.second.side === 'B').reduce((n, t) => n + t.shares, 0);
    const sellQty = dayTrades.filter((t) => t.first.side === 'S').reduce((n, t) => n + t.shares, 0) +
      dayTrades.filter((t) => t.second.side === 'S').reduce((n, t) => n + t.shares, 0);
    assert.ok(Math.abs(buyQty - sellQty) < 1e-9, `${day} 买卖数量应相等`);
    const daySignals = result.matchedSignals.filter((s) => s.date === day);
    assert.equal(daySignals.filter((s) => s.side === 'B').length, daySignals.filter((s) => s.side === 'S').length);
  }
});

test('formatSignedMoney：两位小数、千分位与符号', () => {
  assert.equal(formatSignedMoney(1006.705), '+1,006.71');
  assert.equal(formatSignedMoney(-1006.7), '-1,006.70');
  assert.equal(formatSignedMoney(0), '0.00');
  assert.equal(formatSignedMoney(-0.001), '0.00');
  assert.equal(formatSignedMoney(1234567.891), '+1,234,567.89');
  assert.equal(formatSignedMoney(NaN), '--');
});

test('nextSessionOpenDelay：计算距下一次开盘（9:30 / 13:00 / 下一工作日）的毫秒数', () => {
  const p = (weekday, hour, minute, second = 0, ms = 0) => ({ weekday, hour, minute, second, ms });
  assert.equal(nextSessionOpenDelay(p('Mon', 9, 0)), 30 * 60 * 1000);
  assert.equal(nextSessionOpenDelay(p('Mon', 9, 25, 30, 500)), 4 * 60 * 1000 + 29 * 1000 + 500);
  assert.equal(nextSessionOpenDelay(p('Mon', 9, 30)), 0);
  assert.equal(nextSessionOpenDelay(p('Mon', 10, 15)), 0);
  assert.equal(nextSessionOpenDelay(p('Mon', 11, 30)), 0);
  assert.equal(nextSessionOpenDelay(p('Mon', 11, 31)), 89 * 60 * 1000);
  assert.equal(nextSessionOpenDelay(p('Mon', 12, 0)), 60 * 60 * 1000);
  assert.equal(nextSessionOpenDelay(p('Mon', 13, 0)), 0);
  assert.equal(nextSessionOpenDelay(p('Mon', 15, 0)), 0);
  assert.equal(nextSessionOpenDelay(p('Mon', 15, 1)), (8 * 60 + 59 + 9 * 60 + 30) * 60 * 1000);
  // 周五收盘后 → 下周一 9:30（跳过周末）
  assert.equal(nextSessionOpenDelay(p('Fri', 16, 0)), ((2 * 24 + 17.5) * 3600) * 1000);
  // 周六 10:00 → 周一 9:30（47.5 小时）
  assert.equal(nextSessionOpenDelay(p('Sat', 10, 0)), 47.5 * 3600 * 1000);
  // 周日 23:00 → 周一 9:30（10.5 小时）
  assert.equal(nextSessionOpenDelay(p('Sun', 23, 0)), 10.5 * 3600 * 1000);
});

test('海外主要指数交易时段：美 / 日 / 韩时段与美股夏令时', () => {
  // 东京 / 首尔：工作日 00:00–06:30 UTC
  assert.equal(isGlobalMarketOpen(Date.parse('2026-12-18T00:00:00Z')), true);
  assert.equal(isGlobalMarketOpen(Date.parse('2026-12-18T06:29:00Z')), true);
  assert.equal(isGlobalMarketOpen(Date.parse('2026-12-18T06:30:00Z')), false);
  assert.equal(isGlobalMarketOpen(Date.parse('2026-12-19T01:00:00Z')), false);
  // 美股夏令时边界
  assert.equal(isUsMarketDst(Date.parse('2026-03-08T06:59:00Z')), false);
  assert.equal(isUsMarketDst(Date.parse('2026-03-08T07:00:00Z')), true);
  assert.equal(isUsMarketDst(Date.parse('2026-11-01T05:59:00Z')), true);
  assert.equal(isUsMarketDst(Date.parse('2026-11-01T06:00:00Z')), false);
  // 美股冬令时 14:30–21:00 UTC
  assert.equal(isGlobalMarketOpen(Date.parse('2026-01-15T14:29:00Z')), false);
  assert.equal(isGlobalMarketOpen(Date.parse('2026-01-15T14:30:00Z')), true);
  assert.equal(isGlobalMarketOpen(Date.parse('2026-01-15T20:59:00Z')), true);
  assert.equal(isGlobalMarketOpen(Date.parse('2026-01-15T21:00:00Z')), false);
  // 美股夏令时 13:30–20:00 UTC
  assert.equal(isGlobalMarketOpen(Date.parse('2026-07-01T13:30:00Z')), true);
  assert.equal(isGlobalMarketOpen(Date.parse('2026-07-01T19:59:00Z')), true);
  assert.equal(isGlobalMarketOpen(Date.parse('2026-07-01T20:00:00Z')), false);
});

test('nextGlobalMarketOpenDelay：计算下一次海外开盘时间', () => {
  // 周五 15:00 北京时间（07:00 UTC）→ 美股冬令时 14:30 UTC 开盘，还有 7.5 小时
  assert.equal(nextGlobalMarketOpenDelay(Date.parse('2026-12-18T07:00:00Z')), 7.5 * 3600e3);
  // 周五美股收盘后 → 下周一 00:00 UTC 东京 / 首尔开盘
  assert.equal(nextGlobalMarketOpenDelay(Date.parse('2026-12-18T21:30:00Z')), (48 + 2.5) * 3600e3);
  // 夏令时周三 13:00 UTC → 30 分钟后美股开盘；已开盘返回 0
  assert.equal(nextGlobalMarketOpenDelay(Date.parse('2026-07-01T13:00:00Z')), 30 * 60e3);
  assert.equal(nextGlobalMarketOpenDelay(Date.parse('2026-07-01T13:30:00Z')), 0);
});

test('分时槽位：1 分钟 241 个，5 分钟 48 个', () => {
  assert.equal(TIME_SLOTS.length, 241);
  assert.equal(TIME_SLOTS[0], '09:30');
  assert.equal(TIME_SLOTS[60], '10:30');
  assert.equal(TIME_SLOTS[120], '11:30');
  assert.equal(TIME_SLOTS[121], '13:01');
  assert.equal(TIME_SLOTS[180], '14:00');
  assert.equal(TIME_SLOTS[240], '15:00');

  assert.equal(SLOTS_5M.length, 48);
  assert.equal(SLOTS_5M[0], '09:35');
  assert.equal(SLOTS_5M[11], '10:30');
  assert.equal(SLOTS_5M[23], '11:30');
  assert.equal(SLOTS_5M[24], '13:05');
  assert.equal(SLOTS_5M[35], '14:00');
  assert.equal(SLOTS_5M[47], '15:00');
});

// ---------- 做T明细 CSV 导出 ----------
{
  const trades = [
    {
      seq: 1,
      kind: '正T',
      first: { side: 'B', date: '2026-12-22', time: '09:45', price: 10.5 },
      second: { side: 'S', date: '2026-12-22', time: '10:30', price: 10.62 },
      diff: 0.12,
      pct: 1.14,
      commission: 10,
      profit: 214.4,
    },
    {
      seq: 2,
      first: { side: 'S', date: '2026-12-22', time: '13:05', price: 10.7 },
      second: { side: 'B', date: '2026-12-22', time: '13:50', price: 10.55 },
      diff: 0.15,
      pct: 1.4,
      commission: 10,
      profit: 269.3,
    },
  ];
  const csv = tradesToCsv(trades);

  test('tradesToCsv：表头含 BOM，正T/反T 按首腿方向归位买卖列', () => {
    assert.ok(csv.startsWith('\ufeff'), '应以 BOM 开头');
    const lines = csv.slice(1).split('\n');
    assert.equal(lines[0], '序号,类型,买入时间,买入价,卖出时间,卖出价,差价(元/股),做T幅度(%),佣金(元),净收益(元)');
    const row1 = lines[1].split(',');
    assert.equal(row1[0], '1');
    assert.equal(row1[1], '正T');
    assert.equal(row1[2], '2026-12-22 09:45');
    assert.equal(row1[3], '10.5');
    assert.equal(row1[5], '10.62');
    // 第 2 笔首腿是 S（反T，无 kind 字段时自动推断）：首腿卖出价进“卖出价”列
    const row2 = lines[2].split(',');
    assert.equal(row2[1], '反T');
    assert.equal(row2[2], '2026-12-22 13:50');
    assert.equal(row2[4], '2026-12-22 13:05');
    assert.equal(row2[5], '10.7');
  });

  test('tradesToCsv：逗号/引号字段加引号转义，空数组只输出表头', () => {
    const tricky = tradesToCsv([
      { seq: 1, kind: '正,T', first: { side: 'B', date: '2026-12-22', time: '09:45', price: 1 }, second: { side: 'S', date: '2026-12-22', time: '09:46', price: 2 } },
    ]);
    assert.ok(tricky.includes('"正,T"'));
    assert.equal(tradesToCsv([]).slice(1).split('\n').length, 1);
    assert.equal(tradesToCsv(null), tradesToCsv([]));
  });
}

// ---------- 做T统计 ----------
{
  test('tradeStats：胜率、平均幅度、单次最佳/最差', () => {
    const trades = [
      { profit: 214.4, pct: 1.14 },
      { profit: -50.2, pct: -0.31 },
      { profit: 80, pct: 0.45 },
    ];
    const st = tradeStats(trades);
    assert.equal(st.count, 3);
    assert.equal(st.wins, 2);
    assert.ok(Math.abs(st.winRate - 2 / 3) < 1e-12);
    assert.ok(Math.abs(st.avgPct - (1.14 - 0.31 + 0.45) / 3) < 1e-12);
    assert.equal(st.bestProfit, 214.4);
    assert.equal(st.worstProfit, -50.2);
  });

  test('tradeStats：空 / 无效字段返回 null 统计，不抛错', () => {
    const st = tradeStats([]);
    assert.equal(st.count, 0);
    assert.equal(st.winRate, null);
    assert.equal(st.avgPct, null);
    assert.equal(tradeStats(null).count, 0);
    const partial = tradeStats([{ profit: NaN, pct: 1 }]);
    assert.equal(partial.winRate, null);
    assert.equal(partial.avgPct, 1);
    assert.equal(partial.bestProfit, null);
  });
}

// ---------- 版本号比较（检查更新） ----------
{
  test('compareVersions：逐段数字比较，位数不齐按 0 补齐', () => {
    assert.equal(compareVersions('1.2.0', '1.1.9'), 1);
    assert.equal(compareVersions('1.1.11', '1.1.9'), 1);
    assert.equal(compareVersions('1.1.11', '1.1.11'), 0);
    assert.equal(compareVersions('1.1.10', '1.2'), -1);
    assert.equal(compareVersions('0.2.11', '1.0.0'), -1);
  });

  test('compareVersions：非法输入按 0 处理，不抛错', () => {
    assert.equal(compareVersions('', '1.0.0'), -1);
    assert.equal(compareVersions('abc', ''), 0);
    assert.equal(compareVersions('1.a.2', '1.0.0'), 1);
    assert.equal(compareVersions(null, null), 0);
  });
}
