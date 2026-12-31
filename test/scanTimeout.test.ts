/**
 * lizard 扫描超时计算单测。
 */
const { test, expect } = require('@jest/globals');
const {
  computeLizardTimeoutMs,
  MIN_LIZARD_TIMEOUT_MS,
  MAX_LIZARD_TIMEOUT_MS
} = require('../src/utils/scanTimeout');

test('computeLizardTimeoutMs 下限为 300 秒且缺失或非法规模按 0 处理', () => {
  expect(computeLizardTimeoutMs()).toBe(MIN_LIZARD_TIMEOUT_MS);
  expect(computeLizardTimeoutMs({})).toBe(MIN_LIZARD_TIMEOUT_MS);
  expect(computeLizardTimeoutMs({ fileCount: 0, codeLines: -1 })).toBe(MIN_LIZARD_TIMEOUT_MS);
  expect(computeLizardTimeoutMs({ fileCount: NaN, codeLines: Infinity })).toBe(MIN_LIZARD_TIMEOUT_MS);
});

test('computeLizardTimeoutMs 按 scc 规模估算并乘安全系数', () => {
  // 2,900 万行 + 81,000 文件 → (1450 + 810) 秒 × 1.5 = 3,390,000 ms
  expect(computeLizardTimeoutMs({ fileCount: 81000, codeLines: 29000000 })).toBe(3390000);
});

test('computeLizardTimeoutMs 在极大仓库下被限制到 2 小时上限', () => {
  expect(computeLizardTimeoutMs({ fileCount: 100000000, codeLines: 10000000000 })).toBe(MAX_LIZARD_TIMEOUT_MS);
});

export {};
