const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const BaseDetector = require('./BaseDetector');
// 纯逻辑层模块以 ES import 引入，获得跨模块类型契约（strict 下不再退化为 any）
import { summarizeError } from '../utils/errorSummary';
import { computeLizardTimeoutMs, toPositiveNumber } from '../utils/scanTimeout';
import type { RepoScale } from '../utils/scanTimeout';
import { resolveSccBinary } from '../utils/sccBinary';
import { countCodeLinesByFile } from '../utils/sccCodeCounter';
// 纯类型导入：仅编译期使用，tsc / ncc 产物中都会被完全擦除
import type { LineSegmentEntry } from '../utils/sccCodeCounter';

// 函数代码行统计失败的错误前缀（区别于 lizard 执行失败）
const FUNCTION_LOC_ERROR_PREFIX = 'lizard 函数代码行统计失败';

// JS/TS 私有方法定义行：`#名字(` 之前只允许出现空白、合法修饰符（async/static/get/set/accessor）
// 与生成器 `*`（含 `async*` 连写）；其余如 `def f():  #foo()`、`x = 1 # foo()` 仍按注释剥离
const JS_PRIVATE_METHOD_MODIFIERS = new Set(['async', 'static', 'get', 'set', 'accessor', '*']);

function isPrivateMethodPrefix(out: string): boolean {
  const before = out.trim();
  if (before === '') return true;
  for (const token of before.split(/\s+/)) {
    // `async*` 等修饰符与 `*` 连写时去掉末尾 `*` 再判定
    const base = token.replace(/\*+$/, '');
    if (base === '') continue;
    if (!JS_PRIVATE_METHOD_MODIFIERS.has(base)) return false;
  }
  return true;
}

class LizardDetector extends BaseDetector {
  sccPath: string | null;

  // lizard 支持的语言扩展名。
  // 对 S 中 Markdown / JSON 等 lizard 不支持的格式，lizard 会把未知文件按 CLike 回退解析，
  // 可能产出伪函数；函数统计只接受这些真正支持的语言，避免污染函数数与圈复杂度。
  // 与 lizard 1.26.x 语言表对齐（python3 -c "import lizard; print(lizard.languages())"）。
  static readonly LIZARD_SUPPORTED_EXTENSIONS = new Set([
    'c', 'cpp', 'cc', 'cxx', 'h', 'hpp',
    'java',
    'cs',
    'js', 'cjs', 'mjs',
    'py',
    'm', 'mm',
    'ttcn', 'ttcnpp',
    'rb',
    'php',
    'swift',
    'scala',
    'gd',
    'go',
    'lua',
    'rs',
    'ts',
    'f70', 'f90', 'f95', 'f03', 'f08', 'f', 'for', 'ftn', 'fpp',
    'kt', 'kts',
    'sol',
    'erl', 'hrl', 'es', 'escript',
    'zig',
    'tsx', 'jsx',
    'vue',
    'pl', 'pm',
    'st',
    'r',
    'sql', 'pks', 'pkb', 'pls', 'plb', 'pck',
    // lizard 1.26.x 新增语言（与 scc 4.1.0 语言表存在交集的扩展名）
    'groovy', 'gradle', 'gvy',
    'dart',
    'fs', 'fsx',
    'svelte'
  ]);

  static normalizePath(value: any): string {
    return String(value).replace(/\\/g, '/');
  }

  static isLizardSupportedFile(filename: any): boolean {
    const extension = path.extname(String(filename || '')).slice(1).toLowerCase();
    return extension !== '' && LizardDetector.LIZARD_SUPPORTED_EXTENSIONS.has(extension);
  }

  // 函数体切片计数用的 scc（与代码规模 / 重复率同一个二进制）
  constructor(config: any = {}) {
    super(config);
    this.sccPath = config.sccPath || null;
  }

