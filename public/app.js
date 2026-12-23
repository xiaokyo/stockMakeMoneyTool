import {
  TIME_SLOTS,
  SLOTS_5M,
  MIN_BIAS,
  MAX_BIAS,
  normalizeBias,
  normalizeMoney,
  dailyOpsLimit,
  limitSignalsByDay,
  buildTradePairs,
  settleIntradayTrades,
  biasSignals,
  movingAverage,
  klineSignals,
  detectPriceZones,
  analyzeChan,
  forecastChanStroke,
  historicalBiasThresholds,
  computeIntradayAxis,
  computeFreeAxis,
  computeKlineAxis,
  macd,
  computeMacdAxis,
  computeVolumeAxis,
  nextSessionOpenDelay,
  isGlobalMarketOpen,
  nextGlobalMarketOpenDelay,
  sessionMinutes,
  filterNearSignals,
  barSequence,
  compareVersions,
  tradesToCsv,
  tradeStats,
  formatPrice,
  formatSigned,
  formatSignedMoney,
  changePct,
  amplitudePct,
  formatVolume,
  formatAmount,
  formatCompact,
  MIN_TRADE_AMOUNT,
  DEFAULT_COMMISSION_RATE,
  DEFAULT_MIN_COMMISSION,
  isEtfSecurity,
} from './calc.js';
import { loadLastStock, resolveInitialStock, saveLastStock } from './preferences.js';
import { createIndexTicker } from './index-ticker.js';
import {
  ALERT_DIRECTIONS,
  countPriceAlerts,
  evaluatePriceAlerts,
  getPriceAlertEntry,
  loadPriceAlerts,
  parseAlertPrice,
  rearmPriceAlert,
  removePriceAlert,
  savePriceAlerts,
  setPriceAlert,
  validateAlertTarget,
} from './alerts.js';

const COLORS = {
  price: '#257de0',
  avg: '#c98700',
  up: '#cf3234',
  down: '#0a8454',
  flat: '#8a929e',
  pre: '#7b8494',
  grid: '#eef0f3',
  axis: '#667085',
  axisLine: '#d5dae1',
  ink: '#171a1f',
  boxFill: 'rgba(37, 125, 224, 0.15)',
  boxLine: 'rgba(37, 125, 224, 0.92)',
  highlight: '#d97706',
  highlightFill: 'rgba(245, 158, 11, 0.18)',
  highlightShadow: 'rgba(245, 158, 11, 0.72)',
};

const VOL_UP = 'rgba(207, 50, 52, 0.58)';
const VOL_DOWN = 'rgba(10, 132, 84, 0.58)';
const VOL_FLAT = 'rgba(138, 146, 158, 0.42)';
const MACD_UP = 'rgba(207, 50, 52, 0.72)';
const MACD_DOWN = 'rgba(10, 132, 84, 0.72)';

const K_VIEWS = new Set(['1m', '5m', '30m', 'd', 'w']);
const MINUTE_K = new Set(['1m', '5m', '30m']);
/** 同向信号冷却（按周期分档；分钟级单位为交易分钟，跨交易日重置，日/周K单位为根数）。 */
const COOLDOWN = { intraday: 10, '1m': 10, '5m': 15, '30m': 60, d: 3, w: 2 };
const RECENT_KEY = 'stock-t-tool:recent:v1';
const SETTINGS_KEY = 'stock-t-tool:settings:v1';
const RECENT_MAX = 10;
const PERIOD_LABEL = {
  intraday: '分时',
  '1m': '1分钟K线',
  '5m': '5分钟K线',
  '30m': '30分钟K线',
  d: '日K线',
  w: '周K线',
};
const SLOT_INFO = {
  '1m': {
    template: TIME_SLOTS,
    index: new Map(TIME_SLOTS.map((t, i) => [t, i])),
    axisIdx: [0, 60, 120, 180, 240],
    axisLabels: ['09:30', '10:30', '11:30/13:00', '14:00', '15:00'],
  },
  '5m': {
    template: SLOTS_5M,
    index: new Map(SLOTS_5M.map((t, i) => [t, i])),
    axisIdx: [0, 11, 23, 35, 47],
    axisLabels: ['09:35', '10:30', '11:30/13:00', '14:00', '15:00'],
  },
};
const EMPTY_MSG_NO_DATA = '加载行情后自动计算乖离信号。';
const INDEX_REFRESH_MS = 3000;
const INDEX_GLOBAL_REFRESH_MS = 5000;
const INDEX_CLOSED_RECHECK_MS = 60000;
const INDEX_ERROR_RETRY_MS = 15000;
const DEFAULT_BASE_POSITION = 100000;
const DEFAULT_PER_TRADE = 50000;
const DEFAULT_INTRA_BIAS = 1;
const DEFAULT_KLINE_BIAS = 2;
const AUTO_BIAS_LOOKBACK = 60;
const AUTO_BIAS_MIN_SAMPLES = 20;
const AUTO_BIAS_QUANTILE = 0.8;
const AUTO_BIAS_MIN_FACTOR = 0.3;
const AUTO_BIAS_MAX_FACTOR = 4;
const ALERT_LABEL = { upper: '上破', lower: '下破' };
const ALERT_POLL_LIVE_MS = 3000;
const ALERT_POLL_RETRY_MS = 5000;

const CLOCK_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const BJ_CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const ALERT_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const ECHARTS_FONT = getComputedStyle(document.body).fontFamily;

const $ = (id) => document.getElementById(id);
const el = {
  form: $('searchForm'),
  codeInput: $('codeInput'),
  prevStock: $('prevStock'),
  nextStock: $('nextStock'),
  intraBiasInput: $('intraBiasInput'),
  klineBiasInput: $('klineBiasInput'),
  maSelect: $('maSelect'),
  basePosInput: $('basePosInput'),
  perTradeInput: $('perTradeInput'),
  opsBadge: $('opsBadge'),
  opsCount: $('opsCount'),
  indexItems: $('indexItems'),
  viewTabs: $('viewTabs'),
  legendIntra: $('legendIntra'),
  legendKline: $('legendKline'),
  legendMa: $('legendMa'),
  chartMeta: $('chartMeta'),
  subbar: $('subbar'),
  rangeTabs: $('rangeTabs'),
  dateSelect: $('dateSelect'),
  grainNote: $('grainNote'),
  simBtn: $('simBtn'),
  simIconUse: $('simIconUse'),
  speedSelect: $('speedSelect'),
  simResetBtn: $('simResetBtn'),
  stockName: $('stockName'),
  stockCode: $('stockCode'),
  marketTag: $('marketTag'),
  statusPill: $('statusPill'),
  statusText: $('statusText'),
  quotePrice: $('quotePrice'),
  lastPrice: $('lastPrice'),
  deltaAbs: $('deltaAbs'),
  deltaPct: $('deltaPct'),
  preCloseText: $('preCloseText'),
  avgText: $('avgText'),
  dataDateText: $('dataDateText'),
  openText: $('openText'),
  highText: $('highText'),
  lowText: $('lowText'),
  volumeText: $('volumeText'),
  amountText: $('amountText'),
  chartPanel: $('chartPanel'),
  fullscreenBtn: $('fullscreenBtn'),
  fullscreenIconUse: $('fullscreenIconUse'),
  shareBtn: $('shareBtn'),
  updateBtn: $('updateBtn'),
  chartWrap: $('chartWrap'),
  chart: $('chart'),
  tradeMarkToggle: $('tradeMarkToggle'),
  zoneToggle: $('zoneToggle'),
  chanPointsToggle: $('chanPointsToggle'),
  chanStrokeToggle: $('chanStrokeToggle'),
  chanSegmentToggle: $('chanSegmentToggle'),
  chanCenterToggle: $('chanCenterToggle'),
  chanRegimeToggle: $('chanRegimeToggle'),
  chanDivergenceToggle: $('chanDivergenceToggle'),
  chanForecastToggle: $('chanForecastToggle'),
  seqToggle: $('seqToggle'),
  recentBar: $('recentBar'),
  recentList: $('recentList'),
  recentClear: $('recentClear'),
  chartOverlay: $('chartOverlay'),
  overlaySpinner: $('overlaySpinner'),
  overlayTitle: $('overlayTitle'),
  overlayDetail: $('overlayDetail'),
  retryBtn: $('retryBtn'),
  signalCount: $('signalCount'),
  signalHint: $('signalHint'),
  feeNote: $('feeNote'),
  signalList: $('signalList'),
  usageChips: $('usageChips'),
  usageB: $('usageB'),
  usageS: $('usageS'),
  usageNote: $('usageNote'),
  tradeTotal: $('tradeTotal'),
  toast: $('toast'),
  exportCsvBtn: $('exportCsvBtn'),
  tradeStats: $('tradeStats'),
  alertFoldBtn: $('alertFoldBtn'),
  alertState: $('alertState'),
  alertSoundBtn: $('alertSoundBtn'),
  alertSoundIcon: $('alertSoundIcon'),
  alertBody: $('alertBody'),
  alertUpperInput: $('alertUpperInput'),
  alertLowerInput: $('alertLowerInput'),
  alertUpperBadge: $('alertUpperBadge'),
  alertLowerBadge: $('alertLowerBadge'),
  alertHint: $('alertHint'),
};

const CHAN_TOGGLE_FIELDS = [
  ['showChanPoints', 'chanPointsToggle'],
  ['showChanStrokes', 'chanStrokeToggle'],
  ['showChanSegments', 'chanSegmentToggle'],
  ['showChanCenters', 'chanCenterToggle'],
  ['showChanRegimes', 'chanRegimeToggle'],
  ['showChanDivergences', 'chanDivergenceToggle'],
  ['showChanForecast', 'chanForecastToggle'],
];

const state = {
  symbol: '',
  code: '',
  view: 'intraday',
  range: '1d',
  histDate: null,
  dates: [],
  intraBias: null,
  klineBias: null,
  maPeriod: 20,
  basePosition: DEFAULT_BASE_POSITION,
  perTrade: DEFAULT_PER_TRADE,
  indices: null,
  indexTimer: null,
  indexSeq: 0,
  quote: null,
  intra: null,
  intraMacd: null,
  kline: null,
  viewSignals: [],
  signalsDomKey: '',
  showSeq: false,
  showTradeMarks: true,
  showZones: true,
  showChanPoints: true,
  showChanStrokes: true,
  showChanSegments: true,
  showChanCenters: true,
  showChanRegimes: true,
  showChanDivergences: true,
  showChanForecast: true,
  highlightedTrade: null,
  recent: [],
  kZoom: null,
  kGeom: null,
  iGeom: null,
  tradeMarkPoints: null,
  switching: false,
  loading: false,
  connected: true,
  updatedAt: '',
  compact: false,
  reqSeq: 0,
  abort: null,
  pollTimer: null,
  sim: { active: false, playing: false, finished: false, index: 0, speed: 4, timer: null },
  toastTimer: 0,
  resizeRaf: 0,
  kRescaleRaf: 0,
  lastTradePairs: null,
  lastTradeDec: 2,
  fullscreen: false,
  fullscreenRaf: 0,
  alerts: {},
  alertQuote: null,
  alertSound: true,
  alertCollapsed: false,
  alertTimer: null,
  alertAbort: null,
};

const indexTicker = createIndexTicker({
  document,
  container: el.indexItems,
  onSelect(symbol) {
    el.codeInput.value = symbol;
    loadStock(symbol);
  },
});

const chart = echarts.init(el.chart, null, { renderer: 'canvas' });
const klineMaCache = { closes: null, period: 0, values: [] };
const controlsAnchor = document.createComment('controls-home');
el.form.before(controlsAnchor);
const recentAnchor = document.createComment('recent-home');
el.recentBar.before(recentAnchor);

// ---------- 通用工具 ----------
function clockNow() {
  return CLOCK_FMT.format(new Date());
}

function setButtonLabel(node, label, tip = label) {
  node.setAttribute('aria-label', label);
  node.title = tip;
}

