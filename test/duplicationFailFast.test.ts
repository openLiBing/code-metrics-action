/**
 * 重复率检测失败路径与二进制跳过回归单测：
 * - detect 缺少 scc 代码规模 / 读取文件失败抛错且路径脱敏；
 * - detect 只分析 scc 文件集、跳过二进制文件与 scc loc < minLines 的文件；
 * - detect 总重复率以 scc codeScale 为分母，文件重复率以 scc 文件集大小为分母；
 * - countDuplicatedLinesWithScc 的 scc 缺失 / 文件内容缺失 / 执行失败分支；
 * - Windows 反斜杠 key 回退查找；
 * - calculateFileDetailsFromLines 缺少 scc 统计结果 / 单文件条目缺失分支与 scc 封顶。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execFileSync: jestRef.fn()
}));

jestRef.mock('../src/utils/sccBinary', () => ({
  resolveSccBinary: jestRef.fn(() => '/fake/scc')
}));

const childProcess = require('child_process');
const DuplicationDetector = require('../src/detectors/DuplicationDetector');
const sccCodeCounter = require('../src/utils/sccCodeCounter');
const sccBinary = require('../src/utils/sccBinary');

function makeTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 构造 scc 文件集 S（absolutePath → 上报相对路径），loc 为 scc 口径代码行 */
function makeSlocResult(entries: Array<{ rel: string; absolutePath: string; loc: number }>, codeScale?: number) {
  const files = entries.map((e) => ({
    filePath: e.rel,
    absolutePath: e.absolutePath,
    language: 'JavaScript',
    loc: e.loc,
    commentLines: 0
  }));
  return { files, codeScale: codeScale === undefined ? entries.reduce((s, e) => s + e.loc, 0) : codeScale };
}

function toRel(absolutePath: string): string {
  return absolutePath.replace(/\\/g, '/').replace(/^.*\/repo\//, '');
}

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(sccBinary.resolveSccBinary).mockReset();
  jestRef.mocked(sccBinary.resolveSccBinary).mockReturnValue('/fake/scc');
  jestRef.mocked(childProcess.execFileSync).mockReset();
});

test('detect 空文件集但缺少 scc codeScale 时仍抛错', async () => {
  const detector = new DuplicationDetector({});
  await expect(detector.detect({ files: [] } as any))
    .rejects.toThrow('duplication 缺少 scc 代码规模（codeScale），无法计算总重复率');
});