  /**
   * 只分析 scc 文件集 S（slocResult.files）中的文件：
   * lizard 提供函数数、起止行与圈复杂度；函数代码行由函数体切片经 scc 计数（scc 口径）。
   */
  async detect(slocResult: any = null, scale: RepoScale = {}) {
    const files = (slocResult && Array.isArray(slocResult.files)) ? slocResult.files : [];
    // 绝对路径 → 上报用相对路径（与 sloc 的 fileDetails 完全一致）；
    // key 统一为 '/' 分隔符，避免 Windows 下 lizard 输出分隔符与 scc 不一致时查不到
    const relPathByAbsolute = new Map<string, string>();
    for (const file of files) {
      relPathByAbsolute.set(LizardDetector.normalizePath(file.absolutePath), file.filePath);
    }

    if (relPathByAbsolute.size === 0) {
      return this.getEmptyResult();
    }

    // Lizard 处理 S 中支持的文件，统一获取函数数、起止行与圈复杂度
    let lizardResult: any;
    try {
      // 先按 lizard 真正支持的扩展名预过滤，避免对 JSON/YAML/Markdown 等文件做无效解析
      // （lizard 会把未知格式按 CLike 回退解析并产出伪函数）
      const lizardFiles = Array.from(
        new Set(
          files
            .map((file: any) => file.absolutePath)
            .filter((absolutePath: any) => LizardDetector.isLizardSupportedFile(absolutePath))
        )
      );
      if (lizardFiles.length === 0) {
        return this.getEmptyResult();
      }
      if (!this.sccPath) {
        this.sccPath = resolveSccBinary();
      }
      const lizardTimeoutMs = computeLizardTimeoutMs({
        fileCount: Math.max(toPositiveNumber(scale.fileCount ?? files.length), lizardFiles.length),
        codeLines: scale.codeLines ?? (slocResult && slocResult.codeScale)
      });
      lizardResult = this.runLizard(lizardFiles, lizardTimeoutMs);
    } catch (error: any) {
      // lizard 运行失败（未安装、执行超时、输出不可解析等）：直接抛出并说明原因，整个插件失败
      throw new Error(`lizard 扫描失败: ${summarizeError(error)}`);
    }

    // 过滤 lizard 对不支持格式产生的伪函数（如 Markdown 代码块、JSON 被按 CLike 回退解析）；
    // 仅保留 lizard 真正支持的语言扩展名，函数数与圈复杂度都基于过滤后的函数重算。
    const functions = (lizardResult.functions || []).filter(
      (func: any) => LizardDetector.isLizardSupportedFile(func.filename)
    );
    const totalFunctions = functions.length;

    if (totalFunctions === 0) {
      return this.getEmptyResult();
    }

    // 函数代码行：函数体切片（不含定义行）经 scc 计数，失败即整个插件失败
    const totalNloc = this.assignFunctionLoc(functions);
    const totalCC = functions.reduce((sum: number, func: any) => sum + (Number(func.cc) || 0), 0);

    // 按文件聚合函数数据，计算文件级指标
    const fileDetails = this.aggregateFileDetails(functions, relPathByAbsolute);

    // 到达此处 totalFunctions 必然大于 0（为 0 时已提前返回 getEmptyResult）
    return {
      totalFunctions,
      totalNloc,
      averageFunctionLoc: parseFloat((totalNloc / totalFunctions).toFixed(2)),
      totalCyclomaticComplexity: totalCC,
      averageCyclomaticComplexity: parseFloat((totalCC / totalFunctions).toFixed(2)),
      // 文件维度圈复杂度：Σ函数圈复杂度 ÷ 含函数的文件数（区别于方法维度的 averageCyclomaticComplexity）
      cyclomaticComplexityPerFile: fileDetails.length > 0
        ? parseFloat((totalCC / fileDetails.length).toFixed(2))
        : 0,
      fileDetails: fileDetails
    };
  }

  // 将文件列表写入临时文件，供 lizard 的 -f 参数读取
  writeInputFile(files: any) {
    const tempInputPath = path.join(os.tmpdir(), `lizard_input_${Date.now()}.txt`);
    fs.writeFileSync(tempInputPath, files.join('\n'), 'utf8');
    return tempInputPath;
  }