function bjClockParts() {
  const parts = Object.fromEntries(BJ_CLOCK.formatToParts(new Date()).map((p) => [p.type, p.value]));
  return {
    weekday: parts.weekday,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function isLiveClock() {
  const p = bjClockParts();
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  const m = p.hour * 60 + p.minute;
  return (m >= 9 * 60 + 15 && m <= 11 * 60 + 30) || (m >= 13 * 60 && m <= 15 * 60);
}

function msUntilNextSessionOpen(nowMs = Date.now()) {
  return nextSessionOpenDelay({ ...bjClockParts(), ms: nowMs % 1000 });
}

// ---------- 顶部指数条 ----------
function renderIndexMessage(message) {
  indexTicker.showMessage(message);
}

function renderIndices(snapshot) {
  indexTicker.render(snapshot);
}

function scheduleIndices(delay) {
  clearTimeout(state.indexTimer);
  state.indexTimer = null;
  if (document.hidden) return;
  state.indexTimer = setTimeout(() => {
    state.indexTimer = null;
    loadIndices();
  }, Math.max(50, delay));
}

/** 休市期间安排下一次指数刷新：取 A 股与海外市场（美 / 日 / 韩）最近的下一次开盘。 */
function scheduleIndicesWhenClosed() {
  const now = Date.now();
  if (isGlobalMarketOpen(now)) {
    scheduleIndices(INDEX_GLOBAL_REFRESH_MS);
    return;
  }
  const aDelay = msUntilNextSessionOpen(now);
  const gDelay = nextGlobalMarketOpenDelay(now);
  // 名义交易时段内但未开盘（如节假日休市）：60 秒后复查
  if (aDelay === 0 || gDelay === 0) {
    scheduleIndices(INDEX_CLOSED_RECHECK_MS);
    return;
  }
  const delay = Math.min(aDelay, gDelay);
  scheduleIndices(delay > 0 ? delay + 50 : INDEX_CLOSED_RECHECK_MS);
}

async function loadIndices() {
  if (document.hidden) return;
  const seq = ++state.indexSeq;
  try {
    const data = await apiGet('/api/indices');
    if (seq !== state.indexSeq) return;
    if (!data || !Array.isArray(data.items) || !data.items.length) throw new Error('empty');
    state.indices = data;
    renderIndices(data);
    if (data.trading) scheduleIndices(INDEX_REFRESH_MS);
    else scheduleIndicesWhenClosed();
  } catch {
    if (seq !== state.indexSeq) return;
    if (!state.indices) renderIndexMessage('指数行情暂不可用');
    if (isLiveClock()) scheduleIndices(INDEX_REFRESH_MS);
    else scheduleIndices(INDEX_ERROR_RETRY_MS);
  }
}

/** 页面重新可见时：休市且未到下次开盘则直接按边界定时，不额外请求；交易时段立即刷新。 */
function resumeIndices() {
  if (document.hidden) return;
  const now = Date.now();
  if (state.indices && !state.indices.trading && !isGlobalMarketOpen(now)) {
    const aDelay = msUntilNextSessionOpen(now);
    const gDelay = nextGlobalMarketOpenDelay(now);
    if (aDelay > 0 && gDelay > 0) {
      scheduleIndices(Math.min(aDelay, gDelay) + 50);
      return;
    }
  }
  loadIndices();
}

/** 缠论笔 / 线段连线数据（按 K 线序号对齐，connectNulls 连成折线）与笔端点。 */
function buildChanLineData(labels, strokes, segments, endIndex = Infinity) {
  const total = labels.length;
  const strokeLine = Array(total).fill(null);
  const segLine = Array(total).fill(null);
  const dotMap = new Map();
  for (const s of strokes || []) {
    if (s.startIdx == null || s.endIdx == null) continue;
    if (s.startIdx < 0 || s.endIdx >= total || s.startIdx > endIndex || s.endIdx > endIndex) continue;
    strokeLine[s.startIdx] = s.startPrice;
    strokeLine[s.endIdx] = s.endPrice;
    dotMap.set(s.startIdx, { value: [labels[s.startIdx], s.startPrice] });
    dotMap.set(s.endIdx, { value: [labels[s.endIdx], s.endPrice] });
  }
  for (const s of segments || []) {
    if (s.startIdx == null || s.endIdx == null) continue;
    if (s.startIdx < 0 || s.endIdx >= total || s.startIdx > endIndex || s.endIdx > endIndex) continue;
    segLine[s.startIdx] = s.startPrice;
    segLine[s.endIdx] = s.endPrice;
  }
  return { strokeLine, segLine, dots: [...dotMap.values()] };
}

/** 缠论中枢矩形（markArea 数据）。 */
function buildChanCenterAreas(labels, centers, endIndex, dec, fs, px, { centersOn = true, regimesOn = true } = {}) {
  const out = [];
  for (const c of centers || []) {
    if (!centersOn && !regimesOn) continue;
    if (c.startIdx == null || c.endIdx == null) continue;
    if (c.startIdx < 0 || c.endIdx >= labels.length || c.endIdx > endIndex) continue;
    const regimeLine = regimesOn && c.regimeLabel
      ? `${c.regimeLabel}${c.regimeCount > 1 ? ` ${c.regimeSeq}/${c.regimeCount}` : ''}`
      : '';
    const tone = c.regimeType === 'trend' ? c.regimeDirection : 'flat';
    const centerText = centersOn
      ? `中枢 ${formatPrice(c.zd, dec)}–${formatPrice(c.zg, dec)} · ${c.strokeCount}笔`
      : '';
    const lines = [];
    if (regimeLine) lines.push(`{${tone}|${regimeLine}}`);
    if (centerText) lines.push(`{center|${centerText}}`);
    if (!lines.length) continue;
    out.push([
      {
        xAxis: labels[c.startIdx],
        yAxis: c.zd,
        name: centerText || regimeLine,
        itemStyle: centersOn
          ? {
              color: 'rgba(245, 158, 11, 0.09)',
              borderColor: 'rgba(180, 83, 9, 0.78)',
              borderWidth: fs(1.5),
              borderType: 'dashed',
            }
          : { color: 'rgba(0, 0, 0, 0)', borderWidth: 0 },
        label: {
          show: true,
          position: 'insideTopLeft',
          formatter: lines.join('\n'),
          color: '#92400e',
          fontSize: fs(10),
          fontWeight: 600,
          fontFamily: ECHARTS_FONT,
          backgroundColor: 'rgba(255, 251, 235, 0.92)',
          borderColor: 'rgba(180, 83, 9, 0.35)',
          borderWidth: 1,
          borderRadius: px(4),
          padding: [px(1), px(5)],
          rich: {
            up: {
              color: '#b42318',
              fontSize: fs(10.5),
              fontWeight: 700,
              lineHeight: fs(15),
              fontFamily: ECHARTS_FONT,
            },
            down: {
              color: '#067647',
              fontSize: fs(10.5),
              fontWeight: 700,
              lineHeight: fs(15),
              fontFamily: ECHARTS_FONT,
            },
            flat: {
              color: '#92400e',
              fontSize: fs(10.5),
              fontWeight: 700,
              lineHeight: fs(15),
              fontFamily: ECHARTS_FONT,
            },
            center: {
              color: '#92400e',
              fontSize: fs(10),
              fontWeight: 600,
              lineHeight: fs(15),
              fontFamily: ECHARTS_FONT,
            },
          },
        },
      },
      { xAxis: labels[c.endIdx], yAxis: c.zg },
    ]);
  }
  return out;
}

function buildChanForecastData(forecast, startTime, endTime) {
  if (!forecast || startTime == null || endTime == null) return [];
  return [
    { value: [startTime, forecast.startPrice], symbol: 'none', forecastLabel: '', label: { show: false } },
    {
      value: [endTime, forecast.endPrice],
      forecastLabel: forecast.label,
    },
  ];
}

function chanCenterTooltip(c, dec) {
  const regimeTag = c.regimeLabel || '中枢';
  const regimeNote = c.regimeReason ? `${c.regimeReason} ` : '';
  return (
    `<div class="tip-chan"><div class="tip-chan-head"><span class="chan-tag center">${regimeTag}</span>` +
    `中枢 ${formatPrice(c.zd, dec)}–${formatPrice(c.zg, dec)} · ${c.strokeCount}笔</div>` +
    `<p class="tip-chan-reason">${regimeNote}连续 ${c.strokeCount} 笔价格重叠区间：下沿 ${formatPrice(c.zd, dec)} 为支撑、上沿 ${formatPrice(c.zg, dec)} 为压力；` +
    `向上突破上沿后回踩不破上沿为三买，向下跌破下沿后反抽不过下沿为三卖。</p></div>`
  );
}

function chanDivergenceTooltip(d, dec) {
  const cls = d.type === 'top' ? 'div-top' : 'div-bottom';
  return (
    `<div class="tip-chan tip-divergence"><div class="tip-chan-head"><span class="chan-tag ${cls}">${d.label}</span>` +
    `${d.direction} · ${formatPrice(d.price, dec)}</div>` +
    `<p class="tip-chan-reason">${d.reason}</p></div>`
  );
}

function showToast(message, { duration = 3200, tone = '' } = {}) {
  el.toast.textContent = message;
  el.toast.className = tone === 'alert' ? 'toast is-alert' : 'toast';
  el.toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, duration);
}

/** 图表随窗口放大时的字号/边距缩放系数（默认宽度下为 1，大屏/整屏最高 1.7）。 */
function chartScale() {
  return Math.max(1, Math.min(1.7, el.chartWrap.clientWidth / 1050));
}

function gridMargins() {
  const s = chartScale();
  return state.compact
    ? { left: Math.round(56 * s), right: Math.round(50 * s) }
    : { left: Math.round(64 * s), right: Math.round(62 * s) };
}

function fmtAxisPct(value) {
  return Math.abs(value) < 1e-9 ? '0.00%' : `${value > 0 ? '+' : '-'}${Math.abs(value).toFixed(2)}%`;
}

function tipRow(color, label, value, extra = '') {
  return (
    `<div class="tip-row"><i class="tip-key" style="border-color:${color}"></i>` +
    `<span class="tip-label">${label}</span><span class="tip-val">${value}</span>${extra}</div>`
  );
}

/**
 * 计算 B / S 标记的纵向像素偏移，避免重叠：
 * 优先放在锚点上方（S）/ 下方（B），若与已放置的同侧标记在 x、y 上同时过近，
 * 则沿优先方向逐级错开；越界时尝试反方向。返回 信号 -> 偏移像素。
 */
function computeSignalOffsets(signals, side, xOf, yOf, { base, step, gapX, gapY, minY, maxY, extraObstacles = [] }) {
  const dir = side === 'S' ? -1 : 1;
  const same = signals.filter((s) => s.side === side).sort((a, b) => a.index - b.index);
  const placed = extraObstacles.map((o) => ({ x: o.x, y: o.y }));
  const map = new Map();
  for (const s of same) {
    const x = xOf(s.index);
    const y = yOf(s);
    const candidates = [];
    for (let k = 0; k <= 6; k++) candidates.push(dir * (base + k * step));
    for (let k = 0; k <= 4; k++) candidates.push(-dir * (base + k * step));
    let chosen = null;
    for (const off of candidates) {
      const cy = y + off;
      if (cy < minY || cy > maxY) continue;
      if (placed.some((p) => Math.abs(p.x - x) < gapX && Math.abs(p.y - cy) < gapY)) continue;
      chosen = { x, y: cy, off };
      break;
    }
    if (!chosen) {
      const off = dir * base;
      chosen = { x, y: Math.max(minY, Math.min(maxY, y + off)), off };
    }
    placed.push(chosen);
    map.set(s, chosen.off);
  }
  return map;
}

function setOverlay({ show, loading = false, title = '', detail = '', retry = false }) {
  el.chartOverlay.hidden = !show;
  if (!show) return;
  el.overlaySpinner.hidden = !loading;
  el.overlayTitle.textContent = title;
  el.overlayDetail.textContent = detail;
  el.overlayDetail.hidden = !detail;
  el.retryBtn.hidden = !retry;
}

// ---------- 整屏模式 ----------
function isTauriRuntime() {
  return typeof globalThis.__TAURI__?.core?.invoke === 'function';
}

/** 桌面端把窗口切到系统全屏；浏览器端请求原生全屏；不可用时保留铺满窗口的整屏模式。 */
async function setNativeFullscreen(on) {
  if (isTauriRuntime()) {
    try {
      const win = globalThis.__TAURI__?.window?.getCurrentWindow?.();
      if (win && typeof win.setFullscreen === 'function') await win.setFullscreen(on);
    } catch {
      // 原生窗口全屏不可用时仅铺满窗口
    }
    return;
  }
  try {
    if (on) {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } else if (document.fullscreenElement && document.exitFullscreen) {
      await document.exitFullscreen();
    }
  } catch {
    // 浏览器不允许时退化为铺满视图的整屏模式
  }
}

function applyFullscreenUI() {
  const on = state.fullscreen;
  el.chartPanel.classList.toggle('is-fullscreen', on);
  document.body.classList.toggle('chart-fullscreen', on);
  const controlsInPanel = el.form.parentElement === el.chartPanel;
  if (on && !controlsInPanel) {
    el.chartPanel.prepend(el.form);
    el.chartPanel.prepend(el.recentBar);
  } else if (!on && controlsInPanel) {
    controlsAnchor.after(el.form);
    recentAnchor.after(el.recentBar);
  }
  el.fullscreenBtn.setAttribute('aria-pressed', String(on));
  el.fullscreenIconUse.setAttribute('href', on ? '#i-collapse' : '#i-expand');
  setButtonLabel(el.fullscreenBtn, on ? '退出整屏' : '整屏查看', on ? '退出整屏（Esc）' : '整屏查看（Esc 退出）');
}

function afterFullscreenLayout() {
  cancelAnimationFrame(state.fullscreenRaf || 0);
  state.fullscreenRaf = requestAnimationFrame(() => {
    state.fullscreenRaf = 0;
    chart.resize();
  });
}

function enterChartFullscreen() {
  if (state.fullscreen) return;
  state.fullscreen = true;
  applyFullscreenUI();
  afterFullscreenLayout();
  setNativeFullscreen(true);
}

function exitChartFullscreen(skipNative = false) {
  if (!state.fullscreen) return;
  state.fullscreen = false;
  applyFullscreenUI();
  afterFullscreenLayout();
  if (!skipNative) setNativeFullscreen(false);
}

// ---------- 分时数据模型 ----------
function buildIntradayModel(payload, range) {
  const dec = payload.decimal;
  const days = payload.days || [];
  const isSingle = range === '1d' || range === 'date';

  if (isSingle) {
    const day = days[0];
    const grain = day?.grain === '5m' ? '5m' : '1m';
    const info = SLOT_INFO[grain];
    const n = info.template.length;
    if (!day || !day.points?.length) {
      return {
        payload,
        isSingle: true,
        grain,
        empty: true,
        decimal: dec,
        refClose: payload.refClose || payload.preClose || 0,
        preClose: payload.preClose || 0,
        limits: payload.limits || null,
        entries: Array(n).fill(null),
        labels: info.template.slice(),
        prices: Array(n).fill(null),
        avgs: Array(n).fill(null),
        vols: Array(n).fill(null),
        volColors: Array(n).fill(VOL_FLAT),
        segments: [],
        firstValid: -1,
        lastValid: -1,
        latestStats: null,
        date: day?.date || '',
        dayCount: 0,
      };
    }
    const preClose = day.preClose > 0 ? day.preClose : payload.refClose || 0;
    const entries = Array(n).fill(null);
    const prices = Array(n).fill(null);
    const avgs = Array(n).fill(null);
    const vols = Array(n).fill(null);
    for (const [time, price, avg, vol, amt] of day.points) {
      const idx = info.index.get(time);
      if (idx === undefined) continue;
      entries[idx] = { date: day.date, time, price, avg, vol, amt };
      prices[idx] = price;
      avgs[idx] = avg;
      vols[idx] = vol;
    }
    let firstValid = -1;
    let lastValid = -1;
    const volColors = Array(n).fill(VOL_FLAT);
    let prev = preClose > 0 ? preClose : entries.find(Boolean)?.price ?? 0;
    for (let i = 0; i < n; i++) {
      const e = entries[i];
      if (!e) continue;
      if (firstValid < 0) firstValid = i;
      lastValid = i;
      volColors[i] = e.price > prev ? VOL_UP : e.price < prev ? VOL_DOWN : VOL_FLAT;
      prev = e.price;
    }
    return {
      payload,
      isSingle: true,
      grain,
      empty: false,
      decimal: dec,
      refClose: preClose,
      preClose,
      limits: payload.limits || null,
      entries,
      labels: info.template.slice(),
      prices,
      avgs,
      vols,
      volColors,
      segments: [{ date: day.date, start: 0, end: n - 1, preClose }],
      firstValid,
      lastValid,
      latestStats: null,
      date: day.date,
      dayCount: 1,
    };
  }

  const labels = [];
  const entries = [];
  const prices = [];
  const avgs = [];
  const vols = [];
  const volColors = [];
  const segments = [];
  for (const day of days) {
    if (!day.points?.length) continue;
    const start = entries.length;
    let prev = day.preClose > 0 ? day.preClose : day.points[0][1];
    for (const [time, price, avg, vol, amt] of day.points) {
      entries.push({ date: day.date, time, price, avg, vol, amt });
      prices.push(price);
      avgs.push(avg);
      vols.push(vol);
      labels.push(`${day.date} ${time}`);
      volColors.push(price > prev ? VOL_UP : price < prev ? VOL_DOWN : VOL_FLAT);
      prev = price;
    }
    if (entries.length > start) segments.push({ date: day.date, start, end: entries.length - 1, preClose: day.preClose });
  }
  const lastSeg = segments[segments.length - 1];
  const latestStats = lastSeg ? computeStats(entries, lastSeg.end, lastSeg.start) : null;
  return {
    payload,
    isSingle: false,
    grain: days[days.length - 1]?.grain === '5m' ? '5m' : '1m',
    empty: entries.length === 0,
    decimal: dec,
    refClose: payload.refClose > 0 ? payload.refClose : entries[0]?.price || 0,
    preClose: payload.preClose || lastSeg?.preClose || 0,
    limits: null,
    entries,
    labels,
    prices,
    avgs,
    vols,
    volColors,
    segments,
    firstValid: entries.length ? 0 : -1,
    lastValid: entries.length - 1,
    latestStats,
    date: lastSeg?.date || '',
    dayCount: segments.length,
  };
}

function computeStats(entries, endIndex, startIndex = 0) {
  let open = null;
  let high = null;
  let low = null;
  let last = null;
  let lastAvg = null;
  let volume = 0;
  let amount = 0;
  const hi = Math.min(endIndex, entries.length - 1);
  for (let i = startIndex; i <= hi; i++) {
    const e = entries[i];
    if (!e) continue;
    if (open == null) open = e.price;
    if (high == null || e.price > high) high = e.price;
    if (low == null || e.price < low) low = e.price;
    last = e.price;
    if (e.avg > 0) lastAvg = e.avg;
    volume += e.vol || 0;
    amount += e.amt || 0;
  }
  return { open, high, low, last, lastAvg, volume, amount };
}

function statsFromRawPoints(points, start = 0, end = points.length - 1) {
  let open = null;
  let high = null;
  let low = null;
  let last = null;
  let lastAvg = null;
  let volume = 0;
  let amount = 0;
  for (let i = start; i <= end && i < points.length; i++) {
    const [, price, avg, vol, amt] = points[i];
    if (!(price > 0)) continue;
    if (open == null) open = price;
    if (high == null || price > high) high = price;
    if (low == null || price < low) low = price;
    last = price;
    if (avg > 0) lastAvg = avg;
    volume += vol || 0;
    amount += amt || 0;
  }
  return { open, high, low, last, lastAvg, volume, amount };
}

function effectiveIntradayEnd() {
  const m = state.intra;
  if (!m || m.empty) return -1;
  if (m.isSingle && state.sim.active) return Math.min(state.sim.index, m.lastValid);
  return m.lastValid;
}

/** 用分时逐分钟价格构造近似 1 分钟 K 线（开=上一分钟价，高/低取两者极值），再运行缠论分析。 */
function buildIntradayChan(m) {
  const empty = { points: [], strokes: [], segments: [], centers: [], divergences: [] };
  if (!m || m.empty) return empty;
  const points = [];
  const strokes = [];
  const segments = [];
  const centers = [];
  const divergences = [];
  const runSeg = (start, end) => {
    const bars = [];
    const idxMap = [];
    let prev = null;
    for (let i = start; i <= end; i++) {
      const e = m.entries[i];
      if (!e || !(e.price > 0)) continue;
      const open = prev ?? e.price;
      const close = e.price;
      bars.push([m.labels[i], open, Math.max(open, close), Math.min(open, close), close, e.vol || 0, e.amt || 0]);
      idxMap.push(i);
      prev = close;
    }
    const res = analyzeChan(bars, { decimals: m.decimal ?? 2 });
    const mapIdx = (idx) => idxMap[idx] ?? idx;
    for (const p of res.points) {
      const gi = idxMap[p.index];
      if (gi != null) points.push({ ...p, index: gi });
    }
    for (const d of res.divergences || []) {
      const gi = idxMap[d.index];
      if (gi != null) divergences.push({ ...d, index: gi, prevIndex: idxMap[d.prevIndex] ?? d.prevIndex });
    }
    for (const s of res.strokes) {
      strokes.push({ ...s, startIdx: mapIdx(s.startIdx), endIdx: mapIdx(s.endIdx) });
    }
    for (const s of res.segments) {
      segments.push({ ...s, startIdx: mapIdx(s.startIdx), endIdx: mapIdx(s.endIdx) });
    }
    for (const c of res.centers) {
      centers.push({ ...c, startIdx: mapIdx(c.startIdx), endIdx: mapIdx(c.endIdx) });
    }
  };
  if (m.isSingle) runSeg(0, m.entries.length - 1);
  else for (const seg of m.segments) runSeg(seg.start, seg.end);
  const byStart = (a, b) => a.startIdx - b.startIdx;
  return {
    points: points.sort((a, b) => a.index - b.index),
    strokes: strokes.sort(byStart),
    segments: segments.sort(byStart),
    centers: centers.sort(byStart),
    divergences: divergences.sort((a, b) => a.index - b.index),
  };
}

function attachIntradayChan(m) {
  const res = buildIntradayChan(m);
  m.chan = res.points;
  m.chanStrokes = res.strokes;
  m.chanSegments = res.segments;
  m.chanCenters = res.centers;
  m.chanDivergences = res.divergences;
  return m;
}

function buildIntradaySignals(m, threshold, endIndex, thresholdSeries = null) {
  if (!m || m.empty || endIndex < 0) return [];
  const out = [];
  const collect = (start, values) => {
    const pointThreshold = thresholdSeries ? (v, i) => thresholdSeries[start + i] : threshold;
    for (const s of biasSignals(values, pointThreshold)) {
      const idx = start + s.index;
      const e = m.entries[idx];
      if (!e) continue;
      out.push({ ...s, index: idx, date: e.date, time: e.time, baseLabel: '均价' });
    }
  };
  if (m.isSingle) {
    const values = [];
    for (let i = 0; i <= endIndex; i++) {
      const e = m.entries[i];
      values.push(e ? { price: e.price, base: e.avg } : null);
    }
    collect(0, values);
  } else {
    for (const seg of m.segments) {
      if (seg.start > endIndex) break;
      const hi = Math.min(seg.end, endIndex);
      const values = [];
      for (let i = seg.start; i <= hi; i++) {
        const e = m.entries[i];
        values.push(e ? { price: e.price, base: e.avg } : null);
      }
      collect(seg.start, values);
    }
  }
  // 同向信号冷却：同一交易日内相隔 < COOLDOWN.intraday 分钟时忽略后者
  return filterNearSignals(out, COOLDOWN.intraday, (s) => ({ group: s.date, pos: sessionMinutes(s.time) }));
}

/** 按已揭示区间 [0, end] 计算分时 MACD，输出与横轴等长的数组（未揭示位置为 null）。 */
function computeIntradayMacd(m, end) {
  const n = m.labels.length;
  const dif = Array(n).fill(null);
  const dea = Array(n).fill(null);
  const hist = Array(n).fill(null);
  const vals = [];
  for (let i = 0; i <= end; i++) vals.push(m.prices[i]);
  const res = macd(vals);
  for (let i = 0; i < vals.length; i++) {
    dif[i] = res.dif[i];
    dea[i] = res.dea[i];
    hist[i] = res.hist[i];
  }
  return { dif, dea, hist };
}

function isMinuteKView(view = state.view) {
  return MINUTE_K.has(view);
}

function isIntradayTView(view = state.view) {
  return view === 'intraday' || isMinuteKView(view);
}

function currentSecurityMeta() {
  const payload = state.view === 'intraday' ? state.intra?.payload : state.kline?.payload;
  return {
    code: payload?.code || state.quote?.code || state.code,
    name: payload?.name || state.quote?.name || '',
  };
}

function currentIsEtf() {
  const { code, name } = currentSecurityMeta();
  return isEtfSecurity(code, name);
}

function currentKlineMa() {
  const closes = state.kline?.closes || [];
  if (klineMaCache.closes !== closes || klineMaCache.period !== state.maPeriod) {
    klineMaCache.closes = closes;
    klineMaCache.period = state.maPeriod;
    klineMaCache.values = closes.length ? movingAverage(closes, state.maPeriod) : [];
  }
  return klineMaCache.values;
}

function cooldownText(view) {
  switch (view) {
    case 'intraday':
    case '1m':
      return '同向 S/S 或 B/B 间隔 <10 分钟忽略后者';
    case '5m':
      return '同向 S/S 或 B/B 间隔 <15 分钟忽略后者';
    case '30m':
      return '同向 S/S 或 B/B 间隔 <60 分钟忽略后者';
    case 'd':
      return '同向 S/S 或 B/B 间隔 <3 个交易日忽略后者';
    case 'w':
      return '同向 S/S 或 B/B 间隔 <2 周忽略后者';
    default:
      return '';
  }
}

// ---------- 参数持久化 ----------
function loadSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return raw;
  } catch {
    return {};
  }
}

function saveSettings() {
  try {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        intraBias: state.intraBias,
        klineBias: state.klineBias,
        maPeriod: state.maPeriod,
        basePosition: state.basePosition,
        perTrade: state.perTrade,
        simSpeed: state.sim.speed,
        showTradeMarks: state.showTradeMarks,
        showZones: state.showZones,
        ...Object.fromEntries(CHAN_TOGGLE_FIELDS.map(([key]) => [key, state[key]])),
        alertSound: state.alertSound,
        alertCollapsed: state.alertCollapsed,
      }),
    );
  } catch {
    // 隐私模式或存储不可用时忽略
  }
}

// ---------- 最近查看 ----------
function loadRecent() {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((x) => x && typeof x.symbol === 'string' && typeof x.code === 'string').slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

function saveRecent() {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(state.recent));
  } catch {
    // 隐私模式或存储不可用时忽略
  }
}

function rememberStock(payload, rawCode) {
  const entry = {
    symbol: payload.symbol,
    code: payload.code,
    name: payload.name,
    raw: String(rawCode || payload.symbol).trim(),
  };
  state.recent = [entry, ...state.recent.filter((x) => x.symbol !== entry.symbol)].slice(0, RECENT_MAX);
  saveRecent();
  renderRecent();
}

function removeRecent(symbol) {
  const next = state.recent.filter((x) => x.symbol !== symbol);
  if (next.length === state.recent.length) return;
  state.recent = next;
  saveRecent();
  renderRecent();
}

