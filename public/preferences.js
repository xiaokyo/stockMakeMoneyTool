// 本地偏好：记住最近一次成功选中的股票，重新打开应用时自动恢复。

export const LAST_STOCK_KEY = 'stock-t-tool:last-stock:v1';

/** 读取上次成功选中的股票；未保存或本地存储不可用时返回空字符串。 */
export function loadLastStock(storage = localStorage) {
  try {
    const raw = storage.getItem(LAST_STOCK_KEY);
    if (typeof raw !== 'string') return '';
    return raw.trim().slice(0, 12);
  } catch {
    return '';
  }
}

/** 保存本次成功选中的股票；空代码不覆盖已有记录。 */
export function saveLastStock(rawCode, storage = localStorage) {
  try {
    const code = String(rawCode ?? '').trim().slice(0, 12);
    if (!code) return false;
    storage.setItem(LAST_STOCK_KEY, code);
    return true;
  } catch {
    return false;
  }
}

/** 启动时优先使用链接里的代码，其次恢复上次选择，最后回退到默认股票。 */
export function resolveInitialStock(queryCode, savedCode, fallback = '600519') {
  for (const candidate of [queryCode, savedCode]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 12);
  }
  return fallback;
}