  runLizard(files: any, timeoutMs: number) {
    // 在空临时目录中执行，避免被测仓根目录的 lizard.py / lizard 遮蔽官方模块
    // （python -m 会把当前工作目录放到 sys.path 首位）
    const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-run-'));
    const tempJsonPath = path.join(isolatedDir, 'lizard_output.json');
    let tempInputPath: string | null = null;

    try {
      // 使用 -f 参数从临时文件读取文件列表，避免命令行长度限制。
      // --ignore_warnings=-1：lizard 对超过复杂度/长度阈值的函数会告警并以 1 退出，
      // 告警不代表扫描失败，显式忽略告警退出码，只有真实执行错误才失败。
      tempInputPath = this.writeInputFile(files);
      const args = ['-m', 'lizard', '-f', tempInputPath, '-o', tempJsonPath, '--ignore_warnings=-1'];

      execFileSync('python3', args, {
        cwd: isolatedDir,
        encoding: 'utf8',
        maxBuffer: 50 * 1024 * 1024,
        timeout: timeoutMs,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      if (!fs.existsSync(tempJsonPath)) {
        throw new Error('lizard 未产出输出文件');
      }

      const content = fs.readFileSync(tempJsonPath, 'utf8').trim();
      if (!content) {
        throw new Error('lizard 输出为空');
      }

      if (content.startsWith('{')) {
        const results = JSON.parse(content);
        return this.calculateMetricsFromLizard(results);
      }
      return this.parseTextOutput(content);
    } finally {
      // 清理临时文件；清理异常不掩盖原始失败原因
      if (tempInputPath && fs.existsSync(tempInputPath)) {
        try {
          fs.unlinkSync(tempInputPath);
        } catch (cleanupError: any) {
          console.warn(`Failed to remove lizard input file: ${summarizeError(cleanupError)}`);
        }
      }
      try {
        fs.rmSync(isolatedDir, { recursive: true, force: true });
      } catch (cleanupError: any) {
        console.warn(`Failed to remove lizard run directory: ${summarizeError(cleanupError)}`);
      }
    }
  }

  parseTextOutput(content: any) {
    let totalFunctions = 0;
    let totalCC = 0;
    const functions: any[] = [];

    const lines = content.split('\n');
    const functionLinePattern =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+?)@(\d+)-(\d+)@(.+)$/;
    for (const line of lines) {
      const match = line.match(functionLinePattern);
      // lizard 会在函数表之后追加 Warnings 告警表，其数据行格式与函数行相同；
      // 仅当该行不是函数数据行、且是告警段标题行时停止解析，避免函数名/路径含关键字的行被误截断
      if (!match && /^\s*!{4}\s*Warnings\b/.test(line)) {
        break;
      }
      if (!line.trim() || line.includes('NLOC') || line.includes('===') || line.includes('----')) {
        continue;
      }

      if (match) {
        totalFunctions++;
        const cc = parseInt(match[2], 10);
        totalCC += cc;

        // 保留位置信息供函数体切片计数（函数代码行不取 lizard 的 NLOC，统一 scc 口径）
        functions.push({
          // match[6] 是正则捕获的函数名（如 MyClass.myMethod）
          name: match[6] || '',
          cc: cc,
          startLine: parseInt(match[7], 10),
          endLine: parseInt(match[8], 10),
          filename: match[9].trim()
        });
      }
    }

    // 占位值：调用方不读取本函数的 totalNloc，真实值由 detect 中 assignFunctionLoc 计算
    return { totalFunctions, totalNloc: 0, totalCC, functions };
  }

  getEmptyResult() {
    // 函数总数为 0（lizard 不支持的语言、纯配置/文本仓等）时两个均值指标不适用，
    // 返回 null 表示无数据，避免 0 被当成真实指标展示与排序
    return {
      totalFunctions: 0,
      totalNloc: 0,
      averageFunctionLoc: null,
      totalCyclomaticComplexity: 0,
      averageCyclomaticComplexity: null,
      cyclomaticComplexityPerFile: 0,
      fileDetails: []
    };
  }

  // 剥离行尾注释（//、# 与行内块注释 /* ... */），避免 `def f():  # noqa` 这类定义行被误判为未结束
  static stripTrailingLineComment(line: string): string {
    let out = '';
    let quote: string | null = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        out += ch;
        if (ch === '\\') {
          if (i + 1 < line.length) out += line[i + 1];
          i++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === '/' && line[i + 1] === '/') return out;
      if (ch === '/' && line[i + 1] === '*') {
        const end = line.indexOf('*/', i + 2);
        if (end === -1) return out;
        i = end + 1;
        continue;
      }
      // `#` 只有在行首或空白之后才按注释处理，避免误伤 JS 私有方法定义（`#foo() {`）
      if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        // `#` 前只有空白或 JS 修饰符（async/static/get/set 等）且 `#` 后紧跟 `名字(`，
        // 视为 JS/TS 私有方法定义保留；其余如 `def f():  #foo()`、`x = 1 # foo()` 按注释剥离
        if (isPrivateMethodPrefix(out) && /^[\w$]+\s*\(/.test(line.slice(i + 1))) {
          out += ch;
          continue;
        }
        return out;
      }
      out += ch;
    }
    return out;
  }

