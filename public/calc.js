// 纯计算逻辑：乖离信号、均线、价格区间、坐标轴与格式化。浏览器和 Node 测试共用。

export const MIN_BIAS = 0.01;
export const MAX_BIAS = 50;
export const MIN_TRADE_AMOUNT = 100;
export const MAX_MONEY = 1e12;
/** 默认佣金：万分之 0.86（0.86 / 10000）；每笔最低 5 元，ETF 免最低佣金。 */
export const DEFAULT_COMMISSION_RATE = 0.86 / 10000;
export const DEFAULT_MIN_COMMISSION = 5;

/** 按代码 / 名称识别 ETF；ETF 只免最低佣金，不免佣金费率。 */
export function isEtfSecurity(code, name = '') {
  if (/ETF/i.test(String(name || ''))) return true;
  const normalized = String(code || '')
    .trim()
    .toLowerCase()
    .replace(/^(sh|sz|bj)[.:]?/, '')
    .replace(/\.(sh|sz|bj)$/, '');
  return /^(?:51\d{4}|56\d{4}|58\d{4}|159\d{3})$/.test(normalized);
}

/** 解析并校验乖离阈值（百分比，保留两位小数）；非法返回 null。 */
export function normalizeBias(value) {
  const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n * 100) / 100;
  if (rounded < MIN_BIAS || rounded > MAX_BIAS) return null;
  return rounded;
}

/** 解析并校验金额（元，保留两位小数）；空值/非数字/越界返回 null。 */
export function normalizeMoney(value, { min = 0, max = MAX_MONEY } = {}) {
  const raw = typeof value === 'number' ? value : String(value ?? '').trim();
  if (raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n * 100) / 100;
  if (rounded < min || rounded > max) return null;
  return rounded;
}

/**
 * 每日可操作的做T次数 = floor(底仓 / 单次T金额)。
 * 底仓视为已持有、可卖出的老股；每次做T消耗一份单次T金额对应的底仓，
 * 因此 B、S 每个方向每个交易日各不能超过该次数。
 */
export function dailyOpsLimit(basePosition, perTradeAmount) {
  if (!Number.isFinite(basePosition) || !Number.isFinite(perTradeAmount)) return 0;
  if (basePosition <= 0 || perTradeAmount <= 0) return 0;
  const n = Math.floor(basePosition / perTradeAmount + 1e-9);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 把阈值（数字 = 上下对称；{ upper, lower } = 卖出/买入各自阈值）规范化为 { upper, lower }。 */
function normalizeThreshold(threshold) {
  if (typeof threshold === 'number') {
    return Number.isFinite(threshold) ? { upper: threshold, lower: threshold } : null;
  }
  if (threshold && typeof threshold === 'object') {
    // null / undefined 表示该侧没有对应阈值，用 Infinity 让该侧永不触发
    const bound = (v) => (v == null ? Infinity : Number.isFinite(Number(v)) ? Number(v) : NaN);
    const upper = bound(threshold.upper);
    const lower = bound(threshold.lower);
    if (Number.isNaN(upper) && Number.isNaN(lower)) return null;
    return { upper, lower };
  }
  return null;
}

/**
 * 乖离信号（越线触发）：
 * values 为按时间排序的 { price, base } 数组（base 为均价线 / 均线），可含 null。
 * 乖离 = (price - base) / base * 100；≥ +阈值标 S，≤ -阈值标 B；
 * 阈值可以是数字（上下对称 ±阈值）、{ upper, lower }，或按点返回阈值的函数 (v, i)=>阈值，
 * 用于自适应阈值随均价变化。每次越线只标一次，回到阈值区间内后再次越线才重新标记。
 */
export function biasSignals(values, threshold) {
  const out = [];
  let stateSide = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!v || !Number.isFinite(v.price) || !(v.base > 0)) continue;
    const bias = ((v.price - v.base) / v.base) * 100;
    const th = normalizeThreshold(typeof threshold === 'function' ? threshold(v, i) : threshold);
    if (!th) {
      stateSide = 0;
      continue;
    }
    let side = 0;
    if (bias >= th.upper - 1e-9) side = 1;
    else if (bias <= -th.lower + 1e-9) side = -1;
    if (side === 0) {
      stateSide = 0;
      continue;
    }
    if (side !== stateSide) {
      out.push({ index: i, side: side > 0 ? 'S' : 'B', price: v.price, base: v.base, bias });
      stateSide = side;
    }
  }
  return out;
}

/** 取时间最靠后的重复价格区间（按 endIndex，其次 startIndex）；无有效区间返回 null。 */
export function latestPriceZone(zones) {
  let best = null;
  let bestEnd = -Infinity;
  let bestStart = -Infinity;
  for (const z of zones || []) {
    if (!z) continue;
    const low = Number.isFinite(z.low) ? z.low : z.midLow;
    const high = Number.isFinite(z.high) ? z.high : z.midHigh;
    if (!(low > 0) || !(high > low)) continue;
    const end = Number.isFinite(z.endIndex) ? z.endIndex : -Infinity;
    const start = Number.isFinite(z.startIndex) ? z.startIndex : -Infinity;
    if (end > bestEnd || (end === bestEnd && start > bestStart)) {
      best = z;
      bestEnd = end;
      bestStart = start;
    }
  }
  return best;
}

/**
 * 重复区间自适应乖离阈值：把区间 [low, high] 换算为相对 base（分时均价 / K 线均线）的乖离率阈值。
 * - base 位于区间内：S 对应区间上沿 high、B 对应区间下沿 low；
 * - base 位于区间上方（向上突破）：最近的区间边界是上沿 high（回踩上沿 → B），upper 返回 null；
 * - base 位于区间下方（向下跌破）：最近的区间边界是下沿 low（反抽下沿 → S），lower 返回 null。
 * null 表示该侧区间内已无对应边界，由 adaptiveZoneThreshold 回退到默认对称阈值。
 */
export function adaptiveBiasThreshold(zone, base) {
  if (!zone || !(base > 0)) return null;
  const low = Number.isFinite(zone.low) ? zone.low : zone.midLow;
  const high = Number.isFinite(zone.high) ? zone.high : zone.midHigh;
  if (!(low > 0) || !(high > low)) return null;
  const up = (price) => ((price - base) / base) * 100;
  const down = (price) => ((base - price) / base) * 100;
  if (base >= low && base <= high) {
    return { upper: up(high), lower: down(low) };
  }
  if (base > high) return { upper: null, lower: down(high) };
  return { upper: up(low), lower: null };
}

/**
 * 用于信号的自适应阈值：在 adaptiveBiasThreshold 基础上，某一侧为 null 或 ≤ 0
 * （基准已越过区间该侧边界，或正落在边界上）时，该侧回退到 fallback（默认 1%），
 * 另一侧仍按最近的区间边界折算，避免出现极端百分比或价格只要在基准一侧就立刻触发信号。
 */
export function adaptiveZoneThreshold(zone, base, fallback = 1) {
  const fb = Number.isFinite(fallback) && fallback > 0 ? fallback : 1;
  const t = adaptiveBiasThreshold(zone, base);
  if (!t) return { upper: fb, lower: fb };
  return {
    upper: t.upper > 0 ? t.upper : fb,
    lower: t.lower > 0 ? t.lower : fb,
  };
}

/**
 * 历史分位自适应乖离阈值（逐点计算，只使用当前点之前的数据）：
 * 第 i 个点的阈值取此前最多 lookback 个有效 |乖离| 的 percentile 分位；
 * 样本不足 minSamples 时使用 fallback，结果限制在 [min, max]。
 * 当前点不参与自己的阈值计算，避免未来函数和越线后立刻抬高自身阈值。
 */
