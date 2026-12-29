const { execSync, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const BaseDetector = require('./BaseDetector');
// 纯逻辑层模块以 ES import 引入，获得跨模块类型契约（strict 下不再退化为 any）
import { FileCollector } from '../utils/fileCollector';
import { summarizeError } from '../utils/errorSummary';

// scc 二进制文件路径：依次探测多个候选位置，全部失败时返回 null（调用方按扫描失败抛错）
function getSccPath() {
  // 兼容两种运行形态（typeof 探测未声明变量不抛错）：
  // - ncc bundle：用 ncc 注入的 __nccwpck_require__.ab（bundle 根 = dist/）定位内置 bin
  // - 源码结构：无 __nccwpck_require__ 全局，__dirname 即 src/detectors
  const bundleRoot = (typeof __nccwpck_require__ !== 'undefined')
    ? __nccwpck_require__.ab
    : null;
  // 候选顺序：
  // 1. bundle 根 + bin/（标准 ncc 打包形态，asset 随目录分发）
  // 2. bundle 根根目录平铺（部分平台分发时把 asset 平铺到 dist/ 根）
  // 3. 源码结构：__dirname=src/detectors，上溯一层为 src/（即 src/bin/scc）
  const candidates: any[] = [];
  if (bundleRoot) {
    candidates.push(path.join(bundleRoot, 'bin', 'scc'));
    candidates.push(path.join(bundleRoot, 'scc'));
  }
  candidates.push(path.join(__dirname, 'bin', 'scc'));
  candidates.push(path.join(__dirname, '..', 'bin', 'scc'));
  candidates.push(path.join(__dirname, 'scc'));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      // zip 打包 / git clone 解压后可能丢失可执行权限位，运行时强制赋予 0o755，保证可执行
      try {
        fs.chmodSync(candidate, 0o755);
      } catch (e: any) {
        console.warn(`[WARN] 无法设置 scc 可执行权限: ${e.message}`);
      }
      return candidate;
    }
  }
  // PATH 探测：确认 runner 环境本身安装了 scc 才使用裸命令名，
  // 避免执行注定失败的命令产生误导性报错
  try {
    execSync('command -v scc', { stdio: 'ignore' });
    return 'scc';
  } catch {
    console.warn('[WARN] 未找到可用的 scc（内置 bin 与 PATH 均无）');
    return null;
  }
}

class SlocDetector extends BaseDetector {
  allowedExtensions: string[];
  sccPath: string | null;

  constructor(config: any = {}) {
    super(config);
    this.allowedExtensions = config.allowedExtensions || [];
    this.sccPath = getSccPath();
  }

  async detect(source: any) {
    const sources = Array.isArray(source) ? source : [source];
    const excludeDirs = this.config.excludeDirs || [];

    const sccArgs = this.buildSccArgs(sources, excludeDirs);

    if (!this.sccPath) {
      throw new Error('scc 扫描失败: 未找到可用的 scc 可执行文件（内置 bin 与 PATH 均无）');
    }

    try {
      const result = this.runScc(sccArgs, sources);
      return result;
    } catch (error: any) {
      throw new Error(`scc 扫描失败: ${summarizeError(error)}`);
    }
  }

  // 构建 scc 命令行参数
  buildSccArgs(sources: any, excludeDirs: any) {
    // --by-file 输出逐文件数据；--no-gitignore 让 scc 不按 .gitignore 跳过文件，
    // 与插件全量扫描 / 其他扫描工具口径一致（scc 默认遵循 .gitignore）
    const args = ['-f', 'json', '--no-cocomo', '--no-size', '--by-file', '--no-gitignore'];

    // 不再向 scc 传 --exclude-dir：scc 自身的排除规则不支持 ** 等 glob 通配符，
    // 无法与 FileCollector 的 exclude-dirs 语义对齐。改为扫描全量后，在 runScc 里
    // 用 FileCollector.isPathExcluded 对每个文件做后置过滤，保证与其余指标完全一致。

    // 限制文件扩展名
    if (this.allowedExtensions.length > 0) {
      const exts = this.allowedExtensions
        .map((e: any) => e.replace(/^\./, ''))
        .join(',');
      args.push('--include-ext', exts);
    }

    // 源目录
    for (const src of sources) {
      args.push(src);
    }

    return args;
  }