  // 按已拆分的物理行计算函数定义占用的行数（避免逐函数重复拆分大文件）
  // endLine 存在时只在该函数范围内查找，避免跨入后续函数把函数体误当定义行
  static countDefinitionLinesInLines(
    lines: string[],
    startLine: number,
    endLine?: number
  ): number {
    const startIndex = startLine - 1;
    if (startIndex < 0 || startIndex >= lines.length) return 1;
    const endIndex =
      endLine === undefined ? lines.length - 1 : Math.min(lines.length - 1, endLine - 1);
    if (endIndex < startIndex) return 1;

    for (let i = startIndex; i <= endIndex; i++) {
      const line = LizardDetector.stripTrailingLineComment(lines[i]).trim();
      if (line.endsWith(':') || line.endsWith('{')) {
        return i - startIndex + 1;
      }
      if (
        line.endsWith(')') &&
        i + 1 <= endIndex &&
        LizardDetector.stripTrailingLineComment(lines[i + 1]).trim() === '{'
      ) {
        // 独占一行的 `{` 属于定义行，必须计入，否则会被当作函数体多计 1 行代码
        return i - startIndex + 2;
      }
    }

    return 1;
  }

  /**
   * 为每个函数回填 scc 口径的函数代码行（nloc），并返回总和。
   *
   * 函数体切片 = 物理行 [startLine + defLines, endLine]（1-based 闭区间，不含定义行），
   * 每个切片写入独立子目录 <tmp>/f<序号>/<原文件名>（保留扩展名让 scc 按原语言解析），
   * 一次 scc --by-file 取每个切片的 Code 即 functionLoc。空切片（如单行函数）记 0；
   * 切片读取 / 写入 / scc 执行 / 输出缺条目均抛错，不回退本地计数。
   *
   * @param {Array} functions lizard 函数列表（name/cc/startLine/endLine/filename，就地回填 nloc）
   * @returns {number} 函数代码行总和
   */
  assignFunctionLoc(functions: any) {
    // 分批交给 scc：单批函数体切片常驻内存，避免大仓全部函数体同时驻留
    const FUNCTION_LOC_BATCH_SIZE = 1000;
    let totalNloc = 0;
    for (let batchStart = 0; batchStart < functions.length; batchStart += FUNCTION_LOC_BATCH_SIZE) {
      const batch = functions.slice(batchStart, batchStart + FUNCTION_LOC_BATCH_SIZE);
      const entries: LineSegmentEntry[] = [];
      const entryPathByFunction: (string | null)[] = [];
      // 只缓存当前文件的物理行：lizard 按文件分组输出，避免大仓一次性把所有文件行数组留在内存
      let currentFilename: string | null = null;
      let currentShebang: string | undefined;
      let lines: string[] = [];
      for (let i = 0; i < batch.length; i++) {
        const func = batch[i];
        if (currentFilename !== func.filename) {
          try {
            lines = fs.readFileSync(func.filename, 'utf8').split('\n');
          } catch (e: any) {
            throw new Error(`${FUNCTION_LOC_ERROR_PREFIX}: 读取源文件失败（${path.basename(func.filename)}）: ${summarizeError(e)}`);
          }
          currentFilename = func.filename;
          currentShebang = lines[0]?.startsWith('#!') ? lines[0] : undefined;
        }
        const defLines = LizardDetector.countDefinitionLinesInLines(
          lines,
          func.startLine,
          func.endLine
        );
        // 函数体切片：不含定义行；切片为空（单行函数等）时 functionLoc 记 0
        const bodyLines = lines.slice(func.startLine - 1 + defLines, func.endLine);
        if (bodyLines.length === 0) {
          entryPathByFunction.push(null);
          continue;
        }
        const entryPath = `f${batchStart + i}/${path.basename(func.filename)}`;
        entryPathByFunction.push(entryPath);
        entries.push({ path: entryPath, lines: bodyLines, shebang: currentShebang });
      }

      const codeByPath = countCodeLinesByFile(this.sccPath, entries, FUNCTION_LOC_ERROR_PREFIX);
      batch.forEach((func: any, i: number) => {
        const entryPath = entryPathByFunction[i];
        if (entryPath === null) {
          func.nloc = 0;
          return;
        }
        const code = codeByPath.get(entryPath);
        if (code === undefined) {
          throw new Error(`${FUNCTION_LOC_ERROR_PREFIX}: scc 未返回函数体切片的计数（${path.basename(func.filename)}）`);
        }
        func.nloc = code;
        totalNloc += code;
      });
    }
    return totalNloc;
  }