export function historicalBiasThresholds(values, options = {}) {
  if (!Array.isArray(values)) return [];
  const { lookback = 60, minSamples = 20, percentile = 0.8, fallback = 1, min, max } = options;
  const fb = Number.isFinite(fallback) && fallback > 0 ? fallback : 1;
  const windowSize = Number.isFinite(lookback) ? Math.max(1, Math.floor(lookback)) : 60;
  const needSamples = Number.isFinite(minSamples) ? Math.max(1, Math.floor(minSamples)) : 20;
  const q = Number.isFinite(percentile) ? Math.min(1, Math.max(0, percentile)) : 0.8;
  const lowerBound = Number.isFinite(min) && min > 0 ? min : fb * 0.3;
  const upperBound = Number.isFinite(max) && max >= lowerBound ? max : Math.max(lowerBound, fb * 4);
  const out = new Array(values.length);
  const recent = [];
  const sorted = [];
  const insertSorted = (value) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    sorted.splice(lo, 0, value);
  };
  const removeSorted = (value) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    if (lo < sorted.length) sorted.splice(lo, 1);
  };
  for (let i = 0; i < values.length; i++) {
    let threshold = fb;
    if (sorted.length >= needSamples) {
      const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
      threshold = Math.min(upperBound, Math.max(lowerBound, sorted[rank]));
    }
    out[i] = threshold;
    const v = values[i];
    if (!v || !Number.isFinite(v.price) || !(v.base > 0)) continue;
    const absBias = Math.abs(((v.price - v.base) / v.base) * 100);
    recent.push(absBias);
    insertSorted(absBias);
    if (recent.length > windowSize) removeSorted(recent.shift());
  }
  return out;
}

/** 简单移动平均，前 period-1 个位置为 null。 */
export function movingAverage(values, period) {
  const out = Array(values.length).fill(null);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (Number.isFinite(v)) {
      sum += v;
      count++;
    }
    const oldIdx = i - period;
    if (oldIdx >= 0) {
      const old = values[oldIdx];
      if (Number.isFinite(old)) {
        sum -= old;
        count--;
      }
    }
    if (i >= period - 1 && count === period) out[i] = sum / period;
  }
  return out;
}

/**
 * K 线乖离信号：收盘价对 MA(period)。bars 元素为 [time, open, high, low, close, volume, amount]。
 * maOverride 可传入预先算好的均线数组，避免调用方重复计算。
 */
export function klineSignals(bars, period, threshold, maOverride = null) {
  const closes = bars.map((b) => b[4]);
  const ma = maOverride || movingAverage(closes, period);
  const values = closes.map((close, i) => (ma[i] == null ? null : { price: close, base: ma[i] }));
  return biasSignals(values, threshold).map((s) => ({ ...s, time: bars[s.index][0], ma: s.base }));
}

/**
 * 重复经过 3 次以上的价格区间（箱体）：
 * 1. 用分形法找交替的摆动高点 / 低点；
 * 2. 取连续摆动高点的最小值与低点的最大值作为“中间交集” [midLow, midHigh]；
 * 3. 相邻摆动点交替穿越该交集（向上突破与向下跌破都出现），累计 ≥ minCrossings 次，
 *    且交集宽度占整组摆动幅度比例 ≥ minOverlapRatio，即画框。
 * 框的价格上下沿只框中间交集 [midLow, midHigh]，突破/跌破到交集之外的部分不包进框里；
 * 时间范围从第一个摆动点到最后一个摆动点。
 * 返回按时间排序且时间不重叠的区间（最多 maxBoxes 个，优先穿越次数多、交集占比高者）。
 */
export function detectPriceZones(bars, options = {}) {
  const {
    pivotStrength = 3,
    minCrossings = 3,
    minOverlapRatio = 0.2,
    maxBoxes = 6,
  } = options;
  const n = bars.length;
  const k = Math.max(1, pivotStrength);
  if (n < k * 2 + 1) return [];

  const rawPivots = [];
  for (let i = k; i < n - k; i++) {
    const hi = bars[i][2];
    const lo = bars[i][3];
    let isH = true;
    let isL = true;
    for (let j = 1; j <= k; j++) {
      if (!(hi >= bars[i - j][2] && hi > bars[i + j][2])) isH = false;
      if (!(lo <= bars[i - j][3] && lo < bars[i + j][3])) isL = false;
    }
    if (isH) rawPivots.push({ i, type: 'H', p: hi });
    if (isL) rawPivots.push({ i, type: 'L', p: lo });
  }

  // 合并连续同向摆动点，保留更极端的那个，得到交替的 H/L 序列
  const pivots = [];
  for (const p of rawPivots) {
    const last = pivots[pivots.length - 1];
    if (!last) {
      pivots.push({ ...p });
    } else if (p.type === last.type) {
      if ((p.type === 'H' && p.p > last.p) || (p.type === 'L' && p.p < last.p)) pivots[pivots.length - 1] = { ...p };
    } else if (p.i > last.i) {
      pivots.push({ ...p });
    }
  }

  const candidates = [];
  for (let a = 0; a < pivots.length; a++) {
    let maxHigh = -Infinity;
    let minHigh = Infinity;
    let maxLow = -Infinity;
    let minLow = Infinity;
    let hasH = false;
    let hasL = false;
    let ups = 0;
    let downs = 0;
    for (let b = a; b < pivots.length; b++) {
      const p = pivots[b];
      if (p.type === 'H') {
        hasH = true;
        if (p.p > maxHigh) maxHigh = p.p;
        if (p.p < minHigh) minHigh = p.p;
      } else {
        hasL = true;
        if (p.p < minLow) minLow = p.p;
        if (p.p > maxLow) maxLow = p.p;
      }
      if (b > a) {
        if (pivots[b - 1].type === 'L' && p.type === 'H') ups++;
        else downs++;
      }
      if (!hasH || !hasL || b - a < minCrossings) continue;
      const midHigh = minHigh;
      const midLow = maxLow;
      // 交集随窗口扩大只会缩小；一旦为空或过窄，继续扩大也不会恢复
      if (!(midHigh > midLow)) break;
      const height = maxHigh - minLow;
      const overlapRatio = height > 0 ? (midHigh - midLow) / height : 0;
      if (overlapRatio < minOverlapRatio) break;
      if (ups > 0 && downs > 0) {
        candidates.push({
          a,
          b,
          s: pivots[a].i,
          e: pivots[b].i,
          startTime: bars[pivots[a].i][0],
          endTime: bars[pivots[b].i][0],
          low: minLow,
          high: maxHigh,
          midLow,
          midHigh,
          crossings: b - a,
          ups,
          downs,
          overlapRatio,
        });
      }
    }
  }

  candidates.sort(
    (x, y) =>
      y.crossings - x.crossings ||
      y.overlapRatio - x.overlapRatio ||
      (x.b - x.a) - (y.b - y.a) ||
      x.a - y.a,
  );

  const chosen = [];
  for (const c of candidates) {
    if (chosen.some((o) => !(c.b < o.a || c.a > o.b))) continue;
    if (chosen.some((o) => !(c.e < o.s || c.s > o.e))) continue;
    chosen.push(c);
    if (chosen.length >= maxBoxes) break;
  }

  return chosen
    .sort((x, y) => x.s - y.s)
    .map((c) => ({
      startIndex: c.s,
      endIndex: c.e,
      startTime: c.startTime,
      endTime: c.endTime,
      low: c.midLow,
      high: c.midHigh,
      midLow: c.midLow,
      midHigh: c.midHigh,
      outerLow: c.low,
      outerHigh: c.high,
      crossings: c.crossings,
      ups: c.ups,
      downs: c.downs,
    }));
}

// ---------- 缠论买卖点 ----------
const CHAN_LABELS = { '1B': '一买', '2B': '二买', '3B': '三买', '1S': '一卖', '2S': '二卖', '3S': '三卖' };

