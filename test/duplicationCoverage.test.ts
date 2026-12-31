/**
 * duplication 剩余失败分支单测：scc 获取失败告警、重复块构建缺少源代码行映射。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execFileSync: jestRef.fn()
}));

jestRef.mock('../src/utils/sccBinary', () => ({
  resolveSccBinary: jestRef.fn()
}));

const childProcess = require('child_process');
const sccBinary = require('../src/utils/sccBinary');
const DuplicationDetector = require('../src/detectors/DuplicationDetector');

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(sccBinary.resolveSccBinary).mockReset();
  jestRef.mocked(childProcess.execFileSync).mockReset();
});

function buildSourceLines(count: number) {
  return Array.from({ length: count }, (_v, i) => ({ lineNum: i + 1, text: `line${i + 1}` }));
}

/** 绝对路径 → 上报相对路径（模拟 scc 文件集 S 的映射） */
function toRel(absolutePath: string): string {
  return absolutePath.replace(/^\/repo\//, '');
}

test('getSccBinPath 在无法解析 scc 发布包时保留根因并抛错', () => {
  jestRef.mocked(sccBinary.resolveSccBinary).mockImplementation(() => {
    throw new Error('scc 发布包未就绪：未找到包含 scc-linux-amd64.tar.gz 与校验文件的发行版');
  });
  const warn = jestRef.spyOn(console, 'warn').mockImplementation(() => {});
  const detector = new DuplicationDetector({});

  // 不再回退本地逐行计数：缺少 scc 直接抛错，由调用方按扫描失败处理
  expect(() => detector.countDuplicatedLinesWithScc(
    new Map([['/repo/a.js', new Set([1])]]),
    new Map([['/repo/a.js', 'const a = 1;']]),
    toRel
  )).toThrow('duplication 获取 scc 可执行文件失败: scc 发布包未就绪：未找到包含 scc-linux-amd64.tar.gz 与校验文件的发行版');
  expect(warn).not.toHaveBeenCalled();
});

test('getSccBinPath 成功时返回解析到的 scc 路径', () => {
  jestRef.mocked(sccBinary.resolveSccBinary).mockReturnValue('/resolved/scc');
  expect(DuplicationDetector.getSccBinPath()).toBe('/resolved/scc');
});

test('countDuplicatedLinesWithScc 按行号抽取重复行并以相对路径写入镜像条目', () => {
  const sccCodeCounter = require('../src/utils/sccCodeCounter');
  const countSpy = jestRef.spyOn(sccCodeCounter, 'countCodeLinesByFile')
    .mockReturnValue(new Map<string, number>());
  jestRef.spyOn(DuplicationDetector, 'getSccBinPath').mockReturnValue('/fake/scc');
  try {
    const content = ['const a = 1;', '', '// comment', 'const b = 2;', 'const c = 3;'].join('\r\n');
    const detector = new DuplicationDetector({});
    detector.countDuplicatedLinesWithScc(
      // 无序行号：按物理行号升序抽取；越界行号忽略
      new Map([['/repo/src/a.js', new Set([4, 1, 99])]]),
      new Map([['/repo/src/a.js', content]]),
      toRel
    );

    expect(countSpy).toHaveBeenCalledWith('/fake/scc', [
      { path: 'src/a.js', lines: ['const a = 1;', 'const b = 2;'] }
    ], 'duplication 的 scc 重复行统计失败');
  } finally {
    jestRef.restoreAllMocks();
  }
});

test('countDuplicatedLinesWithScc 为无扩展名文件切片保留 shebang 行', () => {
  const sccCodeCounter = require('../src/utils/sccCodeCounter');
  const countSpy = jestRef.spyOn(sccCodeCounter, 'countCodeLinesByFile')
    .mockReturnValue(new Map<string, number>());
  jestRef.spyOn(DuplicationDetector, 'getSccBinPath').mockReturnValue('/fake/scc');
  try {
    const content = ['#!/usr/bin/env node', 'const a = 1;', 'const b = 2;'].join('\n');
    const detector = new DuplicationDetector({});
    detector.countDuplicatedLinesWithScc(
      new Map([['/repo/script', new Set([2, 3])]]),
      new Map([['/repo/script', content]]),
      toRel
    );

    expect(countSpy).toHaveBeenCalledWith('/fake/scc', [
      { path: 'script', lines: ['const a = 1;', 'const b = 2;'], shebang: '#!/usr/bin/env node' }
    ], 'duplication 的 scc 重复行统计失败');
  } finally {
    jestRef.restoreAllMocks();
  }
});

test('countDuplicatedLinesWithScc 兼容 Windows 反斜杠路径的内容映射', () => {
  const sccCodeCounter = require('../src/utils/sccCodeCounter');
  jestRef.spyOn(DuplicationDetector, 'getSccBinPath').mockReturnValue('/fake/scc');
  const countSpy = jestRef.spyOn(sccCodeCounter, 'countCodeLinesByFile').mockReturnValue(new Map([['a.js', 2]]));
  try {
    const detector = new DuplicationDetector({});
    const result = detector.countDuplicatedLinesWithScc(
      new Map([['C:\\repo\\a.js', new Set([1, 2])]]),
      new Map([['C:\\repo\\a.js', 'x = 1;\ny = 2;\n']]),
      (p: string) => p.replace(/^C:\\repo\\/, '')
    );
    expect(result.get('a.js')).toBe(2);
    expect(countSpy.mock.calls[0][1]).toEqual([{ path: 'a.js', lines: ['x = 1;', 'y = 2;'] }]);
  } finally {
    jestRef.restoreAllMocks();
  }
});

test('countDuplicatedLinesWithScc 在文件内容缺失时抛错', () => {
  const detector = new DuplicationDetector({});
  expect(() => detector.countDuplicatedLinesWithScc(
    new Map([['/repo/a.js', new Set([1])]]),
    new Map(),
    toRel
  )).toThrow('duplication 缺少文件内容（a.js）');
});

test('countDuplicatedLinesWithScc 在没有重复行时不调用 scc', () => {
  const sccCodeCounter = require('../src/utils/sccCodeCounter');
  const countSpy = jestRef.spyOn(sccCodeCounter, 'countCodeLinesByFile');
  const detector = new DuplicationDetector({});
  expect(detector.countDuplicatedLinesWithScc(new Map(), new Map(), toRel).size).toBe(0);
  expect(detector.countDuplicatedLinesWithScc(null, new Map(), toRel).size).toBe(0);
  expect(countSpy).not.toHaveBeenCalled();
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
  const fileFingerprints = new Map([
    ['/repo/a.js', 'hash-a'],
    ['/repo/b.js', 'hash-b']
  ]);

  expect(() => detector.buildDuplicationOccurrences(
    fileSourceLines,
    fileContents,
    toRel,
    sharedHashWindows,
    fileFingerprints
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
  const fileFingerprints = new Map([
    ['/repo/a.js', 'same-hash'],
    ['/repo/b.js', 'same-hash']
  ]);

  expect(() => detector.buildDuplicationOccurrences(
    fileSourceLines,
    fileContents,
    toRel,
    sharedHashWindows,
    fileFingerprints
  )).toThrow('duplication 缺少文件源代码行（b.js）');
});

export {};
