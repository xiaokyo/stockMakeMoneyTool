import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LAST_STOCK_KEY,
  loadLastStock,
  resolveInitialStock,
  saveLastStock,
} from '../public/preferences.js';

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
  };
}

test('保存每次成功选中的股票，并读取最后一次选择', () => {
  const storage = memoryStorage();
  assert.equal(loadLastStock(storage), '');
  assert.equal(saveLastStock(' 600519 ', storage), true);
  assert.equal(storage.getItem(LAST_STOCK_KEY), '600519');
  assert.equal(loadLastStock(storage), '600519');
  saveLastStock('sz000001', storage);
  assert.equal(loadLastStock(storage), 'sz000001');
});

test('空代码不覆盖已保存的股票', () => {
  const storage = memoryStorage();
  saveLastStock('600519', storage);
  assert.equal(saveLastStock('   ', storage), false);
  assert.equal(loadLastStock(storage), '600519');
});

test('本地存储不可用时安全回退', () => {
  const broken = {
    getItem() {
      throw new Error('storage disabled');
    },
    setItem() {
      throw new Error('storage disabled');
    },
  };
  assert.equal(loadLastStock(broken), '');
  assert.equal(saveLastStock('600519', broken), false);
  assert.equal(resolveInitialStock(null, null), '600519');
});

test('启动股票优先使用链接参数，其次恢复上次选择，最后用默认股票', () => {
  assert.equal(resolveInitialStock(' 000001 ', '600519'), '000001');
  assert.equal(resolveInitialStock(null, ' 300750 '), '300750');
  assert.equal(resolveInitialStock('  ', ''), '600519');
  assert.equal(resolveInitialStock('', 'sh600519'), 'sh600519');
});