/** 缠论：按包含关系合并 K 线（向上取高高、向下取低低），并保留极值对应的原始 K 线序号。 */
function chanMergeBars(bars) {
  const merged = [];
  let dir = 0;
  for (let i = 0; i < bars.length; i++) {
    const high = bars[i][2];
    const low = bars[i][3];
    if (!(high > 0) || !(low > 0)) continue;
    const last = merged[merged.length - 1];
    if (!last) {
      merged.push({ h: high, l: low, hIdx: i, lIdx: i });
      continue;
    }
    const included = (high <= last.h && low >= last.l) || (high >= last.h && low <= last.l);
    if (included) {
      if (dir >= 0) {
        if (high >= last.h) {
          last.h = high;
          last.hIdx = i;
        }
        if (low >= last.l) {
          last.l = low;
          last.lIdx = i;
        }
      } else {
        if (high <= last.h) {
          last.h = high;
          last.hIdx = i;
        }
        if (low <= last.l) {
          last.l = low;
          last.lIdx = i;
        }
      }
      continue;
    }
    merged.push({ h: high, l: low, hIdx: i, lIdx: i });
    if (high > last.h && low > last.l) dir = 1;
    else if (high < last.h && low < last.l) dir = -1;
  }
  return merged;
}

/** 缠论：在合并 K 线上识别顶分型 / 底分型。 */
function chanFractals(merged) {
  const out = [];
  for (let i = 1; i < merged.length - 1; i++) {
    const p = merged[i - 1];
    const c = merged[i];
    const n = merged[i + 1];
    if (c.h > p.h && c.h > n.h && c.l > p.l && c.l > n.l) {
      out.push({ type: 'T', mi: i, rawIdx: c.hIdx, price: c.h });
    } else if (c.l < p.l && c.l < n.l && c.h < p.h && c.h < n.h) {
      out.push({ type: 'B', mi: i, rawIdx: c.lIdx, price: c.l });
    }
  }
  return out;
}

/** 缠论：由交替的顶底分型构建笔（相邻分型至少间隔 minGap 根合并 K 线）。 */
function chanStrokes(fractals, bars, minGap = 4) {
  const pts = [];
  for (const f of fractals) {
    if (!pts.length) {
      pts.push(f);
      continue;
    }
    const last = pts[pts.length - 1];
    if (f.type === last.type) {
      const moreExtreme = f.type === 'T' ? f.price >= last.price : f.price <= last.price;
      if (moreExtreme) pts[pts.length - 1] = f;
    } else if (f.mi - last.mi >= minGap) {
      if ((last.type === 'B' && f.price > last.price) || (last.type === 'T' && f.price < last.price)) {
        pts.push(f);
      }
    }
  }
  const strokes = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (!(b.rawIdx > a.rawIdx)) continue;
    const up = b.type === 'T';
    strokes.push({
      i: strokes.length,
      dir: up ? 'up' : 'down',
      startIdx: a.rawIdx,
      endIdx: b.rawIdx,
      startTime: bars[a.rawIdx][0],
      endTime: bars[b.rawIdx][0],
      startPrice: a.price,
      endPrice: b.price,
      high: Math.max(a.price, b.price),
      low: Math.min(a.price, b.price),
      highIdx: up ? b.rawIdx : a.rawIdx,
      lowIdx: up ? a.rawIdx : b.rawIdx,
    });
  }
  return strokes;
}

/** 缠论：连续三笔价格重叠形成中枢，后续与区间重叠的笔并入中枢。 */
function chanCenters(strokes) {
  const centers = [];
  let i = 0;
  while (i + 2 < strokes.length) {
    const first = strokes.slice(i, i + 3);
    const zg = Math.min(...first.map((s) => s.high));
    const zd = Math.max(...first.map((s) => s.low));
    if (zg > zd) {
      let j = i + 2;
      while (j + 1 < strokes.length) {
        const next = strokes[j + 1];
        if (next.high >= zd && next.low <= zg) j++;
        else break;
      }
      const span = strokes.slice(i, j + 1);
      centers.push({
        startStroke: i,
        endStroke: j,
        strokeCount: span.length,
        zg,
        zd,
        startIdx: span[0].startIdx,
        endIdx: span[span.length - 1].endIdx,
        startTime: span[0].startTime,
        endTime: span[span.length - 1].endTime,
      });
      i = j + 1;
    } else {
      i++;
    }
  }
  return centers;
}

/**
 * 把相邻中枢按缠论口径归类：
 * - 趋势：至少两个连续中枢，价格区间互不重叠，且依次抬高（上涨）或依次降低（下跌）；
 * - 盘整：单个中枢，或未形成同向不重叠连续中枢的其余中枢。
 * 返回按时间顺序覆盖全部中枢的 regimes；同一中枢只属于一个 regime。
 */
export function classifyChanRegimes(centers) {
  const list = Array.isArray(centers)
    ? centers.filter((c) => c && Number.isFinite(c.zd) && Number.isFinite(c.zg) && c.zg > c.zd)
    : [];
  const n = list.length;
  if (!n) return [];
  const rel = new Array(Math.max(0, n - 1));
  for (let i = 0; i < n - 1; i++) {
    const a = list[i];
    const b = list[i + 1];
    rel[i] = b.zd > a.zg + 1e-9 ? 'up' : b.zg < a.zd - 1e-9 ? 'down' : null;
  }
  // 动态规划选择“趋势中枢数最多”的不重叠划分；平局优先更早的长趋势。
  const best = Array.from({ length: n + 1 }, () => ({ covered: 0, blocks: [] }));
  for (let i = n - 1; i >= 0; i--) {
    let chosen = {
      covered: best[i + 1].covered,
      blocks: [{ type: 'consolidation', centerStart: i, centerEnd: i }, ...best[i + 1].blocks],
    };
    if (i + 1 < n && rel[i]) {
      const dir = rel[i];
      for (let j = i + 1; j < n && rel[j - 1] === dir; j++) {
        const covered = j - i + 1 + best[j + 1].covered;
        if (covered >= chosen.covered) {
          chosen = {
            covered,
            blocks: [{ type: 'trend', direction: dir, centerStart: i, centerEnd: j }, ...best[j + 1].blocks],
          };
        }
      }
    }
    best[i] = chosen;
  }
  const blocks = [];
  for (const block of best[0].blocks) {
    const prev = blocks[blocks.length - 1];
    if (block.type === 'consolidation' && prev?.type === 'consolidation' && prev.centerEnd + 1 === block.centerStart) {
      prev.centerEnd = block.centerEnd;
    } else {
      blocks.push({ ...block });
    }
  }
  return blocks.map((block) => {
    const span = list.slice(block.centerStart, block.centerEnd + 1);
    const first = span[0];
    const last = span[span.length - 1];
    const trend = block.type === 'trend';
    const label = trend ? (block.direction === 'up' ? '上涨趋势' : '下跌趋势') : '盘整';
    const reason = trend
      ? `连续 ${span.length} 个${block.direction === 'up' ? '依次抬高' : '依次降低'}、价格区间互不重叠的中枢，构成${label}。`
      : span.length === 1
        ? '仅有 1 个中枢，未满足“至少两个同向不重叠中枢”的趋势条件，归为盘整。'
        : `${span.length} 个中枢未形成连续同向、互不重叠的两中枢趋势，归为盘整。`;
    return {
      type: block.type,
      direction: trend ? block.direction : null,
      label,
      reason,
      centerStart: block.centerStart,
      centerEnd: block.centerEnd,
      centerCount: span.length,
      startIdx: first.startIdx,
      endIdx: last.endIdx,
      startTime: first.startTime,
      endTime: last.endTime,
      zd: Math.min(...span.map((c) => c.zd)),
      zg: Math.max(...span.map((c) => c.zg)),
    };
  });
}

/**
 * 缠论线段（简化特征序列）：从一笔开始，同向笔延续线段；
 * 反向笔跌破前一个反向笔的低点（上涨线段）或升破前一个反向笔的高点（下跌线段）时线段结束，
 * 新线段从该破坏笔开始；每段至少包含 3 笔。
 */