function renderRecent() {
  el.recentList.replaceChildren();
  el.recentBar.hidden = state.recent.length === 0;
  const canStep = state.recent.length > 1;
  el.prevStock.disabled = !canStep;
  el.nextStock.disabled = !canStep;
  for (const item of state.recent) {
    const armedAlerts = countPriceAlerts(getPriceAlertEntry(state.alerts, item.symbol)).armed;
    const chip = document.createElement('span');
    chip.className = `recent-chip${item.symbol === state.symbol ? ' active' : ''}${armedAlerts > 0 ? ' has-alert' : ''}`;
    chip.dataset.symbol = item.symbol;
    chip.dataset.raw = item.raw || item.symbol;
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'recent-open';
    open.title = `查看 ${item.name} ${item.code}${armedAlerts > 0 ? ` · ${armedAlerts} 项到价提醒监控中` : ''}`;
    const name = document.createElement('b');
    name.textContent = item.name;
    const code = document.createElement('span');
    code.textContent = item.code;
    open.append(name, code);
    if (armedAlerts > 0) {
      const dot = document.createElement('span');
      dot.className = 'recent-alert-dot';
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', `${armedAlerts} 项到价提醒监控中`);
      dot.title = `${armedAlerts} 项到价提醒监控中`;
      open.append(dot);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'recent-del';
    setButtonLabel(del, `删除 ${item.name} ${item.code}`);
    del.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-x"></use></svg>';
    chip.append(open, del);
    el.recentList.append(chip);
  }
}

function switchRecentStock(delta) {
  const list = state.recent;
  if (list.length < 2) return;
  const current = list.findIndex((item) => item.symbol === state.symbol);
  const index = current < 0 ? (delta > 0 ? 0 : list.length - 1) : (current + delta + list.length) % list.length;
  const next = list[index];
  if (!next) return;
  const raw = next.raw || next.symbol;
  el.codeInput.value = raw;
  loadStock(raw);
}

// ---------- 到价提醒 ----------
const alertDirectionNodes = {
  upper: { input: el.alertUpperInput, badge: el.alertUpperBadge },
  lower: { input: el.alertLowerInput, badge: el.alertLowerBadge },
};
let alertAudioCtx = null;

function alertDecimals(value) {
  const decimals = Number(value);
  return Number.isInteger(decimals) && decimals >= 0 && decimals <= 4 ? decimals : 2;
}

function alertPriceText(price, decimals = 2) {
  return Number.isFinite(price) && price > 0 ? formatPrice(price, alertDecimals(decimals)) : '--';
}

function formatAlertTime(ts) {
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return '--';
  const parts = Object.fromEntries(ALERT_TIME_FMT.formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/** 从分时接口载荷取最新成交价；无有效价返回 null。 */
function liveQuoteFromPayload(payload) {
  const points = payload?.days?.[0]?.points;
  if (!Array.isArray(points) || !points.length) return null;
  const stats = statsFromRawPoints(points);
  if (!(stats.last > 0)) return null;
  return { price: stats.last, decimals: alertDecimals(payload.decimal) };
}

function currentAlertQuote() {
  if (state.alertQuote?.symbol === state.symbol) {
    const { price, decimals } = state.alertQuote;
    if (state.symbol && Number.isFinite(price) && price > 0) return { price, decimals };
  }
  if (!state.symbol || state.quote?.symbol !== state.symbol) return null;
  return liveQuoteFromPayload(state.quote);
}

function alertErrorMessage(code, quote) {
  switch (code) {
    case 'invalid_price':
      return '提醒价输入无效，请输入大于 0 的数字';
    case 'upper_not_above':
      return `上破价需高于现价 ${formatPrice(quote.price, quote.decimals)}`;
    case 'lower_not_below':
      return `下破价需低于现价 ${formatPrice(quote.price, quote.decimals)}`;
    case 'no_market_price':
      return '暂无实时行情，无法设置到价提醒';
    default:
      return '提醒价设置无效';
  }
}

function persistAlerts() {
  return savePriceAlerts(state.alerts);
}

function primeAlertAudio() {
  try {
    const AudioCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtor) return null;
    if (!alertAudioCtx || alertAudioCtx.state === 'closed') alertAudioCtx = new AudioCtor();
    if (alertAudioCtx.state === 'suspended') alertAudioCtx.resume().catch(() => {});
    return alertAudioCtx;
  } catch {
    return null;
  }
}

/** 用 Web Audio 合成短促提示音，不引入音频资源，也不受媒体自动播放策略影响。 */
function playAlertSound(kind = 'both') {
  if (!state.alertSound) return;
  const ctx = primeAlertAudio();
  if (!ctx) return;
  const tones = kind === 'upper'
    ? [[880, 0, 0.16, 0.14], [1174.66, 0.2, 0.22, 0.14]]
    : kind === 'lower'
      ? [[740, 0, 0.16, 0.14], [587.33, 0.2, 0.22, 0.14]]
      : [[880, 0, 0.14, 0.13], [1174.66, 0.17, 0.14, 0.13], [783.99, 0.34, 0.22, 0.14]];
  const emit = () => {
    if (!alertAudioCtx || alertAudioCtx.state === 'closed') return;
    const startAt = alertAudioCtx.currentTime + 0.02;
    for (const [frequency, offset, duration, volume] of tones) {
      const oscillator = alertAudioCtx.createOscillator();
      const gain = alertAudioCtx.createGain();
      const from = startAt + offset;
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(frequency, from);
      gain.gain.setValueAtTime(0.0001, from);
      gain.gain.exponentialRampToValueAtTime(volume, from + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, from + duration);
      oscillator.connect(gain);
      gain.connect(alertAudioCtx.destination);
      oscillator.start(from);
      oscillator.stop(from + duration + 0.03);
    }
  };
  try {
    if (ctx.state === 'suspended') {
      const resumed = ctx.resume();
      if (resumed && typeof resumed.then === 'function') resumed.then(emit).catch(() => {});
      else emit();
    } else {
      emit();
    }
  } catch {
    // 提示音失败不影响提醒展示
  }
}

function renderAlertSoundUI() {
  const label = state.alertSound ? '到价提醒声音：开' : '到价提醒声音：关';
  el.alertSoundBtn.setAttribute('aria-pressed', String(state.alertSound));
  el.alertSoundBtn.setAttribute('aria-label', `${label}，点击${state.alertSound ? '静音' : '开启'}`);
  el.alertSoundBtn.title = `${label}，点击${state.alertSound ? '静音' : '开启'}`;
  el.alertSoundIcon.setAttribute('href', state.alertSound ? '#i-volume' : '#i-mute');
}

function renderAlertFoldUI() {
  el.alertBody.hidden = state.alertCollapsed;
  el.alertFoldBtn.setAttribute('aria-expanded', String(!state.alertCollapsed));
  el.alertFoldBtn.title = state.alertCollapsed ? '展开到价提醒' : '收起到价提醒';
}

function renderAlerts({ refreshRecent = false, preserveFocusedInput = false, invalidDirection = null } = {}) {
  const quote = currentAlertQuote();
  const ready = Boolean(quote) && !state.switching && Boolean(state.symbol);
  const entry = getPriceAlertEntry(state.alerts, state.symbol);
  const counts = countPriceAlerts(entry);

  let statusText = '未设置';
  if (!state.symbol) statusText = '等待行情';
  else if (state.switching) statusText = '切换中';
  else if (!quote) statusText = '等待行情';
  else if (counts.triggered > 0) {
    statusText = counts.armed > 0
      ? `已触发 ${counts.triggered} · 监控 ${counts.armed}`
      : `已触发 ${counts.triggered}`;
  } else if (counts.armed > 0) statusText = `监控中 ${counts.armed}`;
  el.alertState.textContent = statusText;
  el.alertState.className = `alert-state${quote && !state.switching && counts.triggered > 0 ? ' is-hit' : quote && !state.switching && counts.armed > 0 ? ' is-armed' : ''}`;
  renderAlertFoldUI();
  renderAlertSoundUI();

  for (const direction of ALERT_DIRECTIONS) {
    const node = alertDirectionNodes[direction];
    const input = node.input;
    const badge = node.badge;
    const label = ALERT_LABEL[direction];
    const alert = entry?.[direction] || null;
    input.disabled = !ready;
    input.placeholder = direction === 'upper' ? '高于现价' : '低于现价';
    if (!(preserveFocusedInput && document.activeElement === input)) {
      input.value = alert ? alertPriceText(alert.price, alert.decimals) : '';
      input.classList.remove('invalid');
      input.removeAttribute('aria-invalid');
    }
    if (invalidDirection === direction) {
      input.classList.add('invalid');
      input.setAttribute('aria-invalid', 'true');
    }

    badge.disabled = true;
    badge.className = 'alert-badge';
    badge.removeAttribute('title');
    if (!alert) {
      badge.textContent = '未设置';
      badge.classList.add('is-empty');
      badge.setAttribute('aria-label', `${label}提醒未设置`);
      continue;
    }
    const targetText = alertPriceText(alert.price, alert.decimals);
    if (alert.triggeredAt != null) {
      const firedText = alertPriceText(alert.triggeredPrice, alert.decimals);
      const timeText = formatAlertTime(alert.triggeredAt);
      badge.textContent = '已触发 ↻';
      badge.classList.add('is-hit');
      badge.disabled = !ready;
      badge.title = `${label} ${targetText} 于 ${timeText} 触发，触发时价格 ${firedText}${ready ? '；点击重新启用' : ''}`;
      badge.setAttribute('aria-label', `${label}提醒已触发，${ready ? '点击重新启用' : '等待行情恢复后可重新启用'}`);
    } else {
      badge.textContent = '监控中';
      badge.classList.add('is-armed');
      badge.title = `${label} ${targetText} 已设置，价格${direction === 'upper' ? '达到或高于' : '达到或低于'}该价时提醒`;
      badge.setAttribute('aria-label', `${label}提醒监控中`);
    }
  }

  const firedDirections = ALERT_DIRECTIONS.filter((direction) => entry?.[direction]?.triggeredAt != null);
  if (firedDirections.length > 0) {
    el.alertHint.className = 'alert-hint is-hit';
    const details = firedDirections.map((direction) => {
      const alert = entry[direction];
      return `${ALERT_LABEL[direction]} ${alertPriceText(alert.price, alert.decimals)} 于 ${formatAlertTime(alert.triggeredAt)} 触发，价格 ${alertPriceText(alert.triggeredPrice, alert.decimals)}`;
    }).join('；');
    el.alertHint.textContent = `${details}${ready ? '（点“已触发 ↻”可重新启用）' : ''}`;
  } else {
    el.alertHint.className = 'alert-hint';
    if (!state.symbol) el.alertHint.textContent = '加载行情后可设置到价提醒。';
    else if (state.switching) el.alertHint.textContent = '正在切换标的，到价提醒暂缓。';
    else if (!quote) el.alertHint.textContent = '等待实时行情，恢复后继续监控。';
    else {
      const currentText = formatPrice(quote.price, quote.decimals);
      el.alertHint.textContent = counts.armed > 0
        ? `现价 ${currentText} · 仅监控当前标的；触发后${state.alertSound ? '响铃并' : ''}提示，需重新启用`
        : `现价 ${currentText} · 仅监控当前标的；触发后${state.alertSound ? '响铃并' : ''}提示`;
    }
  }
  if (refreshRecent) renderRecent();
}

/**
 * 提醒由普通行情轮询直接带动时不另开请求；仅 K 线、历史分时、模拟回放、
 * 后台标签页等普通轮询不提供最新价的场景，启动独立的轻量分时轮询。
 */
function regularPollSuppliesLiveQuote() {
  return !document.hidden
    && Boolean(state.symbol)
    && state.view === 'intraday'
    && state.range === '1d'
    && !state.sim.active;
}

function alertWatcherNeeded() {
  if (!state.symbol || state.switching || regularPollSuppliesLiveQuote()) return false;
  const entry = getPriceAlertEntry(state.alerts, state.symbol);
  return countPriceAlerts(entry).armed > 0;
}

function clearAlertPoll() {
  clearTimeout(state.alertTimer);
  state.alertTimer = null;
  const abort = state.alertAbort;
  state.alertAbort = null;
  abort?.abort();
}

function alertPollDelay() {
  if (isLiveClock()) return ALERT_POLL_LIVE_MS;
  // 非交易时段不必空转；到下一次开盘再检查，避免页面在后台持续请求。
  return Math.max(1000, msUntilNextSessionOpen() + 250);
}

function scheduleAlertPoll(delay = alertPollDelay()) {
  clearTimeout(state.alertTimer);
  state.alertTimer = null;
  if (!alertWatcherNeeded()) return;
  state.alertTimer = setTimeout(pollAlertQuote, Math.max(1000, delay));
}

function syncAlertPoll() {
  clearAlertPoll();
  scheduleAlertPoll();
}

async function pollAlertQuote() {
  state.alertTimer = null;
  if (!alertWatcherNeeded()) return;
  const symbol = state.symbol;
  const abort = new AbortController();
  state.alertAbort = abort;
  let payload;
  try {
    payload = await apiGet(`/api/intraday?code=${encodeURIComponent(symbol)}`, { signal: abort.signal });
  } catch {
    if (abort.signal.aborted || state.alertAbort !== abort) return;
    state.alertAbort = null;
    if (alertWatcherNeeded()) scheduleAlertPoll(ALERT_POLL_RETRY_MS);
    return;
  }
  if (abort.signal.aborted || state.alertAbort !== abort) return;
  state.alertAbort = null;
  if (!alertWatcherNeeded() || state.symbol !== symbol) return;
  if (payload?.symbol === symbol) {
    const live = liveQuoteFromPayload(payload);
    if (live) {
      // K 线、历史分时、模拟回放不更新 state.quote，单独缓存最新价供提醒输入与重新启用校验使用。
      state.alertQuote = { symbol, price: live.price, decimals: live.decimals };
      applyLivePriceToAlerts(symbol, live.price, live.decimals, Date.now());
      renderAlerts({ preserveFocusedInput: true });
    }
  }
  if (alertWatcherNeeded()) scheduleAlertPoll();
}

function applyLivePriceToAlerts(symbol, price, decimals, now = Date.now()) {
  const entry = getPriceAlertEntry(state.alerts, symbol);
  if (!entry) return;
  const result = evaluatePriceAlerts(entry, price, now);
  if (result.hits.length === 0) return;
  state.alerts = { ...state.alerts, [symbol]: result.entry };
  persistAlerts();
  const firedText = result.hits.map((hit) => (
    `${ALERT_LABEL[hit.direction]} ${alertPriceText(hit.target, hit.decimals)} 已触发 · 成交价 ${alertPriceText(hit.price, hit.decimals)}`
  )).join('；');
  const name = state.quote?.symbol === symbol ? String(state.quote.name || '').trim() : '';
  showToast(`${name ? `${name} ` : ''}${firedText}`, {
    duration: result.hits.length > 1 ? 12000 : 9000,
    tone: 'alert',
  });
  playAlertSound(result.hits.length > 1 ? 'both' : result.hits[0].direction);
  renderAlerts({ refreshRecent: true, preserveFocusedInput: true });
}

function applyLivePriceFromPayload(payload, now = Date.now()) {
  if (!state.symbol || payload?.symbol !== state.symbol) return;
  const live = liveQuoteFromPayload(payload);
  if (!live) return;
  applyLivePriceToAlerts(state.symbol, live.price, live.decimals, now);
}

function handleAlertCommit(direction) {
  const input = alertDirectionNodes[direction].input;
  const label = ALERT_LABEL[direction];
  const quote = currentAlertQuote();
  if (!quote || state.switching || !state.symbol) {
    renderAlerts();
    return;
  }
  const existingEntry = getPriceAlertEntry(state.alerts, state.symbol);
  const existing = existingEntry?.[direction] || null;
  const raw = input.value.trim();
  if (raw === '') {
    if (existing) {
      state.alerts = removePriceAlert(state.alerts, state.symbol, direction);
      persistAlerts();
      showToast(`${label}提醒已清除`);
      renderAlerts({ refreshRecent: true });
      syncAlertPoll();
    } else {
      renderAlerts();
    }
    return;
  }
  const parsed = parseAlertPrice(raw, quote.decimals);
  if (parsed == null) {
    showToast('提醒价输入无效，请输入大于 0 的数字');
    renderAlerts({ invalidDirection: direction });
    return;
  }
  if (existing && existing.price === parsed && existing.decimals === quote.decimals) {
    renderAlerts();
    return;
  }
  const code = validateAlertTarget(direction, parsed, quote.price);
  if (code) {
    showToast(alertErrorMessage(code, quote));
    renderAlerts({ invalidDirection: direction });
    return;
  }
  state.alerts = setPriceAlert(state.alerts, state.symbol, direction, parsed, quote.decimals);
  persistAlerts();
  if (state.alertSound) primeAlertAudio();
  showToast(`${label} ${alertPriceText(parsed, quote.decimals)} 已开启 · 现价 ${formatPrice(quote.price, quote.decimals)}`);
  renderAlerts({ refreshRecent: true });
  syncAlertPoll();
}

function tryRearmAlert(direction) {
  const quote = currentAlertQuote();
  if (!quote || state.switching || !state.symbol) return;
  const existing = getPriceAlertEntry(state.alerts, state.symbol);
  const alert = existing?.[direction];
  if (!alert || alert.triggeredAt == null) return;
  const label = ALERT_LABEL[direction];
  const targetText = alertPriceText(alert.price, alert.decimals);
  const currentText = formatPrice(quote.price, quote.decimals);
  const code = validateAlertTarget(direction, alert.price, quote.price);
  if (code) {
    if (code === 'upper_not_above') {
      showToast(`现价 ${currentText} 仍不低于上破价 ${targetText}，等价格回落后再重新启用`);
    } else if (code === 'lower_not_below') {
      showToast(`现价 ${currentText} 仍不高于下破价 ${targetText}，等价格回升后再重新启用`);
    } else {
      showToast(alertErrorMessage(code, quote));
    }
    return;
  }
  const next = rearmPriceAlert(state.alerts, state.symbol, direction, quote.price);
  if (next === state.alerts) return;
  state.alerts = next;
  persistAlerts();
  if (state.alertSound) primeAlertAudio();
  showToast(`${label} ${targetText} 已重新启用 · 现价 ${currentText}`);
  renderAlerts({ refreshRecent: true });
  syncAlertPoll();
}

function toggleAlertSound() {
  state.alertSound = !state.alertSound;
  saveSettings();
  if (state.alertSound) {
    primeAlertAudio();
    playAlertSound('both');
    showToast('到价提醒声音已开启');
  } else {
    showToast('到价提醒已静音，触发时仍会弹提示');
  }
  renderAlerts();
}

function toggleAlertFold() {
  state.alertCollapsed = !state.alertCollapsed;
  saveSettings();
  renderAlertFoldUI();
}

// ---------- 头部行情 ----------
function getHeaderModel() {
  if (state.view === 'intraday' && state.intra && !state.intra.empty) {
    const m = state.intra;
    const p = m.payload;
    if (m.isSingle) {
      const stats = computeStats(m.entries, effectiveIntradayEnd(), 0);
      let statusText;
      let statusClass = '';
      if (state.sim.active) {
        const t = m.entries[Math.min(state.sim.index, m.lastValid)]?.time || '';
        statusText = state.sim.finished ? '模拟完成' : state.sim.playing ? `模拟中 ${t}` : `已暂停 ${t}`;
        statusClass = 'is-sim';
      } else if (state.range === 'date') {
        statusText = '历史分时';
        statusClass = 'is-hist';
      } else {
        statusText = p.phaseLabel;
        statusClass = p.phase === 'trading' || p.phase === 'auction' ? 'is-live' : '';
      }
      return {
        name: p.name,
        code: p.code,
        market: p.market,
        decimal: m.decimal,
        preClose: m.preClose,
        stats,
        dateText: `数据日期 ${m.date}${m.grain === '5m' ? ' · 5分钟粒度' : ''}`,
        statusText,
        statusClass,
      };
    }
    const first = m.segments[0]?.date || '';
    const last = m.segments[m.segments.length - 1]?.date || '';
    const live = p.phase === 'trading' || p.phase === 'auction';
    // 多日视图的头部优先用当日 1 分钟行情的精确统计（10日为 5 分钟还原，开高低略有偏差）
    let preClose = p.preClose || m.preClose;
    let stats = m.latestStats;
    const q = state.quote && state.quote.symbol === p.symbol ? state.quote : null;
    const qp = q?.days?.[0]?.points;
    if (qp?.length) {
      stats = statsFromRawPoints(qp);
      preClose = q.preClose || preClose;
    }
    return {
      name: p.name,
      code: p.code,
      market: p.market,
      decimal: m.decimal,
      preClose,
      stats,
      dateText: first && last ? `${first} 至 ${last}` : '',
      statusText: p.phaseLabel,
      statusClass: live ? 'is-live' : '',
    };
  }
  const q = state.quote;
  if (!q) return null;
  const day = q.days?.[0];
  const stats = day?.points?.length ? statsFromRawPoints(day.points) : null;
  const live = q.phase === 'trading' || q.phase === 'auction';
  return {
    name: q.name,
    code: q.code,
    market: q.market,
    decimal: q.decimal,
    preClose: q.preClose,
    stats,
    dateText: q.date ? `数据日期 ${q.date}` : '',
    statusText: q.phaseLabel,
    statusClass: live ? 'is-live' : '',
  };
}

function renderHeader() {
  const h = getHeaderModel();
  if (!h) return;
  const st = h.stats || {};
  const has = st.last != null;
  const pct = has ? changePct(st.last, h.preClose) : NaN;
  const dir = !has ? 'flat' : st.last > h.preClose ? 'up' : st.last < h.preClose ? 'down' : 'flat';
  el.stockName.textContent = h.name;
  el.stockCode.textContent = h.code;
  el.marketTag.textContent = (h.market || '').toUpperCase();
  el.quotePrice.className = `quote-price ${dir}`;
  el.lastPrice.textContent = has ? formatPrice(st.last, h.decimal) : '--';
  el.deltaAbs.textContent = has ? formatSigned(st.last - h.preClose, h.decimal) : '--';
  el.deltaPct.textContent = has ? formatSigned(pct, 2, '%') : '--';
  el.preCloseText.textContent = h.preClose > 0 ? formatPrice(h.preClose, h.decimal) : '--';
  el.avgText.textContent = has && st.lastAvg != null ? formatPrice(st.lastAvg, h.decimal) : '--';
  el.dataDateText.textContent = h.dateText || '';
  el.openText.textContent = has ? formatPrice(st.open, h.decimal) : '--';
  el.highText.textContent = has ? formatPrice(st.high, h.decimal) : '--';
  el.lowText.textContent = has ? formatPrice(st.low, h.decimal) : '--';
  el.volumeText.textContent = has ? formatVolume(st.volume) : '--';
  el.amountText.textContent = has ? formatAmount(st.amount) : '--';
  if (!state.connected) {
    el.statusPill.className = 'status-pill';
    el.statusText.textContent = '连接中断';
  } else {
    el.statusPill.className = `status-pill${h.statusClass ? ` ${h.statusClass}` : ''}`;
    el.statusText.textContent = h.statusText || '--';
  }
}

function renderMeta() {
  if (state.switching || state.loading) {
    el.chartMeta.textContent = '正在加载…';
    return;
  }
  if (!state.quote && !state.intra && !state.kline) {
    el.chartMeta.textContent = '加载失败';
    return;
  }
  if (state.view === 'intraday' && state.intra && !state.intra.empty && state.sim.active) {
    const m = state.intra;
    const idx = Math.min(state.sim.index, m.lastValid);
    const total = Math.max(0, m.lastValid - m.firstValid + 1);
    const cur = Math.max(0, idx - m.firstValid + 1);
    if (state.sim.finished) {
      el.chartMeta.textContent = `模拟完成 · ${total} 个数据点`;
    } else {
      el.chartMeta.textContent = `模拟 ${m.entries[idx]?.time || ''} · ${cur}/${total} · ${state.sim.speed}×`;
    }
    return;
  }
  if (!state.connected) {
    el.chartMeta.textContent = '更新失败，重试中…';
    return;
  }
  el.chartMeta.textContent = state.updatedAt ? `更新于 ${state.updatedAt}` : '--';
}

// ---------- 控件状态 ----------
function canSimulate() {
  if (state.switching || state.loading) return false;
  if (state.view !== 'intraday' || !state.intra || !state.intra.isSingle || state.intra.empty) return false;
  if (state.range === 'date') return true;
  const phase = state.intra.payload.phase;
  return phase === 'closed' || phase === 'pre';
}

function updateGrainNote() {
  if (state.view !== 'intraday') {
    el.grainNote.textContent = '';
    return;
  }
  if (state.loading) {
    el.grainNote.textContent = '';
    return;
  }
  const m = state.intra;
  const grain = m && m.grain === '5m' ? '5分钟粒度' : '1分钟粒度';
  if (state.range === 'date' && state.histDate) el.grainNote.textContent = `${state.histDate} · ${m && !m.empty ? grain : ''}`;
  else if (state.range === '5d') el.grainNote.textContent = '近5日 · 1分钟粒度';
  else if (state.range === '10d') el.grainNote.textContent = `近10日 · 5分钟粒度`;
  else el.grainNote.textContent = '当日 · 1分钟粒度';
}

function updateViewUI() {
  const isIntra = state.view === 'intraday';
  el.viewTabs.querySelectorAll('.view-tab').forEach((btn) => {
    const active = btn.dataset.view === state.view;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.disabled = state.switching;
  });
  el.legendIntra.hidden = !isIntra;
  el.legendKline.hidden = isIntra;
  el.legendMa.textContent = `MA${state.maPeriod}`;
  const minuteK = isMinuteKView();
  el.seqToggle.hidden = !minuteK;
  el.seqToggle.disabled = state.switching;
  el.seqToggle.setAttribute('aria-pressed', String(minuteK && state.showSeq));
  el.tradeMarkToggle.disabled = state.switching;
  el.tradeMarkToggle.setAttribute('aria-pressed', String(state.showTradeMarks));
  el.zoneToggle.hidden = isIntra;
  el.zoneToggle.disabled = state.switching;
  el.zoneToggle.setAttribute('aria-pressed', String(!isIntra && state.showZones));
  for (const [key, elKey] of CHAN_TOGGLE_FIELDS) {
    const btn = el[elKey];
    btn.disabled = state.switching;
    btn.setAttribute('aria-pressed', String(state[key]));
  }
  el.subbar.hidden = !isIntra;
  el.rangeTabs.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(state.range === btn.dataset.range));
    btn.disabled = state.switching;
  });
  el.dateSelect.value = state.range === 'date' && state.histDate ? state.histDate : '';
  el.dateSelect.disabled = state.switching || state.dates.length <= 1;
  updateGrainNote();
}

function updateSimUI() {
  const can = canSimulate();
  const sim = state.sim;
  el.simBtn.disabled = !can;
  el.speedSelect.disabled = !can;
  el.simResetBtn.disabled = !sim.active;
  let icon = '#i-play';
  let label = '模拟回放';
  let tip;
  if (!can) {
    if (state.loading) tip = '数据加载中';
    else if (state.view !== 'intraday' || !state.intra?.isSingle) tip = '仅单日分时可模拟回放';
    else if (state.intra?.empty) tip = '暂无分时数据';
    else tip = '收盘后可模拟回放';
    label = tip;
  } else if (sim.active) {
    if (sim.finished) {
      icon = '#i-restart';
      label = '重新模拟';
      tip = '从开盘重新模拟';
    } else if (sim.playing) {
      icon = '#i-pause';
      label = '暂停模拟';
      tip = '暂停模拟';
    } else {
      label = '继续模拟';
      tip = '继续模拟';
    }
  } else {
    tip = state.range === 'date' ? '从开盘逐秒回放该日分时' : '从开盘逐秒回放当日分时';
  }
  el.simIconUse.setAttribute('href', icon);
  setButtonLabel(el.simBtn, label, tip);
}

function populateDates(dates) {
  el.dateSelect.replaceChildren();
  const first = document.createElement('option');
  first.value = '';
  first.textContent = '历史分时…';
  el.dateSelect.append(first);
  dates.slice(1).forEach((d, j) => {
    const originalIdx = j + 1;
    const opt = document.createElement('option');
    opt.value = d.date;
    opt.textContent = `${d.date} · ${originalIdx <= 4 ? '1分钟' : '5分钟'}`;
    el.dateSelect.append(opt);
  });
  el.dateSelect.value = state.range === 'date' && state.histDate ? state.histDate : '';
}

// ---------- 乖离信号与做T明细 ----------
function currentOpsLimit() {
  return dailyOpsLimit(state.basePosition, state.perTrade);
}

function opsText(n) {
  return n >= 10000 ? formatCompact(n) : String(n);
}

function updatePositionUI() {
  const n = currentOpsLimit();
  el.opsCount.textContent = opsText(n);
  el.opsBadge.classList.toggle('is-zero', n <= 0);
}

function getEmptySignalMessage(limit = currentOpsLimit()) {
  if (state.switching || state.loading) return EMPTY_MSG_NO_DATA;
  const loaded = state.view === 'intraday' ? Boolean(state.intra && !state.intra.empty) : Boolean(state.kline && state.kline.bars.length);
  if (loaded && limit <= 0) return '底仓不足一次做T金额，每日可操作 0 次；请调高底仓或调低单次T金额。';
  if (state.view === 'intraday') {
    if (!state.intra || state.intra.empty) return EMPTY_MSG_NO_DATA;
    if (state.sim.active && !state.sim.finished) return '模拟回放中，等待乖离越线出现信号…';
    if (state.intraBias == null) return '当前阈值下暂无乖离信号，可手动填写分时乖离阈值或切换周期。';
    return '当前阈值下暂无乖离信号，可调低阈值或切换周期。';
  }
  if (!state.kline || !state.kline.bars.length) return EMPTY_MSG_NO_DATA;
  if (state.klineBias == null) return '当前阈值下暂无乖离信号，可手动填写K线乖离阈值、切换均线或周期。';
  return '当前阈值下暂无乖离信号，可调低阈值、切换均线或周期。';
}

