/**
 * 真实 CLI 集成测试：用真实 scc（由环境变量 SCC_REAL_BIN / CODE_METRICS_SCC_PATH 指定）与真实 lizard
 * （python3 -m lizard，或环境变量 SCC_REAL_PYTHON 指定解释器）对临时夹具目录做一次完整扫描，
 * 核对 scc 统一口径的端到端行为（期望值全部由测试直接调用 scc 独立计算，不复用插件内的计数逻辑）：
 * - 文件集 S 与代码量 = scc --by-file 结果（默认排除目录 / exclude-dirs 后置过滤；scc 不识别的扩展名不进入）；
 * - 函数代码行 = 函数体切片（不含定义行）经 scc 计数；
 * - 重复率分子为重复物理行的 scc 代码行数，分母分别为 scc 代码规模与 |S|。
 *
 * scc / lizard 任一不可执行（如 Windows 开发机没有 scc、没有 python3 别名）时本地整组跳过，
 * 不影响普通单测；需要在本机跑时设置 SCC_REAL_BIN 或 CODE_METRICS_SCC_PATH / SCC_REAL_PYTHON 指向可执行文件。
 * 设置 SCC_REAL_REQUIRED=1 时不可用会直接抛错，避免整组跳过导致 CI 假绿。
 */
const { test, expect, describe, jest: jestRef, beforeAll, afterAll } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 端到端扫描 + 多次真实 scc 取期望值，默认 5s 超时不够
jestRef.setTimeout(30000);

const actualChildProcess: any = jestRef.requireActual('child_process');
const realScc = process.env.SCC_REAL_BIN || process.env.CODE_METRICS_SCC_PATH || '';
const realPython = process.env.SCC_REAL_PYTHON || '';
// 真实 CLI 集成测试仅验证扫描逻辑与 scc/lizard 的交互，不经过仅 Linux 生效的 scc 下载解析
jestRef.mock('../src/utils/sccBinary', () => ({
  ...jestRef.requireActual('../src/utils/sccBinary'),
  resolveSccBinary: () => realScc
}));

// 插件固定调用 scc 与 python3；本机验证时把这两个命令重定向到可执行的真实二进制，其余原样透传
jestRef.mock('child_process', () => {
  const actual = jestRef.requireActual('child_process');
  const redirect = (cmd: any) => {
    const name = String(cmd).replace(/\\/g, '/').split('/').pop();
    if (realScc && name === 'scc') return realScc;
    if (realPython && cmd === 'python3') return realPython;
    return cmd;
  };
  return {
    ...actual,
    execFileSync: (cmd: any, args: any, opts: any) => actual.execFileSync(redirect(cmd), args, opts),
    execSync: (cmd: any, opts: any) => actual.execSync(cmd, opts)
  };
});

function runnable(cmd: string, args: string[]): boolean {
  try {
    actualChildProcess.execFileSync(cmd, args, { stdio: 'ignore', timeout: 30000 });
    return true;
  } catch {
    return false;
  }
}

const sccBin = realScc;
const pythonBin = realPython || 'python3';
const available = runnable(sccBin, ['--version']) && runnable(pythonBin, ['-m', 'lizard', '--version']);