function chanSegments(strokes) {
  if (strokes.length < 3) return [];
  const makeSeg = (a, b, dir) => {
    const span = strokes.slice(a, b + 1);
    const first = strokes[a];
    const last = strokes[b];
    return {
      dir,
      startStroke: a,
      endStroke: b,
      strokeCount: span.length,
      startIdx: first.startIdx,
      endIdx: last.endIdx,
      startTime: first.startTime,
      endTime: last.endTime,
      startPrice: first.startPrice,
      endPrice: last.endPrice,
      high: Math.max(...span.map((s) => s.high)),
      low: Math.min(...span.map((s) => s.low)),
    };
  };
  const segs = [];
  let start = 0;
  let dir = strokes[0].dir;
  let prevCorr = null;
  let i = start + 1;
  while (i < strokes.length) {
    const s = strokes[i];
    if (s.dir === dir) {
      i++;
      continue;
    }
    if (prevCorr) {
      const broken = dir === 'up' ? s.low < prevCorr.low - 1e-9 : s.high > prevCorr.high + 1e-9;
      if (broken && i - start >= 3) {
        segs.push(makeSeg(start, i - 1, dir));
        start = i;
        dir = s.dir;
        prevCorr = null;
        i = start + 1;
        continue;
      }
    }
    prevCorr = s;
    i++;
  }
  if (strokes.length - start >= 3) segs.push(makeSeg(start, strokes.length - 1, dir));
  return segs;
}

function chanStrokeMomentum(hist, stroke) {
  let sum = 0;
  for (let i = stroke.startIdx; i <= stroke.endIdx && i < hist.length; i++) {
    const h = hist[i];
    if (!Number.isFinite(h)) continue;
    if (stroke.dir === 'up' ? h > 0 : h < 0) sum += Math.abs(h);
  }
  return sum;
}

/**
 * 缠论完整分析（包含处理 K 线 → 分型 → 笔 → 中枢 / 线段 → 买卖点）：
 * - 笔：连接交替顶 / 底分型；线段：由笔按特征序列破坏规则合并（每段至少 3 笔）；
 * - 中枢：连续三笔价格重叠区间 [zd, zg]，后续与之重叠的笔并入中枢；
 * - 一买 / 一卖：离开中枢后创新低 / 新高，但 MACD 柱面积小于前一段同向走势（背驰）；
 * - 二买 / 二卖：一买 / 一卖后首次回调不破前低 / 反弹不创新高；
 * - 三买 / 三卖：突破中枢上沿后回踩不回中枢 / 跌破中枢下沿后反抽不回中枢。
 * - 趋势 / 盘整：同向不重叠连续至少两个中枢为上涨/下跌趋势，其余中枢归入盘整。
 * 返回 { points, strokes, segments, centers, divergences, regimes }：
 * points 每项含 type、label、side、index、time、price、reason（详细理由）。
 * divergences 为背驰提醒：顶背驰（上涨背驰）/ 底背驰（下跌背驰），含前后笔动量与详细理由。
 * regimes 为趋势/盘整归类，每个中枢只属于一个 regime。
 */
