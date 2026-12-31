/**
 * lizard 运行失败路径单测：子进程失败、输出缺失或为空时整个扫描直接抛错，
 * 不再返回 0 指标，也不接受无法确认完整性的部分输出。
 * 全程 mock child_process，不执行真实 python3 -m lizard。
 */
const { test, expect, jest: jestRef, beforeEach, afterEach } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execFileSync: jestRef.fn()
}));

// 本文件只验证 lizard 失败路径：scc 路径与函数体切片计数均用桩，避免依赖发布包下载
jestRef.mock('../src/utils/sccBinary', () => ({
  resolveSccBinary: () => '/fake/scc'
}));
jestRef.mock('../src/utils/sccCodeCounter', () => ({
  countCodeLinesByFile: jestRef.fn(() => new Map())
}));

const childProcess = require('child_process');
const LizardDetector = require('../src/detectors/LizardDetector');
const { computeLizardTimeoutMs, MIN_LIZARD_TIMEOUT_MS } = require('../src/utils/scanTimeout');

let tmpDir: string;

function outputPathFromArgs(args: string[]): string {
  const index = args.indexOf('-o');
  if (index < 0 || index + 1 >= args.length) {
    throw new Error(`unexpected lizard args: ${args.join(' ')}`);
  }
  return args[index + 1];
}

/** sloc（scc 文件集 S）：lizard 只分析其中的文件 */
function slocResultFor(dir: string) {
  return {
    files: [{ filePath: 'a.py', absolutePath: path.join(dir, 'a.py'), language: 'Python', loc: 2, commentLines: 0 }]
  };
}

beforeEach(() => {
  jestRef.mocked(childProcess.execFileSync).mockReset();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-failure-test-'));
  fs.writeFileSync(path.join(tmpDir, 'a.py'), 'def f():\n    return 1\n', 'utf8');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('lizard 子进程失败时扫描直接抛错并带出失败原因', async () => {
  jestRef.mocked(childProcess.execFileSync).mockImplementation((() => {
    throw new Error('Command failed: python3 -m lizard ...\n/usr/bin/python3: No module named lizard');
  }) as never);
  const detector = new LizardDetector({});

  await expect(detector.detect(slocResultFor(tmpDir))).rejects.toThrow(
    'lizard 扫描失败: python3: No module named lizard'
  );
});

test('lizard 子进程失败但已写出部分 JSON 时同样抛错（部分输出不被采信）', async () => {
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((_file: string, args: string[]) => {
    fs.writeFileSync(
      outputPathFromArgs(args),
      JSON.stringify({
        functions: [
          {
            name: 'f',
            nloc: 4,
            cyclomatic_complexity: 2,
            start_line: 1,
            end_line: 3,
            filename: path.join(tmpDir, 'a.py')
          }
        ]
      }),
      'utf8'
    );
    throw new Error('lizard timed out after writing partial output');
  }) as never);
  const detector = new LizardDetector({});

  await expect(detector.detect(slocResultFor(tmpDir))).rejects.toThrow('lizard 扫描失败');
});

test('lizard 成功退出但未产出输出文件时扫描直接抛错', async () => {
  jestRef.mocked(childProcess.execFileSync).mockImplementation((() => '') as never);
  const detector = new LizardDetector({});

  await expect(detector.detect(slocResultFor(tmpDir))).rejects.toThrow('lizard 扫描失败: lizard 未产出输出文件');
});

test('lizard 成功退出但输出文件为空时扫描直接抛错', async () => {
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((_file: string, args: string[]) => {
    fs.writeFileSync(outputPathFromArgs(args), '', 'utf8');
    return '';
  }) as never);
  const detector = new LizardDetector({});

  await expect(detector.detect(slocResultFor(tmpDir))).rejects.toThrow('lizard 扫描失败: lizard 输出为空');
});

test('lizard 以参数数组在隔离 cwd 执行，并显式忽略告警退出码', () => {
  const calls: any[] = [];
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((
    file: string,
    args: string[],
    options: any
  ) => {
    calls.push({ file, args, options });
    fs.writeFileSync(
      outputPathFromArgs(args),
      JSON.stringify({
        functions: [
          {
            name: 'f',
            nloc: 2,
            cyclomatic_complexity: 1,
            start_line: 1,
            end_line: 2,
            filename: path.join(tmpDir, 'a.py')
          }
        ]
      }),
      'utf8'
    );
    return '';
  }) as never);
  const detector = new LizardDetector({});
  const result = detector.runLizard([path.join(tmpDir, 'a.py')], MIN_LIZARD_TIMEOUT_MS);

  expect(result.totalFunctions).toBe(1);
  expect(calls.length).toBe(1);
  expect(calls[0].file).toBe('python3');
  expect(calls[0].args).toEqual(
    expect.arrayContaining(['-m', 'lizard', '--ignore_warnings=-1'])
  );
  expect(typeof calls[0].options.cwd).toBe('string');
  expect(path.resolve(calls[0].options.cwd)).not.toBe(path.resolve(tmpDir));
  expect(calls[0].options.timeout).toBe(MIN_LIZARD_TIMEOUT_MS);

  const largeTimeout = computeLizardTimeoutMs({ fileCount: 1000, codeLines: 30000000 });
  const explicit = detector.runLizard([path.join(tmpDir, 'a.py')], largeTimeout);
  expect(explicit.totalFunctions).toBe(1);
  expect(calls.length).toBe(2);
  expect(calls[1].options.timeout).toBe(largeTimeout);
});

export {};
