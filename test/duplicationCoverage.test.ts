/**
 * duplication 剩余失败分支单测：scc 获取失败告警、重复块构建缺少源代码行映射。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');

jestRef.mock('../src/utils/sccBinary', () => ({
  resolveSccBinary: jestRef.fn()
}));

const DuplicationDetector = require('../src/detectors/DuplicationDetector');
const sccBinary = require('../src/utils/sccBinary');

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(sccBinary.resolveSccBinary).mockReset();
});

function buildSourceLines(count: number) {
  return Array.from({ length: count }, (_v, i) => ({ lineNum: i + 1, text: `line${i + 1}` }));
}

test('getSccBinPath 在无法解析 scc 发布包时保留根因并抛错', () => {
  jestRef.mocked(sccBinary.resolveSccBinary).mockImplementation(() => {
    throw new Error('scc 发布包未就绪：未找到 scc-bins-* 发行版');
  });
  const warn = jestRef.spyOn(console, 'warn').mockImplementation(() => {});
  const detector = new DuplicationDetector({});

  expect(() => detector.countDuplicatedLinesWithScc(
    new Map([['/repo/a.js', new Set([1])]]),
    new Map([['/repo/a.js', 'const a = 1;']]),
    ['/repo']
  )).toThrow('duplication 获取 scc 可执行文件失败: scc 发布包未就绪：未找到 scc-bins-* 发行版');
  expect(warn).not.toHaveBeenCalled();
});

test('getSccBinPath 成功时返回解析到的 scc 路径', () => {
  jestRef.mocked(sccBinary.resolveSccBinary).mockReturnValue('/resolved/scc');
  expect(DuplicationDetector.getSccBinPath()).toBe('/resolved/scc');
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
