/**
 * lizard 检测器纯逻辑单测（不执行 python3 -m lizard）。
 */
const { test, expect, jest: jestRef } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');
const LizardDetector = require('../src/detectors/LizardDetector');
const { computeLizardTimeoutMs, MIN_LIZARD_TIMEOUT_MS } = require('../src/utils/scanTimeout');

test('isSourceLine 过滤空行与注释行', () => {
  expect(LizardDetector.isSourceLine('')).toBe(false);
  expect(LizardDetector.isSourceLine('   ')).toBe(false);
  expect(LizardDetector.isSourceLine('# comment')).toBe(false);
  expect(LizardDetector.isSourceLine('// comment')).toBe(false);
  expect(LizardDetector.isSourceLine('/* block')).toBe(false);
  expect(LizardDetector.isSourceLine('* line')).toBe(false);
  expect(LizardDetector.isSourceLine('*/')).toBe(false);
  expect(LizardDetector.isSourceLine('const a = 1;')).toBe(true);
});

test('countDefinitionLinesInLines 识别 Python 冒号与 C 风格左花括号', () => {
  const detector = new LizardDetector();
  expect(detector.countDefinitionLinesInLines(['def f():', '    pass', ''], 1)).toBe(1);
  // ')' 与下一行 '{' 的分支返回签名起始到 ')' 的行数
  expect(detector.countDefinitionLinesInLines(['int f()', '{', '  return 1;', '}', ''], 1)).toBe(1);
  // 多行签名以 '{' 结束行作为定义行数
  expect(detector.countDefinitionLinesInLines(['function f(', '  a,', '  b) {', '}', ''], 1)).toBe(3);
  expect(detector.countDefinitionLinesInLines(['single line'], 1)).toBe(1);
});

test('calculateBodyNlocInLines 仅统计函数体有效代码行', () => {
  const detector = new LizardDetector();
  const content = ['def f():', '    a = 1', '    # comment', '    b = 2', ''].join('\n');
  expect(detector.calculateBodyNlocInLines(content.split('\n'), 1, 4, 1)).toBe(2);
});

test('aggregateFileDetails 按文件聚合函数数与平均指标', () => {
  const detector = new LizardDetector();
  const details = detector.aggregateFileDetails(
    [
      { name: 'a', nloc: 4, cc: 2, startLine: 1, endLine: 4, filename: '/repo/a.js' },
      { name: 'b', nloc: 6, cc: 4, startLine: 6, endLine: 10, filename: '/repo/a.js' }
    ],
    ['/repo']
  );

  expect(details.length).toBe(1);
  expect(details[0].filePath).toBe('a.js');
  expect(details[0].functionCount).toBe(2);
  expect(details[0].avgFunctionLoc).toBe(5);
  expect(details[0].avgCyclomaticComplexity).toBe(3);
  expect(details[0].functionDetails.map((f: any) => f.functionName)).toEqual(['a', 'b']);
});

