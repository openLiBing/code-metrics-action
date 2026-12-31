/**
 * lizard 检测器纯逻辑单测（不执行 python3 -m lizard 与 scc 二进制：
 * runLizard 以实例覆写注入固定结果，函数体切片计数以 mock sccCodeCounter 注入）。
 */
const { test, expect, jest: jestRef } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

// mock sccCodeCounter：LizardDetector 在 assignFunctionLoc 中调用计数；
// mock sccBinary：scc 路径在 detect 时经运行时解析取得，避免依赖发布包下载
const mockCountCodeLinesByFile = jestRef.fn();
jestRef.mock('../src/utils/sccCodeCounter', () => ({
  countCodeLinesByFile: (...args: any[]) => mockCountCodeLinesByFile(...args)
}));
jestRef.mock('../src/utils/sccBinary', () => ({
  resolveSccBinary: () => '/fake/scc'
}));

const LizardDetector = require('../src/detectors/LizardDetector');

/** 构造 slocResult（scc 文件集 S）：files 带 absolutePath（供 lizard 读取）与 filePath（上报路径） */
function makeSlocResult(entries: Array<{ absolutePath: string; filePath: string }>) {
  return {
    files: entries.map((e) => ({ ...e, language: 'JavaScript', loc: 10, commentLines: 0 }))
  };
}

test('isLizardSupportedFile 只接受 lizard 真正支持的扩展名', () => {
  expect(LizardDetector.isLizardSupportedFile('a.js')).toBe(true);
  expect(LizardDetector.isLizardSupportedFile('a.TSX')).toBe(true);
  expect(LizardDetector.isLizardSupportedFile('a.py')).toBe(true);
  expect(LizardDetector.isLizardSupportedFile('a.f90')).toBe(true);
  // lizard 1.26.x 新增且 scc 4.1.0 可识别的语言扩展名
  expect(LizardDetector.isLizardSupportedFile('a.groovy')).toBe(true);
  expect(LizardDetector.isLizardSupportedFile('a.gradle')).toBe(true);
  expect(LizardDetector.isLizardSupportedFile('a.dart')).toBe(true);
  expect(LizardDetector.isLizardSupportedFile('a.fs')).toBe(true);
  expect(LizardDetector.isLizardSupportedFile('a.svelte')).toBe(true);
  expect(LizardDetector.isLizardSupportedFile('a.md')).toBe(false);
  expect(LizardDetector.isLizardSupportedFile('a.json')).toBe(false);
  expect(LizardDetector.isLizardSupportedFile('a.yaml')).toBe(false);
  expect(LizardDetector.isLizardSupportedFile('a.svg')).toBe(false);
  expect(LizardDetector.isLizardSupportedFile('Makefile')).toBe(false);
  expect(LizardDetector.isLizardSupportedFile('')).toBe(false);
});

test('countDefinitionLinesInLines 识别 Python 冒号与 C 风格左花括号', () => {
  const count = (content: string) => LizardDetector.countDefinitionLinesInLines(content.split('\n'), 1);
  expect(count('def f():\n    pass\n')).toBe(1);
  // ')' 与下一行 '{' 的分支返回签名起始到 '{' 的行数（'{' 属定义行，不进入函数体）
  expect(count('int f()\n{\n  return 1;\n}\n')).toBe(2);
  // 多行签名以 '{' 结束行作为定义行数
  expect(count('function f(\n  a,\n  b) {\n}\n')).toBe(3);
  expect(count('single line')).toBe(1);
});

test('countDefinitionLinesInLines 起始行越界时按 1 行定义处理', () => {
  expect(LizardDetector.countDefinitionLinesInLines(['x'], 5)).toBe(1);
  expect(LizardDetector.countDefinitionLinesInLines([], 1)).toBe(1);
});

test('countDefinitionLinesInLines 识别行尾注释且不越过函数 endLine', () => {
  expect(
    LizardDetector.countDefinitionLinesInLines(
      ['def f():  # noqa', '    if x:', '        pass'],
      1,
      3
    )
  ).toBe(1);
  // 未找到定义结束符时只在 endLine 范围内查找，不能把下一函数的定义行算进来
  expect(
    LizardDetector.countDefinitionLinesInLines(
      ['function f()', '    if (x) {', '}'],
      1,
      1
    )
  ).toBe(1);
  expect(
    LizardDetector.countDefinitionLinesInLines(['a', 'b'], 2, 1)
  ).toBe(1);
});