/** 自动历史分位阈值的计算口径。 */
function autoBiasMethod(fallback) {
  const low = fallback * AUTO_BIAS_MIN_FACTOR;
  const high = fallback * AUTO_BIAS_MAX_FACTOR;
  const p = Math.round(AUTO_BIAS_QUANTILE * 100);
  return `逐点仅用此前最多 ${AUTO_BIAS_LOOKBACK} 个有效乖离绝对值的 P${p}，阈值限制在 ${low.toFixed(2)}%–${high.toFixed(2)}%，有效样本不足 ${AUTO_BIAS_MIN_SAMPLES} 个时用默认 ±${fallback.toFixed(2)}%`;
}

/** 计算逐点历史阈值，并汇总最后一个有效点当时可用的样本信息。 */
function buildAutoBiasState(values, fallback) {
  const thresholds = historicalBiasThresholds(values, {
    lookback: AUTO_BIAS_LOOKBACK,
    minSamples: AUTO_BIAS_MIN_SAMPLES,
    percentile: AUTO_BIAS_QUANTILE,
    fallback,
    min: fallback * AUTO_BIAS_MIN_FACTOR,
    max: fallback * AUTO_BIAS_MAX_FACTOR,
  });
  const valid = (v) => Boolean(v && Number.isFinite(v.price) && v.base > 0);
  let last = -1;
  let sampleCount = 0;
  for (let i = values.length - 1; i >= 0; i--) {
    if (valid(values[i])) {
      last = i;
      break;
    }
  }
  if (last >= 0) {
    for (let i = 0; i < last; i++) {
      if (valid(values[i])) sampleCount++;
    }
  }
  return {
    thresholds,
    threshold: last >= 0 ? thresholds[last] : fallback,
    samples: Math.min(AUTO_BIAS_LOOKBACK, sampleCount),
    adapted: sampleCount >= AUTO_BIAS_MIN_SAMPLES,
  };
}

function autoBiasHint(auto, fallback) {
  if (auto?.adapted) {
    const p = Math.round(AUTO_BIAS_QUANTILE * 100);
    return `自动历史分位：±${auto.threshold.toFixed(2)}%（此前 ${auto.samples} 个有效乖离绝对值的 P${p}）`;
  }
  return `自动：历史样本 ${auto?.samples || 0}/${AUTO_BIAS_MIN_SAMPLES}，暂用默认 ±${fallback.toFixed(2)}%`;
}

function autoBiasInputTitle(auto, fallback) {
  const current = auto?.adapted
    ? `当前 ${auto.samples} 个样本 → ±${auto.threshold.toFixed(2)}%`
    : `当前样本 ${auto?.samples || 0}/${AUTO_BIAS_MIN_SAMPLES} → 暂用 ±${fallback.toFixed(2)}%`;
  return `留空自动：${autoBiasMethod(fallback)}；${current}；填写数字则手动优先`;
}

/** 分时逐点乖离输入：[0, endIndex] 与 m.entries 索引对齐，缺失点为 null。 */
function intradayBiasValues(m, endIndex) {
  const values = [];
  if (!m || m.empty || endIndex < 0) return values;
  const end = Math.min(endIndex, m.entries.length - 1);
  for (let i = 0; i <= end; i++) {
    const e = m.entries[i];
    values.push(e ? { price: e.price, base: e.avg } : null);
  }
  return values;
}

function computeCurrentSignals() {
  const limit = currentOpsLimit();
  const capNote = (capped) => (capped ? '；已达上限，后续信号不再标注' : '');
  const limitNote = `每日 B/S 各最多 ${opsText(limit)} 次`;
  if (state.view === 'intraday') {
    const m = state.intra;
    const manual = state.intraBias != null;
    const multi = Boolean(m && !m.isSingle);
    const end = effectiveIntradayEnd();
    const auto = !manual && m && !m.empty ? buildAutoBiasState(intradayBiasValues(m, end), DEFAULT_INTRA_BIAS) : null;
    const th = manual ? state.intraBias : auto?.adapted ? auto.threshold : DEFAULT_INTRA_BIAS;
    let modeHint;
    let autoTitle;
    if (manual) {
      modeHint = `相对分时均价线：乖离 ≤ -${th.toFixed(2)}% 标 B、≥ +${th.toFixed(2)}% 标 S`;
      autoTitle = `已手动填写 ${th.toFixed(2)}%（手动优先）；清空则按历史乖离分位自动调整`;
    } else {
      modeHint = `相对分时均价线：${autoBiasHint(auto, DEFAULT_INTRA_BIAS)}；乖离 ≤ -${th.toFixed(2)}% 标 B、≥ +${th.toFixed(2)}% 标 S`;
      autoTitle = autoBiasInputTitle(auto, DEFAULT_INTRA_BIAS);
    }
    const baseHint = `${modeHint}；${cooldownText('intraday')}；越线只标一次${multi ? '；各交易日独立计算' : ''}`;
    if (!m || m.empty) return { signals: [], hint: `${baseHint}；${limitNote}。`, limit, capped: false, autoTitle };
    const raw = manual
      ? buildIntradaySignals(m, state.intraBias, end)
      : buildIntradaySignals(m, null, end, auto?.thresholds || null);
    const signals = limitSignalsByDay(raw, limit, (s) => s.date);
    const capped = signals.length < raw.length;
    return { signals, hint: `${baseHint}；${limitNote}${capNote(capped)}。`, limit, capped, autoTitle };
  }
  const maP = state.maPeriod;
  const periodLabel = PERIOD_LABEL[state.view] || 'K线';
  const manual = state.klineBias != null;
  const closes = state.kline?.closes || [];
  const maArr = state.kline ? currentKlineMa() : [];
  const biasValues = closes.map((close, i) => (maArr[i] == null ? null : { price: close, base: maArr[i] }));
  const auto = !manual ? buildAutoBiasState(biasValues, DEFAULT_KLINE_BIAS) : null;
  let modeHint;
  let autoTitle;
  const th = manual ? state.klineBias : auto?.adapted ? auto.threshold : DEFAULT_KLINE_BIAS;
  if (manual) {
    modeHint = `收盘价对 MA${maP}，乖离 ≤ -${th.toFixed(2)}% 标 B、≥ +${th.toFixed(2)}% 标 S`;
    autoTitle = `已手动填写 ${th.toFixed(2)}%（手动优先）；清空则按历史乖离分位自动调整`;
  } else {
    modeHint = `收盘价对 MA${maP}：${autoBiasHint(auto, DEFAULT_KLINE_BIAS)}；乖离 ≤ -${th.toFixed(2)}% 标 B、≥ +${th.toFixed(2)}% 标 S`;
    autoTitle = autoBiasInputTitle(auto, DEFAULT_KLINE_BIAS);
  }
  const baseHint = `${periodLabel}：${modeHint}；越线只标一次；${cooldownText(state.view)}；蓝框为重复区间`;
  if (!state.kline || !state.kline.bars.length) {
    return { signals: [], hint: `${baseHint}；${limitNote}。`, limit, capped: false, autoTitle };
  }
  const raw = manual
    ? klineSignals(state.kline.bars, maP, state.klineBias, maArr)
    : klineSignals(state.kline.bars, maP, (v, i) => auto.thresholds[i], maArr);
  const gap = COOLDOWN[state.view] ?? 3;
  const minute = isMinuteKView();
  const cooldown = filterNearSignals(raw, gap, (s) =>
    minute ? { group: s.time.slice(0, 10), pos: sessionMinutes(s.time.slice(11, 16)) } : { group: 'all', pos: s.index },
  ).map((s) => ({ ...s, baseLabel: `MA${maP}` }));
  const signals = limitSignalsByDay(cooldown, limit, (s) => String(s.time || '').slice(0, 10));
  const capped = signals.length < cooldown.length;
  return { signals, hint: `${baseHint}；${limitNote}${capNote(capped)}。`, limit, capped, autoTitle };
}

function computeTradePairs(signals) {
  const feeOptions = {
    commissionRate: DEFAULT_COMMISSION_RATE,
    minCommission: DEFAULT_MIN_COMMISSION,
    waiveMinimum: currentIsEtf(),
  };
  if (isIntradayTView()) {
    const dateOf = state.view === 'intraday' ? (s) => s.date : (s) => String(s.time || '').slice(0, 10);
    const settled = settleIntradayTrades(signals, {
      ...feeOptions,
      perTradeAmount: state.perTrade,
      dateOf,
    });
    return { trades: settled.trades, open: settled.expired, matchedSignals: settled.matchedSignals };
  }
  return buildTradePairs(signals, {
    ...feeOptions,
    perTradeAmount: state.perTrade,
    dateOf: (s) => String(s.time || '').slice(0, 10),
    sameDayOnly: false,
  });
}

function currentUsageDay() {
  if (state.view === 'intraday') {
    const m = state.intra;
    if (!m) return '';
    if (m.isSingle) return m.date || '';
    return m.segments[m.segments.length - 1]?.date || '';
  }
  const bars = state.kline?.bars;
  return bars?.length ? String(bars[bars.length - 1][0]).slice(0, 10) : '';
}

function displaySignalTime(sig) {
  const full = sig.date ? `${sig.date} ${sig.time || ''}` : String(sig.time || '');
  if (state.view === 'intraday') {
    if (state.intra && state.intra.isSingle) return sig.time || '';
    return full.length > 10 ? full.slice(5, 16) : full;
  }
  return isMinuteKView() ? full.slice(5, 16) : full.slice(0, 10);
}

function legNode(sig, dec) {
  const leg = document.createElement('div');
  leg.className = `leg ${sig.side === 'B' ? 'leg-b' : 'leg-s'}`;
  const tag = document.createElement('span');
  tag.className = 'leg-tag';
  tag.textContent = sig.side;
  const time = document.createElement('span');
  time.className = 'leg-time';
  time.textContent = displaySignalTime(sig);
  const price = document.createElement('b');
  price.className = 'leg-price';
  price.textContent = formatPrice(sig.price, dec);
  leg.append(tag, time, price);
  return leg;
}

function formatMoneyPlain(value) {
  return Number.isFinite(value)
    ? value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : '--';
}

function signalKey(sig) {
  return sig ? `${sig.index}|${sig.side}|${sig.date || ''}|${sig.time || ''}` : '';
}

function isTradeSelected(trade) {
  const h = state.highlightedTrade;
  return Boolean(
    h &&
      h.view === state.view &&
      h.firstKey === signalKey(trade.first) &&
      h.secondKey === signalKey(trade.second),
  );
}

function resolveHighlightedTrade() {
  const h = state.highlightedTrade;
  if (!h || h.view !== state.view) return null;
  let first = null;
  let second = null;
  for (const sig of state.viewSignals) {
    const key = signalKey(sig);
    if (key === h.firstKey) first = sig;
    if (key === h.secondKey) second = sig;
  }
  if (!first || !second) return null;
  return { first, second, firstKey: h.firstKey, secondKey: h.secondKey };
}

function focusKlineRange(highlight) {
  const n = state.kline?.bars?.length || 0;
  if (!n) return false;
  const lo = Math.max(0, Math.min(highlight.first.index, highlight.second.index));
  const hi = Math.min(n - 1, Math.max(highlight.first.index, highlight.second.index));
  const zoom = state.kZoom || { start: 0, end: 100 };
  const visStart = n > 1 ? Math.round((zoom.start / 100) * (n - 1)) : 0;
  const visEnd = n > 1 ? Math.round((zoom.end / 100) * (n - 1)) : n - 1;
  const margin = n > 6 ? 1 : 0;
  if (lo >= visStart + margin && hi <= visEnd - margin) return false;
  const span = hi - lo + 1;
  const padding = Math.max(3, Math.ceil(span * 0.2));
  // dataZoom 的 minValueSpan=12，窗口至少 13 根，避免 ECharts 自动修正后与 geometry 不一致
  const wanted = Math.min(n, Math.max(13, span + padding * 2));
  let start = Math.max(0, lo - Math.floor((wanted - span) / 2));
  let end = Math.min(n - 1, start + wanted - 1);
  start = Math.max(0, end - wanted + 1);
  state.kZoom = n > 1 ? { start: (start / (n - 1)) * 100, end: (end / (n - 1)) * 100 } : null;
  return true;
}

function updateTradeSelectionUI() {
  for (const item of el.signalList.querySelectorAll('.trade-item.is-clickable')) {
    const selected = Boolean(
      state.highlightedTrade?.view === state.view &&
        item.dataset.firstKey === state.highlightedTrade.firstKey &&
        item.dataset.secondKey === state.highlightedTrade.secondKey,
    );
    item.classList.toggle('is-selected', selected);
    item.setAttribute('aria-pressed', String(selected));
  }
}

function updateTradeFocusLayer() {
  if (state.view === 'intraday') {
    if (!state.intra || state.intra.empty) return;
  } else if (!state.kline?.bars?.length) {
    return;
  }
  const tradeFocus = buildTradeFocusData(resolveHighlightedTrade());
  chart.setOption({ series: [{ id: 'tradeFocus', data: tradeFocus.scatter }, { id: 'tradeLink', data: tradeFocus.link }] });
}

