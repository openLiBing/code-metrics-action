/**
 * 重复率检测器纯逻辑单测（不依赖 scc 二进制）。
 */
const { test, expect } = require('@jest/globals');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const DuplicationDetector = require('../src/detectors/DuplicationDetector');

/** 模拟 detect 内部基于 scc 文件集 S 构造的「绝对路径 → 上报相对路径」映射 */
function toRel(absolutePath: string): string {
  return absolutePath.replace(/\\/g, '/').replace(/^\/(repo|tmp)\//, '');
}

test('buildSourceLineMap 剔除行注释、块注释与空行', () => {
  const detector = new DuplicationDetector({ minLines: 3 });
  const content = ['const a = 1;', '// comment', '/* block', 'still block */', 'const b = 2;'].join('\n');
  const result = detector.buildSourceLineMap(content, '/repo/a.js');

  expect(result.sourceLines.map((l: any) => l.lineNum)).toEqual([1, 5]);
});

test('buildSourceLineMap 区分 Python docstring（注释）与行中三引号字符串（代码）', () => {
  const detector = new DuplicationDetector({ minLines: 3 });
  const content = [
    '"""module doc',
    'line2',
    '"""',
    'x = 1',
    'y = """inline',
    'still string"""'
  ].join('\n');
  const result = detector.buildSourceLineMap(content, '/repo/a.py');

  // docstring 整体不计入；行中三引号字符串整块计入代码行
  expect(result.sourceLines.map((l: any) => l.lineNum)).toEqual([4, 5, 6]);
});

test('buildSourceLineMap 支持 CMake 方括号块注释且预处理行计入代码', () => {
  const detector = new DuplicationDetector({ minLines: 3 });
  const cmakeContent = ['#[[ block', 'comment', ']]', 'add_library(x)'].join('\n');
  expect(detector.buildSourceLineMap(cmakeContent, '/repo/CMakeLists.txt').sourceLines.map((l: any) => l.lineNum))
    .toEqual([4]);

  const cContent = ['#include <stdio.h>', 'int main() {', '}'].join('\n');
  const cResult = detector.buildSourceLineMap(cContent, '/repo/a.c');
  expect(cResult.sourceLines.map((l: any) => l.lineNum)).toEqual([1, 2, 3]);
});

test('buildSourceLineMap 按 scc 语言规则处理 Markdown / HTML / SQL / Lua / Fortran 注释', () => {
  const detector = new DuplicationDetector({ minLines: 3 });

  // Markdown：scc 无注释标记，标题与 HTML 注释行都计入代码
  const md = ['# Title', '<!-- html comment -->', 'text'].join('\n');
  expect(detector.buildSourceLineMap(md, '/repo/README.md').sourceLines.map((l: any) => l.lineNum))
      .toEqual([1, 2, 3]);

  // HTML：仅 <!-- --> 块注释
  const html = ['<!-- comment -->', '<div>', '<!--', 'still comment', '-->', '</div>'].join('\n');
  expect(detector.buildSourceLineMap(html, '/repo/index.html').sourceLines.map((l: any) => l.lineNum))
      .toEqual([2, 6]);

  // SQL：-- 行注释与 /* */ 块注释
  const sql = ['-- comment', 'SELECT 1;', '/* block', 'still block */', 'SELECT 2;'].join('\n');
  expect(detector.buildSourceLineMap(sql, '/repo/a.sql').sourceLines.map((l: any) => l.lineNum))
      .toEqual([2, 5]);

  // Lua：-- 行注释与 --[[ ]] 块注释
  const lua = ['-- comment', 'local x = 1', '--[[ block', 'still block ]]', 'return x'].join('\n');
  expect(detector.buildSourceLineMap(lua, '/repo/a.lua').sourceLines.map((l: any) => l.lineNum))
      .toEqual([2, 5]);

  // Fortran Modern：! 行注释
  const fortran = ['! comment', 'program main', 'end program'].join('\n');
  expect(detector.buildSourceLineMap(fortran, '/repo/a.f90').sourceLines.map((l: any) => l.lineNum))
      .toEqual([2, 3]);
});

test('buildSourceLineMap 优先使用 scc 给出的 language（歧义扩展名不靠猜）', () => {
  const detector = new DuplicationDetector({ minLines: 3 });
  const content = ['// verilog comment', 'module m;', 'endmodule'].join('\n');
  // 显式传入 scc 输出的语言名：Verilog 的 // 注释不计入代码行
  expect(detector.buildSourceLineMap(content, '/repo/m.v', 'Verilog').sourceLines.map((l: any) => l.lineNum))
      .toEqual([2, 3]);
});

test('mergeIntervals 默认合并相邻区间，关闭后仅合并重叠', () => {
  const detector = new DuplicationDetector();
  expect(detector.mergeIntervals([
    { startLine: 1, endLine: 3 },
    { startLine: 4, endLine: 5 }
  ])).toEqual([{ startLine: 1, endLine: 5 }]);

  expect(detector.mergeIntervals([
    { startLine: 1, endLine: 3 },
    { startLine: 4, endLine: 5 }
  ], false)).toEqual([
    { startLine: 1, endLine: 3 },
    { startLine: 4, endLine: 5 }
  ]);

  expect(detector.mergeIntervals([
    { startLine: 1, endLine: 5, oversized: true },
    { startLine: 4, endLine: 8 }
  ], false)).toEqual([{ startLine: 1, endLine: 8, oversized: true }]);
});

test('calculateFileDuplication 统计完全一致文件数量', () => {
  const detector = new DuplicationDetector();
  const fingerprints = new Map([
    ['/repo/a.js', 'hash-same'],
    ['/repo/b.js', 'hash-same'],
    ['/repo/c.js', 'hash-same'],
    ['/repo/d.js', 'hash-other']
  ]);
  expect(detector.calculateFileDuplication(fingerprints)).toBe(3);
});

test('calculateIdenticalFileDetails 每组只输出一条记录', () => {
  const detector = new DuplicationDetector();
  const fingerprints = new Map([
    ['/repo/a.js', 'hash-same'],
    ['/repo/b.js', 'hash-same'],
    ['/repo/c.js', 'hash-other']
  ]);
  expect(detector.calculateIdenticalFileDetails(fingerprints, toRel)).toEqual([
    { duplicatedFiles: ['a.js', 'b.js'] }
  ]);
});

test('buildContextSegments 生成 ±上下文快照并 Base64 编码', () => {
  const detector = new DuplicationDetector();
  const content = Array.from({ length: 10 }, (_: any, i: any) => `line${i + 1}`).join('\n');
  const fileDetails = [{ filePath: 'a.js', duplicationLineCount: 2 }];
  const occurrences = [{ filePath: 'a.js', startLine: 4, endLine: 5 }];

  const result = detector.buildContextSegments(
    fileDetails,
    occurrences,
    new Map([['/repo/a.js', content]]),
    toRel
  );

  const snapshot = JSON.parse(Buffer.from(result[0].snapshotData, 'base64').toString('utf8'));
  expect(snapshot.totalLines).toBe(10);
  expect(snapshot.contextLines).toBe(5);
  expect(snapshot.truncated).toBe(false);
  expect(snapshot.segments.length).toBe(1);
  expect(Buffer.from(snapshot.segments[0].contentB64, 'base64').toString('utf8')).toBe(content);
});

test('isBinaryFile 通过 NUL 字节嗅探识别二进制文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-binary-'));
  try {
    const textFile = path.join(dir, 'a.txt');
    const binFile = path.join(dir, 'b.bin');
    fs.writeFileSync(textFile, 'plain text', 'utf8');
    fs.writeFileSync(binFile, Buffer.from([0x61, 0x00, 0x62]));
    expect(DuplicationDetector.isBinaryFile(textFile)).toBe(false);
    expect(DuplicationDetector.isBinaryFile(binFile)).toBe(true);
    expect(DuplicationDetector.isBinaryFile(path.join(dir, 'missing.txt'))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectWithLineLevel 标记跨文件重复的源代码行', () => {
  const detector = new DuplicationDetector({ minLines: 3 });
  const makeSourceLines = () =>
    Array.from({ length: 12 }, (_: any, i: any) => ({ lineNum: i + 1, text: `code_${i + 1};` }));
  const fileSourceLineMaps = new Map([
    ['/repo/a.js', { sourceLines: makeSourceLines() }],
    ['/repo/b.js', { sourceLines: makeSourceLines() }]
  ]);

  const result = detector.detectWithLineLevel(['/repo/a.js', '/repo/b.js'], fileSourceLineMaps);

  expect(result.fileDuplicatedLines.get('/repo/a.js').size).toBe(12);
  expect(result.fileDuplicatedLines.get('/repo/b.js').size).toBe(12);
  // 12 行源码按窗口 3 滑动，共 10 个窗口哈希，全部在另一文件出现
  expect(result.sharedHashWindows.size).toBe(10);
});