test('stripTrailingLineComment 只在引号外剥离行尾注释', () => {
  expect(LizardDetector.stripTrailingLineComment('const url = "http://x"; // c')).toBe(
    'const url = "http://x"; '
  );
  expect(LizardDetector.stripTrailingLineComment("const s = '# not comment';")).toBe(
    "const s = '# not comment';"
  );
  expect(LizardDetector.stripTrailingLineComment('const a = "x\\"y"; // c')).toBe(
    'const a = "x\\"y"; '
  );
  expect(LizardDetector.stripTrailingLineComment('const a = 1; # c')).toBe('const a = 1; ');
  expect(LizardDetector.stripTrailingLineComment('#include <x>')).toBe('');
  expect(LizardDetector.stripTrailingLineComment('const s = `a // b`; // c')).toBe(
    'const s = `a // b`; '
  );
  expect(LizardDetector.stripTrailingLineComment('const a = 1;')).toBe('const a = 1;');
  // JS/TS 私有方法定义行的 `#` 不是注释，不能剥掉定义结束符
  expect(LizardDetector.stripTrailingLineComment('  #foo() {')).toBe('  #foo() {');
  expect(
    LizardDetector.countDefinitionLinesInLines(['  #foo() {', '    return 1;', '  }'], 1, 3)
  ).toBe(1);
});

test('stripTrailingLineComment 保留 JS/TS 私有方法定义行的修饰符前缀', () => {
  expect(LizardDetector.stripTrailingLineComment('  async #foo() {')).toBe('  async #foo() {');
  expect(LizardDetector.stripTrailingLineComment('  static #m() {')).toBe('  static #m() {');
  expect(LizardDetector.stripTrailingLineComment('  get #x() {')).toBe('  get #x() {');
  expect(LizardDetector.stripTrailingLineComment('  *#gen() {')).toBe('  *#gen() {');
  expect(LizardDetector.stripTrailingLineComment('  static async *#gen() {')).toBe(
    '  static async *#gen() {'
  );
  // 修饰符与 `*` 连写（无空白）同样是合法的 JS 私有生成器方法定义
  expect(LizardDetector.stripTrailingLineComment('  async* #gen() {')).toBe('  async* #gen() {');
  expect(
    LizardDetector.countDefinitionLinesInLines(['  async* #gen() {', '    if (x) {', '  }'], 1, 3)
  ).toBe(1);
  expect(
    LizardDetector.countDefinitionLinesInLines(['  async #foo() {', '    if (x) {', '  }'], 1, 3)
  ).toBe(1);
  // 修饰符白名单只收合法前缀：`private #foo()` / `return #foo()` 不是私有方法定义，仍按注释剥离
  expect(LizardDetector.stripTrailingLineComment('private #foo()')).toBe('private ');
  expect(LizardDetector.stripTrailingLineComment('return #foo()')).toBe('return ');
});

test('stripTrailingLineComment 剥离行内块注释与定义行尾伪私有方法写法', () => {
  expect(LizardDetector.stripTrailingLineComment('const url = "http://x"; /* c */')).toBe(
    'const url = "http://x"; '
  );
  expect(LizardDetector.stripTrailingLineComment('function f() { /* comment */')).toBe(
    'function f() { '
  );
  expect(LizardDetector.stripTrailingLineComment('const a = 1; /* 未闭合')).toBe('const a = 1; ');
  // `def f():  #foo()` 位于定义行尾、`#` 前已有代码，按注释剥离，不误当 JS 私有方法
  expect(LizardDetector.stripTrailingLineComment('def f():  #foo()')).toBe('def f():  ');
  expect(LizardDetector.countDefinitionLinesInLines(['def f():  #foo()', '    pass'], 1, 2)).toBe(1);
  expect(LizardDetector.stripTrailingLineComment('x = 1 # foo()')).toBe('x = 1 ');
  // 行尾 `) { /* c */` 仍能识别定义行结束符
  expect(
    LizardDetector.countDefinitionLinesInLines(['function f()', ') { /* comment */'], 1, 2)
  ).toBe(2);
});

