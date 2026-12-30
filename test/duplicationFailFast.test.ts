/**
 * 重复率检测失败路径与二进制跳过回归单测：
 * - detect 读取文件失败抛错且路径脱敏；
 * - detect 跳过二进制文件后不再因缺少源代码行映射而失败；
 * - countDuplicatedLinesWithScc 的 scc 缺失 / 文件内容缺失 / 执行失败分支；
 * - Windows 反斜杠 key 回退查找；
 * - calculateFileDetailsFromLines 缺少 scc 统计结果分支。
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
const DuplicationDetector = require('../src/detectors/DuplicationDetector');

function makeTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(childProcess.execFileSync).mockReset();
});

test('detect 读取文件失败时抛错，错误信息中的绝对路径脱敏为基名', async () => {
  const dir = makeTempDir('dup-readfail-');
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'const a = 1;\n', 'utf8');
    jestRef.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error(`EACCES: permission denied, open '${file}'`);
    });
    const detector = new DuplicationDetector({});

    let caught: any;
    try {
      await detector.detect(dir, null);
    } catch (error: any) {
      caught = error;
    }
    expect(caught).toBeTruthy();
    expect(caught.message).toContain('duplication 读取文件失败（a.js）');
    expect(caught.message).not.toContain(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 跳过二进制文件，不因缺少源代码行映射而失败', async () => {
  const dir = makeTempDir('dup-binary-skip-');
  try {
    fs.writeFileSync(path.join(dir, 'blob.js'), Buffer.from([0x63, 0x6f, 0x00, 0x64]));
    const detector = new DuplicationDetector({});
    const result = await detector.detect(dir, null);
    expect(result.totalFiles).toBe(1);
    expect(result.duplicatedLines).toBe(0);
    expect(result.duplicationOccurrences).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('countDuplicatedLinesWithScc 缺少 scc 可执行文件时抛错', () => {
  const detector = new DuplicationDetector({});
  const original = DuplicationDetector.getSccBinPath;
  DuplicationDetector.getSccBinPath = () => null;
  try {
    expect(() => detector.countDuplicatedLinesWithScc(
      new Map([['/repo/a.js', new Set([1])]]),
      new Map([['/repo/a.js', 'const a = 1;']]),
      ['/repo']
    )).toThrow('duplication 缺少可用的 scc 可执行文件');
  } finally {
    DuplicationDetector.getSccBinPath = original;
  }
});

test('countDuplicatedLinesWithScc 缺少文件内容时抛错', () => {
  const detector = new DuplicationDetector({});
  const original = DuplicationDetector.getSccBinPath;
  DuplicationDetector.getSccBinPath = () => '/fake/scc';
  try {
    expect(() => detector.countDuplicatedLinesWithScc(
      new Map([['/repo/a.js', new Set([1])]]),
      new Map(),
      ['/repo']
    )).toThrow('duplication 缺少文件内容（a.js）');
  } finally {
    DuplicationDetector.getSccBinPath = original;
  }
});

test('countDuplicatedLinesWithScc 的 scc 执行失败时抛出摘要错误', () => {
  const detector = new DuplicationDetector({});
  const original = DuplicationDetector.getSccBinPath;
  DuplicationDetector.getSccBinPath = () => '/fake/scc';
  jestRef.mocked(childProcess.execFileSync).mockImplementationOnce(() => {
    throw new Error('Command failed: /fake/scc -f json\nERROR: scc internal failure');
  });
  try {
    expect(() => detector.countDuplicatedLinesWithScc(
      new Map([['/repo/a.js', new Set([1])]]),
      new Map([['/repo/a.js', 'const a = 1;']]),
      ['/repo']
    )).toThrow('duplication 的 scc 重复行统计失败: ERROR: scc internal failure');
  } finally {
    DuplicationDetector.getSccBinPath = original;
  }
});

test('countDuplicatedLinesWithScc 兼容 Windows 反斜杠 fileContents key 查找并传递 --no-gitignore', () => {
  const detector = new DuplicationDetector({});
  const original = DuplicationDetector.getSccBinPath;
  DuplicationDetector.getSccBinPath = () => '/fake/scc';
  let capturedArgs: string[] = [];
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((
    _cmd: unknown,
    args: string[]
  ) => {
    capturedArgs = args;
    const tmpRoot = args[args.length - 1];
    return JSON.stringify([
      { Name: 'JavaScript', Files: [{ Name: 'a.js', Location: path.join(tmpRoot, 'a.js'), Code: 1 }] }
    ]);
  }) as never);
  try {
    const result = detector.countDuplicatedLinesWithScc(
      new Map([['/repo/a.js', new Set([1])]]),
      new Map([['\\repo\\a.js', 'const a = 1;']]),
      ['/repo']
    );
    expect(result.get('a.js')).toBe(1);
    expect(capturedArgs).toContain('--no-gitignore');
    expect(capturedArgs).toContain('--no-ignore');
    expect(capturedArgs).toContain('--no-scc-ignore');
    expect(capturedArgs).toContain('--no-config');
  } finally {
    DuplicationDetector.getSccBinPath = original;
  }
});

test('calculateFileDetailsFromLines 缺少 scc 重复行统计结果时抛错', () => {
  const detector = new DuplicationDetector({});
  const sourceMap = new Map([['/repo/a.js', { lineMap: new Map(), sourceCount: 12, sourceLines: [] }]]);
  expect(() => detector.calculateFileDetailsFromLines(
    new Map([['/repo/a.js', new Set([1])]]),
    sourceMap,
    ['/repo'],
    new Map(),
    null
  )).toThrow('duplication 缺少 scc 重复行统计结果');
});

test('calculateFileDetailsFromLines 单文件缺少 scc 条目时回退行级匹配计数', () => {
  const detector = new DuplicationDetector({});
  const sourceMap = new Map([['/repo/hook.prelds', { lineMap: new Map(), sourceCount: 20, sourceLines: [] }]]);
  const details = detector.calculateFileDetailsFromLines(
    new Map([['/repo/hook.prelds', new Set([1, 2, 3])]]),
    sourceMap,
    ['/repo'],
    new Map(),
    new Map()
  );
  expect(details).toHaveLength(1);
  expect(details[0].duplicationLineCount).toBe(3);
  expect(details[0].totalLines).toBe(20);
  expect(details[0].duplicationRate).toBe(15);
});

export {};
