/**
 * scc 路径探测失败告警与语言条目缺少 Files 字段的失败路径单测。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execSync: jestRef.fn(),
  execFileSync: jestRef.fn()
}));

const childProcess = require('child_process');
const SlocDetector = require('../src/detectors/SlocDetector');

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(childProcess.execSync).mockReset();
  jestRef.mocked(childProcess.execFileSync).mockReset();
});

test('getSccPath 在无内置 scc 且 PATH 探测失败时告警并返回 null', () => {
  jestRef.mocked(childProcess.execSync).mockImplementation(() => {
    throw new Error('command not found');
  });
  jestRef.spyOn(fs, 'existsSync').mockReturnValue(false);
  const warn = jestRef.spyOn(console, 'warn').mockImplementation(() => {});

  const detector = new SlocDetector({});

  expect(detector.sccPath).toBeNull();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('未找到可用的 scc'));
});

test('runScc 在语言条目缺少 Files 字段时按扫描失败抛错', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-missingfiles-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n', 'utf8');
    jestRef.mocked(childProcess.execFileSync).mockReturnValueOnce(
      JSON.stringify([{ Name: 'JavaScript', Count: 1 }])
    );
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';

    await expect(detector.detect([dir])).rejects.toThrow(
      'scc 输出缺少文件级明细（语言 JavaScript），无法统计代码规模'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

export {};
