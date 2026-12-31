/**
 * scc 检测器失败路径单测：执行失败 / 解析失败 / 输出为空明细的包装与判定。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execFileSync: jestRef.fn()
}));

const childProcess = require('child_process');
const SlocDetector = require('../src/detectors/SlocDetector');

afterEach(() => {
  jestRef.mocked(childProcess.execFileSync).mockReset();
});

test('detect 在 scc 执行失败时抛出带摘要的扫描失败错误', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-execfail-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n', 'utf8');
    jestRef.mocked(childProcess.execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      // detect() 会先做一次 scc --version 校验
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      throw new Error('Command failed: scc -f json\nERROR: scc failed to parse input');
    }) as never);
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    await expect(detector.detect([dir])).rejects.toThrow('scc 扫描失败: ERROR: scc failed to parse input');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 在 scc 输出无法解析为 JSON 时抛错', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-badjson-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n', 'utf8');
    jestRef.mocked(childProcess.execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      return 'not-json';
    }) as never);
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    await expect(detector.detect([dir])).rejects.toThrow('scc 扫描失败');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 在 scc 报告语言计数但缺少文件明细时抛错', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-nodetail-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n', 'utf8');
    jestRef.mocked(childProcess.execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      return JSON.stringify([{ Name: 'JavaScript', Count: 1, Files: [] }]);
    }) as never);
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    await expect(detector.detect([dir])).rejects.toThrow(
      'scc 输出缺少文件级明细（语言 JavaScript），无法统计代码规模'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 在仓内文件均不被 scc 识别返回空列表时是合法空结果', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-unsupported-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.prelds'), 'SECTIONS\n', 'utf8');
    jestRef.mocked(childProcess.execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      return '[]';
    }) as never);
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    const result = await detector.detect([dir]);
    expect(result.codeScale).toBe(0);
    expect(result.fileDetails).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 在空目录且 scc 输出为空时返回合法空结果', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-empty-'));
  try {
    jestRef.mocked(childProcess.execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      return '[]';
    }) as never);
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    const result = await detector.detect([dir]);
    expect(result.codeScale).toBe(0);
    expect(result.fileDetails).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

export {};