function applyTradeHighlight() {
  const resolved = resolveHighlightedTrade();
  if (!resolved) state.highlightedTrade = null;
  const needsZoom = Boolean(resolved && state.view !== 'intraday' && focusKlineRange(resolved));
  if (needsZoom) renderKlineChart();
  else updateTradeFocusLayer();
  updateTradeSelectionUI();
  if (resolved) {
    const rect = el.chartPanel.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight) {
      el.chartPanel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

function activateTradeItem(item) {
  const firstKey = item.dataset.firstKey;
  const secondKey = item.dataset.secondKey;
  if (!firstKey || !secondKey) return;
  const h = state.highlightedTrade;
  const same =
    h && h.view === state.view && h.firstKey === firstKey && h.secondKey === secondKey;
  state.highlightedTrade = same ? null : { view: state.view, firstKey, secondKey };
  if (!same && !state.showTradeMarks) {
    state.showTradeMarks = true;
    saveSettings();
    updateViewUI();
    renderChart();
  }
  applyTradeHighlight();
}

function renderTradeList(pairs, emptyMsg, dec) {
  el.signalList.replaceChildren();
  const { trades, open } = pairs;
  if (!trades.length && !open.length) {
    const empty = document.createElement('div');
    empty.className = 'signal-empty';
    const dot = document.createElement('span');
    dot.className = 'empty-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = emptyMsg;
    empty.append(dot, text);
    el.signalList.append(empty);
    return;
  }
  const zeroDiff = 0.5 * 10 ** -dec;
  for (const t of trades) {
    const item = document.createElement('article');
    const firstKey = signalKey(t.first);
    const secondKey = signalKey(t.second);
    const kind = t.kind || (t.first.side === 'B' ? '正T' : '反T');
    const selected = isTradeSelected(t);
    item.className = `trade-item is-clickable${selected ? ' is-selected' : ''}`;
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.setAttribute('aria-pressed', String(selected));
    item.setAttribute('aria-label', `${kind} 第${t.seq}次，点击定位图表并高亮 ${t.first.side} 和 ${t.second.side}`);
    item.dataset.firstKey = firstKey;
    item.dataset.secondKey = secondKey;
    const top = document.createElement('div');
    top.className = 'trade-top';
    const seq = document.createElement('span');
    seq.className = 'trade-seq';
    seq.textContent = `第${t.seq}次`;
    const kindTag = document.createElement('span');
    kindTag.className = `trade-kind${kind === '反T' ? ' is-reverse' : ''}`;
    kindTag.textContent = kind;
    const arrow = document.createElement('span');
    arrow.className = 'leg-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '→';
    top.append(seq, kindTag, legNode(t.first, dec), arrow, legNode(t.second, dec));
    const bottom = document.createElement('div');
    bottom.className = 'trade-bottom';
    const m1 = document.createElement('span');
    m1.className = 'trade-metric';
    m1.append('差价 ');
    const dVal = document.createElement('b');
    dVal.className = Math.abs(t.diff) < zeroDiff ? '' : t.diff > 0 ? 'up' : 'down';
    dVal.textContent = formatSigned(t.diff, dec);
    m1.append(dVal, ' 元/股');
    const mPct = document.createElement('span');
    mPct.className = 'trade-metric trade-pct';
    mPct.append('做T幅度 ');
    const rVal = document.createElement('b');
    rVal.className = Number.isFinite(t.pct) && Math.abs(t.pct) >= 0.005 ? (t.pct > 0 ? 'up' : 'down') : '';
    rVal.textContent = formatSigned(t.pct, 2, '%');
    mPct.append(rVal);
    mPct.title = '做T幅度 = 差价 ÷ 首腿成交价 × 100%；未扣佣金';
    const mFee = document.createElement('span');
    mFee.className = 'trade-metric trade-fee';
    mFee.append('佣金 ');
    const fVal = document.createElement('b');
    fVal.textContent = formatMoneyPlain(t.commission);
    mFee.append(fVal, ' 元');
    const feeRule = currentIsEtf()
      ? 'ETF 免五，仅按费率'
      : `普通品种每笔最低 ${DEFAULT_MIN_COMMISSION} 元`;
    mFee.title = `买入佣金 ${formatMoneyPlain(t.buyCommission)} 元 + 卖出佣金 ${formatMoneyPlain(t.sellCommission)} 元；${feeRule}`;
    const m2 = document.createElement('span');
    m2.className = 'trade-metric trade-profit';
    m2.append('净收益 ');
    const pVal = document.createElement('b');
    pVal.className = Number.isFinite(t.profit) && Math.abs(t.profit) >= 0.005 ? (t.profit > 0 ? 'up' : 'down') : '';
    pVal.textContent = formatSignedMoney(t.profit);
    m2.append(pVal, ' 元');
    m2.title = `按单次T金额 ${state.perTrade.toLocaleString('en-US')} 元估算；已扣双边佣金 ${formatMoneyPlain(t.commission)} 元，未计印花税和滑点`;
    bottom.append(m1, mPct, mFee, m2);
    item.append(top, bottom);
    el.signalList.append(item);
  }
  for (const o of open) {
    const s = o.signal;
    const item = document.createElement('article');
    item.className = 'trade-item is-pending';
    const top = document.createElement('div');
    top.className = 'trade-top';
    const tag = document.createElement('span');
    tag.className = 'pending-tag';
    tag.textContent = s.side === 'B' ? '待 S 配对' : '待 B 配对';
    top.append(legNode(s, dec), tag);
    item.append(top);
    el.signalList.append(item);
  }
}

/** 把单条已配对做T明细格式化为纯文本，便于 Ctrl+C 复制到聊天 / 备忘录。 */
function formatTradeText(t, dec) {
  const kind = t.kind || (t.first.side === 'B' ? '正T' : '反T');
  const leg = (sig) => `${sig.side} ${displaySignalTime(sig)} ${formatPrice(sig.price, dec)}`;
  return [
    `第${t.seq}次 ${kind}：${leg(t.first)} → ${leg(t.second)}`,
    `差价 ${formatSigned(t.diff, dec)} 元/股 · 做T幅度 ${formatSigned(t.pct, 2, '%')} · 佣金 ${formatMoneyPlain(t.commission)} 元 · 净收益 ${formatSignedMoney(t.profit)} 元`,
  ].join('\n');
}

/** 导出当前做T明细为 CSV 文件（浏览器端下载；Tauri 桌面端由 WebView2 处理下载）。 */
function exportTradesCsv() {
  const trades = state.lastTradePairs?.trades || [];
  if (!trades.length) {
    showToast('当前没有已配对的做T明细可导出');
    return;
  }
  const csv = tradesToCsv(trades);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `做T明细_${state.code || state.symbol || 'unknown'}_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`已导出 ${trades.length} 次做T明细`);
}

/** 复制当前标的的分享链接（?code= 打开即恢复该股票；不支持剪贴板时降级为可手动复制的提示）。 */
async function copyShareLink() {
  if (!state.symbol) {
    showToast('当前还没有可分享的标的');
    return;
  }
  const url = `${location.origin}${location.pathname}?code=${encodeURIComponent(state.symbol)}`;
  try {
    await navigator.clipboard.writeText(url);
    showToast(`分享链接已复制：${state.symbol}`);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    showToast(ok ? `分享链接已复制：${state.symbol}` : `复制失败，请手动复制：${url}`);
  }
}

/** 当前应用版本：随 package.json / tauri.conf.json 一起手动更新，用于「检查更新」比较。 */
const APP_VERSION = '1.2.0';
const RELEASES_URL = 'https://github.com/xiaokyo/stockMakeMoneyTool/releases';
const RELEASES_API = 'https://api.github.com/repos/xiaokyo/stockMakeMoneyTool/releases/latest';

/** 查询 GitHub 最新 Release，比较版本号；有新版时提示并打开下载页。 */
async function checkForUpdate() {
  showToast('正在检查更新…');
  try {
    const res = await fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const tag = String(data.tag_name || '').replace(/^v/i, '').trim();
    const htmlUrl = data.html_url || RELEASES_URL;
    if (!tag) throw new Error('未获取到版本信息');
    if (compareVersions(tag, APP_VERSION) > 0) {
      showToast(`发现新版本 v${tag}（当前 v${APP_VERSION}），正在打开下载页…`);
      window.open(htmlUrl, '_blank');
    } else {
      showToast(`已是最新版本（v${APP_VERSION}）`);
    }
  } catch (err) {
    showToast(`检查更新失败：${err.message}，可手动到 GitHub Releases 下载`);
  }
}

function updateFeeNote() {
  const rate = (DEFAULT_COMMISSION_RATE * 10000).toFixed(2);
  const etf = currentIsEtf();
  el.feeNote.textContent = etf
    ? `ETF 免五 · 佣金 万分之${rate}（无最低 5 元）`
    : `佣金 万分之${rate} · 普通每笔最低 ${DEFAULT_MIN_COMMISSION} 元 · ETF 免五`;
  el.feeNote.classList.toggle('is-etf', etf);
  el.feeNote.title = '买入和卖出两条腿分别收取佣金；未计印花税和滑点';
}

function renderSignals(force = false) {
  const res = computeCurrentSignals();
  let pairs = computeTradePairs(res.signals);
  let skippedOpen = 0;
  if (isIntradayTView()) {
    // B/S 标注只按阈值信号展示；日内配对只决定成交、明细和收益。
    skippedOpen = pairs.open.length;
    pairs = { trades: pairs.trades, open: [] };
    if (skippedOpen) {
      res.hint = `${res.hint.replace(/。$/, '')}；${skippedOpen} 个未配对信号仍标注在图上，但不成交，日内尾盘底仓不变。`;
    }
  }
  state.viewSignals = res.signals;
  state.lastTradePairs = pairs;
  if (state.highlightedTrade && !resolveHighlightedTrade()) state.highlightedTrade = null;
  el.exportCsvBtn.hidden = !pairs.trades.length;
  const emptyMsg = skippedOpen
    ? `有 ${skippedOpen} 个未配对信号，未形成完整日内T（尾盘不持仓，底仓不变）。`
    : getEmptySignalMessage(res.limit);
  const dec = state.view === 'intraday' ? state.intra?.decimal ?? 2 : state.kline?.decimal ?? state.quote?.decimal ?? 2;
  state.lastTradeDec = dec;
  const hasTrades = pairs.trades.length > 0;
  const totalProfitCents = pairs.trades.reduce(
    (sum, t) => sum + (Number.isFinite(t.profitCents) ? t.profitCents : 0),
    0,
  );
  const totalProfit = totalProfitCents / 100;

  el.signalCount.textContent = pairs.open.length
    ? `${pairs.trades.length} 次 · 待配对 ${pairs.open.length}`
    : `${pairs.trades.length} 次`;
  if (hasTrades) {
    el.tradeTotal.hidden = false;
    el.tradeTotal.className = `trade-total ${Math.abs(totalProfit) < 0.005 ? 'flat' : totalProfit > 0 ? 'up' : 'down'}`;
    el.tradeTotal.textContent = `净收益 ${formatSignedMoney(totalProfit)} 元`;
    el.tradeTotal.title = '本图已配对完整做T操作的预估净收益合计（已扣双边佣金，未计印花税和滑点）';
  } else {
    el.tradeTotal.hidden = true;
    el.tradeTotal.textContent = '';
  }
  if (hasTrades) {
    const st = tradeStats(pairs.trades);
    el.tradeStats.hidden = false;
    el.tradeStats.textContent = `胜率 ${(st.winRate * 100).toFixed(0)}% · 平均幅度 ${st.avgPct >= 0 ? '+' : ''}${st.avgPct.toFixed(2)}% · 单次最佳 ${formatSignedMoney(st.bestProfit)} / 最差 ${formatSignedMoney(st.worstProfit)} 元`;
    el.tradeStats.title = '按当前图表已配对做T计算：胜率 = 净收益 > 0 的次数占比；平均幅度 = 各次做T幅度的算术平均；未计印花税和滑点';
  } else {
    el.tradeStats.hidden = true;
    el.tradeStats.textContent = '';
  }
  updateFeeNote();
  el.signalHint.textContent = res.hint;
  if (state.view === 'intraday') {
    el.intraBiasInput.title = res.autoTitle || '留空则按历史乖离分位自动调整；填写数字则手动优先';
  } else {
    el.klineBiasInput.title = res.autoTitle || '留空则按历史乖离分位自动调整；填写数字则手动优先';
  }

  const hasData = state.view === 'intraday' ? Boolean(state.intra && !state.intra.empty) : Boolean(state.kline && state.kline.bars.length);
  const showUsage = (state.view === 'intraday' || isMinuteKView()) && res.limit > 0 && hasData;
  if (showUsage) {
    const day = currentUsageDay();
    let b = 0;
    let s = 0;
    for (const sig of res.signals) {
      const d = state.view === 'intraday' ? sig.date : String(sig.time || '').slice(0, 10);
      if (d !== day) continue;
      if (sig.side === 'B') b++;
      else s++;
    }
    el.usageChips.hidden = false;
    el.usageB.textContent = `${b}/${opsText(res.limit)}`;
    el.usageS.textContent = `${s}/${opsText(res.limit)}`;
    const multi = state.view === 'intraday' ? Boolean(state.intra && !state.intra.isSingle) : true;
    el.usageNote.textContent = multi ? `最新交易日 ${day ? day.slice(5) : ''}`.trim() : '当日';
  } else {
    el.usageChips.hidden = true;
  }

  const key = [
    res.signals.map((s) => `${s.index}:${s.side}:${s.price}:${s.bias.toFixed(3)}:${s.base.toFixed(3)}`).join('|'),
    res.hint,
    emptyMsg,
    dec,
    state.perTrade,
    pairs.trades.length,
    pairs.open.length,
    hasTrades ? `${totalProfit.toFixed(2)}|${el.signalCount.textContent}|${el.tradeTotal.textContent}` : '',
    showUsage ? `${el.usageB.textContent}|${el.usageS.textContent}|${el.usageNote.textContent}` : '',
  ].join('#');
  if (!force && key === state.signalsDomKey) {
    updateTradeSelectionUI();
    return;
  }
  state.signalsDomKey = key;
  renderTradeList(pairs, emptyMsg, dec);
  const selectedItem = el.signalList.querySelector('.trade-item.is-selected');
  if (selectedItem) selectedItem.scrollIntoView({ block: 'nearest' });
  else if (pairs.trades.length || pairs.open.length) el.signalList.scrollTop = el.signalList.scrollHeight;
}

function buildSignalPoints(shownSignals, side, xOf, yOf, offsets) {
  const data = [];
  for (const sig of shownSignals) {
    if (sig.side !== side) continue;
    data.push({
      value: [xOf(sig), yOf(sig)],
      symbolOffset: [0, offsets.get(sig)],
      signalKey: signalKey(sig),
    });
  }
  return data;
}

function markPointMap(...dataLists) {
  const map = new Map();
  for (const data of dataLists) {
    for (const point of data) {
      if (point.signalKey) map.set(point.signalKey, { value: point.value, symbolOffset: point.symbolOffset });
    }
  }
  return map;
}

function buildTradeFocusData(highlight) {
  if (!highlight) return { scatter: [], link: [] };
  const first = state.tradeMarkPoints?.get(highlight.firstKey);
  const second = state.tradeMarkPoints?.get(highlight.secondKey);
  if (!first || !second) return { scatter: [], link: [] };
  return {
    scatter: [
      { value: first.value, symbolOffset: first.symbolOffset },
      { value: second.value, symbolOffset: second.symbolOffset },
    ],
    link: [
      [first.value[0], first.value[1]],
      [second.value[0], second.value[1]],
    ],
  };
}

// ---------- 分时图 ----------
function intradayTooltipFormatter(params) {
  const m = state.intra;
  if (!m || m.empty) return '';
  const first = Array.isArray(params) ? params.find((p) => p.seriesType !== 'scatter' && p.seriesType !== 'custom') : params;
  const idx = first?.dataIndex;
  if (!Number.isInteger(idx)) return '';
  const e = m.entries[idx];
  if (!e) return '';
  const dec = m.decimal;
  const bias = ((e.price - e.avg) / e.avg) * 100;
  const dir = bias > 0 ? 'up' : bias < 0 ? 'down' : 'flat';
  const sig = state.showTradeMarks ? state.viewSignals.find((s) => s.index === idx) : null;
  const chans = state.showChanPoints ? (m.chan || []).filter((p) => p.index === idx) : [];
  const divs = state.showChanDivergences ? (m.chanDivergences || []).filter((d) => d.index === idx) : [];
  const centers =
    state.showChanCenters || state.showChanRegimes
      ? (m.chanCenters || []).filter((c) => idx >= c.startIdx && idx <= c.endIdx)
      : [];
  let html = `<div class="chart-tip"><div class="tip-time"><span>${e.time}</span><b>${e.date.slice(5)}</b></div>`;
  html += tipRow(COLORS.price, '价格', formatPrice(e.price, dec));
  html += tipRow(COLORS.avg, '均价', formatPrice(e.avg, dec), `<span class="tip-extra ${dir}">${formatSigned(bias, 2, '%')}</span>`);
  html += tipRow(COLORS.flat, '成交量', `${Math.round(e.vol).toLocaleString('en-US')} 手`);
  const md = state.intraMacd;
  if (md && md.dif[idx] != null) {
    const h = md.hist[idx];
    html += '<div class="tip-sep"></div>';
    html += tipRow(COLORS.price, 'DIF', formatPrice(md.dif[idx], dec));
    html += tipRow(COLORS.avg, 'DEA', formatPrice(md.dea[idx], dec));
    html += tipRow(h >= 0 ? COLORS.up : COLORS.down, 'MACD', formatPrice(h, dec));
  }
  if (sig) {
    html += `<div class="tip-note"><span class="mini-tag ${sig.side === 'B' ? 'tag-b' : 'tag-s'}">${sig.side}</span>${sig.side === 'B' ? '买入信号' : '卖出信号'} · 乖离 ${formatSigned(sig.bias, 2, '%')}</div>`;
  }
  for (const p of chans) {
    html +=
      `<div class="tip-chan"><div class="tip-chan-head"><span class="chan-tag ${p.side === 'B' ? 'buy' : 'sell'}">${p.label}</span>` +
      `缠论${p.side === 'B' ? '买点' : '卖点'} · ${formatPrice(p.price, dec)}</div>` +
      `<p class="tip-chan-reason">${p.reason}</p></div>`;
  }
  for (const d of divs) html += chanDivergenceTooltip(d, dec);
  for (const c of centers) html += chanCenterTooltip(c, dec);
  html += '</div>';
  return html;
}

function renderIntradayChart() {
  const m = state.intra;
  if (!m || m.empty) {
    chart.clear();
    state.tradeMarkPoints = null;
    state.intraMacd = null;
    state.kGeom = null;
    state.iGeom = null;
    return;
  }
  const end = effectiveIntradayEnd();
  const dec = m.decimal;
  const compact = state.compact;
  const { left, right } = gridMargins();
  const wrapH = el.chartWrap.clientHeight;
  const scale = chartScale();
  const fs = (v) => +(v * scale).toFixed(1);
  const px = (v) => Math.round(v * scale);

  const prices = m.prices.map((v, i) => (i <= end ? v : null));
  const avgs = m.avgs.map((v, i) => (i <= end ? v : null));
  const vols = m.vols.map((v, i) => (i <= end ? v : null));

  let axis;
  if (m.isSingle) {
    axis = computeIntradayAxis(m.preClose, dec, prices, m.limits);
  } else {
    const vals = [];
    for (let i = 0; i <= end; i++) {
      if (prices[i] != null) vals.push(prices[i]);
      if (avgs[i] != null) vals.push(avgs[i]);
    }
    axis = computeFreeAxis(m.refClose, dec, vals);
  }

  const macdData = computeIntradayMacd(m, end);
  state.intraMacd = macdData;
  const mAxis = computeMacdAxis(macdData, dec);
  const histData = macdData.hist.map((v) => (v == null ? null : { value: v, itemStyle: { color: v >= 0 ? MACD_UP : MACD_DOWN } }));

  const total = m.labels.length;
  const plotWidth = Math.max(180, el.chartWrap.clientWidth - left - right);
  const slot = plotWidth / Math.max(1, total - 1);
  const barCap = (m.isSingle && m.grain === '5m' ? 7 : 4) * scale;
  const barFactor = m.isSingle ? (m.grain === '5m' ? 0.24 : 0.55) : 0.72;
  const barWidth = Math.max(0.6, Math.min(barCap, slot * barFactor));
  const volumeData = vols.map((vol, i) => (vol == null ? null : { value: vol, itemStyle: { color: m.volColors[i] } }));
  let maxVol = 0;
  for (const v of vols) if (Number.isFinite(v) && v > maxVol) maxVol = v;
  const vAxis = computeVolumeAxis(maxVol);

  // X 轴刻度标签：单日按固定时刻，多日按交易日首点
  let labelSet;
  let labelMap;
  if (m.isSingle) {
    const info = SLOT_INFO[m.grain];
    labelSet = new Set(info.axisIdx);
    labelMap = new Map(info.axisIdx.map((v, i) => [v, info.axisLabels[i]]));
  } else {
    const step = compact && m.segments.length > 5 ? 2 : 1;
    const segs = m.segments.filter((_, i) => i % step === 0 || (!compact && i === m.segments.length - 1));
    labelSet = new Set(segs.map((s) => s.start));
    labelMap = new Map(m.segments.map((s) => [s.start, s.date.slice(5)]));
  }

  // 基准线标签放在开盘阶段价格较少经过的一侧
  const refPrice = m.isSingle ? m.preClose : m.refClose;
  let aboveRef = 0;
  let belowRef = 0;
  for (let i = m.firstValid, seen = 0; i <= m.lastValid && seen < 30; i++) {
    const e = m.entries[i];
    if (!e) continue;
    seen++;
    if (e.price < refPrice) belowRef++;
    else if (e.price > refPrice) aboveRef++;
  }
  const preLabelPos = belowRef > aboveRef ? 'insideStartTop' : 'insideStartBottom';

  // 三栏布局：主图 / 成交量 / MACD（按像素分配并随窗口缩放，保证各副图轴标签不重叠）
  const gridTop = compact ? 18 : px(24);
  const xLabelSpace = compact ? 24 : px(26);
  const gap1 = compact ? 20 : px(24);
  const gap2 = compact ? 18 : px(22);
  const availH = Math.max(180, wrapH - gridTop - xLabelSpace);
  const volH = Math.max(compact ? 22 : px(24), Math.round(availH * 0.09));
  const macdH = Math.max(compact ? 54 : px(60), Math.round(availH * 0.21));
  const plotH = Math.max(100, availH - volH - macdH - gap1 - gap2);
  const volTop = gridTop + plotH + gap1;
  const macdTop = volTop + volH + gap2;
  const xOf = (idx) => left + (idx / Math.max(1, total - 1)) * plotWidth;
  const yOf = (s) => gridTop + ((axis.max - s.price) / (axis.max - axis.min)) * plotH;
  const laneOpts = { base: px(13), step: px(19), gapX: px(21), gapY: px(19), minY: px(10), maxY: volTop - px(5) };
  const shownSignals = state.showTradeMarks ? state.viewSignals : [];
  const bOffsets = computeSignalOffsets(shownSignals, 'B', xOf, yOf, laneOpts);
  const sOffsets = computeSignalOffsets(shownSignals, 'S', xOf, yOf, laneOpts);
  const highlight = shownSignals.length ? resolveHighlightedTrade() : null;
  const labelOf = (s) => m.labels[s.index];
  const priceOf = (s) => s.price;
  const bData = buildSignalPoints(shownSignals, 'B', labelOf, priceOf, bOffsets);
  const sData = buildSignalPoints(shownSignals, 'S', labelOf, priceOf, sOffsets);
  state.tradeMarkPoints = markPointMap(bData, sData);
  const tradeFocus = buildTradeFocusData(highlight);
  // 缠论买卖点标注（仅显示当前已揭示区间内的点）
  const chanBuyData = [];
  const chanSellData = [];
  const chanTopDivData = [];
  const chanBotDivData = [];
  if (state.showChanPoints) {
    const ranks = new Map();
    for (const p of m.chan || []) {
      if (p.index > end) continue;
      const label = m.labels[p.index];
      if (!label || !(p.price > 0)) continue;
      const key = `${p.index}:${p.side}`;
      const rank = ranks.get(key) || 0;
      ranks.set(key, rank + 1);
      const off = (16 + rank * 20) * scale;
      const item = {
        value: [label, p.price],
        chanLabel: p.label,
        side: p.side,
        type: p.type,
        symbolOffset: [0, p.side === 'B' ? off : -off],
      };
      (p.side === 'B' ? chanBuyData : chanSellData).push(item);
    }
  }
  if (state.showChanDivergences) {
    const divRanks = new Map();
    for (const d of m.chanDivergences || []) {
      if (d.index > end) continue;
      const label = m.labels[d.index];
      if (!label || !(d.price > 0)) continue;
      const key = `${d.index}:${d.side}`;
      const rank = divRanks.get(key) || 0;
      divRanks.set(key, rank + 1);
      const off = (34 + rank * 20) * scale;
      const item = {
        value: [label, d.price],
        divLabel: d.label,
        side: d.side,
        type: d.type,
        symbolOffset: [0, d.side === 'B' ? off : -off],
      };
      (d.side === 'B' ? chanBotDivData : chanTopDivData).push(item);
    }
  }
  const showStrokes = state.showChanStrokes;
  const showSegments = state.showChanSegments;
  const chanDayLines =
    showStrokes || showSegments
      ? (m.isSingle
          ? [buildChanLineData(m.labels, m.chanStrokes, m.chanSegments, end)]
          : m.segments.map((seg) =>
              buildChanLineData(
                m.labels,
                (m.chanStrokes || []).filter((s) => s.startIdx >= seg.start && s.endIdx <= seg.end),
                (m.chanSegments || []).filter((s) => s.startIdx >= seg.start && s.endIdx <= seg.end),
                end,
              ),
            )
        ).map((day) => ({
          strokeLine: showStrokes ? day.strokeLine : [],
          segLine: showSegments ? day.segLine : [],
          dots: showStrokes ? day.dots : [],
        }))
      : [];
  const chanDots = chanDayLines.flatMap((d) => d.dots);
  const chanCenterAreas =
    state.showChanCenters || state.showChanRegimes
      ? buildChanCenterAreas(m.labels, m.chanCenters, end, dec, fs, px, {
          centersOn: state.showChanCenters,
          regimesOn: state.showChanRegimes,
        })
      : [];
  const chanForecast = state.showChanForecast
    ? forecastChanStroke(m.chanStrokes, end, m.entries[end]?.price)
    : null;
  const chanForecastData = chanForecast
    ? buildChanForecastData(chanForecast, m.labels[chanForecast.startIdx], m.labels[chanForecast.endIdx])
    : [];

  const markLineData = [
    {
      yAxis: refPrice,
      name: m.isSingle ? '昨收' : '基准',
      lineStyle: { color: COLORS.pre, width: 1.5, type: [6, 4], opacity: 0.85 },
      label: {
        show: true,
        position: preLabelPos,
        distance: [px(6), px(4)],
        formatter: `${m.isSingle ? '昨收' : '基准'} ${formatPrice(refPrice, dec)}`,
        color: COLORS.axis,
        fontSize: fs(11),
        fontWeight: 500,
        backgroundColor: 'rgba(255, 255, 255, 0.88)',
        padding: [px(2), px(5)],
        borderRadius: px(3),
      },
    },
  ];

  const scatterBase = {
    type: 'scatter',
    xAxisIndex: 0,
    yAxisIndex: 0,
    symbol: 'roundRect',
    symbolSize: [px(20), px(18)],
    silent: true,
    z: 8,
    emphasis: { disabled: true },
    label: { show: true, color: '#fff', fontSize: fs(11), fontWeight: 700, fontFamily: ECHARTS_FONT },
  };

  const grids = [
    { left, right, top: gridTop, height: plotH },
    { left, right, top: volTop, height: volH },
    { left, right, top: macdTop, height: macdH },
  ];

  const option = {
    animation: false,
    textStyle: { fontFamily: ECHARTS_FONT, color: COLORS.ink },
    grid: grids,
    axisPointer: {
      link: [{ xAxisIndex: 'all' }],
      lineStyle: { color: '#98a2b3', width: 1, type: 'solid' },
      crossStyle: { color: '#98a2b3', width: 1, type: 'solid' },
      label: { backgroundColor: COLORS.ink, color: '#fff', fontSize: fs(11), padding: [px(4), px(6)], borderRadius: px(4) },
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      transitionDuration: 0,
      backgroundColor: '#ffffff',
      borderColor: '#e4e7ec',
      borderWidth: 1,
      padding: 0,
      extraCssText: 'box-shadow: 0 8px 24px rgba(16,24,40,.12); border-radius: 10px;',
      axisPointer: { type: 'cross' },
      formatter: intradayTooltipFormatter,
    },
    xAxis: [
      {
        type: 'category',
        gridIndex: 0,
        data: m.labels,
        boundaryGap: false,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { show: false },
        splitLine: { show: false },
        axisPointer: {
          label: {
            show: true,
            formatter: (p) => {
              const v = String(p.value ?? '');
              return m.isSingle ? v : v.slice(5);
            },
          },
        },
      },
      {
        type: 'category',
        gridIndex: 1,
        data: m.labels,
        boundaryGap: false,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { show: false },
        splitLine: { show: false },
        axisPointer: { label: { show: false } },
      },
      {
        type: 'category',
        gridIndex: 2,
        data: m.labels,
        boundaryGap: false,
        axisLine: { show: true, lineStyle: { color: COLORS.axisLine } },
        axisTick: { show: false },
        axisLabel: {
          color: COLORS.axis,
          fontSize: fs(11),
          margin: px(10),
          fontFamily: ECHARTS_FONT,
          interval: (index) => labelSet.has(index),
          formatter: (value, index) => labelMap.get(index) ?? '',
        },
        splitLine: { show: false },
        axisPointer: { label: { show: false } },
      },
    ],
    yAxis: [
      {
        type: 'value',
        gridIndex: 0,
        position: 'left',
        min: axis.min,
        max: axis.max,
        interval: axis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: COLORS.axis,
          fontSize: fs(11),
          margin: px(10),
          fontFamily: ECHARTS_FONT,
          formatter: (value) => formatPrice(value, dec),
        },
        splitLine: { show: true, lineStyle: { color: COLORS.grid, width: 1, type: 'solid' } },
        axisPointer: { label: { show: true, formatter: (p) => formatPrice(Number(p.value), dec) } },
      },
      {
        type: 'value',
        gridIndex: 0,
        position: 'right',
        min: axis.pctMin,
        max: axis.pctMax,
        interval: axis.pctInterval,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: COLORS.axis,
          fontSize: fs(11),
          margin: px(10),
          fontFamily: ECHARTS_FONT,
          formatter: fmtAxisPct,
        },
        splitLine: { show: false },
        axisPointer: { label: { show: false } },
      },
      {
        type: 'value',
        gridIndex: 1,
        position: 'left',
        min: vAxis.min,
        max: vAxis.max,
        interval: vAxis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: COLORS.axis,
          fontSize: fs(10),
          margin: px(10),
          fontFamily: ECHARTS_FONT,
          formatter: (value) => formatCompact(value),
        },
        splitLine: { show: true, lineStyle: { color: COLORS.grid, width: 1, type: 'solid' } },
        axisPointer: { label: { show: false } },
      },
      {
        type: 'value',
        gridIndex: 2,
        position: 'left',
        min: mAxis.min,
        max: mAxis.max,
        interval: mAxis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: COLORS.axis,
          fontSize: fs(10.5),
          margin: px(10),
          fontFamily: ECHARTS_FONT,
          formatter: (value) => formatPrice(Number(value), dec),
        },
        splitLine: { show: true, lineStyle: { color: COLORS.grid, width: 1, type: 'solid' } },
        axisPointer: { label: { show: true, formatter: (p) => formatPrice(Number(p.value), dec) } },
      },
    ],
    series: [
      {
        name: '价格',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: prices,
        showSymbol: false,
        connectNulls: false,
        silent: true,
        lineStyle: { color: COLORS.price, width: 2, cap: 'round', join: 'round' },
        itemStyle: { color: COLORS.price },
        areaStyle: {
          origin: 'start',
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: 'rgba(37, 125, 224, 0.10)' },
              { offset: 1, color: 'rgba(37, 125, 224, 0)' },
            ],
          },
        },
        emphasis: { disabled: true },
        markLine: { silent: true, symbol: ['none', 'none'], animation: false, data: markLineData },
        z: 5,
      },
      {
        name: '均价',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: avgs,
        showSymbol: false,
        connectNulls: false,
        silent: true,
        lineStyle: { color: COLORS.avg, width: 1.5, cap: 'round', join: 'round' },
        itemStyle: { color: COLORS.avg },
        emphasis: { disabled: true },
        z: 4,
      },
      {
        name: '成交量',
        type: 'bar',
        xAxisIndex: 1,
        yAxisIndex: 2,
        data: volumeData,
        barWidth,
        silent: true,
        itemStyle: { borderRadius: [1.5, 1.5, 0, 0] },
        emphasis: { disabled: true },
        z: 2,
      },
      {
        name: 'MACD',
        type: 'bar',
        xAxisIndex: 2,
        yAxisIndex: 3,
        data: histData,
        barWidth,
        silent: true,
        itemStyle: { borderRadius: [1, 1, 0, 0] },
        emphasis: { disabled: true },
        z: 2,
      },
      {
        name: 'DIF',
        type: 'line',
        xAxisIndex: 2,
        yAxisIndex: 3,
        data: macdData.dif,
        showSymbol: false,
        connectNulls: false,
        silent: true,
        lineStyle: { color: COLORS.price, width: 1.5, cap: 'round', join: 'round' },
        itemStyle: { color: COLORS.price },
        emphasis: { disabled: true },
        z: 4,
      },
      {
        name: 'DEA',
        type: 'line',
        xAxisIndex: 2,
        yAxisIndex: 3,
        data: macdData.dea,
        showSymbol: false,
        connectNulls: false,
        silent: true,
        lineStyle: { color: COLORS.avg, width: 1.5, cap: 'round', join: 'round' },
        itemStyle: { color: COLORS.avg },
        emphasis: { disabled: true },
        z: 4,
      },
      {
        id: 'chanCenter',
        name: '缠论中枢',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: [],
        silent: true,
        z: 2,
        emphasis: { disabled: true },
        symbolSize: 0,
        markArea: chanCenterAreas.length
          ? { silent: true, animation: false, z: 1, data: chanCenterAreas }
          : undefined,
      },
      ...chanDayLines.flatMap((d, dayIdx) => [
        {
          id: `chanStroke${dayIdx}`,
          name: '缠论笔',
          type: 'line',
          xAxisIndex: 0,
          yAxisIndex: 0,
          data: d.strokeLine,
          showSymbol: false,
          connectNulls: true,
          silent: true,
          emphasis: { disabled: true },
          z: 5,
          lineStyle: { color: '#475569', width: fs(1.4), opacity: 0.9, cap: 'round', join: 'round' },
          itemStyle: { color: '#475569' },
        },
        {
          id: `chanSeg${dayIdx}`,
          name: '缠论线段',
          type: 'line',
          xAxisIndex: 0,
          yAxisIndex: 0,
          data: d.segLine,
          showSymbol: false,
          connectNulls: true,
          silent: true,
          emphasis: { disabled: true },
          z: 6,
          lineStyle: { color: '#0284c7', width: fs(2.4), opacity: 0.95, cap: 'round', join: 'round' },
          itemStyle: { color: '#0284c7' },
        },
      ]),
      {
        id: 'chanStrokeDot',
        name: '缠论笔端点',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanDots,
        symbol: 'circle',
        symbolSize: px(5),
        silent: true,
        z: 6,
        emphasis: { disabled: true },
        itemStyle: { color: '#475569', borderColor: '#ffffff', borderWidth: 1 },
      },
      {
        ...scatterBase,
        id: 'bsig',
        name: 'B信号',
        data: bData,
        itemStyle: { color: COLORS.down, borderColor: '#ffffff', borderWidth: 1.5 },
        label: { ...scatterBase.label, show: true, formatter: 'B' },
      },
      {
        ...scatterBase,
        id: 'ssig',
        name: 'S信号',
        data: sData,
        itemStyle: { color: COLORS.up, borderColor: '#ffffff', borderWidth: 1.5 },
        label: { ...scatterBase.label, show: true, formatter: 'S' },
      },
      {
        id: 'tradeFocus',
        name: '做T定位',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: tradeFocus.scatter,
        symbol: 'roundRect',
        symbolSize: [px(31), px(28)],
        silent: true,
        z: 10,
        emphasis: { disabled: true },
        itemStyle: {
          color: COLORS.highlightFill,
          borderColor: COLORS.highlight,
          borderWidth: px(2.5),
          shadowBlur: px(12),
          shadowColor: COLORS.highlightShadow,
        },
        label: { show: false },
        tooltip: { show: false },
      },
      {
        id: 'tradeLink',
        name: '选中做T连线',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: tradeFocus.link,
        silent: true,
        z: 7,
        showSymbol: false,
        symbol: 'none',
        lineStyle: { color: COLORS.highlight, width: px(2), type: 'dashed', opacity: 0.95 },
        emphasis: { disabled: true },
        tooltip: { show: false },
      },
      {
        id: 'chanBuy',
        name: '缠论买点',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanBuyData,
        symbol: 'roundRect',
        symbolSize: [px(32), px(18)],
        silent: true,
        z: 9,
        emphasis: { disabled: true },
        itemStyle: { color: '#7c3aed', borderColor: '#ffffff', borderWidth: 1.5 },
        label: {
          show: true,
          position: 'inside',
          color: '#fff',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          formatter: (p) => p.data?.chanLabel || '',
        },
      },
      {
        id: 'chanSell',
        name: '缠论卖点',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanSellData,
        symbol: 'roundRect',
        symbolSize: [px(32), px(18)],
        silent: true,
        z: 9,
        emphasis: { disabled: true },
        itemStyle: { color: '#d97706', borderColor: '#ffffff', borderWidth: 1.5 },
        label: {
          show: true,
          position: 'inside',
          color: '#fff',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          formatter: (p) => p.data?.chanLabel || '',
        },
      },
      {
        id: 'chanBotDiv',
        name: '底背驰（下跌背驰）',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanBotDivData,
        symbol: 'roundRect',
        symbolSize: [px(46), px(18)],
        silent: true,
        z: 10,
        emphasis: { disabled: true },
        itemStyle: { color: '#ecfdf3', borderColor: '#067647', borderWidth: 1.5 },
        label: {
          show: true,
          position: 'inside',
          color: '#067647',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          formatter: (p) => p.data?.divLabel || '',
        },
      },
      {
        id: 'chanTopDiv',
        name: '顶背驰（上涨背驰）',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanTopDivData,
        symbol: 'roundRect',
        symbolSize: [px(46), px(18)],
        silent: true,
        z: 10,
        emphasis: { disabled: true },
        itemStyle: { color: '#fff1f2', borderColor: '#b42318', borderWidth: 1.5 },
        label: {
          show: true,
          position: 'inside',
          color: '#b42318',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          formatter: (p) => p.data?.divLabel || '',
        },
      },
      {
        id: 'chanForecast',
        name: '预测笔',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanForecastData,
        showSymbol: false,
        silent: true,
        z: 8,
        emphasis: { disabled: true },
        lineStyle: { color: '#2563eb', width: px(2), type: 'dashed', opacity: 0.9 },
        itemStyle: { color: '#2563eb' },
        label: { show: false },
      },
      {
        id: 'chanForecastPoint',
        name: '预测笔方向',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanForecastData.slice(1),
        symbol: 'circle',
        symbolSize: px(5),
        silent: true,
        z: 9,
        emphasis: { disabled: true },
        itemStyle: { color: '#2563eb', borderColor: '#ffffff', borderWidth: 1 },
        label: {
          show: true,
          position: 'top',
          formatter: (p) => p.data?.forecastLabel || '',
          color: '#1d4ed8',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          backgroundColor: 'rgba(239, 246, 255, 0.96)',
          borderColor: 'rgba(37, 125, 224, 0.55)',
          borderWidth: 1,
          borderRadius: px(4),
          padding: [px(1), px(5)],
        },
      },
    ],
  };

  state.kGeom = null;
  state.iGeom = { scale, wrapW: el.chartWrap.clientWidth, wrapH };
  chart.setOption(option, { notMerge: true });
  el.chart.setAttribute(
    'aria-label',
    `${m.payload.name} ${m.isSingle ? '分时图' : `${m.dayCount}日分时图`}，乖离信号 ${state.viewSignals.length} 个`,
  );
}

// ---------- K线图 ----------
function klineTooltipFormatter(params) {
  const k = state.kline;
  if (!k || !k.bars.length) return '';
  const first = Array.isArray(params) ? params.find((p) => p.seriesType !== 'scatter' && p.seriesType !== 'custom') : params;
  const idx = first?.dataIndex;
  if (!Number.isInteger(idx) || !k.bars[idx]) return '';
  const [time, open, high, low, close, vol] = k.bars[idx];
  const dec = k.decimal;
  const prev = idx > 0 ? k.bars[idx - 1][4] : open;
  const pct = changePct(close, prev);
  const amp = amplitudePct(high, low, prev);
  const dir = pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
  const maArr = currentKlineMa();
  const maVal = maArr[idx];
  const bias = maVal ? ((close - maVal) / maVal) * 100 : NaN;
  const biasDir = bias > 0 ? 'up' : bias < 0 ? 'down' : 'flat';
  const sig = state.showTradeMarks ? state.viewSignals.find((s) => s.index === idx) : null;
  const box = state.showZones ? (k.boxes || []).find((z) => idx >= z.startIndex && idx <= z.endIndex) : null;
  const chans = state.showChanPoints ? (k.chan || []).filter((p) => p.index === idx) : [];
  const divs = state.showChanDivergences ? (k.chanDivergences || []).filter((d) => d.index === idx) : [];
  const centers =
    state.showChanCenters || state.showChanRegimes
      ? (k.chanCenters || []).filter((c) => idx >= c.startIdx && idx <= c.endIdx)
      : [];
  const seqN = isMinuteKView() && state.showSeq && k.seq ? k.seq[idx] : null;

  let html = `<div class="chart-tip"><div class="tip-time"><span>${time}</span>${seqN ? `<b>当日第 ${seqN} 根</b>` : ''}</div>`;
  html += tipRow(COLORS.price, '开盘', formatPrice(open, dec));
  html += tipRow(COLORS.price, '最高', formatPrice(high, dec));
  html += tipRow(COLORS.price, '最低', formatPrice(low, dec));
  html += tipRow(dir === 'down' ? COLORS.down : COLORS.up, '收盘', formatPrice(close, dec), `<span class="tip-extra ${dir}">${formatSigned(pct, 2, '%')}</span>`);
  html += tipRow(COLORS.flat, '振幅', Number.isFinite(amp) ? formatSigned(amp, 2, '%') : '--', Number.isFinite(amp) ? `<span class="tip-extra flat">${formatPrice(high - low, dec)}</span>` : '');
  html += tipRow(COLORS.flat, '成交量', `${Math.round(vol).toLocaleString('en-US')} 手`);
  html += tipRow(
    COLORS.avg,
    `MA${state.maPeriod}`,
    maVal == null ? '--' : formatPrice(maVal, dec),
    maVal == null ? '' : `<span class="tip-extra ${biasDir}">${formatSigned(bias, 2, '%')}</span>`,
  );
  const md = k.macd;
  if (md && md.dif[idx] != null) {
    const h = md.hist[idx];
    html += '<div class="tip-sep"></div>';
    html += tipRow(COLORS.price, 'DIF', formatPrice(md.dif[idx], dec));
    html += tipRow(COLORS.avg, 'DEA', formatPrice(md.dea[idx], dec));
    html += tipRow(h >= 0 ? COLORS.up : COLORS.down, 'MACD', formatPrice(h, dec));
  }
  if (sig) {
    html += `<div class="tip-note"><span class="mini-tag ${sig.side === 'B' ? 'tag-b' : 'tag-s'}">${sig.side}</span>${sig.side === 'B' ? '买入信号' : '卖出信号'} · 乖离 ${formatSigned(sig.bias, 2, '%')}</div>`;
  }
  if (box) {
    html += `<div class="tip-note"><i class="key-box" aria-hidden="true"></i>重复区间 ${formatPrice(box.low, dec)}–${formatPrice(box.high, dec)}<span class="tip-box">${box.crossings} 次</span></div>`;
  }
  for (const p of chans) {
    html +=
      `<div class="tip-chan"><div class="tip-chan-head"><span class="chan-tag ${p.side === 'B' ? 'buy' : 'sell'}">${p.label}</span>` +
      `缠论${p.side === 'B' ? '买点' : '卖点'} · ${formatPrice(p.price, dec)}</div>` +
      `<p class="tip-chan-reason">${p.reason}</p></div>`;
  }
  for (const d of divs) html += chanDivergenceTooltip(d, dec);
  for (const c of centers) html += chanCenterTooltip(c, dec);
  html += '</div>';
  return html;
}

function buildSeqDataFor(geom, start, spacing, end = geom.totalBars - 1) {
  const { bars, seq, axis, plotH, charW, offsetPx, seqOn, totalBars, labelPad = 2.5 } = geom;
  const data = [];
  if (!seqOn) return data;
  const perPx = (axis.max - axis.min) / plotH;
  const s = Math.max(0, start);
  const e = Math.min(totalBars - 1, end);
  for (let i = s; i <= e; i++) {
    const text = String(seq[i]);
    const need = text.length * charW + labelPad;
    if (spacing + 0.01 < need) continue;
    // 数字放在 K 线最低价正下方：按当前价格轴换算成像素偏移后的价格坐标
    data.push({ value: [bars[i][0], bars[i][3] - offsetPx * perPx, seq[i]] });
  }
  return data;
}

function computeKlineOverlay(g, visStart, visEnd) {
  const { bars, ma, macdData, seq, dec, left, plotWidth, gridTop, plotH, volTop, seqOn, charW, offsetPx, labelPad } = g;
  const axis = computeKlineAxis(bars.slice(visStart, visEnd + 1), ma.slice(visStart, visEnd + 1), dec);
  const mAxis = computeMacdAxis(
    {
      dif: macdData.dif.slice(visStart, visEnd + 1),
      dea: macdData.dea.slice(visStart, visEnd + 1),
      hist: macdData.hist.slice(visStart, visEnd + 1),
    },
    dec,
  );
  let maxVol = 0;
  for (let i = visStart; i <= visEnd; i++) if (bars[i][5] > maxVol) maxVol = bars[i][5];
  const vAxis = computeVolumeAxis(maxVol);
  const visCount = Math.max(1, visEnd - visStart + 1);
  const xOf = (idx) => left + ((idx - visStart + 0.5) / visCount) * plotWidth;
  const yOf = (price) => gridTop + ((axis.max - price) / (axis.max - axis.min)) * plotH;
  const seqGeom = { seqOn, totalBars: bars.length, bars, seq, axis, plotH, plotWidth, charW, offsetPx, labelPad, xOf };
  const seqData = seqOn ? buildSeqDataFor(seqGeom, visStart, plotWidth / visCount, visEnd) : [];
  const seqObstacles = seqOn ? bars.map((b, i) => ({ x: xOf(i), y: yOf(b[3]) + offsetPx })) : [];
  const kScale = g.scale || 1;
  const kPx = (v) => v * kScale;
  const laneOpts = { base: kPx(12), step: kPx(18), gapX: kPx(19), gapY: kPx(17), minY: kPx(10), maxY: volTop - kPx(5) };
  const shownSignals = state.showTradeMarks ? state.viewSignals : [];
  const bOffsets = computeSignalOffsets(shownSignals, 'B', xOf, (s) => yOf(bars[s.index][3]), {
    ...laneOpts,
    extraObstacles: seqObstacles,
  });
  const sOffsets = computeSignalOffsets(shownSignals, 'S', xOf, (s) => yOf(bars[s.index][2]), laneOpts);
  const bData = buildSignalPoints(shownSignals, 'B', (s) => s.time, (s) => bars[s.index][3], bOffsets);
  const sData = buildSignalPoints(shownSignals, 'S', (s) => s.time, (s) => bars[s.index][2], sOffsets);
  const tradeMarkPoints = markPointMap(bData, sData);
  // 缠论买卖点标注：买点标在最低价下方，卖点标在最高价上方
  const chanBuyData = [];
  const chanSellData = [];
  const chanTopDivData = [];
  const chanBotDivData = [];
  if (state.showChanPoints) {
    const ranks = new Map();
    for (const p of state.kline?.chan || []) {
      const bar = bars[p.index];
      if (!bar) continue;
      const key = `${p.index}:${p.side}`;
      const rank = ranks.get(key) || 0;
      ranks.set(key, rank + 1);
      const off = (16 + rank * 20) * kScale;
      const item = {
        value: [bar[0], p.side === 'B' ? bar[3] : bar[2]],
        chanLabel: p.label,
        side: p.side,
        type: p.type,
        symbolOffset: [0, p.side === 'B' ? off : -off],
      };
      (p.side === 'B' ? chanBuyData : chanSellData).push(item);
    }
  }
  if (state.showChanDivergences) {
    const divRanks = new Map();
    for (const d of state.kline?.chanDivergences || []) {
      const bar = bars[d.index];
      if (!bar) continue;
      const key = `${d.index}:${d.side}`;
      const rank = divRanks.get(key) || 0;
      divRanks.set(key, rank + 1);
      const off = (34 + rank * 20) * kScale;
      const item = {
        value: [bar[0], d.price],
        divLabel: d.label,
        side: d.side,
        type: d.type,
        symbolOffset: [0, d.side === 'B' ? off : -off],
      };
      (d.side === 'B' ? chanBotDivData : chanTopDivData).push(item);
    }
  }
  const chanForecast = state.showChanForecast
    ? forecastChanStroke(state.kline?.chanStrokes, bars.length - 1, bars[bars.length - 1]?.[4])
    : null;
  const chanForecastData = chanForecast
    ? buildChanForecastData(chanForecast, bars[chanForecast.startIdx]?.[0], bars[chanForecast.endIdx]?.[0])
    : [];
  return {
    axis,
    mAxis,
    vAxis,
    seqData,
    bData,
    sData,
    tradeMarkPoints,
    chanBuyData,
    chanSellData,
    chanTopDivData,
    chanBotDivData,
    chanForecastData,
  };
}

/** 缩放/平移 K 线后按可见区间重算价格、成交量、MACD 纵轴与标注偏移，避免旧坐标轴裁切或压扁。 */
function rescaleKlineForZoom() {
  const g = state.kGeom;
  if (!g || !state.kZoom || state.view === 'intraday' || !state.kline || !state.kline.bars.length) return;
  const n = g.bars.length;
  const z = state.kZoom;
  let s = n > 1 ? Math.round((z.start / 100) * (n - 1)) : 0;
  let e = n > 1 ? Math.round((z.end / 100) * (n - 1)) : 0;
  s = Math.max(0, Math.min(n - 1, s));
  e = Math.max(s, Math.min(n - 1, e));
  const overlay = computeKlineOverlay(g, s, e);
  state.tradeMarkPoints = overlay.tradeMarkPoints;
  const tradeFocus = buildTradeFocusData(resolveHighlightedTrade());
  chart.setOption({
    yAxis: [
      { min: overlay.axis.min, max: overlay.axis.max, interval: overlay.axis.interval },
      { min: overlay.vAxis.min, max: overlay.vAxis.max, interval: overlay.vAxis.interval },
      { min: overlay.mAxis.min, max: overlay.mAxis.max, interval: overlay.mAxis.interval },
    ],
    series: [
      { id: 'bsig', data: overlay.bData },
      { id: 'ssig', data: overlay.sData },
      { id: 'chanBuy', data: overlay.chanBuyData },
      { id: 'chanSell', data: overlay.chanSellData },
      { id: 'chanTopDiv', data: overlay.chanTopDivData },
      { id: 'chanBotDiv', data: overlay.chanBotDivData },
      { id: 'chanForecast', data: overlay.chanForecastData },
      { id: 'chanForecastPoint', data: overlay.chanForecastData.slice(1) },
      { id: 'seq', data: overlay.seqData },
      { id: 'tradeFocus', data: tradeFocus.scatter },
      { id: 'tradeLink', data: tradeFocus.link },
    ],
  });
}

function renderKlineChart() {
  const k = state.kline;
  if (!k || !k.bars.length) {
    chart.clear();
    state.tradeMarkPoints = null;
    state.kGeom = null;
    return;
  }
  const bars = k.bars;
  const dec = k.decimal;
  const compact = state.compact;
  const isCompactLayout = compact;
  const { left, right } = gridMargins();
  const scale = chartScale();
  const fs = (v) => +(v * scale).toFixed(1);
  const px = (v) => Math.round(v * scale);
  const labels = bars.map((b) => b[0]);
  const seq = k.seq || barSequence(labels);
  const ma = currentKlineMa();
  const boxes = k.boxes || [];
  const macdData = k.macd || macd(k.closes);
  const histData = macdData.hist.map((v) => (v == null ? null : { value: v, itemStyle: { color: v >= 0 ? MACD_UP : MACD_DOWN } }));

  const totalBars = bars.length;
  const plotWidth = Math.max(180, el.chartWrap.clientWidth - left - right);
  const wrapH = el.chartWrap.clientHeight;
  const sliderH = px(14);
  const sliderBottom = isCompactLayout ? 4 : px(8);
  const bottomReserve = (isCompactLayout ? 26 : px(30)) + sliderH + sliderBottom + px(4);
  const gridTop = isCompactLayout ? 18 : px(24);
  const gap1 = isCompactLayout ? 20 : px(24);
  const gap2 = isCompactLayout ? 18 : px(22);
  const availH = Math.max(180, wrapH - gridTop - bottomReserve);
  const volH = Math.max(isCompactLayout ? 22 : px(24), Math.round(availH * (isCompactLayout ? 0.085 : 0.1)));
  const macdH = Math.max(isCompactLayout ? 54 : px(60), Math.round(availH * (isCompactLayout ? 0.2 : 0.22)));
  const plotH = Math.max(100, availH - volH - macdH - gap1 - gap2);
  const volTop = gridTop + plotH + gap1;
  const macdTop = volTop + volH + gap2;

  // K 线序号（仅 1分/5分/30分K）：开启后默认放大到序号清晰可见的最近区间
  const seqOn = state.showSeq && isMinuteKView();
  const fontSeq = (isCompactLayout ? 9 : 10) * scale;
  const charW = fontSeq * 0.58;
  const seqOffsetPx = (isCompactLayout ? 10 : 11) * scale;
  const labelPad = 2.5 * scale;
  let seqDefaultCount = 0;
  if (seqOn) {
    const lastDate = bars[totalBars - 1][0].slice(0, 10);
    let lastDayCount = 0;
    for (let i = totalBars - 1; i >= 0 && bars[i][0].slice(0, 10) === lastDate; i--) lastDayCount++;
    const maxDigits = String(Math.max(1, lastDayCount)).length;
    const targetSpacing = Math.max((isCompactLayout ? 11 : 13) * scale, maxDigits * charW + (isCompactLayout ? 2.8 : 3.5) * scale);
    seqDefaultCount = Math.max(5, Math.min(totalBars, Math.floor(plotWidth / targetSpacing)));
  }
  const defaultCount = seqOn ? seqDefaultCount : isCompactLayout ? Math.min(totalBars, 160) : totalBars;
  const defaultStartIdx = totalBars - defaultCount;
  const defaultStartPct = totalBars > 1 ? (defaultStartIdx / (totalBars - 1)) * 100 : 0;
  const dzStart = state.kZoom ? state.kZoom.start : defaultStartPct;
  const dzEnd = state.kZoom ? state.kZoom.end : 100;
  let visStart = totalBars > 1 ? Math.round((dzStart / 100) * (totalBars - 1)) : 0;
  let visEnd = totalBars > 1 ? Math.round((dzEnd / 100) * (totalBars - 1)) : totalBars - 1;
  visStart = Math.max(0, Math.min(totalBars - 1, visStart));
  visEnd = Math.max(visStart, Math.min(totalBars - 1, visEnd));

  // 坐标轴按当前可见区间计算，放大或开启序号后不会被全量数据范围压扁
  const kGeom = {
    bars,
    ma,
    macdData,
    seq,
    dec,
    left,
    plotWidth,
    gridTop,
    plotH,
    wrapH,
    wrapW: el.chartWrap.clientWidth,
    volTop,
    seqOn,
    charW,
    labelPad,
    scale,
    offsetPx: seqOffsetPx,
  };
  const overlay = computeKlineOverlay(kGeom, visStart, visEnd);
  const {
    axis,
    mAxis,
    vAxis,
    seqData,
    bData,
    sData,
    tradeMarkPoints,
    chanBuyData,
    chanSellData,
    chanTopDivData,
    chanBotDivData,
    chanForecastData,
  } = overlay;
  state.tradeMarkPoints = tradeMarkPoints;
  const tradeFocus = buildTradeFocusData(state.showTradeMarks ? resolveHighlightedTrade() : null);

  const volumeData = bars.map((b) => ({
    value: b[5],
    itemStyle: { color: b[4] >= b[1] ? VOL_UP : VOL_DOWN },
  }));

  const shownBoxes = state.showZones ? boxes : [];
  const markAreaData = shownBoxes.map((z) => {
    const rangeText = `${formatPrice(z.low, dec)}–${formatPrice(z.high, dec)}`;
    return [
      {
        xAxis: z.startTime,
        yAxis: z.low,
        name: `${rangeText} · ${z.crossings}次`,
        itemStyle: {
          color: COLORS.boxFill,
          borderColor: COLORS.boxLine,
          borderWidth: fs(2),
          borderType: 'solid',
          shadowBlur: px(4),
          shadowColor: 'rgba(37, 125, 224, 0.22)',
        },
        label: {
          show: true,
          position: 'top',
          distance: px(4),
          formatter: `{range|${rangeText}}  {count|${z.crossings}次}`,
          rich: {
            range: {
              color: '#1a5eb5',
              fontSize: fs(10.5),
              fontWeight: 700,
              fontFamily: ECHARTS_FONT,
              lineHeight: fs(14),
            },
            count: {
              color: '#667085',
              fontSize: fs(10),
              fontWeight: 600,
              fontFamily: ECHARTS_FONT,
              lineHeight: fs(14),
            },
          },
          backgroundColor: 'rgba(255, 255, 255, 0.96)',
          borderColor: 'rgba(37, 125, 224, 0.55)',
          borderWidth: 1,
          borderRadius: px(10),
          padding: [px(2), px(8)],
          shadowBlur: px(6),
          shadowColor: 'rgba(16, 24, 40, 0.14)',
          shadowOffsetY: px(1),
        },
      },
      { xAxis: z.endTime, yAxis: z.high },
    ];
  });

  const showStrokes = state.showChanStrokes;
  const showSegments = state.showChanSegments;
  const chanLinesRaw =
    showStrokes || showSegments
      ? buildChanLineData(labels, k.chanStrokes, k.chanSegments, totalBars - 1)
      : { strokeLine: [], segLine: [], dots: [] };
  const chanLines = {
    strokeLine: showStrokes ? chanLinesRaw.strokeLine : [],
    segLine: showSegments ? chanLinesRaw.segLine : [],
    dots: showStrokes ? chanLinesRaw.dots : [],
  };
  const chanCenterAreas =
    state.showChanCenters || state.showChanRegimes
      ? buildChanCenterAreas(labels, k.chanCenters, totalBars - 1, dec, fs, px, {
          centersOn: state.showChanCenters,
          regimesOn: state.showChanRegimes,
        })
      : [];

  const scatterBase = {
    type: 'scatter',
    xAxisIndex: 0,
    yAxisIndex: 0,
    symbol: 'roundRect',
    symbolSize: [px(18), px(16)],
    silent: true,
    z: 8,
    emphasis: { disabled: true },
    label: { show: true, color: '#fff', fontSize: fs(10), fontWeight: 700, fontFamily: ECHARTS_FONT },
  };

  const grids = [
    { left, right, top: gridTop, height: plotH },
    { left, right, top: volTop, height: volH },
    { left, right, top: macdTop, height: macdH },
  ];

  const option = {
    animation: false,
    textStyle: { fontFamily: ECHARTS_FONT, color: COLORS.ink },
    grid: grids,
    dataZoom: [
      { type: 'inside', xAxisIndex: [0, 1, 2], start: dzStart, end: dzEnd, minValueSpan: 12 },
      {
        type: 'slider',
        xAxisIndex: [0, 1, 2],
        start: dzStart,
        end: dzEnd,
        height: sliderH,
        bottom: sliderBottom,
        left,
        right,
        showDetail: false,
        brushSelect: false,
        borderColor: 'transparent',
        backgroundColor: '#f3f5f8',
        fillerColor: 'rgba(37, 125, 224, 0.16)',
        handleStyle: { color: '#ffffff', borderColor: '#b9c1cc' },
        moveHandleStyle: { color: '#cfd6df' },
        dataBackground: { lineStyle: { color: '#d5dae1' }, areaStyle: { color: '#eef1f5' } },
        selectedDataBackground: { lineStyle: { color: '#9dbbe6' }, areaStyle: { color: 'rgba(37,125,224,0.12)' } },
      },
    ],
    axisPointer: {
      link: [{ xAxisIndex: 'all' }],
      lineStyle: { color: '#98a2b3', width: 1, type: 'solid' },
      crossStyle: { color: '#98a2b3', width: 1, type: 'solid' },
      label: { backgroundColor: COLORS.ink, color: '#fff', fontSize: fs(11), padding: [px(4), px(6)], borderRadius: px(4) },
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      transitionDuration: 0,
      backgroundColor: '#ffffff',
      borderColor: '#e4e7ec',
      borderWidth: 1,
      padding: 0,
      extraCssText: 'box-shadow: 0 8px 24px rgba(16,24,40,.12); border-radius: 10px;',
      axisPointer: { type: 'cross' },
      formatter: klineTooltipFormatter,
    },
    xAxis: [
      {
        type: 'category',
        gridIndex: 0,
        data: labels,
        boundaryGap: true,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { show: false },
        splitLine: { show: false },
        axisPointer: {
          label: {
            show: true,
            formatter: (p) => String(p.value ?? '').slice(5),
          },
        },
      },
      {
        type: 'category',
        gridIndex: 1,
        data: labels,
        boundaryGap: true,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { show: false },
        splitLine: { show: false },
        axisPointer: { label: { show: false } },
      },
      {
        type: 'category',
        gridIndex: 2,
        data: labels,
        boundaryGap: true,
        axisLine: { show: true, lineStyle: { color: COLORS.axisLine } },
        axisTick: { show: false },
        axisLabel: {
          color: COLORS.axis,
          fontSize: fs(11),
          margin: px(9),
          fontFamily: ECHARTS_FONT,
          interval: 'auto',
          hideOverlap: true,
          formatter: (value) => String(value).slice(5),
        },
        splitLine: { show: false },
        axisPointer: { label: { show: false } },
      },
    ],
    yAxis: [
      {
        type: 'value',
        gridIndex: 0,
        min: axis.min,
        max: axis.max,
        interval: axis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: COLORS.axis,
          fontSize: fs(11),
          margin: px(10),
          fontFamily: ECHARTS_FONT,
          formatter: (value) => formatPrice(value, dec),
        },
        splitLine: { show: true, lineStyle: { color: COLORS.grid, width: 1, type: 'solid' } },
        axisPointer: { label: { show: true, formatter: (p) => formatPrice(Number(p.value), dec) } },
      },
      {
        type: 'value',
        gridIndex: 1,
        min: vAxis.min,
        max: vAxis.max,
        interval: vAxis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: COLORS.axis,
          fontSize: fs(10),
          margin: px(10),
          fontFamily: ECHARTS_FONT,
          formatter: (value) => formatCompact(value),
        },
        splitLine: { show: true, lineStyle: { color: COLORS.grid, width: 1, type: 'solid' } },
        axisPointer: { label: { show: false } },
      },
      {
        type: 'value',
        gridIndex: 2,
        min: mAxis.min,
        max: mAxis.max,
        interval: mAxis.interval,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: COLORS.axis,
          fontSize: fs(10.5),
          margin: px(10),
          fontFamily: ECHARTS_FONT,
          formatter: (value) => formatPrice(Number(value), dec),
        },
        splitLine: { show: true, lineStyle: { color: COLORS.grid, width: 1, type: 'solid' } },
        axisPointer: { label: { show: true, formatter: (p) => formatPrice(Number(p.value), dec) } },
      },
    ],
    series: [
      {
        name: 'K线',
        type: 'candlestick',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: bars.map((b) => [b[1], b[4], b[3], b[2]]),
        itemStyle: { color: '#ffffff', color0: COLORS.down, borderColor: COLORS.up, borderColor0: COLORS.down, borderWidth: 1 },
        barMaxWidth: px(14),
        silent: true,
        emphasis: { disabled: true },
        z: 3,
        markArea: shownBoxes.length
          ? { silent: true, animation: false, z: 1, data: markAreaData, itemStyle: { color: COLORS.boxFill, borderColor: COLORS.boxLine, borderWidth: fs(2) } }
          : undefined,
      },
      {
        name: `MA${state.maPeriod}`,
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: ma,
        showSymbol: false,
        connectNulls: false,
        silent: true,
        lineStyle: { color: COLORS.avg, width: 1.5, cap: 'round', join: 'round' },
        itemStyle: { color: COLORS.avg },
        emphasis: { disabled: true },
        z: 4,
      },
      {
        id: 'chanCenter',
        name: '缠论中枢',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: [],
        silent: true,
        z: 2,
        emphasis: { disabled: true },
        symbolSize: 0,
        markArea: chanCenterAreas.length
          ? { silent: true, animation: false, z: 1, data: chanCenterAreas }
          : undefined,
      },
      {
        id: 'chanStroke',
        name: '缠论笔',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanLines.strokeLine,
        showSymbol: false,
        connectNulls: true,
        silent: true,
        emphasis: { disabled: true },
        z: 5,
        lineStyle: { color: '#475569', width: fs(1.4), opacity: 0.9, cap: 'round', join: 'round' },
        itemStyle: { color: '#475569' },
      },
      {
        id: 'chanSeg',
        name: '缠论线段',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanLines.segLine,
        showSymbol: false,
        connectNulls: true,
        silent: true,
        emphasis: { disabled: true },
        z: 6,
        lineStyle: { color: '#0284c7', width: fs(2.4), opacity: 0.95, cap: 'round', join: 'round' },
        itemStyle: { color: '#0284c7' },
      },
      {
        id: 'chanStrokeDot',
        name: '缠论笔端点',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanLines.dots,
        symbol: 'circle',
        symbolSize: px(5),
        silent: true,
        z: 6,
        emphasis: { disabled: true },
        itemStyle: { color: '#475569', borderColor: '#ffffff', borderWidth: 1 },
      },
      {
        name: '成交量',
        type: 'bar',
        xAxisIndex: 1,
        yAxisIndex: 1,
        data: volumeData,
        barWidth: '62%',
        barMaxWidth: px(16),
        silent: true,
        itemStyle: { borderRadius: [1.5, 1.5, 0, 0] },
        emphasis: { disabled: true },
        z: 2,
      },
      {
        name: 'MACD',
        type: 'bar',
        xAxisIndex: 2,
        yAxisIndex: 2,
        data: histData,
        barWidth: '62%',
        barMaxWidth: px(16),
        silent: true,
        itemStyle: { borderRadius: [1, 1, 0, 0] },
        emphasis: { disabled: true },
        z: 2,
      },
      {
        name: 'DIF',
        type: 'line',
        xAxisIndex: 2,
        yAxisIndex: 2,
        data: macdData.dif,
        showSymbol: false,
        connectNulls: false,
        silent: true,
        lineStyle: { color: COLORS.price, width: 1.5, cap: 'round', join: 'round' },
        itemStyle: { color: COLORS.price },
        emphasis: { disabled: true },
        z: 4,
      },
      {
        name: 'DEA',
        type: 'line',
        xAxisIndex: 2,
        yAxisIndex: 2,
        data: macdData.dea,
        showSymbol: false,
        connectNulls: false,
        silent: true,
        lineStyle: { color: COLORS.avg, width: 1.5, cap: 'round', join: 'round' },
        itemStyle: { color: COLORS.avg },
        emphasis: { disabled: true },
        z: 4,
      },
      {
        id: 'seq',
        name: '序号',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: seqData,
        symbol: 'circle',
        symbolSize: 1,
        silent: true,
        z: 7,
        emphasis: { disabled: true },
        itemStyle: { color: 'rgba(0,0,0,0)' },
        label: {
          show: true,
          position: 'inside',
          formatter: (p) => String(p.value[2]),
          color: COLORS.axis,
          fontSize: fontSeq,
          fontWeight: 600,
          fontFamily: ECHARTS_FONT,
          textBorderColor: 'rgba(255,255,255,0.92)',
          textBorderWidth: 2,
        },
      },
      {
        ...scatterBase,
        id: 'bsig',
        name: 'B信号',
        data: bData,
        itemStyle: { color: COLORS.down, borderColor: '#ffffff', borderWidth: 1.5 },
        label: { ...scatterBase.label, show: true, formatter: 'B' },
      },
      {
        ...scatterBase,
        id: 'ssig',
        name: 'S信号',
        data: sData,
        itemStyle: { color: COLORS.up, borderColor: '#ffffff', borderWidth: 1.5 },
        label: { ...scatterBase.label, show: true, formatter: 'S' },
      },
      {
        id: 'tradeFocus',
        name: '做T定位',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: tradeFocus.scatter,
        symbol: 'roundRect',
        symbolSize: [px(29), px(26)],
        silent: true,
        z: 10,
        emphasis: { disabled: true },
        itemStyle: {
          color: COLORS.highlightFill,
          borderColor: COLORS.highlight,
          borderWidth: px(2.5),
          shadowBlur: px(12),
          shadowColor: COLORS.highlightShadow,
        },
        label: { show: false },
        tooltip: { show: false },
      },
      {
        id: 'tradeLink',
        name: '选中做T连线',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: tradeFocus.link,
        silent: true,
        z: 7,
        showSymbol: false,
        symbol: 'none',
        lineStyle: { color: COLORS.highlight, width: px(2), type: 'dashed', opacity: 0.95 },
        emphasis: { disabled: true },
        tooltip: { show: false },
      },
      {
        id: 'chanBuy',
        name: '缠论买点',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanBuyData,
        symbol: 'roundRect',
        symbolSize: [px(32), px(18)],
        silent: true,
        z: 9,
        emphasis: { disabled: true },
        itemStyle: { color: '#7c3aed', borderColor: '#ffffff', borderWidth: 1.5 },
        label: {
          show: true,
          position: 'inside',
          color: '#fff',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          formatter: (p) => p.data?.chanLabel || '',
        },
      },
      {
        id: 'chanSell',
        name: '缠论卖点',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanSellData,
        symbol: 'roundRect',
        symbolSize: [px(32), px(18)],
        silent: true,
        z: 9,
        emphasis: { disabled: true },
        itemStyle: { color: '#d97706', borderColor: '#ffffff', borderWidth: 1.5 },
        label: {
          show: true,
          position: 'inside',
          color: '#fff',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          formatter: (p) => p.data?.chanLabel || '',
        },
      },
      {
        id: 'chanBotDiv',
        name: '底背驰（下跌背驰）',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanBotDivData,
        symbol: 'roundRect',
        symbolSize: [px(46), px(18)],
        silent: true,
        z: 10,
        emphasis: { disabled: true },
        itemStyle: { color: '#ecfdf3', borderColor: '#067647', borderWidth: 1.5 },
        label: {
          show: true,
          position: 'inside',
          color: '#067647',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          formatter: (p) => p.data?.divLabel || '',
        },
      },
      {
        id: 'chanTopDiv',
        name: '顶背驰（上涨背驰）',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanTopDivData,
        symbol: 'roundRect',
        symbolSize: [px(46), px(18)],
        silent: true,
        z: 10,
        emphasis: { disabled: true },
        itemStyle: { color: '#fff1f2', borderColor: '#b42318', borderWidth: 1.5 },
        label: {
          show: true,
          position: 'inside',
          color: '#b42318',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          formatter: (p) => p.data?.divLabel || '',
        },
      },
      {
        id: 'chanForecast',
        name: '预测笔',
        type: 'line',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanForecastData,
        showSymbol: false,
        silent: true,
        z: 8,
        emphasis: { disabled: true },
        lineStyle: { color: '#2563eb', width: px(2), type: 'dashed', opacity: 0.9 },
        itemStyle: { color: '#2563eb' },
        label: { show: false },
      },
      {
        id: 'chanForecastPoint',
        name: '预测笔方向',
        type: 'scatter',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: chanForecastData.slice(1),
        symbol: 'circle',
        symbolSize: px(5),
        silent: true,
        z: 9,
        emphasis: { disabled: true },
        itemStyle: { color: '#2563eb', borderColor: '#ffffff', borderWidth: 1 },
        label: {
          show: true,
          position: 'top',
          formatter: (p) => p.data?.forecastLabel || '',
          color: '#1d4ed8',
          fontSize: fs(10),
          fontWeight: 700,
          fontFamily: ECHARTS_FONT,
          backgroundColor: 'rgba(239, 246, 255, 0.96)',
          borderColor: 'rgba(37, 125, 224, 0.55)',
          borderWidth: 1,
          borderRadius: px(4),
          padding: [px(1), px(5)],
        },
      },
    ],
  };

  chart.setOption(option, { notMerge: true });
  state.kGeom = kGeom;
  state.kZoom = { start: dzStart, end: dzEnd };
  el.chart.setAttribute(
    'aria-label',
    `${PERIOD_LABEL[state.view]}，乖离信号 ${state.viewSignals.length} 个，重复价格区间 ${boxes.length} 个，缠论买卖点 ${state.kline.chan?.length || 0} 个`,
  );
}

function renderChart() {
  if (state.view === 'intraday') renderIntradayChart();
  else renderKlineChart();
}

function renderAllForCurrentView() {
  updateViewUI();
  renderHeader();
  renderSignals(true);
  renderChart();
  renderMeta();
  updateSimUI();
}

function renderIntradayTick() {
  renderHeader();
  renderSignals(false);
  if (state.view === 'intraday') renderIntradayChart();
  renderMeta();
  updateSimUI();
}

// ---------- 模拟回放 ----------
function stopSim() {
  clearTimeout(state.sim.timer);
  state.sim.timer = null;
  state.sim.active = false;
  state.sim.playing = false;
  state.sim.finished = false;
  state.sim.index = 0;
}

function scheduleSimTick() {
  clearTimeout(state.sim.timer);
  const sim = state.sim;
  if (!sim.active || !sim.playing) return;
  sim.timer = setTimeout(() => {
    const m = state.intra;
    if (!state.sim.active || !state.sim.playing || !m) return;
    const next = Math.min(state.sim.index + 1, m.lastValid);
    state.sim.index = next;
    if (next >= m.lastValid) {
      state.sim.playing = false;
      state.sim.finished = true;
    }
    renderIntradayTick();
    if (state.sim.playing) scheduleSimTick();
  }, 1000 / state.sim.speed);
}

function startOrToggleSim() {
  if (!canSimulate()) return;
  const sim = state.sim;
  const m = state.intra;
  if (!sim.active || sim.finished) {
    clearTimeout(sim.timer);
    sim.active = true;
    sim.playing = true;
    sim.finished = false;
    sim.index = m.firstValid;
    if (m.lastValid <= m.firstValid) {
      sim.playing = false;
      sim.finished = true;
    }
    renderAllForCurrentView();
    if (sim.playing) scheduleSimTick();
  } else {
    sim.playing = !sim.playing;
    if (sim.playing) scheduleSimTick();
    else clearTimeout(sim.timer);
    renderMeta();
    renderHeader();
    updateSimUI();
  }
  syncAlertPoll();
}

function resetSim() {
  clearTimeout(state.sim.timer);
  const wasActive = state.sim.active;
  stopSim();
  if (wasActive) {
    state.signalsDomKey = '';
    renderAllForCurrentView();
    schedulePoll();
  } else {
    updateSimUI();
  }
  syncAlertPoll();
}

// ---------- 数据加载 ----------
/**
 * 统一数据请求：桌面端（Tauri）走 Rust 的 `api_get` 命令，浏览器端走本地 Node 的 /api 接口。
 * 失败时抛出 Error(message)，与 AbortSignal 的取消语义保持一致。
 */
async function apiGet(url, { signal } = {}) {
  const tauri = globalThis.__TAURI__?.core;
  if (typeof tauri?.invoke === 'function') {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let res;
    try {
      res = await tauri.invoke('api_get', { url });
    } catch (err) {
      throw new Error(typeof err === 'string' ? err : err?.message || '请求失败');
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!res || res.ok !== true) throw new Error(res?.error || `请求失败（HTTP ${res?.status ?? 502}）`);
    return res.data;
  }
  const res = await fetch(url, { signal, cache: 'no-store' });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // 非 JSON 响应按失败处理
  }
  if (!res.ok || !data) throw new Error(data?.error || `请求失败（HTTP ${res.status}）`);
  return data;
}

function clearLoading() {
  state.loading = false;
  state.switching = false;
  el.chartWrap.classList.remove('is-loading');
}

function showEmptyIntradayOverlay() {
  chart.clear();
  setOverlay({
    show: true,
    loading: false,
    title: '暂无分时数据',
    detail: '当前没有可展示的分时成交，可能尚未开盘、停牌或当日无成交。',
    retry: false,
  });
}

async function loadDates(rawCode, symbol) {
  try {
    const data = await apiGet(`/api/dates?code=${encodeURIComponent(rawCode)}`);
    if (!data || state.symbol !== symbol) return;
    state.dates = data.dates || [];
    populateDates(state.dates);
    updateViewUI();
  } catch {
    // 历史日期列表失败不影响主流程
  }
}

async function loadStock(rawInput) {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  clearTimeout(state.sim.timer);
  clearAlertPoll();
  state.abort?.abort();
  const abort = new AbortController();
  state.abort = abort;
  const seq = ++state.reqSeq;
  stopSim();
  state.switching = true;
  renderAlerts();
  el.chartWrap.classList.add('is-loading');
  el.chartMeta.textContent = '正在加载…';
  if (state.intra && !state.intra.empty) {
    el.chartOverlay.hidden = true;
  } else {
    setOverlay({ show: true, loading: true, title: '正在获取行情…', detail: rawInput });
    el.statusPill.className = 'status-pill';
    el.statusText.textContent = '加载中';
  }
  updateViewUI();
  updateSimUI();

  try {
    const payload = await apiGet(`/api/intraday?code=${encodeURIComponent(rawInput)}`, { signal: abort.signal });
    if (seq !== state.reqSeq) return;

    state.symbol = payload.symbol;
    state.code = payload.code;
    state.highlightedTrade = null;
    state.view = 'intraday';
    state.range = '1d';
    state.histDate = null;
    state.dates = [];
    state.quote = payload;
    state.alertQuote = null;
    state.intra = buildIntradayModel(payload, '1d');
    attachIntradayChan(state.intra);
    state.intraMacd = null;
    state.kline = null;
    state.kZoom = null;
    state.kGeom = null;
    state.viewSignals = [];
    state.signalsDomKey = '';
    state.connected = true;
    state.abort = null;
    state.updatedAt = clockNow();
    clearLoading();
    applyLivePriceFromPayload(payload, Date.now());
    el.codeInput.classList.remove('invalid');
    el.chartOverlay.hidden = true;
    const url = new URL(location.href);
    url.searchParams.set('code', rawInput.trim());
    history.replaceState(null, '', url);
    saveLastStock(rawInput);
    rememberStock(payload, rawInput);
    populateDates([]);
    loadDates(rawInput.trim(), payload.symbol);
    renderAlerts();
    renderAllForCurrentView();
    if (state.intra.empty) showEmptyIntradayOverlay();
    schedulePoll();
    syncAlertPoll();
  } catch (err) {
    if (abort.signal.aborted || seq !== state.reqSeq) return;
    clearLoading();
    if (state.symbol && state.intra) {
      el.codeInput.classList.add('invalid');
      showToast(err.message || '加载失败，请稍后重试');
      updateViewUI();
      updateSimUI();
      renderHeader();
      renderMeta();
      schedulePoll(1500);
    } else {
      state.abort = null;
      state.connected = false;
      el.codeInput.classList.add('invalid');
      el.statusPill.className = 'status-pill';
      el.statusText.textContent = '加载失败';
      setOverlay({ show: true, loading: false, title: '行情加载失败', detail: err.message || '请稍后重试', retry: true });
      renderSignals(true);
      renderMeta();
      updateViewUI();
      updateSimUI();
    }
    renderAlerts();
    syncAlertPoll();
  }
}

async function loadView({ silent = false } = {}) {
  if (!state.symbol) return;
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  state.abort?.abort();
  const abort = new AbortController();
  state.abort = abort;
  const seq = ++state.reqSeq;

  let kind;
  let url;
  if (state.view === 'intraday') {
    kind = 'intraday';
    const params = new URLSearchParams({ code: state.symbol });
    if (state.range === 'date' && state.histDate) params.set('date', state.histDate);
    else if (state.range === '5d') params.set('range', '5d');
    else if (state.range === '10d') params.set('range', '10d');
    url = `/api/intraday?${params.toString()}`;
  } else {
    kind = 'kline';
    url = `/api/kline?code=${encodeURIComponent(state.symbol)}&period=${encodeURIComponent(state.view)}`;
  }

  if (!silent) {
    state.loading = true;
    el.chartWrap.classList.add('is-loading');
    el.chartMeta.textContent = '正在加载…';
    if (!el.chartOverlay.hidden) {
      setOverlay({ show: true, loading: true, title: '正在获取行情…', detail: state.code || state.symbol });
    }
    updateGrainNote();
    updateSimUI();
  }

  try {
    const payload = await apiGet(url, { signal: abort.signal });
    if (seq !== state.reqSeq) return;

    state.loading = false;
    state.abort = null;
    state.connected = true;
    state.updatedAt = clockNow();
    el.chartWrap.classList.remove('is-loading');
    el.chartOverlay.hidden = true;

    if (kind === 'intraday') {
      if (state.view !== 'intraday') return;
      stopSim();
      const key = state.range === 'date' ? `date:${state.histDate}` : state.range;
      state.intra = buildIntradayModel(payload, state.range);
      attachIntradayChan(state.intra);
      if (key === '1d') {
        state.quote = payload;
        state.alertQuote = null;
        applyLivePriceFromPayload(payload, Date.now());
      }
      state.signalsDomKey = '';
      renderAllForCurrentView();
      if (state.intra.empty) showEmptyIntradayOverlay();
    } else {
      if (state.view === 'intraday') return;
      if (!silent) state.kZoom = null;
      const bars = payload.bars || [];
      const closes = bars.map((b) => b[4]);
      const decimal = payload.decimal ?? state.quote?.decimal ?? 2;
      const chan = analyzeChan(bars, { decimals: decimal });
      state.kline = {
        payload,
        bars,
        closes,
        decimal,
        boxes: detectPriceZones(bars),
        chan: chan.points,
        chanStrokes: chan.strokes,
        chanSegments: chan.segments,
        chanCenters: chan.centers,
        chanDivergences: chan.divergences || [],
        macd: macd(closes),
        seq: barSequence(bars.map((b) => b[0])),
      };
      state.signalsDomKey = '';
      renderAllForCurrentView();
      if (!bars.length) {
        chart.clear();
        setOverlay({ show: true, loading: false, title: '暂无K线数据', detail: '当前周期没有可展示的K线。', retry: false });
      }
    }
    renderAlerts();
    schedulePoll();
    syncAlertPoll();
  } catch (err) {
    if (abort.signal.aborted || seq !== state.reqSeq) return;
    state.loading = false;
    state.abort = null;
    el.chartWrap.classList.remove('is-loading');
    if (silent) {
      state.connected = false;
      renderMeta();
      renderHeader();
      updateSimUI();
      schedulePoll(5000);
    } else {
      state.connected = false;
      setOverlay({ show: true, loading: false, title: '行情加载失败', detail: err.message || '请稍后重试', retry: true });
      renderHeader();
      renderMeta();
      updateGrainNote();
      updateSimUI();
      schedulePoll(5000);
    }
    syncAlertPoll();
  }
}

function schedulePoll(delay) {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  if (!state.symbol || document.hidden) return;
  if (state.view === 'intraday' && state.range === 'date') return;
  if (state.view === 'intraday' && state.sim.active) return;
  let wait = delay;
  if (wait == null) {
    if (isLiveClock()) {
      if (state.view === 'intraday') wait = state.range === '1d' ? 3000 : 6000;
      else wait = 8000;
    } else {
      wait = 60000;
    }
  }
  state.pollTimer = setTimeout(() => {
    if (document.hidden) return;
    if (state.view === 'intraday' && state.sim.active) return;
    loadView({ silent: true });
  }, wait);
}

// ---------- 参数变化 ----------
function onParamChanged(key) {
  updateViewUI();
  const isIntra = state.view === 'intraday';
  if (isIntra && key === 'intraBias') {
    state.signalsDomKey = '';
    renderSignals(true);
    if (state.intra && !state.intra.empty) renderIntradayChart();
    renderHeader();
    renderMeta();
    updateSimUI();
  } else if (!isIntra && (key === 'klineBias' || key === 'maPeriod')) {
    state.signalsDomKey = '';
    renderSignals(true);
    if (state.kline && state.kline.bars.length) renderKlineChart();
  }
}

function bindThresholdInput(input, key, { allowEmpty = false } = {}) {
  // 输入过程中 apply 触发全量信号重算 + 图表重绘 + localStorage 写入，
  // 输入法逐键触发会导致连续多次重绘，故对 input 事件做 200ms 防抖；blur / Enter 立即生效。
  let pendingApply = 0;
  const cancelPending = () => {
    clearTimeout(pendingApply);
    pendingApply = 0;
  };
  const read = () => {
    if (input.validity?.badInput) return { valid: false, value: null };
    const raw = input.value.trim();
    if (allowEmpty && raw === '') return { valid: true, value: null };
    const val = normalizeBias(raw);
    return { valid: val !== null, value: val };
  };
  const apply = (val) => {
    if (val === state[key]) return;
    state[key] = val;
    saveSettings();
    onParamChanged(key);
  };
  input.addEventListener('input', () => {
    const res = read();
    input.classList.toggle('invalid', !res.valid);
    input.setAttribute('aria-invalid', String(!res.valid));
    if (!res.valid) {
      cancelPending();
      return;
    }
    cancelPending();
    pendingApply = setTimeout(() => {
      pendingApply = 0;
      apply(res.value);
    }, 200);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      input.blur();
    }
  });
  input.addEventListener('blur', () => {
    cancelPending();
    const res = read();
    let val = res.value;
    if (!res.valid) {
      showToast(`乖离阈值请输入 ${MIN_BIAS}–${MAX_BIAS} 之间的数字`);
      val = state[key];
    }
    input.classList.remove('invalid');
    input.removeAttribute('aria-invalid');
    input.value = val == null ? '' : val.toFixed(2);
    apply(val);
  });
}

function onPositionChanged() {
  updatePositionUI();
  state.signalsDomKey = '';
  renderSignals(true);
  if (state.view === 'intraday') {
    if (state.intra && !state.intra.empty) renderIntradayChart();
  } else if (state.kline && state.kline.bars.length) {
    renderKlineChart();
  }
}

function bindMoneyInput(input, key, { min, label }) {
  // 与 bindThresholdInput 相同的 200ms 输入防抖：避免逐键触发全量重算 + localStorage 写入
  let pendingApply = 0;
  const cancelPending = () => {
    clearTimeout(pendingApply);
    pendingApply = 0;
  };
  const apply = (val) => {
    if (val === state[key]) return;
    state[key] = val;
    saveSettings();
    onPositionChanged();
  };
  input.addEventListener('input', () => {
    const val = normalizeMoney(input.value, { min });
    const invalid = val === null;
    input.classList.toggle('invalid', invalid);
    input.setAttribute('aria-invalid', String(invalid));
    if (invalid) {
      cancelPending();
      return;
    }
    cancelPending();
    pendingApply = setTimeout(() => {
      pendingApply = 0;
      apply(val);
    }, 200);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      input.blur();
    }
  });
  input.addEventListener('blur', () => {
    cancelPending();
    let val = normalizeMoney(input.value, { min });
    if (val === null) {
      showToast(
        `${label}输入无效，请输入${min > 0 ? `不小于 ${min.toLocaleString('en-US')} 元` : '不小于 0 元'}且不超过 1 万亿的数字`,
      );
      val = state[key];
    }
    input.classList.remove('invalid');
    input.removeAttribute('aria-invalid');
    input.value = String(val);
    apply(val);
  });
}

// ---------- 事件绑定 ----------
el.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const raw = el.codeInput.value.trim();
  if (!raw) {
    el.codeInput.focus();
    showToast('请输入股票代码');
    return;
  }
  loadStock(raw);
});

el.codeInput.addEventListener('input', () => el.codeInput.classList.remove('invalid'));

bindThresholdInput(el.intraBiasInput, 'intraBias', { allowEmpty: true });
bindThresholdInput(el.klineBiasInput, 'klineBias', { allowEmpty: true });
bindMoneyInput(el.basePosInput, 'basePosition', { min: 0, label: '底仓' });
bindMoneyInput(el.perTradeInput, 'perTrade', { min: MIN_TRADE_AMOUNT, label: '单次T金额' });

for (const direction of ALERT_DIRECTIONS) {
  const { input, badge } = alertDirectionNodes[direction];
  input.addEventListener('focus', () => {
    if (state.alertSound) primeAlertAudio();
  });
  input.addEventListener('input', () => {
    input.classList.remove('invalid');
    input.removeAttribute('aria-invalid');
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      input.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      renderAlerts();
      input.blur();
    }
  });
  input.addEventListener('blur', () => handleAlertCommit(direction));
  badge.addEventListener('click', () => tryRearmAlert(direction));
}
el.alertSoundBtn.addEventListener('click', toggleAlertSound);
el.alertFoldBtn.addEventListener('click', toggleAlertFold);

el.maSelect.addEventListener('change', () => {
  const next = Number(el.maSelect.value) || 20;
  if (next === state.maPeriod) return;
  state.maPeriod = next;
  saveSettings();
  onParamChanged('maPeriod');
});

el.viewTabs.addEventListener('click', (e) => {
  const btn = e.target.closest('.view-tab');
  if (!btn || btn.disabled) return;
  const view = btn.dataset.view;
  if (view === state.view) return;
  clearTimeout(state.sim.timer);
  stopSim();
  state.view = view;
  state.highlightedTrade = null;
  state.kZoom = null;
  state.kGeom = null;
  state.signalsDomKey = '';
  updateViewUI();
  renderHeader();
  updateSimUI();
  loadView({ silent: false });
});

el.rangeTabs.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn || btn.disabled) return;
  const range = btn.dataset.range;
  if (state.range === range) return;
  stopSim();
  state.range = range;
  state.highlightedTrade = null;
  state.histDate = null;
  state.signalsDomKey = '';
  updateViewUI();
  updateSimUI();
  loadView({ silent: false });
});

el.dateSelect.addEventListener('change', () => {
  const value = el.dateSelect.value;
  const prevRange = state.range;
  const prevDate = state.histDate;
  if (value) {
    state.range = 'date';
    state.histDate = value;
  } else {
    state.range = '1d';
    state.histDate = null;
  }
  if (state.range === prevRange && state.histDate === prevDate) return;
  state.highlightedTrade = null;
  stopSim();
  state.signalsDomKey = '';
  updateViewUI();
  updateSimUI();
  loadView({ silent: false });
});

el.simBtn.addEventListener('click', startOrToggleSim);
el.simResetBtn.addEventListener('click', resetSim);
el.exportCsvBtn.addEventListener('click', exportTradesCsv);
el.shareBtn.addEventListener('click', copyShareLink);
el.updateBtn.addEventListener('click', checkForUpdate);
el.speedSelect.addEventListener('change', () => {
  state.sim.speed = Number(el.speedSelect.value) || 1;
  if (state.sim.active && state.sim.playing) scheduleSimTick();
  renderMeta();
  saveSettings();
});

el.retryBtn.addEventListener('click', () => {
  if (state.symbol) loadView({ silent: false });
  else loadStock(el.codeInput.value.trim() || '600519');
});

el.seqToggle.addEventListener('click', () => {
  if (!isMinuteKView()) return;
  state.showSeq = !state.showSeq;
  state.kZoom = null;
  updateViewUI();
  if (state.kline && state.kline.bars.length) renderKlineChart();
});

function onOverlayToggleChanged() {
  saveSettings();
  updateViewUI();
  if (state.view === 'intraday') {
    if (state.intra && !state.intra.empty) renderIntradayChart();
  } else if (state.kline && state.kline.bars.length) {
    renderKlineChart();
  }
}

el.tradeMarkToggle.addEventListener('click', () => {
  state.showTradeMarks = !state.showTradeMarks;
  onOverlayToggleChanged();
});

el.zoneToggle.addEventListener('click', () => {
  if (state.view === 'intraday') return;
  state.showZones = !state.showZones;
  onOverlayToggleChanged();
});

for (const [key, elKey] of CHAN_TOGGLE_FIELDS) {
  el[elKey].addEventListener('click', () => {
    state[key] = !state[key];
    onOverlayToggleChanged();
  });
}

el.fullscreenBtn.addEventListener('click', () => {
  if (state.fullscreen) exitChartFullscreen();
  else enterChartFullscreen();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.fullscreen) {
    e.preventDefault();
    exitChartFullscreen();
    return;
  }
  // ←/→ 在最近查看列表中循环切换上一只/下一只标的；输入类控件聚焦时不拦截
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const target = e.target;
  if (target instanceof HTMLElement) {
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
  }
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  switchRecentStock(e.key === 'ArrowRight' ? 1 : -1);
  e.preventDefault();
});

document.addEventListener('fullscreenchange', () => {
  // 浏览器原生全屏被 Esc 等方式退出时，同步退出整屏布局
  if (!isTauriRuntime() && state.fullscreen && !document.fullscreenElement) {
    state.fullscreen = false;
    applyFullscreenUI();
    afterFullscreenLayout();
  }
});

el.signalList.addEventListener('click', (e) => {
  const item = e.target.closest('.trade-item.is-clickable');
  if (item) activateTradeItem(item);
});

el.signalList.addEventListener('keydown', (e) => {
  // Ctrl/Cmd+C 复制聚焦的明细卡片文本（卡片无选区时才接管，不影响正常选择复制）
  if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
    const card = e.target.closest?.('.trade-item.is-clickable');
    if (card && !String(getSelection())) {
      e.preventDefault();
      copyTradeItemText(card);
    }
    return;
  }
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const item = e.target.closest('.trade-item.is-clickable');
  if (!item) return;
  e.preventDefault();
  activateTradeItem(item);
});

/** 按明细卡片上的两个信号键找回对应做T记录并复制为纯文本。 */
async function copyTradeItemText(card) {
  const trades = state.lastTradePairs?.trades || [];
  const t = trades.find(
    (x) => signalKey(x.first) === card.dataset.firstKey && signalKey(x.second) === card.dataset.secondKey,
  );
  if (!t) return;
  const text = formatTradeText(t, state.lastTradeDec);
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已复制第${t.seq}次做T明细`);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    showToast(ok ? `已复制第${t.seq}次做T明细` : '复制失败，请手动选择文本复制');
  }
}

