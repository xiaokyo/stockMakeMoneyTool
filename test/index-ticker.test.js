import test from 'node:test';
import assert from 'node:assert/strict';
import { createIndexTicker } from '../public/index-ticker.js';
import { formatPrice, formatSigned } from '../public/calc.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 真实行情快照节选：前 6 个为 A 股指数，后 5 个为海外指数。 */
const QUOTES = [
  ['sh000001', '上证指数', '2026-12-23', 3578.6268, -0.6780519233471035],
  ['sz399001', '深证成指', '2026-12-23', 10437.285, -1.7331660856211437],
  ['sz399006', '创业板指', '2026-12-23', 2227.326, -2.5172856591396724],
  ['sh000300', '沪深300', '2026-12-23', 3929.449, -0.6849353153435125],
  ['sh000688', '科创50', '2026-12-23', 1246.213, -2.6661404559335344],
  ['bj899050', '北证50', '2026-12-23', 781.823, -2.8396628195552753],
  ['usDJIA', '道琼斯', '2026-12-23', 49781.2305, -0.04],
  ['usNDX', '纳斯达克', '2026-12-23', 24745.9796, -1.08],
  ['usSPX', '标普500', '2026-12-23', 7318.0698, -0.42],
  ['jpN225', '日经225', '2026-12-23', 60196.41, -1.34],
  ['krKS11', '韩国KOSPI', '2026-12-23', 5223.44, 0.97],
];

function makeSnapshot() {
  return {
    date: '2026-12-23',
    items: QUOTES.map(([symbol, name, date, price, pct]) => ({
      symbol,
      code: symbol.slice(2),
      market: symbol.slice(0, 2),
      name,
      date,
      price,
      pct,
      change: (price * pct) / (100 + pct),
    })),
  };
}

/** 模拟 HTML 元素：className / hidden 为可写属性。 */
class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.className = '';
    this.title = '';
    this.hidden = false;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this._textContent = '';
  }

  get textContent() {
    return this._textContent;
  }

  set textContent(value) {
    this._textContent = String(value);
  }

  append(...nodes) {
    for (const node of nodes) {
      if (typeof node !== 'string') this.children.push(node);
    }
  }

  replaceChildren(...nodes) {
    this.children = nodes.filter((node) => typeof node !== 'string');
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  click() {
    for (const listener of this.listeners.get('click') || []) {
      listener({ type: 'click', target: this, currentTarget: this });
    }
  }
}

/**
 * 模拟真实 SVGElement：className 是只读 getter（只能通过 setAttribute('class') 修改），
 * 也没有 HTMLElement 的 hidden 属性访问器（hidden 特性只能通过 setAttribute/removeAttribute 操作）。
 */
class FakeSvgElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = new Map();
    this.innerHTML = '';
  }

  get className() {
    return this.attributes.get('class') || '';
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }
}

function setup() {
  const document = {
    createElement: (tagName) => new FakeElement(tagName),
    createElementNS: (namespace, tagName) => {
      assert.equal(namespace, SVG_NS);
      return new FakeSvgElement(tagName);
    },
  };
  const container = new FakeElement('div');
  const selected = [];
  const ticker = createIndexTicker({ document, container, onSelect: (symbol) => selected.push(symbol) });
  return { document, container, selected, ticker };
}

test('指数快照完整渲染 11 个指数，SVG 时钟通过 class 特性设置样式', () => {
  const { container, ticker } = setup();
  assert.doesNotThrow(() => ticker.render(makeSnapshot()));
  assert.equal(container.children.length, QUOTES.length);
  for (let i = 0; i < QUOTES.length; i++) {
    const [symbol, name, , price, pct] = QUOTES[i];
    const row = container.children[i];
    const [clock, nameNode, pctNode] = row.children;
    assert.equal(nameNode.textContent, name);
    assert.equal(pctNode.textContent, formatSigned(pct, 2, '%'));
    assert.equal(pctNode.className, `idx-pct ${pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat'}`);
    assert.equal(clock.getAttribute('class'), 'icon idx-clock');
    assert.equal(clock.getAttribute('aria-hidden'), 'true');
    assert.match(clock.innerHTML, /#i-clock/);
    assert.equal(row.title, `${name} ${formatPrice(price, 2)} ${formatSigned(pct, 2, '%')} · 2026-12-23${symbol.startsWith('us') || symbol.startsWith('jp') || symbol.startsWith('kr') ? '' : ' · 点击查看该指数'}`);
  }
});

test('仅海外指数显示时钟图标，A 股指数隐藏时钟', () => {
  const { container, ticker } = setup();
  ticker.render(makeSnapshot());
  for (let i = 0; i < QUOTES.length; i++) {
    const [symbol] = QUOTES[i];
    const aShare = /^(sh|sz|bj)/.test(symbol);
    const row = container.children[i];
    const [clock] = row.children;
    assert.equal(Object.hasOwn(clock, 'hidden'), false, `${symbol}: 不应给 SVG 元素挂 hidden 普通属性`);
    assert.equal(clock.hasAttribute('hidden'), aShare, `${symbol}: hidden 特性状态不正确`);
    assert.equal(row.className, `idx-item${aShare ? ' is-clickable' : ''}`);
  }
});

test('点击指数使用最新快照且只响应 A 股指数', () => {
  const { container, selected, ticker } = setup();
  ticker.render(makeSnapshot());
  container.children[0].click();
  assert.deepEqual(selected, ['sh000001']);
  container.children[6].click();
  assert.deepEqual(selected, ['sh000001'], '海外指数不可点击');

  const updated = makeSnapshot();
  [updated.items[0], updated.items[3]] = [updated.items[3], updated.items[0]];
  ticker.render(updated);
  assert.equal(container.children.length, QUOTES.length, '同数量刷新不重建节点');
  assert.equal(container.children[0].children[1].textContent, '沪深300');
  assert.equal(container.children[3].children[1].textContent, '上证指数');
  container.children[0].click();
  assert.deepEqual(selected, ['sh000001', 'sh000300'], '点击应读取刷新后的行情项');
});

test('空快照和恢复后提示与指数条正确切换', () => {
  const { container, ticker } = setup();
  ticker.render({ date: '', items: [] });
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0].className, 'ticker-empty');
  assert.equal(container.children[0].textContent, '指数行情暂不可用');

  ticker.render(makeSnapshot());
  assert.equal(container.children.length, QUOTES.length);
  ticker.showMessage('加载中…');
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0].textContent, '加载中…');
  ticker.render(makeSnapshot());
  assert.equal(container.children.length, QUOTES.length);
});

test('指数数量变化时重建失败不会清空已有指数条', () => {
  const { container, document, ticker } = setup();
  ticker.render(makeSnapshot());
  const createSvg = document.createElementNS;
  document.createElementNS = () => {
    throw new Error('boom');
  };
  const smaller = makeSnapshot();
  smaller.items = smaller.items.slice(0, 10);
  assert.throws(() => ticker.render(smaller), /boom/);
  assert.equal(container.children.length, QUOTES.length, '原有指数条应完整保留');
  document.createElementNS = createSvg;
  ticker.render(makeSnapshot());
  assert.equal(container.children.length, QUOTES.length);
});