  calculateMetricsFromLizard(results: any) {
    let totalFunctions = 0;
    let totalCC = 0;
    const functions: any[] = [];

    if (!results || !Array.isArray(results.functions)) {
      throw new Error('lizard 输出缺少 functions 字段，无法统计数据');
    }

    for (const func of results.functions) {
      totalFunctions++;
      totalCC += func.cyclomatic_complexity || 1;

      // 缺少函数位置信息时无法定位函数体切片，直接按扫描失败处理
      if (!func.start_line || !func.end_line || !func.filename) {
        throw new Error(`lizard 输出缺少函数位置信息（${func.name || '(unknown)'}）`);
      }

      functions.push({
        name: func.name,
        cc: func.cyclomatic_complexity || 1,
        startLine: func.start_line,
        endLine: func.end_line,
        filename: func.filename
      });
    }

    // 占位值：调用方不读取本函数的 totalNloc，真实值由 detect 中 assignFunctionLoc 计算
    return { totalFunctions, totalNloc: 0, totalCC, functions };
  }

  // 按文件聚合函数数据，保留每个函数的明细（函数名、行数、开始行、结束行）
  // relPathByAbsolute：scc 文件集 S 的「绝对路径 → 上报相对路径」映射，
  // lizard 返回的 filename 即传入的绝对路径，直接查表得到与 sloc 一致的 filePath
  aggregateFileDetails(functions: any, relPathByAbsolute: any) {
    if (!functions || functions.length === 0) return [];

    // 按文件名分组
    const fileMap = new Map<string, any[]>();
    for (const func of functions) {
      const filename = func.filename || '';
      if (!filename) {
        throw new Error(`lizard 输出缺少函数所属文件（${func.name || '(unknown)'}），无法聚合文件级指标`);
      }
      const group = fileMap.get(filename);
      if (group) {
        group.push(func);
      } else {
        fileMap.set(filename, [func]);
      }
    }

    const fileDetails: any[] = [];
    for (const [filename, funcs] of fileMap) {
      const functionCount = funcs.length;
      const totalNloc = funcs.reduce((sum: number, f: any) => sum + (f.nloc || 0), 0);
      const totalCC = funcs.reduce((sum: number, f: any) => sum + (f.cc || 0), 0);

      // 上报路径必须与 sloc 的 fileDetails 一致：lizard 只分析 S 中的文件，查不到即路径不一致，按失败处理
      const filePath = relPathByAbsolute.get(LizardDetector.normalizePath(filename));
      if (filePath === undefined) {
        throw new Error(`lizard 输出的函数文件不在 scc 文件集中（${path.basename(filename)}）`);
      }

      // 保留每个函数的明细信息
      const functionDetails = funcs.map((f: any) => ({
        functionName: f.name || '',
        functionLoc: f.nloc || 0,
        startLine: f.startLine || 0,
        endLine: f.endLine || 0
      }));

      fileDetails.push({
        filePath: filePath,
        functionCount: functionCount,
        avgFunctionLoc: parseFloat((totalNloc / functionCount).toFixed(2)),
        avgCyclomaticComplexity: parseFloat((totalCC / functionCount).toFixed(2)),
        functionDetails: functionDetails
      });
    }

    return fileDetails;
  }

  getName() {
    return 'lizard';
  }
}

module.exports = LizardDetector;

export {};