test('calculateMetricsFromLizard 同一文件的多个函数只读取一次源文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-cache-'));
  try {
    const file = path.join(dir, 'a.py');
    fs.writeFileSync(file, [
      'def f():',
      '    a = 1',
      '    b = 2',
      'def g():',
      '    c = 3',
      '    d = 4',
      '    e = 5'
    ].join('\n'));
    const originalReadFileSync = fs.readFileSync;
    let reads = 0;
    const spy = jestRef.spyOn(fs, 'readFileSync').mockImplementation(((
      target: any,
      ...rest: any[]
    ) => {
      if (String(target) === file) {
        reads++;
      }
      return (originalReadFileSync as any)(target, ...rest);
    }) as any);
    try {
      const detector = new LizardDetector();
      const result = detector.calculateMetricsFromLizard({
        functions: [
          { name: 'f', cyclomatic_complexity: 1, nloc: 3, start_line: 1, end_line: 3, filename: file },
          { name: 'g', cyclomatic_complexity: 1, nloc: 4, start_line: 4, end_line: 7, filename: file }
        ]
      });
      expect(result.totalFunctions).toBe(2);
      expect(result.totalNloc).toBe(5);
      expect(result.functions.map((f: any) => f.name)).toEqual(['f', 'g']);
      expect(result.functions.map((f: any) => f.nloc)).toEqual([2, 3]);
      expect(reads).toBe(1);
    } finally {
      spy.mockRestore();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('calculateMetricsFromLizard 多文件交错函数按原顺序回填且每个文件只读一次', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-interleave-'));
  try {
    const fileA = path.join(dir, 'a.py');
    const fileB = path.join(dir, 'b.py');
    fs.writeFileSync(fileA, ['def f():', '    a = 1', 'def h():', '    b = 2', '    c = 3'].join('\n'));
    fs.writeFileSync(fileB, ['def g():', '    d = 1', '    e = 2'].join('\n'));
    const originalReadFileSync = fs.readFileSync;
    const reads: string[] = [];
    const spy = jestRef.spyOn(fs, 'readFileSync').mockImplementation(((
      target: any,
      ...rest: any[]
    ) => {
      reads.push(String(target));
      return (originalReadFileSync as any)(target, ...rest);
    }) as any);
    try {
      const detector = new LizardDetector();
      const result = detector.calculateMetricsFromLizard({
        functions: [
          { name: 'f', cyclomatic_complexity: 1, nloc: 2, start_line: 1, end_line: 2, filename: fileA },
          { name: 'g', cyclomatic_complexity: 1, nloc: 3, start_line: 1, end_line: 3, filename: fileB },
          { name: 'h', cyclomatic_complexity: 1, nloc: 3, start_line: 3, end_line: 5, filename: fileA }
        ]
      });
      expect(result.totalFunctions).toBe(3);
      expect(result.totalNloc).toBe(5);
      expect(result.functions.map((f: any) => f.name)).toEqual(['f', 'g', 'h']);
      expect(result.functions.map((f: any) => f.nloc)).toEqual([1, 2, 2]);
      expect(reads.filter((p) => p === fileA).length).toBe(1);
      expect(reads.filter((p) => p === fileB).length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 估算超时的文件数不低于实际收集的文件数', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-timeout-files-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'function f1() {}\n', 'utf8');
    fs.writeFileSync(path.join(tempDir, 'b.js'), 'function f2() {}\n', 'utf8');
    const detector = new LizardDetector({});
    const seenTimeouts: number[] = [];
    detector.runLizard = (_files: any, timeoutMs: number) => {
      seenTimeouts.push(timeoutMs);
      return { totalFunctions: 0, totalNloc: 0, totalCC: 0, functions: [] };
    };
    await detector.detect(tempDir, { fileCount: 1, codeLines: 29000000 });
    expect(seenTimeouts[0]).toBe(computeLizardTimeoutMs({ fileCount: 2, codeLines: 29000000 }));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('calculateMetricsFromLizard 从 lizard JSON 计算函数体有效行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-'));
  try {
    const file = path.join(dir, 'a.py');
    fs.writeFileSync(file, ['def f():', '    a = 1', '    # comment', '    b = 2', ''].join('\n'));
    const detector = new LizardDetector();
    const result = detector.calculateMetricsFromLizard({
      functions: [
        { name: 'f', cyclomatic_complexity: 3, nloc: 4, start_line: 1, end_line: 4, filename: file }
      ]
    });

    expect(result.totalFunctions).toBe(1);
    expect(result.totalCC).toBe(3);
    expect(result.totalNloc).toBe(2);
    expect(result.functions[0].name).toBe('f');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTextOutput 解析 lizard 文本输出', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-text-'));
  try {
    const file = path.join(dir, 'a.py');
    fs.writeFileSync(file, ['def f():', '    a = 1', ''].join('\n'));
    const detector = new LizardDetector();
    const line = `   2      5     10      0      20 f@1-2@${file}`;
    const result = detector.parseTextOutput(`NLOC CCN token PARAM length name@start-end@file\n${line}`);

    expect(result.totalFunctions).toBe(1);
    expect(result.totalCC).toBe(5);
    expect(result.totalNloc).toBe(1);
    expect(result.functions[0].startLine).toBe(1);
    expect(result.functions[0].endLine).toBe(2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTextOutput 同一文件的多个函数只读取一次源文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-text-cache-'));
  try {
    const file = path.join(dir, 'a.py');
    fs.writeFileSync(file, ['def f():', '    a = 1', 'def g():', '    b = 2', '    c = 3'].join('\n'));
    const originalReadFileSync = fs.readFileSync;
    let reads = 0;
    const spy = jestRef.spyOn(fs, 'readFileSync').mockImplementation(((
      target: any,
      ...rest: any[]
    ) => {
      if (String(target) === file) {
        reads++;
      }
      return (originalReadFileSync as any)(target, ...rest);
    }) as any);
    try {
      const detector = new LizardDetector();
      const output = [
        'NLOC CCN token PARAM length name@start-end@file',
        `   2      3      8      0      12 f@1-2@${file}`,
        `   3      4      8      0      12 g@3-5@${file}`
      ].join('\n');
      const result = detector.parseTextOutput(output);

      expect(result.totalFunctions).toBe(2);
      expect(result.totalNloc).toBe(3);
      expect(result.functions.map((f: any) => f.name)).toEqual(['f', 'g']);
      expect(result.functions.map((f: any) => f.nloc)).toEqual([1, 2]);
      expect(reads).toBe(1);
    } finally {
      spy.mockRestore();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTextOutput 遇到 lizard 告警段后停止解析，不重复累计函数', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-warn-'));
  try {
    const file = path.join(dir, 'a.py');
    fs.writeFileSync(file, ['def f():', '    a = 1', ''].join('\n'));
    const detector = new LizardDetector();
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
    expect(result.totalNloc).toBe(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTextOutput 不把含 Warnings/!!!! 的函数名或路径误判为告警段', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-'));
  try {
    const warningDir = path.join(dir, 'Warnings!!!!');
    fs.mkdirSync(warningDir);
    const file = path.join(warningDir, 'a.py');
    fs.writeFileSync(file, ['def showWarnings():', '    a = 1', '', 'def g():', '    b = 2', ''].join('\n'));
    const detector = new LizardDetector();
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getEmptyResult 函数总数为 0 时两个均值指标为 null', () => {
  const result = new LizardDetector().getEmptyResult();
  expect(result.totalFunctions).toBe(0);
  // 分母为 0 时均值指标不适用，必须为 null，不能是 0
  expect(result.averageFunctionLoc).toBeNull();
  expect(result.averageCyclomaticComplexity).toBeNull();
  expect(result.fileDetails).toEqual([]);
});

test('detect 汇总 runLizard 结果为函数级明细与均值', async () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-detect-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'function f1() {}\nfunction f2() {}\n', 'utf8');
    const detector = new LizardDetector({});
    // 覆写 runLizard（实例方法）：不依赖 python3/lizard 二进制，直接注入固定结果，
    // 让 detect() 走完文件收集 + 指标聚合的主流程
    detector.runLizard = () => ({
      totalFunctions: 2,
      totalNloc: 30,
      totalCC: 3,
      functions: [
        { name: 'f1', nloc: 10, cc: 1, startLine: 1, endLine: 10, filename: path.join(tempDir, 'a.js') },
        { name: 'f2', nloc: 20, cc: 2, startLine: 12, endLine: 31, filename: path.join(tempDir, 'a.js') }
      ]
    });
    const result = await detector.detect(tempDir);
    expect(result.totalFunctions).toBe(2);
    expect(result.totalNloc).toBe(30);
    expect(result.averageFunctionLoc).toBe(15);
    expect(result.averageCyclomaticComplexity).toBe(1.5);
    // 同一文件的函数聚合为一条文件级明细
    expect(result.fileDetails.length).toBe(1);
    expect(result.fileDetails[0].functionCount).toBe(2);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('detect 按传入仓库规模计算 lizard 超时并传给 runLizard', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-timeout-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'function f1() {}\n', 'utf8');
    const detector = new LizardDetector({});
    const seenTimeouts: number[] = [];
    detector.runLizard = (_files: any, timeoutMs: number) => {
      seenTimeouts.push(timeoutMs);
      return {
        totalFunctions: 1,
        totalNloc: 2,
        totalCC: 1,
        functions: [
          { name: 'f1', nloc: 2, cc: 1, startLine: 1, endLine: 2, filename: path.join(tempDir, 'a.js') }
        ]
      };
    };
    const largeScale = { fileCount: 81000, codeLines: 29000000 };
    await detector.detect(tempDir, largeScale);
    await detector.detect(tempDir);
    expect(seenTimeouts[0]).toBe(computeLizardTimeoutMs(largeScale));
    expect(seenTimeouts[0]).toBeGreaterThan(MIN_LIZARD_TIMEOUT_MS);
    expect(seenTimeouts[1]).toBe(MIN_LIZARD_TIMEOUT_MS);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('detect 在函数总数为 0 时返回无数据空结果（均值 null）', async () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-empty-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'config.txt'), 'hello\n', 'utf8');
    const detector = new LizardDetector({});
    // lizard 正常运行但没有找到函数：函数总数 0（属于正常结果，不是失败）
    detector.runLizard = () => ({ totalFunctions: 0, totalNloc: 0, totalCC: 0, functions: [] });
    const result = await detector.detect(tempDir);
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
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-failed-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'function f1() {}\n', 'utf8');
    const detector = new LizardDetector({});
    // 模拟 /usr/bin/python3: No module named lizard：命令回显是噪音行，摘要只保留关键行
    detector.runLizard = () => {
      throw new Error(
        'Command failed: python3 -m lizard -f /tmp/lizard_input.txt --csv\n/usr/bin/python3: No module named lizard'
      );
    };
    await expect(detector.detect(tempDir)).rejects.toThrow(
      'lizard 扫描失败: python3: No module named lizard'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getEmptyResult 的指标形态：均值 null、复杂度总量为 0', () => {
  const detector = new LizardDetector({});
  const empty = detector.getEmptyResult();
  expect(empty.totalFunctions).toBe(0);
  expect(empty.averageFunctionLoc).toBeNull();
  expect(empty.averageCyclomaticComplexity).toBeNull();
  expect(empty.totalCyclomaticComplexity).toBe(0);
  expect(empty.cyclomaticComplexityPerFile).toBe(0);
});

test('calculateMetricsFromLizard 在输出缺少 functions 字段时抛错', () => {
  const detector = new LizardDetector();
  expect(() => detector.calculateMetricsFromLizard({})).toThrow('lizard 输出缺少 functions 字段');
});

test('calculateMetricsFromLizard 在函数缺少位置信息时抛错（不再退回 nloc-1 估算）', () => {
  const detector = new LizardDetector();
  expect(() => detector.calculateMetricsFromLizard({
    functions: [{ name: 'f', cyclomatic_complexity: 1, nloc: 4 }]
  })).toThrow('lizard 输出缺少函数位置信息（f）');
});

test('aggregateFileDetails 在函数缺少所属文件时抛错（不再静默跳过）', () => {
  const detector = new LizardDetector();
  expect(() => detector.aggregateFileDetails(
    [{ name: 'f', nloc: 4, cc: 2, startLine: 1, endLine: 4, filename: '' }],
    ['/repo']
  )).toThrow('lizard 输出缺少函数所属文件（f）');
});

test('parseTextOutput 在源文件读取失败时抛错并提示基名', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-read-fail-'));
  try {
    const file = path.join(dir, 'a.py');
    fs.writeFileSync(file, 'def f():\n    return 1\n', 'utf8');
    const originalReadFileSync = fs.readFileSync;
    const spy = jestRef.spyOn(fs, 'readFileSync').mockImplementation(((target: any, ...rest: any[]) => {
      if (String(target) === file) {
        throw new Error(`ENOENT: no such file or directory, open '${file}'`);
      }
      return (originalReadFileSync as any)(target, ...rest);
    }) as any);
    try {
      const detector = new LizardDetector();
      const line = `   2      5     10      0      20 f@1-2@${file}`;
      expect(() => detector.parseTextOutput(`NLOC CCN token PARAM length name@start-end@file\n${line}`))
        .toThrow(/lizard 读取源文件失败（a\.py）: ENOENT/);
    } finally {
      spy.mockRestore();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('calculateMetricsFromLizard 在源文件读取失败时抛错并提示基名', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-json-read-fail-'));
  try {
    const file = path.join(dir, 'a.py');
    fs.writeFileSync(file, 'def f():\n    return 1\n', 'utf8');
    const originalReadFileSync = fs.readFileSync;
    const spy = jestRef.spyOn(fs, 'readFileSync').mockImplementation(((target: any, ...rest: any[]) => {
      if (String(target) === file) {
        throw new Error(`ENOENT: no such file or directory, open '${file}'`);
      }
      return (originalReadFileSync as any)(target, ...rest);
    }) as any);
    try {
      const detector = new LizardDetector();
      expect(() => detector.calculateMetricsFromLizard({
        functions: [
          { name: 'f', cyclomatic_complexity: 1, nloc: 4, start_line: 1, end_line: 2, filename: file }
        ]
      })).toThrow(/lizard 读取源文件失败（a\.py）: ENOENT/);
    } finally {
      spy.mockRestore();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

export {};