el.prevStock.addEventListener('click', () => switchRecentStock(-1));
el.nextStock.addEventListener('click', () => switchRecentStock(1));

el.recentList.addEventListener('click', (e) => {
  const del = e.target.closest('.recent-del');
  if (del) {
    const chip = del.closest('.recent-chip');
    if (chip?.dataset.symbol) removeRecent(chip.dataset.symbol);
    return;
  }
  const chip = e.target.closest('.recent-chip');
  if (!chip) return;
  const raw = chip.dataset.raw || chip.dataset.symbol;
  el.codeInput.value = raw;
  loadStock(raw);
});

// 右键最近查看标签直接移除该标的（与点 × 删除等价），不必先移开再找按钮
el.recentList.addEventListener('contextmenu', (e) => {
  const chip = e.target.closest('.recent-chip');
  if (!chip?.dataset.symbol) return;
  e.preventDefault();
  removeRecent(chip.dataset.symbol);
});

el.recentClear.addEventListener('click', () => {
  state.recent = [];
  saveRecent();
  renderRecent();
});

chart.on('datazoom', (e) => {
  const b = (e.batch && e.batch[0]) || e;
  let start = b.start;
  let end = b.end;
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    const dz = chart.getOption().dataZoom;
    const z = Array.isArray(dz) ? dz[0] : null;
    if (z) {
      start = z.start;
      end = z.end;
    }
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return;
  state.kZoom = { start, end };
  if (state.view !== 'intraday' && state.kGeom) {
    cancelAnimationFrame(state.kRescaleRaf || 0);
    state.kRescaleRaf = requestAnimationFrame(rescaleKlineForZoom);
  }
});