  // 执行 scc 并解析 JSON 输出。
  // execFileSync 参数数组直传，不经 shell 解析（Ref #49 #57 #29，与 pre-commit-action #26 同款）：
  // 消除 sources / --include-ext（来自 allowed-extensions input）等外部输入包含
  // shell 特殊字符（; ` $() 等）时的命令注入面
  runScc(args: any, sources: any) {
    const output = execFileSync(this.sccPath, args, {
      encoding: 'utf8',
      maxBuffer: 100 * 1024 * 1024,
      timeout: 300000,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const sccResult = JSON.parse(output.trim());

    // scc JSON 输出格式: 按语言分组
    // [{ Name, Code, Comment, Blank, Lines, Complexity, Count, Bytes, Files:[...] }]
    const excludeDirs = this.config.excludeDirs || [];
    let totalCode = 0;
    let totalComment = 0;
    let totalBlank = 0;
    let totalLines = 0;
    let totalComplexity = 0;
    let totalFiles = 0;

    // 收集文件级指标
    const fileDetails: any[] = [];

    for (const lang of sccResult) {
      // 注意：不再累加语言级汇总（含被 exclude-dirs 排除的文件），改为逐文件统计并
      // 过滤后累加，保证 codeScale 等与 FileCollector 收集的文件范围口径一致。
      const langFiles = lang.Files;
      if (!langFiles || !Array.isArray(langFiles)) {
        throw new Error(`scc 输出缺少文件级明细（语言 ${lang.Name || '(unknown)'}），无法统计代码规模`);
      }
      if (langFiles.length === 0) {
        // 语言计数为 0 表示没有可分析文件（例如扩展名不在 scc 语言表内），属于合法空结果；
        // 计数大于 0 却没有任何文件明细，说明 scc 输出不完整，按扫描失败处理
        if ((lang.Count || 0) > 0) {
          throw new Error(`scc 输出缺少文件级明细（语言 ${lang.Name || '(unknown)'}），无法统计代码规模`);
        }
        continue;
      }
      for (const file of langFiles) {
          // scc 不同版本的 --by-file JSON 输出字段名可能不同：
          //   - 旧版：Name 是完整路径
          //   - 新版（3.x+）：Name 是文件名，Location 是完整路径
          // 优先取完整路径字段（Location），其次 Name（可能是文件名或完整路径）
          const fileName = file.Location || file.Name || file.Path || file.File || '';
          // 过滤掉语言汇总行（字段为空或不含路径分隔符/扩展名的语言名）
          if (!fileName || !this.isFilePath(fileName)) {
            console.log(`[DEBUG] 跳过非文件条目: Name="${fileName}", Code=${file.Code || 0}, keys=${Object.keys(file).join(',')}`);
            continue;
          }
          // 将绝对路径转为相对路径
          const filePath = this.toRelativePath(fileName, sources);
          // 后置过滤：用 FileCollector 的目录剪枝语义排除命中 exclude-dirs 的文件，
          // 保证与 FileCollector / lizard / duplication 收集的文件范围完全一致
          if (excludeDirs.length > 0 && FileCollector.isPathExcluded(filePath, excludeDirs)) {
            continue;
          }
          const code = file.Code || 0;
          const comment = file.Comment || 0;
          const blank = file.Blank || 0;
          totalCode += code;
          totalComment += comment;
          totalBlank += blank;
          totalLines += (file.Lines || (code + comment + blank));
          totalComplexity += (file.Complexity || 0);
          totalFiles++;
          fileDetails.push({
            filePath: filePath,
            language: lang.Name || '',
            loc: code,
            commentLines: comment
          });
        }
    }

    console.log(`  - Total files: ${totalFiles}`);
    console.log(`  - Code lines (codeScale): ${totalCode}`);
    console.log(`  - Comment lines: ${totalComment}`);
    console.log(`  - Blank lines: ${totalBlank}`);
    console.log(`  - Total lines: ${totalLines}`);
    console.log(`  - Complexity: ${totalComplexity}`);
    console.log(`  - File details count: ${fileDetails.length}`);

    // scc --by-file 未产出任何文件明细时：若仓内文件均不在 scc 支持的语言表内，
    // 属于「没有可分析文件」的合法空结果；scc 报告语言计数但缺少 Files 明细的情况已在上面抛错。

    return {
      codeScale: totalCode,
      rawLines: totalLines,
      commentLines: totalComment,
      blankLines: totalBlank,
      sourceLines: totalCode,
      complexity: totalComplexity,
      fileDetails: fileDetails
    };
  }

  // 判断 Name 是否为文件路径（而非语言名）
  isFilePath(name: any) {
    if (!name) return false;
    // 文件路径应包含扩展名（含点号）或路径分隔符
    return name.includes('.') || name.includes('/') || name.includes('\\');
  }

  // 将绝对路径转为相对路径（统一使用 / 分隔符）
  toRelativePath(filePath: any, sources: any) {
    if (sources && sources.length > 0) {
      for (const src of sources) {
        const normalizedSrc = src.replace(/\\/g, '/');
        const normalizedPath = filePath.replace(/\\/g, '/');
        if (normalizedPath.startsWith(normalizedSrc)) {
          filePath = path.relative(src, filePath);
          break;
        }
      }
    }
    return filePath.replace(/\\/g, '/');
  }

  getName() {
    return 'sloc';
  }
}

module.exports = SlocDetector;

export {};
