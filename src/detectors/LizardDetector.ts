const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const BaseDetector = require('./BaseDetector');
// 纯逻辑层模块以 ES import 引入，获得跨模块类型契约（strict 下不再退化为 any）
import { FileCollector } from '../utils/fileCollector';
import { summarizeError } from '../utils/errorSummary';

class LizardDetector extends BaseDetector {
  allowedExtensions: string[];

  constructor(config: any = {}) {
    super(config);
    this.allowedExtensions = config.allowedExtensions || [];
  }

  async detect(source: any) {
    // 支持单个路径或多个路径
    const sources = Array.isArray(source) ? source : [source];
    const excludeDirs = this.config.excludeDirs || [];

    // 收集所有文件
    const allFiles: any[] = [];
    for (const src of sources) {
      const files = FileCollector.collectFiles(src, excludeDirs, this.allowedExtensions);
      allFiles.push(...files);
    }

    // 去重
    const uniqueFiles = [...new Set(allFiles)];

    if (uniqueFiles.length === 0) {
      return this.getEmptyResult();
    }

    // Lizard 处理所有文件，统一获取函数数、函数代码行数和圈复杂度
    let lizardResult: any;
    try {
      lizardResult = this.runLizard(uniqueFiles);
    } catch (error: any) {
      // lizard 运行失败（未安装、执行超时、输出不可解析等）：直接抛出并说明原因，整个插件失败
      throw new Error(`lizard 扫描失败: ${summarizeError(error)}`);
    }

    const totalFunctions = lizardResult.totalFunctions;
    const totalNloc = lizardResult.totalNloc;
    const totalCC = lizardResult.totalCC;

    if (totalFunctions === 0) {
      return this.getEmptyResult();
    }

    // 按文件聚合函数数据，计算文件级指标
    const fileDetails = this.aggregateFileDetails(lizardResult.functions, sources);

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

  runLizard(files: any) {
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
        timeout: 300000,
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
    let totalNloc = 0;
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

        // 从源文件中计算函数体有效代码行（排除方法签名和参数行）
        const startLine = parseInt(match[7], 10);
        const endLine = parseInt(match[8], 10);
        const filePath = match[9].trim();

        let bodyNloc = parseInt(match[1], 10);
        try {
          const fileContent = fs.readFileSync(filePath, 'utf8');
          const defLines = this.countDefinitionLines(fileContent, startLine);
          bodyNloc = this.calculateBodyNloc(fileContent, startLine, endLine, defLines);
        } catch (e: any) {
          const fileName = filePath ? path.basename(filePath) : '(unknown)';
          throw new Error(`lizard 读取源文件失败（${fileName}）: ${summarizeError(e)}`);
        }

        totalNloc += bodyNloc;
        // 保留 filename 用于按文件聚合
        functions.push({
          // match[6] 是正则捕获的函数名（如 MyClass.myMethod）
          name: match[6] || '',
          nloc: bodyNloc,
          cc: cc,
          startLine: startLine,
          endLine: endLine,
          filename: filePath
        });
      }
    }

    return { totalFunctions, totalNloc, totalCC, functions };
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

  // 根据源文件内容，计算函数定义占用的行数
  countDefinitionLines(fileContent: any, startLine: any) {
    const lines = fileContent.split('\n');
    const startIndex = startLine - 1;
    if (startIndex < 0 || startIndex >= lines.length) return 1;

    for (let i = startIndex; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.endsWith(':')) {
        return i - startIndex + 1;
      }
      if (line.endsWith('{')) {
        return i - startIndex + 1;
      }
      if (line.endsWith(')') && i + 1 < lines.length && lines[i + 1].trim() === '{') {
        return i - startIndex + 1;
      }
    }

    return 1;
  }

  // 判断一行是否为有效代码行（非空行、非纯注释行）
  static isSourceLine(line: any) {
    const trimmed = line.trim();
    if (trimmed.length === 0) return false;
    if (trimmed.startsWith('#')) return false;
    if (trimmed.startsWith('//')) return false;
    if (trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('*/')) return false;
    return true;
  }

  // 从源文件中精确计算函数体的有效代码行数（排除定义行）
  calculateBodyNloc(fileContent: any, startLine: any, endLine: any, defLines: any) {
    const lines = fileContent.split('\n');
    let bodyNloc = 0;

    const bodyStart = startLine - 1 + defLines;
    const bodyEnd = endLine;

    for (let i = bodyStart; i < bodyEnd && i < lines.length; i++) {
      if (LizardDetector.isSourceLine(lines[i])) {
        bodyNloc++;
      }
    }

    return bodyNloc;
  }

  calculateMetricsFromLizard(results: any) {
    let totalFunctions = 0;
    let totalNloc = 0;
    let totalCC = 0;
    const functions: any[] = [];

    if (!results || !Array.isArray(results.functions)) {
      throw new Error('lizard 输出缺少 functions 字段，无法统计数据');
    }

    for (const func of results.functions) {
      totalFunctions++;
      totalCC += func.cyclomatic_complexity || 1;

      // 缺少函数位置信息时无法从源文件精确计算函数体有效代码行，
      // 不能退回 nloc-1 估算（会静默产出错误指标），直接按扫描失败处理
      if (!func.start_line || !func.end_line || !func.filename) {
        throw new Error(`lizard 输出缺少函数位置信息（${func.name || '(unknown)'}）`);
      }

      let bodyNloc: number;
      try {
        const fileContent = fs.readFileSync(func.filename, 'utf8');
        const defLines = this.countDefinitionLines(fileContent, func.start_line);
        bodyNloc = this.calculateBodyNloc(fileContent, func.start_line, func.end_line, defLines);
      } catch (e: any) {
        throw new Error(`lizard 读取源文件失败（${path.basename(func.filename)}）: ${summarizeError(e)}`);
      }

      totalNloc += bodyNloc;
      functions.push({
        name: func.name,
        nloc: bodyNloc,
        cc: func.cyclomatic_complexity || 1,
        startLine: func.start_line,
        endLine: func.end_line,
        filename: func.filename
      });
    }

    return { totalFunctions, totalNloc, totalCC, functions };
  }

  // 按文件聚合函数数据，保留每个函数的明细（函数名、行数、开始行、结束行）
  aggregateFileDetails(functions: any, sources: any) {
    if (!functions || functions.length === 0) return [];

    // 按文件名分组
    const fileMap = new Map();
    for (const func of functions) {
      const filename = func.filename || '';
      if (!filename) {
        throw new Error(`lizard 输出缺少函数所属文件（${func.name || '(unknown)'}），无法聚合文件级指标`);
      }
      if (!fileMap.has(filename)) {
        fileMap.set(filename, []);
      }
      fileMap.get(filename).push(func);
    }

    const fileDetails: any[] = [];
    for (const [filename, funcs] of fileMap) {
      const functionCount = funcs.length;
      const totalNloc = funcs.reduce((sum: any, f: any) => sum + (f.nloc || 0), 0);
      const totalCC = funcs.reduce((sum: any, f: any) => sum + (f.cc || 0), 0);

      // 将绝对路径转为相对路径
      let filePath = filename;
      if (sources && sources.length > 0) {
        for (const src of sources) {
          const normalizedSrc = src.replace(/\\/g, '/');
          const normalizedPath = filePath.replace(/\\/g, '/');
          if (normalizedPath.startsWith(normalizedSrc)) {
            filePath = path.relative(src, filename);
            break;
          }
        }
      }
      filePath = filePath.replace(/\\/g, '/');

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
