/**
 * 入口 run() 单测：扫描失败整体失败的输出与注解行为。
 * 全程 mock @actions/core / child_process / Python 依赖安装 / 扫描器，不执行真实扫描。
 */
const { test, expect, jest: jestRef, beforeEach, afterAll } = require('@jest/globals');

// IS_GITHUB 在模块加载时读取 GITHUB_ACTIONS：必须在 require 入口之前设置
process.env.GITHUB_ACTIONS = 'true';

jestRef.mock('@actions/core', () => ({
  ...jestRef.requireActual('@actions/core'),
  info: jestRef.fn(),
  warning: jestRef.fn(),
  error: jestRef.fn(),
  debug: jestRef.fn(),
  setFailed: jestRef.fn(),
  setOutput: jestRef.fn(),
  getInput: jestRef.fn(() => '')
}));

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execSync: jestRef.fn(() => ''),
  execFileSync: jestRef.fn(() => '')
}));

jestRef.mock('../src/utils/pythonDeps', () => ({
  ensurePythonDependencies: jestRef.fn(async () => ({ ok: true }))
}));

jestRef.mock('../src/scanner', () => ({
  ...jestRef.requireActual('../src/scanner'),
  MetricsScanner: jestRef.fn()
}));

const core = require('@actions/core');
const { ensurePythonDependencies } = require('../src/utils/pythonDeps');
const { MetricsScanner } = require('../src/scanner');
const { run } = require('../src/main');

/** 一份扫描成功的结果 */
function healthyResult(): any {
  return {
    codeScale: 100,
    codeLineTotal: 120,
    commentLines: 5,
    complexityCount: 8,
    cyclomaticComplexityPerFile: 2,
    duplicatedBlocks: 0,
    duplicatedLines: 0,
    avgFunctionLoc: 5,
    avgCyclomaticComplexity: 1.5,
    totalCodeDuplicationRate: 0,
    totalFileDuplicationRate: 0,
    identicalFileDetails: [],
    duplicationOccurrences: [],
    fileDetails: [],
    detectionInfo: { startTime: '2026-12-29 10:00:00', endTime: '2026-12-29 10:00:01', durationMs: 1000, sources: [], tools: {} },
    uploadInfo: { success: true, obsUrl: '', detailLink: '', tip: '' }
  };
}

/** 让 MetricsScanner 构造出的实例返回给定结果，并记录 scan 调用 */
function mockScan(result: any) {
  const scan = jestRef.fn(async () => result);
  jestRef.mocked(MetricsScanner).mockImplementation(() => ({ scan }));
  return scan;
}

function setFailedMessages(): string[] {
  return core.setFailed.mock.calls.map((call: any[]) => String(call[0]));
}

beforeEach(() => {
  core.setFailed.mockReset();
  core.setOutput.mockReset();
  core.error.mockReset();
  jestRef.mocked(ensurePythonDependencies).mockImplementation(async () => ({ ok: true }));
});

afterAll(() => {
  delete process.env.GITHUB_ACTIONS;
});

test('扫描成功时输出函数级实际值，不调用 setFailed', async () => {
  mockScan(healthyResult());
  await run();
  expect(core.setOutput).toHaveBeenCalledWith('avg-function-loc', 5);
  expect(core.setOutput).toHaveBeenCalledWith('avg-cyclomatic-complexity', 1.5);
  expect(core.setFailed).not.toHaveBeenCalled();
});

test('无函数仓（均值指标为 null）时输出空字符串，步骤正常结束', async () => {
  const result = healthyResult();
  result.avgFunctionLoc = null;
  result.avgCyclomaticComplexity = null;
  result.complexityCount = 0;
  result.cyclomaticComplexityPerFile = 0;
  mockScan(result);
  await run();
  expect(core.setOutput).toHaveBeenCalledWith('avg-function-loc', '');
  expect(core.setOutput).toHaveBeenCalledWith('avg-cyclomatic-complexity', '');
  expect(core.setFailed).not.toHaveBeenCalled();
});

test('Python 依赖安装失败时整个插件直接失败，不执行扫描', async () => {
  jestRef.mocked(ensurePythonDependencies).mockImplementation(async () => ({ ok: false, error: 'pip failed' }));
  const scan = mockScan(healthyResult());
  await run();
  expect(ensurePythonDependencies).toHaveBeenCalledTimes(1);
  expect(scan).not.toHaveBeenCalled();
  expect(setFailedMessages().join('\n')).toContain('Python dependency installation failed: pip failed');
});

test('扫描失败（任一探测器失败）时 setFailed 并说明失败原因', async () => {
  const scan = jestRef.fn(async () => {
    throw new Error('lizard 扫描失败: No module named lizard');
  });
  jestRef.mocked(MetricsScanner).mockImplementation(() => ({ scan }));
  await run();
  expect(setFailedMessages().join('\n')).toContain('lizard 扫描失败: No module named lizard');
  expect(core.setOutput).not.toHaveBeenCalled();
});

export {};