test('getEmptyResult 返回全零指标', () => {
  const result = new DuplicationDetector().getEmptyResult();
  expect(result.totalCodeDuplicationRate).toBe(0);
  expect(result.totalFileDuplicationRate).toBe(0);
  expect(result.fileDetails).toEqual([]);
  expect(result.duplicationOccurrences).toEqual([]);
});

// ============ detect() 全流程（真实 fixture 文件，不 mock 内部方法） ============

test('detect 全流程：跨文件 10+ 行相同代码计为重复并产出块级明细', async () => {
  const os = require('os');
  const path = require('path');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-detect-'));
  try {
    // a.js 与 b.js：12 行完全相同的有效代码（≥ 检测窗口 10 行，触发重复）
    const duplicated = Array.from({ length: 12 }, (_: any, i: number) => `const value_${i + 1} = ${i + 1};`).join('\n');
    fs.writeFileSync(path.join(tempDir, 'a.js'), duplicated + '\n', 'utf8');
    fs.writeFileSync(path.join(tempDir, 'b.js'), duplicated + '\n', 'utf8');
    // c.js：内容不同且不构成重复，验证不误报
    fs.writeFileSync(path.join(tempDir, 'c.js'), 'const uniqueOne = 100;\nconst uniqueTwo = 200;\nconst uniqueThree = 300;\n', 'utf8');

    // sloc 结果：scc 文件集 S（绝对路径 → 上报相对路径）与 scc 口径每文件 loc（12/12/3），
    // codeScale 作为总重复率分母
    const slocResult = {
      codeScale: 27,
      files: [
        { filePath: 'a.js', absolutePath: path.join(tempDir, 'a.js'), language: 'JavaScript', loc: 12 },
        { filePath: 'b.js', absolutePath: path.join(tempDir, 'b.js'), language: 'JavaScript', loc: 12 },
        { filePath: 'c.js', absolutePath: path.join(tempDir, 'c.js'), language: 'JavaScript', loc: 3 }
      ]
    };

    const detector = new DuplicationDetector({});
    // 测试环境不执行 scc 二进制：按 scc 口径注入每文件重复有效行数（a/b 各 12 行）
    detector.countDuplicatedLinesWithScc = () =>
      new Map([
        ['a.js', 12],
        ['b.js', 12]
      ]);
    const result = await detector.detect(slocResult);

    // a/b 各 12 行全部重复：duplicatedLines=24，总重复率 24/27
    expect(result.duplicatedLines).toBe(24);
    expect(result.totalCodeDuplicationRate).toBe(88.89);
    // a/b 内容完全一致：2 个文件参与一致（a、b 各计 1），占总文件数 2/3
    expect(result.totalFiles).toBe(3);
    expect(result.duplicatedFiles).toBe(2);
    expect(result.totalFileDuplicationRate).toBe(66.67);
    expect(result.identicalFileDetails.length).toBe(1);
    const identical = result.identicalFileDetails[0];
    expect(identical.duplicatedFiles.length).toBe(2);

    // 重复块出现位置：a.js 与 b.js 各 1 块，同属一个内容分组
    expect(result.duplicationOccurrences.length).toBe(2);
    const occPaths = result.duplicationOccurrences.map((o: any) => o.filePath).sort();
    expect(occPaths).toEqual(['a.js', 'b.js']);
    expect(result.duplicationOccurrences[0].groupId).toBe(result.duplicationOccurrences[1].groupId);

    // 文件级明细：仅有重复的 a.js / b.js 入列，每文件 12 行重复且带上下文快照
    const detailPaths = result.fileDetails.map((d: any) => d.filePath).sort();
    expect(detailPaths).toEqual(['a.js', 'b.js']);
    for (const d of result.fileDetails) {
      expect(d.duplicationLineCount).toBe(12);
      expect(d.snapshotData).toBeTruthy();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('detect 在无重复内容时返回全零结果', async () => {
  const os = require('os');
  const path = require('path');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-clean-'));
  try {
    // 10 行互不相同的有效代码：进入行级分析但无任何共享窗口
    const unique = Array.from({ length: 10 }, (_: any, i: number) => `const only_${i + 1} = ${i + 1};\n`).join('');
    fs.writeFileSync(path.join(tempDir, 'x.js'), unique, 'utf8');
    const detector = new DuplicationDetector({});
    const slocResult = {
      codeScale: 10,
      files: [{ filePath: 'x.js', absolutePath: path.join(tempDir, 'x.js'), language: 'JavaScript', loc: 10 }]
    };
    const result = await detector.detect(slocResult);
    expect(result.totalFiles).toBe(1);
    expect(result.totalLines).toBe(10);
    expect(result.duplicatedLines).toBe(0);
    expect(result.totalCodeDuplicationRate).toBe(0);
    expect(result.duplicatedBlocks).toBe(0);
    expect(result.duplicationOccurrences).toEqual([]);
    expect(result.fileDetails).toEqual([]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('toSccRelativePath 只在 scc 文件集映射中查找，分隔符归一化且查不到即抛错', () => {
  const relByAbsolute = new Map([['/repo/src/a.js', 'src/a.js']]);
  expect(DuplicationDetector.toSccRelativePath(relByAbsolute, '/repo/src/a.js')).toBe('src/a.js');
  expect(DuplicationDetector.toSccRelativePath(relByAbsolute, '\\repo\\src\\a.js')).toBe('src/a.js');
  expect(() => DuplicationDetector.toSccRelativePath(relByAbsolute, '/repo/other/b.js'))
    .toThrow('duplication 文件不在 scc 文件集中（b.js）');
});

test('detect 全流程：部分重复（内容不完全一致）的文件按共享窗口成组', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-partial-'));
  try {
    // a.js / b.js 前 11 行相同、尾部不同：内容不一致，但共享 2 个 10 行窗口
    const shared = Array.from({ length: 11 }, (_: any, i: number) => `const shared_${i + 1} = ${i + 1};`);
    fs.writeFileSync(path.join(tempDir, 'a.js'), [...shared, 'const tailA = 1;', 'const tailA2 = 2;'].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(tempDir, 'b.js'), [...shared, 'const tailB = 1;', 'const tailB2 = 2;'].join('\n') + '\n', 'utf8');
    const detector = new DuplicationDetector({});
    detector.countDuplicatedLinesWithScc = () => new Map([['a.js', 11], ['b.js', 11]]);
    const slocResult = {
      codeScale: 26,
      files: [
        { filePath: 'a.js', absolutePath: path.join(tempDir, 'a.js'), language: 'JavaScript', loc: 13 },
        { filePath: 'b.js', absolutePath: path.join(tempDir, 'b.js'), language: 'JavaScript', loc: 13 }
      ]
    };

    const result = await detector.detect(slocResult);

    expect(result.duplicatedLines).toBe(22);
    expect(result.totalCodeDuplicationRate).toBe(84.62);
    // 内容不完全一致：不计入总文件重复率
    expect(result.duplicatedFiles).toBe(0);
    expect(result.totalFileDuplicationRate).toBe(0);
    expect(result.identicalFileDetails).toEqual([]);
    // a.js / b.js 各 1 个重复块（第 1~11 行），同属一个内容分组
    expect(result.duplicationOccurrences.map((o: any) => [o.filePath, o.startLine, o.endLine]).sort())
      .toEqual([['a.js', 1, 11], ['b.js', 1, 11]]);
    expect(result.duplicationOccurrences[0].groupId).toBe(result.duplicationOccurrences[1].groupId);
    expect(result.fileDetails.map((d: any) => [d.filePath, d.duplicationLineCount]).sort())
      .toEqual([['a.js', 11], ['b.js', 11]]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('detectWithLineLevel 缺少文件源代码行映射时抛错（不再静默跳过该文件）', () => {
  const detector = new DuplicationDetector({});
  expect(() => detector.detectWithLineLevel(['/tmp/a.js'], new Map())).toThrow(
    'duplication 缺少文件源代码行映射（a.js）'
  );
});

test('calculateFileDetailsFromLines 缺少文件源代码行映射时抛错', () => {
  const detector = new DuplicationDetector({});
  expect(() => detector.calculateFileDetailsFromLines(
    new Map([['/tmp/a.js', new Set([1])]]),
    new Map(),
    toRel,
    new Map(),
    new Map()
  )).toThrow('duplication 缺少文件源代码行映射（a.js）');
});

test('extractBlockContent 缺少重复块原文内容时抛错（不再静默返回空串）', () => {
  const detector = new DuplicationDetector({});
  expect(() => detector.extractBlockContent('/tmp/a.js', 1, 2, new Map())).toThrow(
    'duplication 缺少重复块原文内容（a.js）'
  );
});

test('hashFileChunked 跨分块与末尾短读的 MD5 与整文件一致', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-hash-'));
  try {
    const file = path.join(dir, 'big.txt');
    const content = 'abcdefghij'.repeat(160000) + 'tail'; // 约 1.6MB，跨 1MB 分块并含末尾短读
    fs.writeFileSync(file, content, 'utf8');
    const expected = crypto.createHash('md5').update(content, 'utf8').digest('hex');
    expect(DuplicationDetector.hashFileChunked(file)).toBe(expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 中 scc Code=0 的文件不计入文件重复率分子但计入分母', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-loc0-'));
  try {
    const shared = Array.from({ length: 12 }, (_: any, i: number) => `const v${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(tempDir, 'a.js'), shared);
    fs.writeFileSync(path.join(tempDir, 'b.js'), shared);
    fs.writeFileSync(path.join(tempDir, 'empty1.js'), '');
    fs.writeFileSync(path.join(tempDir, 'empty2.js'), '');
    const detector = new DuplicationDetector({});
    detector.countDuplicatedLinesWithScc = () => new Map([['a.js', 12], ['b.js', 12]]);
    const slocResult = {
      codeScale: 24,
      files: [
        { filePath: 'a.js', absolutePath: path.join(tempDir, 'a.js'), language: 'JavaScript', loc: 12 },
        { filePath: 'b.js', absolutePath: path.join(tempDir, 'b.js'), language: 'JavaScript', loc: 12 },
        { filePath: 'empty1.js', absolutePath: path.join(tempDir, 'empty1.js'), language: 'JavaScript', loc: 0 },
        { filePath: 'empty2.js', absolutePath: path.join(tempDir, 'empty2.js'), language: 'JavaScript', loc: 0 }
      ]
    };

    const result = await detector.detect(slocResult);

    // 两个空文件 scc Code=0：计入分母 totalFiles=4，但不进入重复文件分子
    expect(result.totalFiles).toBe(4);
    expect(result.duplicatedFiles).toBe(2);
    expect(result.totalFileDuplicationRate).toBe(50);
    expect(result.identicalFileDetails.map((d: any) => d.duplicatedFiles).flat().sort()).toEqual(['a.js', 'b.js']);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

export {};