export function analyzeChan(bars, options = {}) {
  const empty = { points: [], strokes: [], segments: [], centers: [], divergences: [], regimes: [] };
  const { decimals = 2, minGap = 4 } = options;
  const n = Array.isArray(bars) ? bars.length : 0;
  if (n < 12) return empty;
  const closes = bars.map((b) => b[4]);
  const hist = macd(closes).hist;
  const merged = chanMergeBars(bars);
  const fractals = chanFractals(merged);
  const strokes = chanStrokes(fractals, bars, minGap);
  if (!strokes.length) return empty;
  const centers = chanCenters(strokes);
  const segments = chanSegments(strokes);
  const strokeMom = strokes.map((s) => chanStrokeMomentum(hist, s));
  const regimes = classifyChanRegimes(centers);
  for (const regime of regimes) {
    for (let k = regime.centerStart; k <= regime.centerEnd; k++) {
      const center = centers[k];
      center.regimeType = regime.type;
      center.regimeLabel = regime.label;
      center.regimeDirection = regime.direction;
      center.regimeSeq = k - regime.centerStart + 1;
      center.regimeCount = regime.centerCount;
      center.regimeReason = regime.reason;
    }
  }

  const fmt = (v) => Number(v).toFixed(decimals);
  const fmt2 = (v) => Number(v).toFixed(2);
  const out = [];
  const seen = new Set();
  const divergences = [];
  const seenDivergences = new Set();
  const addPoint = (type, stroke, reason) => {
    const side = type.endsWith('B') ? 'B' : 'S';
    const idx = side === 'B' ? stroke.lowIdx : stroke.highIdx;
    const price = side === 'B' ? stroke.low : stroke.high;
    const key = `${idx}:${side}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ index: idx, time: bars[idx][0], price, type, side, label: CHAN_LABELS[type], reason });
  };
  const addDivergence = (stroke, prev, fromPoint = false, fullReason = '') => {
    if (!stroke || !prev) return;
    const up = stroke.dir === 'up';
    const index = up ? stroke.highIdx : stroke.lowIdx;
    const side = up ? 'S' : 'B';
    const key = `${index}:${side}`;
    if (seenDivergences.has(key)) return;
    seenDivergences.add(key);
    const prevIndex = up ? prev.highIdx : prev.lowIdx;
    const price = up ? stroke.high : stroke.low;
    const prevPrice = up ? prev.high : prev.low;
    const curMomentum = strokeMom[stroke.i];
    const prevMomentum = strokeMom[prev.i];
    const label = up ? '顶背驰' : '底背驰';
    const direction = up ? '上涨背驰' : '下跌背驰';
    const reason =
      fullReason ||
      `${direction}（${label}）：${up ? '上涨' : '下跌'}笔${up ? '创出新高' : '创出新低'} ${fmt(price)}` +
        `（前一同向笔${up ? '高点' : '低点'} ${fmt(prevPrice)}，${prev.endTime}），` +
        `但本段 MACD ${up ? '红柱' : '绿柱'}面积 ${fmt2(curMomentum)} 小于前一段的 ${fmt2(prevMomentum)}，` +
        `${up ? '上涨' : '下跌'}动能衰减。`;
    divergences.push({
      index,
      time: bars[index][0],
      price,
      side,
      type: up ? 'top' : 'bottom',
      label,
      direction,
      prevIndex,
      prevTime: bars[prevIndex][0],
      prevPrice,
      prevMomentum,
      curMomentum,
      fromPoint,
      reason,
    });
  };

  for (const c of centers) {
    const prevDown = strokes.slice(0, c.startStroke).reverse().find((s) => s.dir === 'down');
    const prevUp = strokes.slice(0, c.startStroke).reverse().find((s) => s.dir === 'up');

    // 一买：下跌离开中枢创出新低，但 MACD 绿柱面积小于前一段下跌（底背驰）
    const outDown = strokes.slice(c.endStroke).find((s) => s.dir === 'down' && s.low < c.zd);
    if (outDown && prevDown && outDown.low < prevDown.low - 1e-9) {
      const prevMom = strokeMom[prevDown.i];
      const outMom = strokeMom[outDown.i];
      if (prevMom > 0 && outMom < prevMom) {
        const reason =
          `一买（底背驰）：向下跌破最近中枢 [${fmt(c.zd)}, ${fmt(c.zg)}] 后创出新低 ${fmt(outDown.low)}（前一段下跌低点 ${fmt(prevDown.low)}），` +
          `但离开中枢的下跌段 MACD 绿柱面积 ${fmt2(outMom)} 小于前一段的 ${fmt2(prevMom)}，下跌动能衰减；` +
          `随后在 ${outDown.endTime} 出现底分型确认，形成一买。`;
        addPoint('1B', outDown, reason);
        addDivergence(outDown, prevDown, true, reason);
        // 二买：一买后首次反弹再回调，低点高于一买低点
        const rebound = strokes[outDown.i + 1];
        const pullback = strokes[outDown.i + 2];
        if (rebound && rebound.dir === 'up' && pullback && pullback.dir === 'down' && pullback.low > outDown.low + 1e-9) {
          addPoint(
            '2B',
            pullback,
            `二买：一买低点 ${fmt(outDown.low)}（${outDown.endTime}）后向上反弹至 ${fmt(rebound.high)}，` +
              `随后回调低点 ${fmt(pullback.low)} 高于一买低点 ${fmt(outDown.low)}、未创新低，构成二买（不破前低）。`,
          );
        }
      }
    }

    // 一卖：上涨离开中枢创出新高，但 MACD 红柱面积小于前一段上涨（顶背驰）
    const outUp = strokes.slice(c.endStroke).find((s) => s.dir === 'up' && s.high > c.zg);
    if (outUp && prevUp && outUp.high > prevUp.high + 1e-9) {
      const prevMom = strokeMom[prevUp.i];
      const outMom = strokeMom[outUp.i];
      if (prevMom > 0 && outMom < prevMom) {
        const reason =
          `一卖（顶背驰）：向上突破最近中枢 [${fmt(c.zd)}, ${fmt(c.zg)}] 后创出新高 ${fmt(outUp.high)}（前一段上涨高点 ${fmt(prevUp.high)}），` +
          `但离开中枢的上涨段 MACD 红柱面积 ${fmt2(outMom)} 小于前一段的 ${fmt2(prevMom)}，上涨动能衰减；` +
          `随后在 ${outUp.endTime} 出现顶分型确认，形成一卖。`;
        addPoint('1S', outUp, reason);
        addDivergence(outUp, prevUp, true, reason);
        // 二卖：一卖后首次回落再反弹，高点低于一卖高点
        const drop = strokes[outUp.i + 1];
        const bounce = strokes[outUp.i + 2];
        if (drop && drop.dir === 'down' && bounce && bounce.dir === 'up' && bounce.high < outUp.high - 1e-9) {
          addPoint(
            '2S',
            bounce,
            `二卖：一卖高点 ${fmt(outUp.high)}（${outUp.endTime}）后回落至 ${fmt(drop.low)}，` +
              `随后反弹高点 ${fmt(bounce.high)} 低于一卖高点 ${fmt(outUp.high)}、未创新高，构成二卖。`,
          );
        }
      }
    }

    // 三买：向上突破中枢上沿后回踩低点仍在中枢上沿之上
    for (let k = c.endStroke; k <= c.endStroke + 2 && k + 1 < strokes.length; k++) {
      const brk = strokes[k];
      const pullback = strokes[k + 1];
      if (brk.dir === 'up' && brk.high > c.zg && pullback.dir === 'down' && pullback.low > c.zg) {
        addPoint(
          '3B',
          pullback,
          `三买：价格向上突破中枢上沿 ${fmt(c.zg)}（突破段最高 ${fmt(brk.high)}，${brk.endTime}），` +
            `随后回调低点 ${fmt(pullback.low)} 仍高于中枢上沿 ${fmt(c.zg)}，未回到中枢内部，构成三买。`,
        );
        break;
      }
    }

    // 三卖：向下跌破中枢下沿后反抽高点仍在中枢下沿之下
    for (let k = c.endStroke; k <= c.endStroke + 2 && k + 1 < strokes.length; k++) {
      const brk = strokes[k];
      const bounce = strokes[k + 1];
      if (brk.dir === 'down' && brk.low < c.zd && bounce.dir === 'up' && bounce.high < c.zd) {
        addPoint(
          '3S',
          bounce,
          `三卖：价格向下跌破中枢下沿 ${fmt(c.zd)}（跌破段最低 ${fmt(brk.low)}，${brk.endTime}），` +
            `随后反弹高点 ${fmt(bounce.high)} 仍低于中枢下沿 ${fmt(c.zd)}，未回到中枢内部，构成三卖。`,
        );
        break;
      }
    }
  }

  // 笔背驰：当前同向笔创新高/新低，但 MACD 同向柱面积小于前一同向笔。
  // 与上面的一买/一卖共享同一个预计算动量数组，不重复扫 MACD。
  const lastByDir = { up: null, down: null };
  for (const stroke of strokes) {
    const prev = lastByDir[stroke.dir];
    if (prev) {
      const up = stroke.dir === 'up';
      const newExtreme = up ? stroke.high > prev.high + 1e-9 : stroke.low < prev.low - 1e-9;
      const prevMom = strokeMom[prev.i];
      const curMom = strokeMom[stroke.i];
      if (newExtreme && prevMom > 0 && curMom < prevMom) addDivergence(stroke, prev);
    }
    lastByDir[stroke.dir] = stroke;
  }

  return {
    points: out.sort((a, b) => a.index - b.index),
    strokes,
    segments,
    centers,
    divergences: divergences.sort((a, b) => a.index - b.index),
    regimes,
  };
}

/** 仅返回缠论买卖点（兼容旧调用）。 */
export function detectChanPoints(bars, options = {}) {
  return analyzeChan(bars, options).points;
}

/**
 * 下一笔方向预测：已确认的笔方向交替，下一笔应反向。
 * 从最后一笔终点到最新已揭示价格画预测段；若最后一笔已到最新点，
 * 或价格未按预期反向运行，则不返回预测（避免误导）。
 * 返回 { direction, label, startIdx, endIdx, startPrice, endPrice }。
 */
export function forecastChanStroke(strokes, lastIndex, lastPrice) {
  if (!Array.isArray(strokes) || !Number.isFinite(lastIndex) || !(lastPrice > 0)) return null;
  let last = null;
  for (const stroke of strokes) {
    if (!stroke || !Number.isFinite(stroke.endIdx) || stroke.endIdx > lastIndex) continue;
    if (!last || stroke.endIdx > last.endIdx) last = stroke;
  }
  if (!last || last.endIdx >= lastIndex || !(last.endPrice > 0)) return null;
  const direction = last.dir === 'up' ? 'down' : 'up';
  const sign = direction === 'up' ? 1 : -1;
  if ((lastPrice - last.endPrice) * sign <= 0) return null;
  return {
    direction,
    label: direction === 'up' ? '预测笔 ↑' : '预测笔 ↓',
    startIdx: last.endIdx,
    endIdx: lastIndex,
    startPrice: last.endPrice,
    endPrice: lastPrice,
  };
}

// ---------- MACD ----------
/** 指数移动平均；无效值沿用上一有效值，便于分时缺口对齐。 */
export function ema(values, period) {
  const out = Array(values.length).fill(null);
  const k = 2 / (period + 1);
  let prev = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      out[i] = prev;
      continue;
    }
    prev = prev == null ? v : prev + (v - prev) * k;
    out[i] = prev;
  }
  return out;
}

/** MACD(12, 26, 9)：DIF = EMA12 - EMA26，DEA = EMA(DIF, 9)，柱 = 2 × (DIF - DEA)。 */
export function macd(values, fast = 12, slow = 26, signal = 9) {
  if (!values.length) return { dif: [], dea: [], hist: [] };
  const fastLine = ema(values, fast);
  const slowLine = ema(values, slow);
  const dif = values.map((_, i) => (fastLine[i] == null || slowLine[i] == null ? null : fastLine[i] - slowLine[i]));
  const dea = ema(dif, signal);
  const hist = dif.map((v, i) => (v == null || dea[i] == null ? null : 2 * (v - dea[i])));
  return { dif, dea, hist };
}

/** MACD 副图纵轴：以 0 为中心上下对称，取干净刻度（-step / 0 / +step）。 */
export function computeMacdAxis(macdData, decimals = 2) {
  let maxAbs = 0;
  for (const key of ['dif', 'dea', 'hist']) {
    for (const v of macdData?.[key] || []) {
      if (Number.isFinite(v) && Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
    }
  }
  const scale = 10 ** decimals;
  const needTicks = Math.max(1, Math.ceil(maxAbs * 1.1 * scale));
  const stepTicks = maxAbs > 0 ? nextNiceTicks(needTicks) : 1;
  const step = stepTicks / scale;
  return {
    min: Number((-step).toFixed(6)),
    max: Number(step.toFixed(6)),
    interval: Number(step.toFixed(6)),
  };
}

// ---------- 信号冷却 / 序号 ----------
/** 将 HH:mm 映射为交易分钟序号：09:30=0，11:30=120，13:00=120，15:00=240。 */
export function sessionMinutes(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return NaN;
  const t = Number(m[1]) * 60 + Number(m[2]);
  if (t <= 11 * 60 + 30) return Math.max(0, t - (9 * 60 + 30));
  return 120 + Math.max(0, t - 13 * 60);
}

/**
 * 同向信号冷却：按时间顺序扫描，同组（同一交易日）内同一方向（S/S 或 B/B）
 * 距离上一次被保留信号的间隔 < minGap 时忽略本次；反向信号互不影响；
 * 换组（新交易日）后重新计时。posFn(signal) 返回 { group, pos }。
 */
export function filterNearSignals(signals, minGap, posFn) {
  const out = [];
  const last = { B: null, S: null };
  let group = Symbol('init');
  for (const s of signals) {
    const loc = posFn(s);
    if (loc.group !== group) {
      group = loc.group;
      last.B = null;
      last.S = null;
    }
    const prev = last[s.side];
    if (prev != null && loc.pos - prev < minGap - 1e-9) continue;
    out.push(s);
    last[s.side] = loc.pos;
  }
  return out;
}

/**
 * 底仓 / T+1 次数上限：同一交易日内 B、S 每个方向最多保留前 maxOps 个信号（按时间顺序），
 * 超出部分不标注也不进入做T明细；不同交易日分别计数。
 */
export function limitSignalsByDay(signals, maxOps, dateOf = (s) => s.date ?? String(s.time || '').slice(0, 10)) {
  const limit = Number.isFinite(maxOps) ? Math.max(0, Math.floor(maxOps)) : 0;
  const used = new Map();
  const out = [];
  for (const s of signals) {
    const key = `${String(dateOf(s) ?? '')}\u0000${s.side}`;
    const n = used.get(key) || 0;
    if (n >= limit) continue;
    used.set(key, n + 1);
    out.push(s);
  }
  return out;
}

/**
 * 把保留下来的 B / S 信号按时间顺序配对成做T操作（同一方向先进先出）：
 * - sameDayOnly=true 时只在同一交易日内配对（分时、分钟 K 线）；false 时跨日配对（日/周 K）。
 * - 差价 = 卖出价 - 买入价（元/股）；做T幅度 pct = 差价 ÷ 首腿成交价 × 100%；
 *   毛收益 = 单次T金额 × 差价 ÷ 首腿成交价（先买后卖除买入价，先卖后买除卖出价）。
 * - 两条腿分别按实际成交金额 × commissionRate 计佣金；普通品种每笔不低于 minCommission，
 *   waiveMinimum=true（ETF）时只按费率收费。profit 为扣除双边佣金后的净收益。
 * 返回 { trades, open }：trades 按配对完成时间排序并带当日序号 seq；open 为尚未配对的信号。
 */
export function buildTradePairs(
  signals,
  {
    perTradeAmount = 0,
    dateOf = (s) => s.date ?? String(s.time || '').slice(0, 10),
    sameDayOnly = true,
    commissionRate = DEFAULT_COMMISSION_RATE,
    minCommission = DEFAULT_MIN_COMMISSION,
    waiveMinimum = false,
  } = {},
) {
  const queues = new Map();
  const paired = new Set();
  const trades = [];
  const seqByDay = new Map();
  for (const s of signals) {
    const day = String(dateOf(s) ?? '');
    const qKey = sameDayOnly ? day : '*';
    let q = queues.get(qKey);
    if (!q) {
      q = { B: [], S: [] };
      queues.set(qKey, q);
    }
    const oppSide = s.side === 'B' ? 'S' : 'B';
    const opp = q[oppSide];
    if (opp.length) {
      const other = opp.shift();
      paired.add(s);
      paired.add(other);
      const buy = s.side === 'B' ? s : other;
      const sell = s.side === 'S' ? s : other;
      const diff = sell.price - buy.price;
      const validCapital =
        Number.isFinite(perTradeAmount) && perTradeAmount > 0 && other.price > 0 && buy.price > 0 && sell.price > 0;
      const shares = validCapital ? perTradeAmount / other.price : NaN;
      const buyAmount = shares * buy.price;
      const sellAmount = shares * sell.price;
      const rate = Number.isFinite(commissionRate) && commissionRate > 0 ? commissionRate : 0;
      const minFee = Number.isFinite(minCommission) && minCommission > 0 ? minCommission : 0;
      const feeCentsFor = (amount) => {
        if (!Number.isFinite(amount)) return NaN;
        const rawCents = Math.round(amount * rate * 100);
        return waiveMinimum || minFee === 0 ? rawCents : Math.max(rawCents, Math.round(minFee * 100));
      };
      const buyCommissionCents = feeCentsFor(buyAmount);
      const sellCommissionCents = feeCentsFor(sellAmount);
      const commissionCents = buyCommissionCents + sellCommissionCents;
      const grossProfit = validCapital ? shares * diff : NaN;
      const grossProfitCents = validCapital ? Math.round(grossProfit * 100) : NaN;
      const profitCents = grossProfitCents - commissionCents;
      const profit = profitCents / 100;
      const pct = other.price > 0 ? (diff / other.price) * 100 : NaN;
      const tradeDay = String(dateOf(s) ?? '');
      const seqKey = sameDayOnly ? tradeDay : '*';
      const seq = (seqByDay.get(seqKey) || 0) + 1;
      seqByDay.set(seqKey, seq);
      trades.push({
        seq,
        day: tradeDay,
        kind: other.side === 'B' ? '正T' : '反T',
        first: other,
        second: s,
        buy,
        sell,
        diff,
        shares,
        buyAmount,
        sellAmount,
        buyCommission: buyCommissionCents / 100,
        sellCommission: sellCommissionCents / 100,
        commission: commissionCents / 100,
        grossProfit,
        profit,
        buyCommissionCents,
        sellCommissionCents,
        commissionCents,
        grossProfitCents,
        profitCents,
        pct,
      });
    } else {
      q[s.side].push(s);
    }
  }
  const open = signals.filter((s) => !paired.has(s)).map((s) => ({ signal: s, day: String(dateOf(s) ?? '') }));
  return { trades, open };
}

/**
 * 日内T结算：只确认同一交易日内已完整配对的双腿。
 * 尾盘仍未配对的信号视为过期观察信号，不成交、不计费用和收益，也不改变底仓。
 * 每个完整对买卖数量相同，因此日终底仓与日初一致。
 * 返回 { trades, matchedSignals, expired }。
 */
export function settleIntradayTrades(signals, options = {}) {
  const result = buildTradePairs(signals, { ...options, sameDayOnly: true });
  const paired = new Set();
  for (const trade of result.trades) {
    paired.add(trade.first);
    paired.add(trade.second);
  }
  return {
    trades: result.trades,
    matchedSignals: signals.filter((signal) => paired.has(signal)),
    expired: result.open,
  };
}

/** K 线序号：每个自然日（交易日）第一根为 1，依次递增，次日重新从 1 开始。 */
export function barSequence(times) {
  let prevDate = null;
  let n = 0;
  return times.map((t) => {
    const date = String(t).slice(0, 10);
    if (date !== prevDate) {
      prevDate = date;
      n = 1;
    } else {
      n++;
    }
    return n;
  });
}

// ---------- 坐标轴 ----------
const NICE_MULTIPLIERS = [1, 2, 2.5, 3, 4, 5];

function nextNiceTicks(minTicks) {
  let best = Infinity;
  for (let k = 0; k <= 12; k++) {
    for (const m of NICE_MULTIPLIERS) {
      const candidate = m * 10 ** k;
      if (Number.isInteger(candidate) && candidate >= minTicks && candidate < best) best = candidate;
    }
  }
  return best;
}

function axisFromTicks(preTicks, minTicks, maxTicks, intervalTicks, scale) {
  return {
    min: minTicks / scale,
    max: maxTicks / scale,
    interval: intervalTicks / scale,
    pctMin: ((minTicks - preTicks) / preTicks) * 100,
    pctMax: ((maxTicks - preTicks) / preTicks) * 100,
    pctInterval: (intervalTicks / preTicks) * 100,
  };
}

/**
 * 单日分时价格轴：以昨收为中心上下对称，至少 ±1%，并按 8% 留白取整到干净刻度；
 * 若给出当日涨跌停价 limits={upper, lower}，纵轴范围不会超出涨跌停（数据本身越界时除外）。
 */
export function computeIntradayAxis(preClose, decimals, prices = [], limits = null) {
  const scale = 10 ** decimals;
  const preTicks = Math.round(preClose * scale);
  if (!(preTicks > 0)) throw new Error('基准价无效');

  let maxUp = 0;
  let maxDown = 0;
  for (const p of prices) {
    if (!Number.isFinite(p) || p <= 0) continue;
    const dev = Math.round(p * scale) - preTicks;
    if (dev > maxUp) maxUp = dev;
    if (-dev > maxDown) maxDown = -dev;
  }

  const minDev = Math.ceil(preTicks * 0.01);
  const needHalf = Math.ceil((Math.max(maxUp, maxDown, minDev) * 1.08) / 2);
  const stepTicks = nextNiceTicks(needHalf);
  let devTicks = stepTicks * 2;

  if (limits && limits.upper > preClose && limits.lower < preClose) {
    const capUp = Math.round(limits.upper * scale) - preTicks;
    const capDown = preTicks - Math.round(limits.lower * scale);
    if (capUp > 0 && capDown > 0 && maxUp <= capUp && maxDown <= capDown) {
      const maxSymmetric = Math.min(capUp, capDown);
      if (devTicks <= maxSymmetric) {
        return axisFromTicks(preTicks, preTicks - devTicks, preTicks + devTicks, stepTicks, scale);
      }
      const minTicks = preTicks - capDown;
      const maxTicks = preTicks + capUp;
      return axisFromTicks(preTicks, minTicks, maxTicks, (maxTicks - minTicks) / 4, scale);
    }
  }

  return axisFromTicks(preTicks, preTicks - devTicks, preTicks + devTicks, stepTicks, scale);
}

/**
 * K 线价格轴：按全部 K 线与均线的高低点取整到干净刻度，并在上下留出空位（默认上方 12%、下方 8%），
 * 供 B / S 标注错开时使用，避免被图表边缘裁切。
 */
export function computeKlineAxis(bars, ma = [], decimals = 2, { padTop = 0.12, padBottom = 0.08 } = {}) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bars) {
    if (b[3] < lo) lo = b[3];
    if (b[2] > hi) hi = b[2];
  }
  for (const v of ma || []) {
    if (v == null) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!(hi > 0) || !(lo > 0)) return null;
  const scale = 10 ** decimals;
  const minTick = 1 / scale;
  const span = Math.max(hi - lo, hi * 0.01, minTick);
  let rawMin = lo - span * padBottom;
  if (rawMin <= 0) rawMin = Math.max(lo * 0.5, minTick);
  const rawMax = hi + span * padTop;
  const rawStepTicks = Math.max(1, Math.ceil((((rawMax - rawMin) / 5) * scale)));
  const stepTicks = nextNiceTicks(rawStepTicks);
  const step = stepTicks / scale;
  const min = Math.floor(rawMin / step + 1e-9) * step;
  const max = Math.ceil(rawMax / step - 1e-9) * step;
  return {
    min: Number(min.toFixed(6)),
    max: Number(max.toFixed(6)),
    interval: Number(step.toFixed(6)),
  };
}

/**
 * 距离下一个连续竞价开盘时刻（工作日 9:30 / 13:00，或下一个工作日 9:30）的毫秒数。
 * 入参为北京时间 { weekday: 'Mon'..'Sun', hour, minute, second, ms }；
 * 当前处于名义交易时段内（含节假日）返回 0，由调用方决定是否低频复查。
 */
export function nextSessionOpenDelay({ weekday, hour, minute, second = 0, ms = 0 }) {
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday);
  if (day < 0) return 0;
  const t = ((hour * 60 + minute) * 60 + second) * 1000 + ms;
  const OPEN_AM = 9.5 * 3600e3;
  const CLOSE_AM = 11.5 * 3600e3;
  const OPEN_PM = 13 * 3600e3;
  const CLOSE_PM = 15 * 3600e3;
  if (day >= 1 && day <= 5) {
    if (t < OPEN_AM) return OPEN_AM - t;
    if (t <= CLOSE_AM) return 0;
    if (t < OPEN_PM) return OPEN_PM - t;
    if (t <= CLOSE_PM) return 0;
  }
  let add = 1;
  while ((day + add) % 7 === 0 || (day + add) % 7 === 6) add++;
  return add * 86_400e3 - t + OPEN_AM;
}

const DAY_MS = 86_400_000;

/** 判断某一时刻是否处于美国夏令时（3 月第二个周日 07:00 UTC 至 11 月第一个周日 06:00 UTC）。 */
export function isUsMarketDst(ms) {
  const year = new Date(ms).getUTCFullYear();
  const mar1 = Date.UTC(year, 2, 1);
  const marFirstDow = new Date(mar1).getUTCDay();
  const dstStart = Date.UTC(year, 2, 1 + ((7 - marFirstDow) % 7) + 7, 7, 0, 0);
  const nov1 = Date.UTC(year, 10, 1);
  const novFirstDow = new Date(nov1).getUTCDay();
  const dstEnd = Date.UTC(year, 10, 1 + ((7 - novFirstDow) % 7), 6, 0, 0);
  return ms >= dstStart && ms < dstEnd;
}

/**
 * 当前是否处于海外主要指数交易时段（北京时间换算为 UTC）：
 * - 东京 / 首尔：工作日 00:00–06:30 UTC（JST/KST 09:00–15:30，覆盖东证午休）；
 * - 美股：工作日 09:30–16:00 美东时间（夏令时 13:30–20:00 UTC，冬令时 14:30–21:00 UTC）。
 * 仅按工作日与时段判断，不含节假日。
 */
export function isGlobalMarketOpen(ms) {
  const d = new Date(ms);
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (minutes < 6 * 60 + 30) return true;
  const dst = isUsMarketDst(ms);
  const open = dst ? 13 * 60 + 30 : 14 * 60 + 30;
  const close = dst ? 20 * 60 : 21 * 60;
  return minutes >= open && minutes < close;
}

/** 距离下一次海外主要指数开盘（东京 / 首尔 / 美股）的毫秒数；当前已在交易时段返回 0。 */
export function nextGlobalMarketOpenDelay(ms) {
  if (isGlobalMarketOpen(ms)) return 0;
  const dayStart = Math.floor(ms / DAY_MS) * DAY_MS;
  for (let offset = 0; offset <= 8; offset++) {
    const start = dayStart + offset * DAY_MS;
    const dow = new Date(start).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const dst = isUsMarketDst(start + 12 * 3_600_000);
    const usOpen = start + (dst ? 13 * 60 + 30 : 14 * 60 + 30) * 60_000;
    let best = Infinity;
    for (const t of [start, start + 210 * 60_000, usOpen]) {
      if (t > ms && t < best) best = t;
    }
    if (best < Infinity) return best - ms;
  }
  return 0;
}

/** 成交量副图纵轴：只取 0 / 中值 / 上限 3 个干净刻度，避免小副图标签拥挤。 */
export function computeVolumeAxis(maxValue) {
  const v = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 0;
  if (v < 1) return { min: 0, max: 2, interval: 1 };
  const target = v * 1.05;
  const base = 10 ** Math.floor(Math.log10(target));
  const frac = target / base;
  const mult = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((m) => frac <= m + 1e-9) ?? 10;
  const max = Number((mult * base).toPrecision(12));
  return { min: 0, max, interval: max / 2 };
}

/** 多日分时 / 无涨跌停约束时的对称价格轴：以 reference 为中心自动留白取整。 */
export function computeFreeAxis(reference, decimals, values = []) {
  const scale = 10 ** decimals;
  const refTicks = Math.round(reference * scale);
  if (!(refTicks > 0)) throw new Error('基准价无效');
  let maxDev = Math.ceil(refTicks * 0.01);
  for (const p of values) {
    if (!Number.isFinite(p) || p <= 0) continue;
    const dev = Math.abs(Math.round(p * scale) - refTicks);
    if (dev > maxDev) maxDev = dev;
  }
  const needHalf = Math.ceil((maxDev * 1.08) / 2);
  const stepTicks = nextNiceTicks(needHalf);
  const devTicks = stepTicks * 2;
  return axisFromTicks(refTicks, refTicks - devTicks, refTicks + devTicks, stepTicks, scale);
}

// ---------- 格式化 ----------
export function formatPrice(price, decimals = 2) {
  return Number.isFinite(price) ? price.toFixed(decimals) : '--';
}

/** 带正负号的数值，四舍五入后为零时不带符号。 */
export function formatSigned(value, decimals = 2, suffix = '') {
  if (!Number.isFinite(value)) return '--';
  const zero = 0.5 * 10 ** -decimals;
  if (Math.abs(value) < zero) return `${(0).toFixed(decimals)}${suffix}`;
  return `${value > 0 ? '+' : '-'}${Math.abs(value).toFixed(decimals)}${suffix}`;
}

export function changePct(price, preClose) {
  if (!Number.isFinite(price) || !(preClose > 0)) return NaN;
  return ((price - preClose) / preClose) * 100;
}

/** 振幅（%）：(最高 − 最低) ÷ 昨收 × 100；昨收非正数或高低价非法时返回 NaN。 */
export function amplitudePct(high, low, preClose) {
  if (!Number.isFinite(high) || !Number.isFinite(low) || !(preClose > 0)) return NaN;
  return ((high - low) / preClose) * 100;
}

/** 金额（元）带正负号，保留两位小数并使用千分位；四舍五入到分后为零时不带符号。 */
export function formatSignedMoney(value) {
  if (!Number.isFinite(value)) return '--';
  const cents = Math.round(value * 100);
  if (cents === 0) return '0.00';
  const body = (Math.abs(cents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${cents > 0 ? '+' : '-'}${body}`;
}

/** 成交量（手） */
export function formatVolume(hands) {
  if (!Number.isFinite(hands) || hands <= 0) return '--';
  if (hands >= 1e8) return `${(hands / 1e8).toFixed(2)}亿手`;
  if (hands >= 1e4) return `${(hands / 1e4).toFixed(2)}万手`;
  return `${Math.round(hands).toLocaleString('en-US')}手`;
}

/** 成交额（元） */
export function formatAmount(yuan) {
  if (!Number.isFinite(yuan) || yuan <= 0) return '--';
  if (yuan >= 1e8) return `${(yuan / 1e8).toFixed(2)}亿`;
  if (yuan >= 1e4) return `${(yuan / 1e4).toFixed(2)}万`;
  return `${Math.round(yuan).toLocaleString('en-US')}元`;
}

/** 坐标轴用的紧凑中文刻度（成交量等） */
export function formatCompact(value) {
  if (!Number.isFinite(value) || value === 0) return '0';
  const abs = Math.abs(value);
  if (abs >= 1e8) return `${+(value / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${+(value / 1e4).toFixed(1)}万`;
  return String(Math.round(value));
}

/** A 股 1 分钟分时槽位：09:30–11:30（121 个）+ 13:01–15:00（120 个），共 241 个。 */
export const TIME_SLOTS = (() => {
  const slots = [];
  const pad = (n) => String(n).padStart(2, '0');
  const pushRange = (start, end) => {
    for (let m = start; m <= end; m++) slots.push(`${pad(Math.floor(m / 60))}:${pad(m % 60)}`);
  };
  pushRange(9 * 60 + 30, 11 * 60 + 30);
  pushRange(13 * 60 + 1, 15 * 60);
  return slots;
})();

/** 5 分钟 K 线还原分时的槽位：09:35–11:30（24 个）+ 13:05–15:00（24 个），共 48 个。 */
export const SLOTS_5M = (() => {
  const slots = [];
  const pad = (n) => String(n).padStart(2, '0');
  for (let m = 9 * 60 + 35; m <= 11 * 60 + 30; m += 5) slots.push(`${pad(Math.floor(m / 60))}:${pad(m % 60)}`);
  for (let m = 13 * 60 + 5; m <= 15 * 60; m += 5) slots.push(`${pad(Math.floor(m / 60))}:${pad(m % 60)}`);
  return slots;
})();

/** 做T明细导出 CSV（带 BOM，Excel 直接打开中文不乱码）。trades 为 buildTradePairs / settleIntradayTrades 的 trades 数组。 */
export function tradesToCsv(trades) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['序号', '类型', '买入时间', '买入价', '卖出时间', '卖出价', '差价(元/股)', '做T幅度(%)', '佣金(元)', '净收益(元)'];
  const rows = (Array.isArray(trades) ? trades : []).map((t) => {
    const first = t.first || {};
    const buy = first.side === 'B' ? first : t.second || {};
    const sell = first.side === 'B' ? t.second || {} : first;
    const legTime = (leg) => `${leg?.date || ''} ${leg?.time || ''}`.trim();
    return [
      t.seq,
      t.kind || (first.side === 'B' ? '正T' : '反T'),
      legTime(buy),
      buy?.price ?? '',
      legTime(sell),
      sell?.price ?? '',
      t.diff ?? '',
      t.pct ?? '',
      t.commission ?? '',
      t.profit ?? '',
    ];
  });
  return `\ufeff${[header, ...rows].map((r) => r.map(esc).join(',')).join('\n')}`;
}

/** 版本号比较（点分数字，如 '1.2.10' vs '1.1.9'）：a 新返回 1，相同 0，b 新返回 -1。非数字段按 0 处理。 */
export function compareVersions(a, b) {
  const pa = String(a || '').trim().split('.');
  const pb = String(b || '').trim().split('.');
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = parseInt(pa[i], 10) || 0;
    const y = parseInt(pb[i], 10) || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** 做T统计：次数、胜率（净收益 > 0 记胜）、平均做T幅度、单次最佳/最差净收益。trades 为配对好的 trades 数组。 */
export function tradeStats(trades) {
  const list = Array.isArray(trades) ? trades : [];
  const n = list.length;
  const profits = list.map((t) => t.profit).filter((v) => Number.isFinite(v));
  const pcts = list.map((t) => t.pct).filter((v) => Number.isFinite(v));
  return {
    count: n,
    wins: profits.filter((v) => v > 0).length,
    winRate: profits.length ? profits.filter((v) => v > 0).length / profits.length : null,
    avgPct: pcts.length ? pcts.reduce((sum, v) => sum + v, 0) / pcts.length : null,
    bestProfit: profits.length ? Math.max(...profits) : null,
    worstProfit: profits.length ? Math.min(...profits) : null,
  };
}