test('calculateMetricsFromLizard 只取函数数、圈复杂度与起止行（函数代码行由 scc 切片回填）', () => {
  const detector = new LizardDetector();
  // 不再读取源文件：filename 指向不存在的路径也不影响解析
  const result = detector.calculateMetricsFromLizard({
    functions: [
      { name: 'f', cyclomatic_complexity: 3, nloc: 4, start_line: 1, end_line: 4, filename: '/not/exist/a.py' }
    ]
  });

  expect(result.totalFunctions).toBe(1);
  expect(result.totalCC).toBe(3);
  expect(result.totalNloc).toBe(0);
  expect(result.functions[0]).toEqual({
    name: 'f',
    cc: 3,
    startLine: 1,
    endLine: 4,
    filename: '/not/exist/a.py'
  });
});

test('calculateMetricsFromLizard 在输出缺少 functions 字段时抛错', () => {
  const detector = new LizardDetector();
  expect(() => detector.calculateMetricsFromLizard({})).toThrow('lizard 输出缺少 functions 字段，无法统计数据');
  expect(() => detector.calculateMetricsFromLizard(null)).toThrow('lizard 输出缺少 functions 字段，无法统计数据');
});

test('calculateMetricsFromLizard 在函数缺少位置信息时抛错', () => {
  const detector = new LizardDetector();
  expect(() => detector.calculateMetricsFromLizard({
    functions: [{ name: 'f', cyclomatic_complexity: 1, nloc: 4 }]
  })).toThrow('lizard 输出缺少函数位置信息（f）');
  // 缺少 end_line 同样无法定位函数体切片
  expect(() => detector.calculateMetricsFromLizard({
    functions: [{ name: 'g', cyclomatic_complexity: 1, nloc: 4, start_line: 1, filename: '/x/a.js' }]
  })).toThrow('lizard 输出缺少函数位置信息（g）');
});

test('parseTextOutput 解析 lizard 文本输出并保留函数位置', () => {
  const detector = new LizardDetector();
  const file = path.join('/repo', 'a.py');
  const line = `   2      5     10      0      20 f@1-2@${file}`;
  const result = detector.parseTextOutput(`NLOC CCN token PARAM length name@start-end@file\n${line}`);

  expect(result.totalFunctions).toBe(1);
  expect(result.totalCC).toBe(5);
  // 文本表格中的 NLOC 列不采用：函数代码行统一由 scc 切片回填
  expect(result.totalNloc).toBe(0);
  expect(result.functions[0]).toEqual({ name: 'f', cc: 5, startLine: 1, endLine: 2, filename: file });
});

test('parseTextOutput 遇到 lizard 告警段后停止解析，不重复累计函数', () => {
  const detector = new LizardDetector();
  const file = path.join('/repo', 'a.py');
  const line = `   2      5     10      0      20 f@1-2@${file}`;
  const output = [
    'NLOC CCN token PARAM length name@start-end@file',
    line,
    '!!!! Warnings (cyclomatic_complexity > 15) or length > 1000 or parameter_count > 100 !!!!',
    'NLOC CCN token PARAM length name@start-end@file',
    line
  ].join('\n');

  const result = detector.parseTextOutput(output);

  expect(result.totalFunctions).toBe(1);
  expect(result.totalCC).toBe(5);
  expect(result.totalNloc).toBe(0);
});

test('parseTextOutput 不把含 Warnings/!!!! 的函数名或路径误判为告警段', () => {
  const detector = new LizardDetector();
  const file = path.join('/repo', 'Warnings!!!!', 'a.py');
  const output = [
    'NLOC CCN token PARAM length name@start-end@file',
    `   2      3      8      0      12 showWarnings@1-2@${file}`,
    `   2      4      8      0      12 g@4-5@${file}`,
    '!!!! Warnings (cyclomatic_complexity > 15) or length > 1000 or parameter_count > 100 !!!!',
    `   2      5      8      0      12 duplicate@1-2@${file}`
  ].join('\n');

  const result = detector.parseTextOutput(output);

  expect(result.totalFunctions).toBe(2);
  expect(result.totalCC).toBe(7);
  expect(result.functions.map((f: any) => f.name)).toEqual(['showWarnings', 'g']);
});

test('getEmptyResult 函数总数为 0 时两个均值指标为 null', () => {
  const result = new LizardDetector().getEmptyResult();
  expect(result).toEqual({
    totalFunctions: 0,
    totalNloc: 0,
    averageFunctionLoc: null,
    totalCyclomaticComplexity: 0,
    averageCyclomaticComplexity: null,
    cyclomaticComplexityPerFile: 0,
    fileDetails: []
  });
});