const resizeObserver = new ResizeObserver(() => {
  cancelAnimationFrame(state.resizeRaf);
  state.resizeRaf = requestAnimationFrame(() => {
    const w = el.chartWrap.clientWidth;
    const h = el.chartWrap.clientHeight;
    const compact = w < 600;
    chart.resize();
    if (compact !== state.compact) {
      state.compact = compact;
      if (state.view === 'intraday') {
        if (state.intra && !state.intra.empty) renderIntradayChart();
      } else if (state.kline && state.kline.bars.length) {
        renderKlineChart();
      }
    } else if (state.view === 'intraday') {
      // 窗口放大/整屏时按新的宽度比例重算字号与边距；高度变化较大时重算标注避让
      const ig = state.iGeom;
      if (state.intra && !state.intra.empty && ig && (Math.abs(chartScale() - ig.scale) > 0.005 || Math.abs(h - ig.wrapH) > 24)) {
        renderIntradayChart();
      }
    } else if (
      state.kline &&
      state.kline.bars.length &&
      state.kGeom &&
      (Math.abs(h - state.kGeom.wrapH) > 1 || Math.abs(w - (state.kGeom.wrapW || w)) > 1)
    ) {
      // K 线的序号/标注偏移依赖像素尺寸，窗口尺寸变化后按当前缩放窗口重绘
      renderKlineChart();
    }
  });
});
resizeObserver.observe(el.chartWrap);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
    clearTimeout(state.indexTimer);
    state.indexTimer = null;
    clearAlertPoll();
    syncAlertPoll();
    return;
  }
  clearAlertPoll();
  if (state.symbol && !state.switching && !(state.view === 'intraday' && state.sim.active)) {
    loadView({ silent: true });
  }
  syncAlertPoll();
  resumeIndices();
});

