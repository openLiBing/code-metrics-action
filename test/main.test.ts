/**
 * 入口 run() 单测：探测器部分失败时的输出、注解与 fail-on-partial-failure 行为。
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

/** 一份 lizard 探测失败、其余正常的扫描结果 */
function partialFailureResult() {
  return {
    codeScale: 100,
    codeLineTotal: 120,
    commentLines: 5,
    complexityCount: null,
    cyclomaticComplexityPerFile: null,
    duplicatedBlocks: 0,
    duplicatedLines: 0,
    avgFunctionLoc: null,
    avgCyclomaticComplexity: null,
    totalCodeDuplicationRate: 0,
    totalFileDuplicationRate: 0,
    identicalFileDetails: [],
    duplicationOccurrences: [],
    detectorStatuses: { sloc: 'ok', lizard: 'failed', duplication: 'ok' },
    detectorErrors: { lizard: '/usr/bin/python3: No module named lizard' },
    fileDetails: [],
    detectionInfo: { startTime: '2026-12-29 10:00:00', endTime: '2026-12-29 10:00:01', durationMs: 1000, sources: [], tools: {} },
    uploadInfo: { success: true, obsUrl: '', detailLink: '', tip: '' }
  };
}

function healthyResult(): any {
  const result: any = partialFailureResult();
  result.detectorStatuses = { sloc: 'ok', lizard: 'ok', duplication: 'ok' };
  result.detectorErrors = {};
  result.avgFunctionLoc = 5;
  result.avgCyclomaticComplexity = 1.5;
  return result;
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
  delete process.env.INPUT_FAIL_ON_PARTIAL_FAILURE;
  jestRef.mocked(ensurePythonDependencies).mockImplementation(async () => ({ ok: true }));
});

afterAll(() => {
  delete process.env.GITHUB_ACTIONS;
  delete process.env.INPUT_FAIL_ON_PARTIAL_FAILURE;
});

test('lizard 失败时函数级输出为空字符串并写 error 注解，步骤默认仍正常结束', async () => {
  mockScan(partialFailureResult());
  await run();
  expect(core.setOutput).toHaveBeenCalledWith('avg-function-loc', '');
  expect(core.setOutput).toHaveBeenCalledWith('avg-cyclomatic-complexity', '');
  expect(core.setOutput).toHaveBeenCalledWith('code-scale', 100);
  expect(core.error).toHaveBeenCalledWith(
    'Detector lizard failed: /usr/bin/python3: No module named lizard'
  );
  expect(core.setFailed).not.toHaveBeenCalled();
});

test('lizard 正常时函数级输出为实际值，不写 error 注解', async () => {
  mockScan(healthyResult());
  await run();
  expect(core.setOutput).toHaveBeenCalledWith('avg-function-loc', 5);
  expect(core.setOutput).toHaveBeenCalledWith('avg-cyclomatic-complexity', 1.5);
  expect(core.error).not.toHaveBeenCalled();
  expect(core.setFailed).not.toHaveBeenCalled();
});

test('fail-on-partial-failure 开启：有探测器失败时在上报完成之后调用 setFailed', async () => {
  process.env.INPUT_FAIL_ON_PARTIAL_FAILURE = 'true';
  const order: string[] = [];
  const scan = mockScan(partialFailureResult());
  scan.mockImplementation(async () => {
    order.push('scan');
    return partialFailureResult();
  });
  core.setFailed.mockImplementation(() => {
    order.push('setFailed');
  });
  try {
    await run();
    expect(order).toEqual(['scan', 'setFailed']);
    expect(setFailedMessages()).toEqual(['Code metrics scan completed with failed detector(s): lizard']);
  } finally {
    core.setFailed.mockReset();
  }
});

test('fail-on-partial-failure 开启但没有探测器失败时步骤正常结束', async () => {
  process.env.INPUT_FAIL_ON_PARTIAL_FAILURE = 'true';
  mockScan(healthyResult());
  await run();
  expect(core.setFailed).not.toHaveBeenCalled();
});

test('lizard 安装失败时把失败原因透传给 scan 的 lizardInstallError', async () => {
  jestRef.mocked(ensurePythonDependencies).mockImplementation(async () => ({ ok: false, error: 'pip failed' }));
  const scan = mockScan(partialFailureResult());
  await run();
  expect(ensurePythonDependencies).toHaveBeenCalledTimes(1);
  expect(scan).toHaveBeenCalledWith(expect.objectContaining({ lizardInstallError: 'pip failed' }));
});

export {};