test('getName 返回 lizard，sccPath 默认在 detect 时经 sccBinary 解析', () => {
  const detector = new LizardDetector({});
  expect(detector.getName()).toBe('lizard');
  expect(detector.sccPath).toBeNull();
});

test('writeInputFile 把文件列表写入临时文件供 -f 读取', () => {
  const detector = new LizardDetector({});
  const inputPath = detector.writeInputFile(['/repo/a.js', '/repo/b.js']);
  try {
    expect(fs.readFileSync(inputPath, 'utf8')).toBe('/repo/a.js\n/repo/b.js');
  } finally {
    fs.rmSync(inputPath, { force: true });
  }
});

test('aggregateFileDetails 按文件聚合函数数与平均指标，上报路径取自 scc 文件集', () => {
  const detector = new LizardDetector();
  const details = detector.aggregateFileDetails(
    [
      { name: 'a', nloc: 4, cc: 2, startLine: 1, endLine: 4, filename: '/repo/a.js' },
      { name: 'b', nloc: 6, cc: 4, startLine: 6, endLine: 10, filename: '/repo/a.js' }
    ],
    new Map([['/repo/a.js', 'a.js']])
  );

  expect(details.length).toBe(1);
  expect(details[0]).toEqual({
    filePath: 'a.js',
    functionCount: 2,
    avgFunctionLoc: 5,
    avgCyclomaticComplexity: 3,
    functionDetails: [
      { functionName: 'a', functionLoc: 4, startLine: 1, endLine: 4 },
      { functionName: 'b', functionLoc: 6, startLine: 6, endLine: 10 }
    ]
  });
});

test('aggregateFileDetails 兼容 lizard 回传的 Windows 反斜杠路径', () => {
  const detector = new LizardDetector();
  const details = detector.aggregateFileDetails(
    [{ name: 'a', nloc: 4, cc: 2, startLine: 1, endLine: 4, filename: '\\repo\\a.js' }],
    new Map([['/repo/a.js', 'a.js']])
  );
  expect(details[0].filePath).toBe('a.js');
});

test('aggregateFileDetails 函数列表为空时返回空数组', () => {
  expect(new LizardDetector().aggregateFileDetails([], new Map())).toEqual([]);
});

test('aggregateFileDetails 在函数缺少所属文件时抛错', () => {
  const detector = new LizardDetector();
  expect(() => detector.aggregateFileDetails(
    [{ name: 'f', nloc: 4, cc: 2, startLine: 1, endLine: 4, filename: '' }],
    new Map()
  )).toThrow('lizard 输出缺少函数所属文件（f），无法聚合文件级指标');
});

test('aggregateFileDetails 在函数文件不在 scc 文件集中时抛错（不再静默兜底）', () => {
  const detector = new LizardDetector();
  expect(() => detector.aggregateFileDetails(
    [{ name: 'f', nloc: 4, cc: 2, startLine: 1, endLine: 4, filename: '/repo/other.js' }],
    new Map([['/repo/a.js', 'a.js']])
  )).toThrow('lizard 输出的函数文件不在 scc 文件集中（other.js）');
});

// ============ assignFunctionLoc：函数体切片经 scc 计数（mock） ============