// ---------- 启动 ----------
function bootstrap() {
  const saved = loadSettings();
  const ib = saved.intraBias == null ? null : normalizeBias(saved.intraBias);
  state.intraBias = ib ?? null;
  el.intraBiasInput.value = state.intraBias == null ? '' : state.intraBias.toFixed(2);
  const kb = saved.klineBias == null ? null : normalizeBias(saved.klineBias);
  state.klineBias = kb ?? null;
  el.klineBiasInput.value = state.klineBias == null ? '' : state.klineBias.toFixed(2);
  const ma = Number(saved.maPeriod);
  state.maPeriod = [5, 10, 20, 60, 180, 365].includes(ma) ? ma : 20;
  el.maSelect.value = String(state.maPeriod);
  const savedSpeed = Number(saved.simSpeed);
  state.sim.speed = [1, 2, 4, 8, 16].includes(savedSpeed) ? savedSpeed : 4;
  el.speedSelect.value = String(state.sim.speed);
  const bp = normalizeMoney(saved.basePosition, { min: 0 });
  state.basePosition = bp ?? DEFAULT_BASE_POSITION;
  el.basePosInput.value = String(state.basePosition);
  const pt = normalizeMoney(saved.perTrade, { min: MIN_TRADE_AMOUNT });
  state.perTrade = pt ?? DEFAULT_PER_TRADE;
  el.perTradeInput.value = String(state.perTrade);
  state.showTradeMarks = saved.showTradeMarks !== false;
  state.showZones = saved.showZones !== false;
  state.alertSound = saved.alertSound !== false;
  state.alertCollapsed = saved.alertCollapsed === true;
  const legacyChan = saved.showChan !== false;
  for (const [key] of CHAN_TOGGLE_FIELDS) {
    state[key] = typeof saved[key] === 'boolean' ? saved[key] : legacyChan;
  }

  const params = new URLSearchParams(location.search);
  const initial = resolveInitialStock(params.get('code'), loadLastStock());
  el.codeInput.value = initial;
  state.compact = el.chartWrap.clientWidth < 600;
  state.alerts = loadPriceAlerts();
  state.recent = loadRecent();
  renderRecent();
  renderAlerts();
  updatePositionUI();

  updateViewUI();
  updateSimUI();
  renderSignals(true);
  loadIndices();
  loadStock(initial);
}

bootstrap();
