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
  execSync: jestRef.fn()
}));

const childProcess = require('child_process');
const LizardDetector = require('../src/detectors/LizardDetector');

let tmpDir: string;

beforeEach(() => {
  jestRef.mocked(childProcess.execSync).mockReset();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-failure-test-'));
  fs.writeFileSync(path.join(tmpDir, 'a.py'), 'def f():\n    return 1\n', 'utf8');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('lizard 子进程失败时扫描直接抛错并带出失败原因', async () => {
  jestRef.mocked(childProcess.execSync).mockImplementation((() => {
    throw new Error('Command failed: python3 -m lizard ...\n/usr/bin/python3: No module named lizard');
  }) as never);
  const detector = new LizardDetector({});
  detector.tempJsonFile = path.join(tmpDir, 'lizard_output.json');

  await expect(detector.detect([tmpDir])).rejects.toThrow(
    'lizard 扫描失败: /usr/bin/python3: No module named lizard'
  );
});

test('lizard 子进程失败但已写出部分 JSON 时同样抛错（部分输出不被采信）', async () => {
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

  await expect(detector.detect([tmpDir])).rejects.toThrow('lizard 扫描失败');
});

test('lizard 成功退出但未产出输出文件时扫描直接抛错', async () => {
  jestRef.mocked(childProcess.execSync).mockImplementation((() => '') as never);
  const detector = new LizardDetector({});
  detector.tempJsonFile = path.join(tmpDir, 'lizard_output.json');

  await expect(detector.detect([tmpDir])).rejects.toThrow('lizard 扫描失败: lizard 未产出输出文件');
});

test('lizard 成功退出但输出文件为空时扫描直接抛错', async () => {
  jestRef.mocked(childProcess.execSync).mockImplementation(((command: string) => {
    const match = /-o\s+(\S+)\s*$/.exec(command);
    if (!match) {
      throw new Error(`unexpected lizard command: ${command}`);
    }
    fs.writeFileSync(match[1], '', 'utf8');
    return '';
  }) as never);
  const detector = new LizardDetector({});
  detector.tempJsonFile = path.join(tmpDir, 'lizard_output.json');

  await expect(detector.detect([tmpDir])).rejects.toThrow('lizard 扫描失败: lizard 输出为空');
});

export {};