test('assignFunctionLoc 切片不含定义行、保留原文件名，逐函数回填 scc 口径代码行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, [
      'function f1() {',
      '  return 1;',
      '}',
      'function f2() {',
      '  const a = 1;',
      '  const b = 2;',
      '  return a + b;',
      '}',
      ''
    ].join('\n'));
    mockCountCodeLinesByFile.mockImplementation((_sccPath: any, entries: any[]) => {
      // 模拟 scc：去掉空行后的有效行数
      return new Map(entries.map((e) => [e.path, e.lines.filter((l: string) => l.trim()).length]));
    });

    const functions = [
      { name: 'f1', cc: 1, startLine: 1, endLine: 3, filename: file },
      { name: 'f2', cc: 1, startLine: 4, endLine: 8, filename: file }
    ];
    const total = new LizardDetector({ sccPath: '/fake/scc' }).assignFunctionLoc(functions);

    expect(total).toBe(6);
    expect(functions.map((f: any) => f.nloc)).toEqual([2, 4]);
    // 一次 scc 调用；切片路径 f<序号>/<原文件名>，行内容为函数体（含结束括号，不含定义行）
    expect(mockCountCodeLinesByFile).toHaveBeenCalledTimes(1);
    expect(mockCountCodeLinesByFile.mock.calls[0][0]).toBe('/fake/scc');
    expect(mockCountCodeLinesByFile.mock.calls[0][2]).toBe('lizard 函数代码行统计失败');
    expect(mockCountCodeLinesByFile.mock.calls[0][1]).toEqual([
      { path: 'f0/a.js', lines: ['  return 1;', '}'] },
      { path: 'f1/a.js', lines: ['  const a = 1;', '  const b = 2;', '  return a + b;', '}'] }
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('assignFunctionLoc 为无扩展名源码切片保留 shebang 行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-shebang-'));
  try {
    const file = path.join(dir, 'script');
    fs.writeFileSync(file, ['#!/usr/bin/env node', 'function f() {', '  return 1;', '}', ''].join('\n'));
    mockCountCodeLinesByFile.mockImplementation((_sccPath: any, entries: any[]) => {
      return new Map(entries.map((e) => [e.path, e.lines.length]));
    });

    const functions = [{ name: 'f', cc: 1, startLine: 2, endLine: 4, filename: file }];
    expect(new LizardDetector({}).assignFunctionLoc(functions)).toBe(2);
    expect(mockCountCodeLinesByFile.mock.calls[0][1]).toEqual([
      { path: 'f0/script', lines: ['  return 1;', '}'], shebang: '#!/usr/bin/env node' }
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('assignFunctionLoc 多行定义只切出定义行之后的函数体', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-def-'));
  try {
    const file = path.join(dir, 'a.py');
    fs.writeFileSync(file, ['def f(', '    a,',
      '    b):', '    return a + b', '', ''].join('\n'));
    mockCountCodeLinesByFile.mockReturnValue(new Map([['f0/a.py', 1]]));

    const functions = [{ name: 'f', cc: 1, startLine: 1, endLine: 4, filename: file }];
    expect(new LizardDetector({}).assignFunctionLoc(functions)).toBe(1);
    // 三行定义（def f( / a, / b):）之后的函数体只有 return 一行
    expect(mockCountCodeLinesByFile.mock.calls[0][1]).toEqual([
      { path: 'f0/a.py', lines: ['    return a + b'] }
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('assignFunctionLoc 左花括号独占一行时按定义行处理，函数体不包含 { 行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-allman-'));
  try {
    const file = path.join(dir, 'a.c');
    fs.writeFileSync(file, ['int f()', '{', '  return 1;', '}', ''].join('\n'));
    mockCountCodeLinesByFile.mockImplementation((_sccPath: any, entries: any[]) => {
      return new Map(entries.map((e) => [e.path, e.lines.filter((l: string) => l.trim()).length]));
    });

    const functions = [{ name: 'f', cc: 1, startLine: 1, endLine: 4, filename: file }];
    const total = new LizardDetector({}).assignFunctionLoc(functions);

    expect(total).toBe(2);
    expect((functions[0] as any).nloc).toBe(2);
    // 切片首行为函数体而非独占一行的 `{`
    expect(mockCountCodeLinesByFile.mock.calls[0][1]).toEqual([
      { path: 'f0/a.c', lines: ['  return 1;', '}'] }
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('assignFunctionLoc 单行函数切片为空时记 0，不交给 scc 计数', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-empty-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'function f1() {}\nfunction f2() {}\n');
    mockCountCodeLinesByFile.mockImplementation((_sccPath: any, entries: any[]) => {
      return new Map(entries.map((e) => [e.path, e.lines.length]));
    });

    const functions = [
      { name: 'f1', cc: 1, startLine: 1, endLine: 1, filename: file },
      { name: 'f2', cc: 1, startLine: 2, endLine: 2, filename: file }
    ];
    expect(new LizardDetector({}).assignFunctionLoc(functions)).toBe(0);
    expect(functions.map((f: any) => f.nloc)).toEqual([0, 0]);
    // 没有任何切片条目：传给 scc 计数环节的条目列表为空（该环节对空列表直接返回空 Map）
    expect(mockCountCodeLinesByFile).toHaveBeenCalledTimes(1);
    expect(mockCountCodeLinesByFile.mock.calls[0][1]).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('assignFunctionLoc 同一文件的多个函数只读取一次源文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-cache-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, ['function f1() {', '  return 1;', '}'].join('\n'));
    mockCountCodeLinesByFile.mockReturnValue(new Map([['f0/a.js', 2], ['f1/a.js', 2]]));
    const originalReadFileSync = fs.readFileSync;
    const spy = jestRef.spyOn(fs, 'readFileSync').mockImplementation(((target: any, ...rest: any[]) =>
      (originalReadFileSync as any)(target, ...rest)) as any);

    const functions = [
      { name: 'f1', cc: 1, startLine: 1, endLine: 3, filename: file },
      { name: 'f1', cc: 1, startLine: 1, endLine: 3, filename: file }
    ];
    new LizardDetector({}).assignFunctionLoc(functions);

    expect(spy.mock.calls.filter((c: any[]) => String(c[0]) === file)).toHaveLength(1);
  } finally {
    jestRef.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('assignFunctionLoc 读取源文件失败时抛错并提示基名', () => {
  const functions = [{ name: 'f', cc: 1, startLine: 1, endLine: 2, filename: '/not/exist/a.py' }];
  expect(() => new LizardDetector({}).assignFunctionLoc(functions))
    .toThrow(/lizard 函数代码行统计失败: 读取源文件失败（a\.py）: /);
});

test('assignFunctionLoc 在 scc 未返回切片计数时抛错（不回退本地计数）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-missing-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, ['function f() {', '  return 1;', '}'].join('\n'));
    mockCountCodeLinesByFile.mockReturnValue(new Map());

    expect(() => new LizardDetector({}).assignFunctionLoc([
      { name: 'f', cc: 1, startLine: 1, endLine: 3, filename: file }
    ])).toThrow('lizard 函数代码行统计失败: scc 未返回函数体切片的计数（a.js）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('assignFunctionLoc 透传 scc 计数环节的失败原因', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-sccfail-'));
  try {
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, ['function f() {', '  return 1;', '}'].join('\n'));
    mockCountCodeLinesByFile.mockImplementation(() => {
      throw new Error('lizard 函数代码行统计失败: scc 发布包未就绪');
    });

    expect(() => new LizardDetector({}).assignFunctionLoc([
      { name: 'f', cc: 1, startLine: 1, endLine: 3, filename: file }
    ])).toThrow('lizard 函数代码行统计失败: scc 发布包未就绪');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

// ============ detect 主流程 ============

test('detect 只分析 scc 文件集中的文件，函数代码行取 scc 切片结果', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-detect-'));
  try {
    const abs = path.join(tempDir, 'a.js');
    fs.writeFileSync(abs, ['function f1() {', '  return 1;', '}',
      'function f2() {', '  const a = 1;', '  const b = 2;', '  return a + b;', '}'].join('\n'));
    const detector = new LizardDetector({});
    // 覆写 runLizard（实例方法）：不依赖 python3/lizard 二进制，直接注入固定结果
    detector.runLizard = jestRef.fn().mockReturnValue({
      totalFunctions: 3,
      totalNloc: 999,
      totalCC: 8,
      functions: [
        { name: 'f1', nloc: 0, cc: 1, startLine: 1, endLine: 3, filename: abs },
        { name: 'f2', nloc: 0, cc: 2, startLine: 4, endLine: 8, filename: abs },
        // lizard 对 Markdown 的 CLike 回退可能产出伪函数，必须被扩展名过滤掉
        { name: 'mdPseudo', nloc: 0, cc: 5, startLine: 1, endLine: 2, filename: path.join(tempDir, 'readme.md') }
      ]
    });
    mockCountCodeLinesByFile.mockReturnValue(new Map([['f0/a.js', 2], ['f1/a.js', 4]]));

    const result = await detector.detect(makeSlocResult([{ absolutePath: abs, filePath: 'a.js' }]));

    // lizard 只接收 scc 文件集中的绝对路径
    expect(detector.runLizard).toHaveBeenCalledWith([abs], expect.any(Number));
    expect(result.totalFunctions).toBe(2);
    // 不采用 lizard 自带的 NLOC（999），以 scc 切片为准
    expect(result.totalNloc).toBe(6);
    expect(result.averageFunctionLoc).toBe(3);
    expect(result.averageCyclomaticComplexity).toBe(1.5);
    // 文件维度：Σ圈复杂度 ÷ 含函数的文件数（这里只有 1 个文件）
    expect(result.cyclomaticComplexityPerFile).toBe(3);
    // 同一文件的函数聚合为一条文件级明细，filePath 与 sloc 一致
    expect(result.fileDetails).toEqual([{
      filePath: 'a.js',
      functionCount: 2,
      avgFunctionLoc: 3,
      avgCyclomaticComplexity: 1.5,
      functionDetails: [
        { functionName: 'f1', functionLoc: 2, startLine: 1, endLine: 3 },
        { functionName: 'f2', functionLoc: 4, startLine: 4, endLine: 8 }
      ]
    }]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('detect 在 scc 文件集为空时不运行 lizard，直接返回无数据空结果（均值 null）', async () => {
  const detector = new LizardDetector({});
  detector.runLizard = jestRef.fn();
  const result = await detector.detect({ files: [] });
  expect(result.averageFunctionLoc).toBeNull();
  expect(result.averageCyclomaticComplexity).toBeNull();
  expect(result.fileDetails).toEqual([]);
  expect(detector.runLizard).not.toHaveBeenCalled();

  // 未传 slocResult 同样视为空文件集
  expect((await detector.detect()).totalFunctions).toBe(0);
  expect(detector.runLizard).not.toHaveBeenCalled();
});

test('detect 在 scc 文件集内没有 lizard 支持的文件时不运行 lizard，直接返回无数据空结果', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-unupported-'));
  try {
    const abs = path.join(tempDir, 'README.md');
    fs.writeFileSync(abs, '# doc\n', 'utf8');
    const detector = new LizardDetector({});
    detector.runLizard = jestRef.fn();
    const result = await detector.detect(makeSlocResult([{ absolutePath: abs, filePath: 'README.md' }]));
    expect(result.averageFunctionLoc).toBeNull();
    expect(result.averageCyclomaticComplexity).toBeNull();
    expect(result.fileDetails).toEqual([]);
    expect(detector.runLizard).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('detect 在函数总数为 0 时返回无数据空结果（均值 null）', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-empty-'));
  try {
    const abs = path.join(tempDir, 'a.js');
    fs.writeFileSync(abs, 'function f1() {}\n', 'utf8');
    const detector = new LizardDetector({});
    // lizard 正常运行但只返回不支持格式（如 Markdown）的伪函数，过滤后函数总数为 0（属于正常结果，不是失败）
    detector.runLizard = jestRef.fn(() => ({
      totalFunctions: 1,
      totalNloc: 1,
      totalCC: 1,
      functions: [{ name: 'pseudo', nloc: 1, cc: 1, startLine: 1, endLine: 1, filename: path.join(tempDir, 'README.md') }]
    }));
    const result = await detector.detect(makeSlocResult([{ absolutePath: abs, filePath: 'a.js' }]));

    expect(detector.runLizard).toHaveBeenCalledTimes(1);
    // 均值指标无数据返回 null，而不是误报为 0
    expect(result.totalFunctions).toBe(0);
    expect(result.averageFunctionLoc).toBeNull();
    expect(result.averageCyclomaticComplexity).toBeNull();
    expect(result.fileDetails).toEqual([]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('detect 在 runLizard 抛错时直接抛出带原因摘要的错误（不再返回全 0 或 failed 状态）', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-failed-'));
  try {
    const abs = path.join(tempDir, 'a.js');
    fs.writeFileSync(abs, 'function f1() {}\n', 'utf8');
    const detector = new LizardDetector({});
    // 模拟 /usr/bin/python3: No module named lizard：命令回显是噪音行，摘要只保留关键行
    detector.runLizard = () => {
      throw new Error(
        'Command failed: python3 -m lizard -f /tmp/lizard_input.txt --csv\n/usr/bin/python3: No module named lizard'
      );
    };
    await expect(detector.detect(makeSlocResult([{ absolutePath: abs, filePath: 'a.js' }])))
      .rejects.toThrow('lizard 扫描失败: python3: No module named lizard');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('detect 在 lizard 返回了 scc 文件集之外的文件时抛错', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-outside-'));
  try {
    const abs = path.join(tempDir, 'a.js');
    fs.writeFileSync(abs, 'function f1() {}\n', 'utf8');
    // b.js 可读但不在 scc 文件集中（lizard 只应返回文件集内的文件）
    fs.writeFileSync(path.join(tempDir, 'b.js'), 'function g() {}\n', 'utf8');
    const detector = new LizardDetector({});
    detector.runLizard = () => ({
      totalFunctions: 1,
      totalNloc: 1,
      totalCC: 1,
      functions: [{ name: 'f1', nloc: 1, cc: 1, startLine: 1, endLine: 1, filename: path.join(tempDir, 'b.js') }]
    });
    mockCountCodeLinesByFile.mockReturnValue(new Map());
    await expect(detector.detect(makeSlocResult([{ absolutePath: abs, filePath: 'a.js' }])))
      .rejects.toThrow('lizard 输出的函数文件不在 scc 文件集中（b.js）');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('detect 在函数代码行统计失败时抛错（整个插件失败，不上报残缺指标）', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-fail-'));
  try {
    const abs = path.join(tempDir, 'a.js');
    fs.writeFileSync(abs, 'function f1() {}\n', 'utf8');
    const detector = new LizardDetector({});
    detector.runLizard = () => ({
      totalFunctions: 1,
      totalNloc: 1,
      totalCC: 1,
      functions: [{ name: 'f1', nloc: 1, cc: 1, startLine: 1, endLine: 2, filename: abs }]
    });
    mockCountCodeLinesByFile.mockImplementation(() => {
      throw new Error('lizard 函数代码行统计失败: scc exit 1');
    });
    await expect(detector.detect(makeSlocResult([{ absolutePath: abs, filePath: 'a.js' }])))
      .rejects.toThrow('lizard 函数代码行统计失败: scc exit 1');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('assignFunctionLoc 超过 1000 个函数时分批交给 scc，entryPath 使用全局序号', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-batch-'));
  try {
    const file = path.join(dir, 'a.js');
    // 每个函数 3 行（定义行含 `{` + 函数体 return + 结束括号 `}`）
    const sourceLines: string[] = [];
    for (let i = 0; i < 1001; i++) {
      sourceLines.push('function f' + i + '() {', '  return ' + i + ';', '}');
    }
    fs.writeFileSync(file, sourceLines.join('\n'));
    mockCountCodeLinesByFile.mockImplementation((_sccPath: any, entries: any[]) =>
      new Map(entries.map((e) => [e.path, e.lines.length]))
    );

    const functions = Array.from({ length: 1001 }, (_, i) => ({
      name: 'f' + i, cc: 1, startLine: i * 3 + 1, endLine: i * 3 + 3, filename: file
    }));
    const total = new LizardDetector({}).assignFunctionLoc(functions);

    // 每批 1000 个函数，共 2 次 scc 调用；第二批的 entryPath 序号从 f1000/ 起
    expect(mockCountCodeLinesByFile).toHaveBeenCalledTimes(2);
    expect(mockCountCodeLinesByFile.mock.calls[0][1]).toHaveLength(1000);
    expect(mockCountCodeLinesByFile.mock.calls[0][1][0].path).toBe('f0/a.js');
    expect(mockCountCodeLinesByFile.mock.calls[1][1]).toHaveLength(1);
    expect(mockCountCodeLinesByFile.mock.calls[1][1][0].path).toBe('f1000/a.js');
    expect(functions.every((f: any) => f.nloc === 2)).toBe(true);
    expect(total).toBe(2002);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

test('assignFunctionLoc 跨批切换源文件时按当前文件重新读取与切片', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-loc-multifile-'));
  try {
    const fileA = path.join(dir, 'a.js');
    const fileB = path.join(dir, 'b.js');
    fs.writeFileSync(fileA, ['function fa() {', '  return 1;', '}'].join('\n'));
    fs.writeFileSync(fileB, ['function fb() {', '  return a;', '  return b;', '}'].join('\n'));
    mockCountCodeLinesByFile.mockImplementation((_sccPath: any, entries: any[]) =>
      new Map(entries.map((e) => [e.path, e.lines.length]))
    );

    const functions = [
      { name: 'fa', cc: 1, startLine: 1, endLine: 3, filename: fileA },
      { name: 'fb', cc: 1, startLine: 1, endLine: 4, filename: fileB }
    ];
    const total = new LizardDetector({}).assignFunctionLoc(functions);

    expect(functions.map((f: any) => f.nloc)).toEqual([2, 3]);
    expect(total).toBe(5);
    expect(mockCountCodeLinesByFile.mock.calls[0][1]).toEqual([
      { path: 'f0/a.js', lines: ['  return 1;', '}'] },
      { path: 'f1/b.js', lines: ['  return a;', '  return b;', '}'] }
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    mockCountCodeLinesByFile.mockReset();
  }
});

export {};