// 直接调用 scc 取逐文件统计：{ 'rel/path': { Code, Lines } }
function sccFiles(dir: string): Map<string, { Code: number; Lines: number }> {
  const output = actualChildProcess.execFileSync(
    sccBin,
    ['-f', 'json', '--no-cocomo', '--no-size', '--by-file', '--no-gitignore',
      '--no-ignore', '--no-scc-ignore', '--no-config', dir],
    { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
  );
  const result = new Map<string, { Code: number; Lines: number }>();
  for (const lang of JSON.parse(output.trim())) {
    for (const file of lang.Files || []) {
      const rel = path.relative(dir, file.Location || file.Name).replace(/\\/g, '/');
      result.set(rel, { Code: file.Code || 0, Lines: file.Lines || 0 });
    }
  }
  return result;
}

function sccCodeByFile(dir: string): Map<string, number> {
  return new Map([...sccFiles(dir).entries()].map(([rel, stat]) => [rel, stat.Code]));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

const describeIfRunnable = available ? describe : describe.skip;

// CI 中本组测试必须真实执行：缺 scc / lizard 时直接失败，避免「整组跳过」让 CI 变成假绿
const integrationRequired = process.env.SCC_REAL_REQUIRED === '1';
if (!available && integrationRequired) {
  throw new Error(
    `[sccRealCliIntegration] 真实 CLI 集成测试环境不可用：scc=${sccBin} lizard=${pythonBin} 不可执行`
  );
}

if (!available) {
  console.warn(
    `[sccRealCliIntegration] 真实 CLI 集成测试被跳过：scc=${sccBin} lizard=${pythonBin} 不可执行（可设置 SCC_REAL_BIN / SCC_REAL_PYTHON）`
  );
}

describeIfRunnable('scc 统一口径端到端（真实 scc + 真实 lizard）', () => {
  let fixtureDir: string;
  let configDir: string;
  let savedSccConfigPath: string | undefined;
  let aTsLines: string[];
  let result: any;

  const sharedBody = [
    '  let total = 0;',
    '  total += 1;',
    '  total += 2;',
    '  total += 3;',
    '  total += 4;',
    '  total += 5;',
    '  total += 6;',
    '  total += 7;',
    '  total += 8;',
    '  total += 9;',
    '  total += 10;',
    '  total += 11;',
    '  total += 12;',
    '  return total;'
  ];

  beforeAll(async () => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-unified-fixture-'));
    // 模拟宿主环境中的 SCC_CONFIG_PATH 仓库配置：插件必须用 --no-config 忽略它
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-unified-config-'));
    const configFile = path.join(configDir, 'global.sccconfig');
    fs.writeFileSync(configFile, '--exclude-dir clone\n', 'utf8');
    savedSccConfigPath = process.env.SCC_CONFIG_PATH;
    process.env.SCC_CONFIG_PATH = configFile;
    const write = (rel: string, content: string) => {
      const dest = path.join(fixtureDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, 'utf8');
    };
    const aTs = [
      '// a.ts',
      'export function alpha(x: number): number {',
      '  const y = x * 2;',
      '',
      '  // inner comment',
      '  return y + 1;',
      '}',
      '',
      'export function beta(items: string[]): string[] {',
      '  const out: string[] = [];',
      '  for (const item of items) {',
      '    if (item) {',
      '      out.push(item.trim());',
      '    }',
      '  }',
      '  return out;',
      '}',
      '',
      'export function gamma(): string {',
      '  /*',
      '   * block comment',
      '   */',
      '  return `',
      '    a',
      '    b',
      '  `;',
      '}',
      '',
      'export function shared(): number {',
      ...sharedBody,
      '}'
    ];
    write('a.ts', aTs.join('\n') + '\n');
    write('b.ts', ['export function shared(): number {', ...sharedBody, '}', '', 'export function onlyInB(): void {', "  console.log('b');", '}'].join('\n') + '\n');
    // 内容完全一致的一组文件（总文件重复率分子），与 a.ts / b.ts 没有任何相同行
    const cloneTs = [
      'export function cloneOnly(flag: boolean): number {',
      '  let acc = 0;',
      '  if (flag) {',
      '    acc += 100;',
      '    acc += 101;',
      '    acc += 102;',
      '    acc += 103;',
      '    acc += 104;',
      '    acc += 105;',
      '    acc += 106;',
      '  }',
      '  return acc;',
      '}'
    ].join('\n') + '\n';
    write('clone/one.ts', cloneTs);
    write('clone/two.ts', cloneTs);
    write('docs/readme.md', '# Title\n\nsome text\n');
    write('config.json', '{\n  "name": "fixture",\n  "version": "1.0.0"\n}\n');
    write('ci.yaml', 'steps:\n  - run: echo hi\n');
    write('empty.prelds', 'SECTIONS\n{\n}\n');
    write('node_modules/dep/index.js', 'module.exports = 1;\nmodule.exports = 2;\n');
    write('.idea/workspace.xml', '<project />\n');
    // .ignore 与 .gitignore 也会被 scc 默认读取；隔离参数下 clone 目录与 ci.yaml 仍需计入文件集
    write('.ignore', 'clone/\n');
    write('.gitignore', 'ci.yaml\n');
    // scc 默认排除锁文件（package-lock.json 等），不属于文件集 S
    write('package-lock.json', '{\n  "name": "fixture",\n  "lockfileVersion": 3\n}\n');
    aTsLines = aTs;

    const { MetricsScanner } = require('../src/scanner');
    const scanner = new MetricsScanner({ sourceDir: fixtureDir, excludeDirs: ['node_modules'] });
    // skipUpload：本地验证禁止上报
    result = await scanner.scan({ skipUpload: true });
  });

  afterAll(() => {
    if (savedSccConfigPath === undefined) {
      delete process.env.SCC_CONFIG_PATH;
    } else {
      process.env.SCC_CONFIG_PATH = savedSccConfigPath;
    }
    fs.rmSync(fixtureDir, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('文件集与代码量等于 scc --by-file 经默认排除目录 / exclude-dirs 过滤后的结果', () => {
    const expected = sccFiles(fixtureDir);
    // scc 不识别 .prelds；node_modules 由 exclude-dirs 排除；.idea 为内置默认排除目录
    expect(expected.has('empty.prelds')).toBe(false);
    // scc 默认排除的锁文件不属于文件集 S
    expect(expected.has('package-lock.json')).toBe(false);
    const kept = [...expected.entries()].filter(([rel]) => !rel.startsWith('node_modules/') && !rel.startsWith('.idea/'));
    const expectedScale = kept.reduce((sum, [, stat]) => sum + stat.Code, 0);
    const expectedLines = kept.reduce((sum, [, stat]) => sum + stat.Lines, 0);

    const actualPaths = result.fileDetails.map((fd: any) => fd.filePath).sort();
    expect(actualPaths).toEqual(kept.map(([rel]) => rel).sort());
    // 隔离生效：仓库 .ignore / .gitignore / SCC_CONFIG_PATH 不影响文件集，clone 目录与 ci.yaml 仍计入
    expect(actualPaths).toContain('clone/one.ts');
    expect(actualPaths).toContain('ci.yaml');
    expect(actualPaths).not.toContain('package-lock.json');
    expect(result.codeScale).toBe(expectedScale);
    // 代码总行数（含注释与空行）同样只统计 S 内文件
    expect(result.codeLineTotal).toBe(expectedLines);
    // 逐文件 loc 与 scc 一致
    const statByPath = new Map(kept);
    for (const fd of result.fileDetails) {
      expect(fd.loc).toBe(statByPath.get(fd.filePath)?.Code);
    }
  });

  test('函数代码行等于函数体切片（lizard 起止行之间、不含定义行）经 scc 计数的结果', () => {
    const sliceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-unified-slices-'));
    try {
      for (const fd of result.fileDetails) {
        const sourceLines = fd.filePath === 'a.ts' ? aTsLines : fs.readFileSync(path.join(fixtureDir, ...fd.filePath.split('/')), 'utf8').split('\n');
        for (const fn of fd.functionDetails || []) {
          // 夹具中函数签名均为单行：定义行只有 startLine 一行，切片 = 物理行 (startLine, endLine]
          const slice = sourceLines.slice(fn.startLine, fn.endLine);
          fs.writeFileSync(path.join(sliceDir, `${fd.filePath.replace(/\W/g, '_')}__${fn.functionName}.ts`), slice.join('\n') + '\n', 'utf8');
        }
      }
      const sccSlices = sccCodeByFile(sliceDir);
      for (const fd of result.fileDetails) {
        for (const fn of fd.functionDetails || []) {
          const slice = sccSlices.get(`${fd.filePath.replace(/\W/g, '_')}__${fn.functionName}.ts`);
          expect(fn.functionLoc).toBe(slice);
          // 切片物理行数是上限：注释行与空行不计入函数代码行
          expect(fn.functionLoc).toBeLessThanOrEqual(fn.endLine - fn.startLine);
        }
      }
      // gamma 函数体内含多行块注释与空行：其代码行严格小于切片物理行数
      const gamma = result.fileDetails.find((fd: any) => fd.filePath === 'a.ts').functionDetails.find((fn: any) => fn.functionName === 'gamma');
      expect(gamma.functionLoc).toBeLessThan(gamma.endLine - gamma.startLine);
    } finally {
      fs.rmSync(sliceDir, { recursive: true, force: true });
    }
    // 总体均值 = Σ函数代码行 ÷ 函数总数
    const totalLoc = result.fileDetails.reduce((sum: number, fd: any) => sum + (fd.functionDetails || []).reduce((s: number, fn: any) => s + fn.functionLoc, 0), 0);
    const totalFunctions = result.fileDetails.reduce((sum: number, fd: any) => sum + (fd.functionDetails || []).length, 0);
    // a.ts 4 个 + b.ts 2 个 + clone/one.ts、clone/two.ts 各 1 个
    expect(totalFunctions).toBe(8);
    expect(result.avgFunctionLoc).toBe(round2(totalLoc / totalFunctions));
  });

  test('无扩展名脚本的切片保留 shebang 后可被 scc 计数', () => {
    const { countCodeLinesByFile } = require('../src/utils/sccCodeCounter');
    const result = countCodeLinesByFile(
      sccBin,
      [{ path: 'script', lines: ['echo hi'], shebang: '#!/bin/bash' }],
      'shebang 测试'
    );
    // shebang 行被 scc 计为注释，echo 行计为代码
    expect(result.get('script')).toBe(1);
  });

  test('重复率分子为重复物理行的 scc 代码行数，分母为 scc 代码规模与文件集大小', () => {
    const sccStats = sccFiles(fixtureDir);
    const kept = [...sccStats.entries()].filter(([rel]) => !rel.startsWith('node_modules/') && !rel.startsWith('.idea/'));
    const expectedScale = kept.reduce((sum, [, stat]) => sum + stat.Code, 0);
    // a.ts 与 b.ts 的 shared 函数从签名到右花括号逐行相同；clone/one.ts 与 clone/two.ts 整文件相同
    const sharedStart = aTsLines.indexOf('export function shared(): number {');
    const sharedBlock = aTsLines.slice(sharedStart, sharedStart + sharedBody.length + 2);
    const blockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-unified-block-'));
    try {
      fs.writeFileSync(path.join(blockDir, 'block.ts'), sharedBlock.join('\n') + '\n', 'utf8');
      const blockCode = sccCodeByFile(blockDir).get('block.ts') || 0;
      expect(blockCode).toBe(sharedBlock.length);
      // 每个文件内重复行各自经 scc 计数后求和
      const cloneCode = (sccStats.get('clone/one.ts') || { Code: 0, Lines: 0 }).Code;
      expect(cloneCode).toBeGreaterThan(0);
      const expectedDuplicated = 2 * blockCode + 2 * cloneCode;
      expect(result.duplicatedLines).toBe(expectedDuplicated);
      expect(result.totalCodeDuplicationRate).toBe(round2(expectedDuplicated / expectedScale * 100));
      const detail = (rel: string) => result.fileDetails.find((fd: any) => fd.filePath === rel);
      expect(detail('a.ts').duplicationLineCount).toBe(blockCode);
      expect(detail('b.ts').duplicationLineCount).toBe(blockCode);
      expect(detail('clone/one.ts').duplicationLineCount).toBe(cloneCode);
      expect(detail('clone/two.ts').duplicationLineCount).toBe(cloneCode);
      // 每个重复块出现位置与重复内容范围一致，同一内容的两组出现位置归入同一重复块
      const occurrences = result.duplicationOccurrences.map((occ: any) => `${occ.filePath}:${occ.startLine}-${occ.endLine}`).sort();
      expect(occurrences).toEqual([
        `a.ts:${sharedStart + 1}-${sharedStart + sharedBlock.length}`,
        `b.ts:1-${sharedBlock.length}`,
        `clone/one.ts:1-${cloneCode}`,
        `clone/two.ts:1-${cloneCode}`
      ]);
      // 总文件重复率只统计内容完全一致的文件：分子为该组全部文件数，分母为 scc 文件集大小（独立计算）
      expect(result.fileDetails).toHaveLength(kept.length);
      expect(result.totalFileDuplicationRate).toBe(round2(2 / kept.length * 100));
      expect(result.identicalFileDetails).toHaveLength(1);
      expect([...result.identicalFileDetails[0].duplicatedFiles].sort()).toEqual(['clone/one.ts', 'clone/two.ts']);
    } finally {
      fs.rmSync(blockDir, { recursive: true, force: true });
    }
  });
});

export {};