test('detect 缺少 scc 代码规模（codeScale）时抛错', async () => {
  const dir = makeTempDir('dup-noscale-');
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'const a = 1;\n', 'utf8');
    const detector = new DuplicationDetector({});
    const slocWithoutScale: any = makeSlocResult([{ rel: 'a.js', absolutePath: file, loc: 12 }]);
    slocWithoutScale.codeScale = undefined;
    await expect(detector.detect(slocWithoutScale))
      .rejects.toThrow('duplication 缺少 scc 代码规模（codeScale），无法计算总重复率');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
      await detector.detect(makeSlocResult([{ rel: 'a.js', absolutePath: file, loc: 12 }]));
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

test('detect 在 scc 文件集为空时返回空结果', async () => {
  const dir = makeTempDir('dup-empty-');
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n'.repeat(12), 'utf8');
    const detector = new DuplicationDetector({});
    const result = await detector.detect(makeSlocResult([], 0));
    expect(result.totalFiles).toBe(0);
    expect(result.totalLines).toBe(0);
    expect(result.totalCodeDuplicationRate).toBe(0);
    expect(result.totalFileDuplicationRate).toBe(0);
    expect(result.fileDetails).toEqual([]);
    expect(result.duplicationOccurrences).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 跳过二进制文件，不因缺少源代码行映射而失败', async () => {
  const dir = makeTempDir('dup-binary-skip-');
  try {
    const blob = path.join(dir, 'blob.js');
    fs.writeFileSync(blob, Buffer.from([0x63, 0x6f, 0x00, 0x64]));
    const detector = new DuplicationDetector({});
    const result = await detector.detect(makeSlocResult([{ rel: 'blob.js', absolutePath: blob, loc: 12 }]));
    expect(result.totalFiles).toBe(1);
    expect(result.duplicatedLines).toBe(0);
    expect(result.duplicationOccurrences).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 只分析 scc 文件集，并跳过 scc loc < minLines 的文件', async () => {
  const dir = makeTempDir('dup-scc-files-');
  try {
    const big = path.join(dir, 'big.js');
    const small = path.join(dir, 'small.js');
    const outside = path.join(dir, 'outside.prelds');
    fs.writeFileSync(big, Array.from({ length: 12 }, (_v, i) => `const big${i} = ${i};\n`).join(''), 'utf8');
    fs.writeFileSync(small, 'const small = 1;\n', 'utf8');
    fs.writeFileSync(outside, Array.from({ length: 12 }, (_v, i) => `const outside${i} = ${i};\n`).join(''), 'utf8');
    const detector = new DuplicationDetector({});
    const buildSpy = jestRef.spyOn(detector, 'buildSourceLineMap');
    const result = await detector.detect(makeSlocResult([
      { rel: 'big.js', absolutePath: big, loc: 12 },
      { rel: 'small.js', absolutePath: small, loc: 1 }
    ]));

    // 只有 big.js 进入行级分析；small.js（scc loc=1 < 10）与不在 scc 文件集的 outside.prelds 均不读取
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(buildSpy.mock.calls[0][1]).toBe(big);
    expect(result.totalFiles).toBe(2);
    expect(result.fileDetails).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 以 scc codeScale 为总重复率分母、scc 文件集大小为文件重复率分母', async () => {
  const dir = makeTempDir('dup-scc-denominator-');
  try {
    const a = path.join(dir, 'a.js');
    const b = path.join(dir, 'b.js');
    const c = path.join(dir, 'c.js');
    const content = Array.from({ length: 12 }, (_v, i) => `const line${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(a, content, 'utf8');
    fs.writeFileSync(b, content, 'utf8');
    fs.writeFileSync(c, Array.from({ length: 12 }, (_v, i) => `const other${i} = ${i};`).join('\n') + '\n', 'utf8');
    const detector = new DuplicationDetector({});
    // scc 口径：a/b 的 12 行全部重复；scc 统计的 codeScale 与单文件 loc 均取自 sloc
    const countSpy = jestRef.spyOn(sccCodeCounter, 'countCodeLinesByFile')
      .mockReturnValue(new Map([['a.js', 12], ['b.js', 12]]));
    const result = await detector.detect(makeSlocResult([
      { rel: 'a.js', absolutePath: a, loc: 12 },
      { rel: 'b.js', absolutePath: b, loc: 12 },
      { rel: 'c.js', absolutePath: c, loc: 12 }
    ], 40));

    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(result.duplicatedLines).toBe(24);
    expect(result.totalLines).toBe(40);
    expect(result.totalCodeDuplicationRate).toBe(60);
    // 完全一致文件 a.js、b.js 各计一次，分母为 scc 文件集大小 3
    expect(result.duplicatedFiles).toBe(2);
    expect(result.totalFiles).toBe(3);
    expect(result.totalFileDuplicationRate).toBe(66.67);
    expect(result.fileDetails.map((d: any) => d.filePath).sort()).toEqual(['a.js', 'b.js']);
    expect(result.fileDetails.every((d: any) => d.duplicationRate === 100)).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 文件重复率的分子覆盖被行级检测跳过的小文件与二进制文件', async () => {
  const dir = makeTempDir('dup-file-universe-');
  try {
    const big = path.join(dir, 'big.js');
    const small1 = path.join(dir, 'small1.js');
    const small2 = path.join(dir, 'small2.js');
    const bin1 = path.join(dir, 'bin1.js');
    const bin2 = path.join(dir, 'bin2.js');
    fs.writeFileSync(big, Array.from({ length: 12 }, (_v, i) => `const big${i} = ${i};\n`).join(''), 'utf8');
    fs.writeFileSync(small1, 'const tiny = 1;\n', 'utf8');
    fs.writeFileSync(small2, 'const tiny = 1;\n', 'utf8');
    fs.writeFileSync(bin1, Buffer.from([0x63, 0x6f, 0x00, 0x64]));
    fs.writeFileSync(bin2, Buffer.from([0x63, 0x6f, 0x00, 0x64]));
    const detector = new DuplicationDetector({});
    const result = await detector.detect(makeSlocResult([
      { rel: 'big.js', absolutePath: big, loc: 12 },
      { rel: 'small1.js', absolutePath: small1, loc: 1 },
      { rel: 'small2.js', absolutePath: small2, loc: 1 },
      { rel: 'bin1.js', absolutePath: bin1, loc: 1 },
      { rel: 'bin2.js', absolutePath: bin2, loc: 1 }
    ]));

    // 小文件与二进制文件虽被行级检测跳过，但仍属于 scc 文件集 S，应计入文件重复率分子
    expect(result.duplicatedFiles).toBe(4);
    expect(result.totalFiles).toBe(5);
    expect(result.totalFileDuplicationRate).toBe(80);
    expect(result.identicalFileDetails).toEqual([
      { duplicatedFiles: ['small1.js', 'small2.js'] },
      { duplicatedFiles: ['bin1.js', 'bin2.js'] }
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 共享窗口下被跳过的 S 文件不参与重复块分组（participates 过滤分支）', async () => {
  const dir = makeTempDir('dup-participates-');
  try {
    const a = path.join(dir, 'a.js');
    const b = path.join(dir, 'b.js');
    const small1 = path.join(dir, 'small1.js');
    const small2 = path.join(dir, 'small2.js');
    const bin1 = path.join(dir, 'bin1.js');
    const bin2 = path.join(dir, 'bin2.js');
    const shared = Array.from({ length: 12 }, (_v, i) => `const shared${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(a, shared, 'utf8');
    fs.writeFileSync(b, shared, 'utf8');
    fs.writeFileSync(small1, 'const tiny = 1;\n', 'utf8');
    fs.writeFileSync(small2, 'const tiny = 1;\n', 'utf8');
    fs.writeFileSync(bin1, Buffer.from([0x63, 0x6f, 0x00, 0x64]));
    fs.writeFileSync(bin2, Buffer.from([0x63, 0x6f, 0x00, 0x64]));
    const detector = new DuplicationDetector({});
    // 重复行按 scc 重数：a.js / b.js 各 12 行全部重复
    jestRef.spyOn(DuplicationDetector, 'getSccBinPath').mockReturnValue('/fake/scc');
    jestRef.spyOn(sccCodeCounter, 'countCodeLinesByFile')
      .mockReturnValue(new Map([['a.js', 12], ['b.js', 12]]));
    const result = await detector.detect(makeSlocResult([
      { rel: 'a.js', absolutePath: a, loc: 12 },
      { rel: 'b.js', absolutePath: b, loc: 12 },
      { rel: 'small1.js', absolutePath: small1, loc: 1 },
      { rel: 'small2.js', absolutePath: small2, loc: 1 },
      { rel: 'bin1.js', absolutePath: bin1, loc: 1 },
      { rel: 'bin2.js', absolutePath: bin2, loc: 1 }
    ]));

    // 共享窗口非空，participates 过滤真正生效：被跳过的小文件与二进制文件只进入文件重复率，
    // 不参与重复块分组，也不会因缺少源代码行映射而抛错
    expect(result.duplicatedBlocks).toBeGreaterThan(0);
    const occurrenceFiles = new Set(result.duplicationOccurrences.map((o: any) => o.filePath));
    expect([...occurrenceFiles].sort()).toEqual(['a.js', 'b.js']);
    expect(result.duplicatedFiles).toBe(6);
    expect(result.totalFiles).toBe(6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 文件重复率按原始字节比较，解码后相同文本不视为重复文件', async () => {
  const dir = makeTempDir('dup-raw-bytes-');
  try {
    const first = path.join(dir, 'first.js');
    const second = path.join(dir, 'second.js');
    // 两个不同的非法 UTF-8 字节序列按 UTF-8 解码都会变成 U+FFFD，但原始字节不同
    fs.writeFileSync(first, Buffer.from([0xff, 0x0a]));
    fs.writeFileSync(second, Buffer.from([0xfe, 0x0a]));
    const detector = new DuplicationDetector({});
    const result = await detector.detect(makeSlocResult([
      { rel: 'first.js', absolutePath: first, loc: 1 },
      { rel: 'second.js', absolutePath: second, loc: 1 }
    ]));

    expect(result.duplicatedFiles).toBe(0);
    expect(result.totalFiles).toBe(2);
    expect(result.totalFileDuplicationRate).toBe(0);
    expect(result.identicalFileDetails).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 为文件重复率补充读取 S 中文件失败时抛错并脱敏路径', async () => {
  const dir = makeTempDir('dup-file-universe-fail-');
  try {
    const small = path.join(dir, 'small.js');
    fs.writeFileSync(small, 'const tiny = 1;\n', 'utf8');
    const originalOpenSync = fs.openSync;
    jestRef.spyOn(fs, 'openSync').mockImplementation(((target: any, ...args: any[]) => {
      if (String(target) === small) throw new Error('permission denied');
      return (originalOpenSync as any)(target, ...args);
    }) as any);
    const detector = new DuplicationDetector({});

    await expect(detector.detect(makeSlocResult([
      { rel: 'small.js', absolutePath: small, loc: 1 }
    ]))).rejects.toThrow('duplication 读取文件失败（small.js）: permission denied');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 的重复行 scc 复核失败时整个扫描失败', async () => {
  const dir = makeTempDir('dup-scc-fail-');
  try {
    const a = path.join(dir, 'a.js');
    const b = path.join(dir, 'b.js');
    const content = 'const shared = 1;\n'.repeat(12);
    fs.writeFileSync(a, content, 'utf8');
    fs.writeFileSync(b, content, 'utf8');
    const detector = new DuplicationDetector({});
    jestRef.spyOn(sccCodeCounter, 'countCodeLinesByFile')
      .mockImplementation(() => { throw new Error('duplication 的 scc 重复行统计失败: scc exploded'); });
    await expect(detector.detect(makeSlocResult([
      { rel: 'a.js', absolutePath: a, loc: 12 },
      { rel: 'b.js', absolutePath: b, loc: 12 }
    ]))).rejects.toThrow('duplication 的 scc 重复行统计失败: scc exploded');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('countDuplicatedLinesWithScc 无法获取 scc 可执行文件时保留根因抛错', () => {
  jestRef.mocked(sccBinary.resolveSccBinary).mockImplementation(() => {
    throw new Error('scc 发布包未就绪：未找到包含 scc-linux-amd64.tar.gz 与校验文件的发行版');
  });
  const detector = new DuplicationDetector({});
  expect(() => detector.countDuplicatedLinesWithScc(
    new Map([['/repo/a.js', new Set([1])]]),
    new Map([['/repo/a.js', 'const a = 1;']]),
    toRel
  )).toThrow('duplication 获取 scc 可执行文件失败: scc 发布包未就绪：未找到包含 scc-linux-amd64.tar.gz 与校验文件的发行版');
});

test('countDuplicatedLinesWithScc 缺少文件内容时抛错', () => {
  jestRef.spyOn(DuplicationDetector, 'getSccBinPath').mockReturnValue('/fake/scc');
  const detector = new DuplicationDetector({});
  expect(() => detector.countDuplicatedLinesWithScc(
    new Map([['/repo/a.js', new Set([1])]]),
    new Map(),
    toRel
  )).toThrow('duplication 缺少文件内容（a.js）');
});

test('countDuplicatedLinesWithScc 的 scc 执行失败时抛出摘要错误', () => {
  jestRef.spyOn(DuplicationDetector, 'getSccBinPath').mockReturnValue('/fake/scc');
  jestRef.mocked(childProcess.execFileSync).mockImplementationOnce(() => {
    throw new Error('Command failed: /fake/scc -f json\nERROR: scc internal failure');
  });
  const detector = new DuplicationDetector({});
  expect(() => detector.countDuplicatedLinesWithScc(
    new Map([['/repo/a.js', new Set([1])]]),
    new Map([['/repo/a.js', 'const a = 1;']]),
    toRel
  )).toThrow('duplication 的 scc 重复行统计失败: ERROR: scc internal failure');
});

test('countDuplicatedLinesWithScc 兼容 Windows 反斜杠 fileContents key 查找并传递 --no-gitignore', () => {
  jestRef.spyOn(DuplicationDetector, 'getSccBinPath').mockReturnValue('/fake/scc');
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
  const detector = new DuplicationDetector({});
  const result = detector.countDuplicatedLinesWithScc(
    new Map([['/repo/a.js', new Set([1])]]),
    new Map([['\\repo\\a.js', 'const a = 1;']]),
    toRel
  );
  expect(result.get('a.js')).toBe(1);
  expect(capturedArgs).toContain('--no-gitignore');
  expect(capturedArgs).toContain('--no-config');
  expect(capturedArgs).toContain('--no-ignore');
  expect(capturedArgs).toContain('--no-scc-ignore');
});

test('calculateFileDetailsFromLines 缺少 scc 重复行统计结果时抛错', () => {
  const detector = new DuplicationDetector({});
  const sourceMap = new Map([['/repo/a.js', { sourceLines: [] }]]);
  expect(() => detector.calculateFileDetailsFromLines(
    new Map([['/repo/a.js', new Set([1])]]),
    sourceMap,
    toRel,
    new Map([['a.js', 12]]),
    null
  )).toThrow('duplication 缺少 scc 重复行统计结果');
});

test('calculateFileDetailsFromLines 单文件缺少 scc 条目时抛错（不再回退行级匹配计数）', () => {
  const detector = new DuplicationDetector({});
  const sourceMap = new Map([['/repo/hook.prelds', { sourceLines: [] }]]);
  expect(() => detector.calculateFileDetailsFromLines(
    new Map([['/repo/hook.prelds', new Set([1, 2, 3])]]),
    sourceMap,
    toRel,
    new Map([['hook.prelds', 20]]),
    new Map()
  )).toThrow('duplication scc 未返回该文件的重复行统计（hook.prelds）');
});

test('calculateFileDetailsFromLines 单文件缺少 scc loc 时抛错', () => {
  const detector = new DuplicationDetector({});
  const sourceMap = new Map([['/repo/a.js', { sourceLines: [] }]]);
  expect(() => detector.calculateFileDetailsFromLines(
    new Map([['/repo/a.js', new Set([1])]]),
    sourceMap,
    toRel,
    new Map(),
    new Map([['a.js', 1]])
  )).toThrow('duplication 缺少文件的 scc 代码行数（a.js）');
});

test('calculateFileDetailsFromLines 以 scc 重复行数为分子并按 scc loc 封顶', () => {
  const detector = new DuplicationDetector({});
  const sourceMap = new Map([
    ['/repo/a.js', { sourceLines: [] }],
    ['/repo/b.js', { sourceLines: [] }],
    ['/repo/zero.js', { sourceLines: [] }]
  ]);
  const details = detector.calculateFileDetailsFromLines(
    new Map([
      ['/repo/a.js', new Set([1, 2, 3])],
      ['/repo/b.js', new Set([1, 2, 3, 4])],
      ['/repo/zero.js', new Set([1])]
    ]),
    sourceMap,
    toRel,
    new Map([['a.js', 20], ['b.js', 20], ['zero.js', 20]]),
    // 行级匹配只标了 3 行，但 scc 复核结果为 5：以 scc 为准；b.js 的 25 超过 loc 封顶为 20
    new Map([['a.js', 5], ['b.js', 25], ['zero.js', 0]])
  );
  expect(details).toEqual([
    { filePath: 'a.js', duplicationRate: 25, duplicationLineCount: 5 },
    { filePath: 'b.js', duplicationRate: 100, duplicationLineCount: 20 }
  ]);
});

test('detectWithLineLevel 缺少文件源代码行映射时抛错', () => {
  const detector = new DuplicationDetector({});
  expect(() => detector.detectWithLineLevel(['/repo/a.js'], new Map()))
    .toThrow('duplication 缺少文件源代码行映射（a.js）');
});

test('calculateFileDetailsFromLines 兼容归一化路径找不到源代码行映射时抛错', () => {
  const detector = new DuplicationDetector({});
  expect(() => detector.calculateFileDetailsFromLines(
    new Map([['/repo/a.js', new Set([1])]]),
    new Map(),
    toRel,
    new Map([['a.js', 12]]),
    new Map([['a.js', 1]])
  )).toThrow('duplication 缺少文件源代码行映射（a.js）');
});

export {};
