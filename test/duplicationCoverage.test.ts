/**
 * duplication 剩余失败分支单测：scc 探测失败告警、重复块构建缺少源代码行映射。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execSync: jestRef.fn(),
  execFileSync: jestRef.fn()
}));

const childProcess = require('child_process');
const DuplicationDetector = require('../src/detectors/DuplicationDetector');

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(childProcess.execSync).mockReset();
  jestRef.mocked(childProcess.execFileSync).mockReset();
});

function buildSourceLines(count: number) {
  return Array.from({ length: count }, (_v, i) => ({ lineNum: i + 1, text: `line${i + 1}` }));
}

test('getSccBinPath 在内置 bin 与 PATH 均无 scc 时告警并返回 null', () => {
  jestRef.mocked(childProcess.execSync).mockImplementation(() => {
    throw new Error('command not found');
  });
  jestRef.spyOn(fs, 'existsSync').mockReturnValue(false);
  const warn = jestRef.spyOn(console, 'warn').mockImplementation(() => {});
  const detector = new DuplicationDetector({});

  expect(() => detector.countDuplicatedLinesWithScc(
    new Map([['/repo/a.js', new Set([1])]]),
    new Map([['/repo/a.js', 'const a = 1;']]),
    ['/repo']
  )).toThrow('duplication 缺少可用的 scc 可执行文件');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('未找到可用的 scc'));
});

test('buildDuplicationOccurrences 在代表文件缺少源代码行时抛错', () => {
  const detector = new DuplicationDetector({ minLines: 10 });
  const fileSourceLines = new Map([['/repo/a.js', buildSourceLines(12)]]);
  const fileContents = new Map([
    ['/repo/a.js', 'content-a'],
    ['/repo/b.js', 'content-b']
  ]);
  const sharedHashWindows = new Map([
    ['hash1', [
      { file: '/repo/a.js', startIdx: 0, endIdx: 9 },
      { file: '/repo/b.js', startIdx: 0, endIdx: 9 }
    ]]
  ]);

  expect(() => detector.buildDuplicationOccurrences(
    fileSourceLines,
    fileContents,
    ['/repo'],
    sharedHashWindows
  )).toThrow('duplication 缺少文件源代码行（b.js）');
});

test('buildDuplicationOccurrences 在完全一致文件缺少源代码行时抛错', () => {
  const detector = new DuplicationDetector({ minLines: 10 });
  const fileSourceLines = new Map([['/repo/a.js', buildSourceLines(12)]]);
  const fileContents = new Map([
    ['/repo/a.js', 'identical content'],
    ['/repo/b.js', 'identical content']
  ]);
  const sharedHashWindows = new Map([
    ['hash1', [
      { file: '/repo/a.js', startIdx: 0, endIdx: 9 },
      { file: '/repo/a.js', startIdx: 1, endIdx: 10 }
    ]]
  ]);

  expect(() => detector.buildDuplicationOccurrences(
    fileSourceLines,
    fileContents,
    ['/repo'],
    sharedHashWindows
  )).toThrow('duplication 缺少文件源代码行（b.js）');
});

export {};
