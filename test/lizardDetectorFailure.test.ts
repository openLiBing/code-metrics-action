/**
 * lizard 运行失败路径单测：子进程失败时标记 failed（不能退化成 0），
 * 存在可解析的部分输出时仍按 ok 聚合。
 * 全程 mock child_process，不执行真实 python3 -m lizard。
 */
const { test, expect, jest: jestRef, beforeEach, afterEach } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execSync: jestRef.fn()
}));

const childProcess = require('child_process');
const LizardDetector = require('../src/detectors/LizardDetector');

let tmpDir: string;
let warnSpy: { mockRestore: () => void };

beforeEach(() => {
  jestRef.mocked(childProcess.execSync).mockReset();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-failure-test-'));
  fs.writeFileSync(path.join(tmpDir, 'a.py'), 'def f():\n    return 1\n', 'utf8');
  warnSpy = jestRef.spyOn(console, 'warn').mockImplementation(() => undefined) as never;
});

afterEach(() => {
  warnSpy.mockRestore();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('lizard 子进程失败且无部分输出时返回 failed，不返回全 0 指标', async () => {
  jestRef.mocked(childProcess.execSync).mockImplementation((() => {
    throw new Error('Command failed: python3 -m lizard ...\n/usr/bin/python3: No module named lizard');
  }) as never);
  const detector = new LizardDetector({});
  detector.tempJsonFile = path.join(tmpDir, 'lizard_output.json');

  const result = await detector.detect([tmpDir]);

  expect(result.status).toBe('failed');
  expect(result.error).toContain('No module named lizard');
  expect(result.totalFunctions).toBe(0);
  expect(result.averageFunctionLoc).toBeNull();
  expect(result.averageCyclomaticComplexity).toBeNull();
  expect(result.fileDetails).toEqual([]);
});

test('lizard 子进程失败但已写出可解析 JSON 时按部分输出聚合为 ok', async () => {
  jestRef.mocked(childProcess.execSync).mockImplementation(((command: string) => {
    const match = /-o\s+(\S+)\s*$/.exec(command);
    if (!match) {
      throw new Error(`unexpected lizard command: ${command}`);
    }
    fs.writeFileSync(
      match[1],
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
  detector.tempJsonFile = path.join(tmpDir, 'lizard_output.json');

  const result = await detector.detect([tmpDir]);

  expect(result.status).toBe('ok');
  expect(result.totalFunctions).toBe(1);
  expect(result.averageFunctionLoc).toBe(1);
  expect(result.averageCyclomaticComplexity).toBe(2);
  expect(result.fileDetails).toHaveLength(1);
});

export {};
