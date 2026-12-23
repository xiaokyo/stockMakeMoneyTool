import { formatPrice, formatSigned } from './calc.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const A_SHARE_SYMBOL = /^(sh|sz|bj)/;

/**
 * 顶部主要指数条渲染器。
 *
 * 节点只在数量变化时重建，定时刷新仅更新文本与样式；
 * 事件处理读取最近一次快照，避免闭包持有旧行情或未声明的循环变量。
 */
export function createIndexTicker({ document, container, onSelect = () => {} }) {
  let nodes = null;
  let items = [];

  function showMessage(message) {
    const span = document.createElement('span');
    span.className = 'ticker-empty';
    span.textContent = message;
    container.replaceChildren(span);
    nodes = null;
    items = [];
  }

  function buildNode(_item, index) {
    const wrap = document.createElement('span');
    wrap.className = 'idx-item';
    const clock = document.createElementNS(SVG_NS, 'svg');
    // SVGElement.className 是只读的 SVGAnimatedString，必须通过属性设置 class。
    clock.setAttribute('class', 'icon idx-clock');
    clock.setAttribute('aria-hidden', 'true');
    clock.setAttribute('hidden', '');
    clock.innerHTML = '<use href="#i-clock"></use>';
    const name = document.createElement('span');
    name.className = 'idx-name';
    const pct = document.createElement('span');
    pct.className = 'idx-pct';
    wrap.append(clock, name, pct);
    // A 股指数可点击：直接在主图加载该指数的分时 / K 线（海外指数不支持行情接口，不可点）
    wrap.addEventListener('click', () => {
      const cur = items[index];
      if (!cur || !A_SHARE_SYMBOL.test(cur.symbol || '')) return;
      onSelect(cur.symbol);
    });
    return { wrap, name, pct, clock };
  }

  function render(snapshot) {
    const nextItems = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [];
    if (!nextItems.length) {
      showMessage('指数行情暂不可用');
      return;
    }
    if (!nodes || nodes.length !== nextItems.length) {
      // 先在离屏节点上完成构建，成功后再一次性替换，渲染失败不会留下被清空的指数条。
      const nextNodes = nextItems.map(buildNode);
      container.replaceChildren(...nextNodes.map((node) => node.wrap));
      nodes = nextNodes;
    }
    items = nextItems;
    for (let i = 0; i < nextItems.length; i++) {
      const it = nextItems[i];
      const node = nodes[i];
      const name = it.name || it.code || '--';
      const hasPct = Number.isFinite(it.pct);
      const pctText = hasPct ? formatSigned(it.pct, 2, '%') : '--';
      const dir = !hasPct || Math.round(it.pct * 100) === 0 ? 'flat' : it.pct > 0 ? 'up' : 'down';
      if (node.name.textContent !== name) node.name.textContent = name;
      if (node.pct.textContent !== pctText) node.pct.textContent = pctText;
      const cls = `idx-pct ${dir}`;
      if (node.pct.className !== cls) node.pct.className = cls;
      const priceText = Number.isFinite(it.price) ? formatPrice(it.price, 2) : '--';
      const aShare = A_SHARE_SYMBOL.test(it.symbol || '');
      const clickable = `idx-item${aShare ? ' is-clickable' : ''}`;
      if (node.wrap.className !== clickable) node.wrap.className = clickable;
      // 海外指数显示时钟图标（收盘 / 延迟数据，不可点击），A 股指数隐藏图标。
      // SVG 元素没有 HTML 的 hidden 属性访问器，需操作 hidden 特性才能命中 [hidden] 样式。
      const clockHidden = aShare;
      if (node.clock.hasAttribute('hidden') !== clockHidden) {
        if (clockHidden) node.clock.setAttribute('hidden', '');
        else node.clock.removeAttribute('hidden');
      }
      const itemDate = it.date || snapshot.date;
      const title = `${name} ${priceText} ${pctText}${itemDate ? ` · ${itemDate}` : ''}${aShare ? ' · 点击查看该指数' : ''}`;
      if (node.wrap.title !== title) node.wrap.title = title;
    }
  }

  return { render, showMessage };
}
