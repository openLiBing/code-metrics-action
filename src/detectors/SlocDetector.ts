const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const BaseDetector = require('./BaseDetector');
// 纯逻辑层模块以 ES import 引入，获得跨模块类型契约（strict 下不再退化为 any）
import { FileCollector } from '../utils/fileCollector';
import { summarizeError } from '../utils/errorSummary';
import { SCC_COMMON_ARGS } from '../utils/sccArgs';
import { resolveSccBinary } from '../utils/sccBinary';

/**
 * scc 文件集 S 中的一条文件记录：scc 为唯一文件集与唯一代码量来源，
 * lizard / duplication 只接受 S 中的文件（absolutePath 读取内容，filePath 上报与匹配）。
 */
interface SccFileEntry {
  /** 上报用相对路径：扫描源位于 git 仓内时相对 git 根，否则相对扫描源目录（统一 / 分隔符） */
  filePath: string;
  absolutePath: string;
  language: string;
  /** scc 有效代码行数（Code） */
  loc: number;
  commentLines: number;
}

/** buildFileSet 逐文件处理的上下文：排除规则、扫描源根与去重集合 */
interface SccFileSetContext {
  excludeDirs: string[];
  sourceRoots: any[];
  pathBases: (string | null)[];
  seenAbsolutePaths: Set<string>;
  reportPathToAbsolute: Map<string, string>;
}

class SlocDetector extends BaseDetector {
  allowedExtensions: string[];
  sccPath: string | null;

  constructor(config: any = {}) {
    super(config);
    this.allowedExtensions = config.allowedExtensions || [];
    this.sccPath = config.sccPath || null;
  }

  async detect(source: any) {
    const sources = SlocDetector.normalizeSources(Array.isArray(source) ? source : [source]);

    try {
      if (!this.sccPath) {
        this.sccPath = resolveSccBinary();
      }
      const sccResult = this.runScc(this.buildSccArgs(sources));
      return this.buildFileSet(sccResult, sources);
    } catch (error: any) {
      throw new Error(`scc 扫描失败: ${summarizeError(error)}`);
    }
  }

  // 多源扫描去重：同一路径只保留一次；被其他源目录包含的嵌套源（如 [repo, repo/sub]）
  // 直接从 scc 入参中去掉，避免同一文件被重复统计；文件源若已被其所在目录源覆盖也一并去掉。
  static normalizeSources(sources: any): string[] {
    const resolved: string[] = [];
    for (const src of sources) {
      const abs = path.resolve(String(src));
      if (!resolved.includes(abs)) {
        resolved.push(abs);
      }
    }
    const roots: string[] = [];
    const isDir: boolean[] = [];
    for (const abs of resolved) {
      let dir = true;
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          dir = false;
        }
      } catch {
        // 路径不可读时按目录处理，交由 scc 报错
      }
      isDir.push(dir);
      roots.push(dir ? abs : path.dirname(abs));
    }
    const kept: string[] = [];
    for (let i = 0; i < resolved.length; i++) {
      let covered = false;
      for (let j = 0; j < resolved.length; j++) {
        if (i === j || !isDir[j]) continue;
        const rel = path.relative(roots[j], resolved[i]);
        const isInside = rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
        if (isInside) {
          covered = true;
          break;
        }
      }
      if (!covered) {
        kept.push(resolved[i]);
      }
    }
    if (kept.length !== resolved.length) {
      console.log(`[sloc] 多源扫描去重：${resolved.length} 个扫描源中 ${resolved.length - kept.length} 个被其他源包含，已跳过`);
    }
    return kept;
  }

  // 构建 scc 命令行参数
  buildSccArgs(sources: any) {
    // 隔离参数与片段切片计数共用同一份定义（SCC_COMMON_ARGS），避免两处口径漂移
    const args = [...SCC_COMMON_ARGS];

    // allowed-extensions 直接透传给 scc 的 --include-ext，由 scc 负责扩展名过滤：
    // 插件不再维护扩展名白名单与文件名特例（Issue #374 验收口径）。
    const includeExtensions = (this.allowedExtensions || [])
      .map((ext: any) => String(ext).trim().replace(/^\.+/, '').toLowerCase())
      .filter((ext: string) => ext.length > 0);
    if (includeExtensions.length > 0) {
      args.push('--include-ext', Array.from(new Set(includeExtensions)).join(','));
    }

    // 不向 scc 传 --exclude-dir：scc 自身的排除规则不支持 ** 等 glob 通配符，
    // 统一扫描全量后，在 buildFileSet 里按 exclude-dirs 对每个文件做后置过滤，
    // 保证所有指标共用同一文件集。

    // 源目录
    for (const src of sources) {
      args.push(src);
    }

    return args;
  }

  // 执行 scc 并解析 JSON 输出。
  // execFileSync 参数数组直传，不经 shell 解析（Ref #49 #57 #29，与 pre-commit-action #26 同款）：
  // 消除 sources 等外部输入包含 shell 特殊字符（; ` $() 等）时的命令注入面
  runScc(args: any) {
    const output = execFileSync(this.sccPath, args, {
      encoding: 'utf8',
      maxBuffer: 100 * 1024 * 1024,
      timeout: 300000,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    return JSON.parse(output.trim());
  }

  /**
   * 把 scc --by-file 的输出整理为插件唯一文件集 S，并对 S 累加总体指标。
   * scc JSON 输出格式（按语言分组）：
   * [{ Name, Code, Comment, Blank, Lines, Complexity, Count, Bytes, Files:[...] }]
   *
   * 后置过滤（全部满足才进入 S）：
   * 1. 内置默认排除目录（.git/.svn/.hg/.idea/.vscode）任一层级命中即排除；
   * 2. exclude-dirs（FileCollector.isPathExcluded 语义：裸名称仅顶层、含 / 路径锚定扫描根、支持通配符）。
   *
   * allowed-extensions 不在此过滤：配置时已透传为 scc --include-ext，由 scc 决定候选文件。
   */
  buildFileSet(sccResult: any, sources: any): { files: SccFileEntry[]; fileDetails: any[]; [key: string]: any } {
    SlocDetector.assertSccResult(sccResult);
    const context: SccFileSetContext = {
      excludeDirs: this.config.excludeDirs || [],
      sourceRoots: SlocDetector.resolveSourceRoots(sources),
      pathBases: [],
      seenAbsolutePaths: new Set<string>(),
      reportPathToAbsolute: new Map<string, string>()
    };
    context.pathBases = context.sourceRoots.map((root: any) => this.resolvePathBase(root));
    const totals = { code: 0, comment: 0, blank: 0, lines: 0, complexity: 0 };
    const files: SccFileEntry[] = [];

    for (const lang of sccResult) {
      // 注意：不累加语言级汇总（含被过滤掉的文件），改为逐文件过滤后累加，
      // 保证 codeScale 等与 lizard / duplication 使用的文件集口径一致。
      for (const file of SlocDetector.getLanguageFiles(lang)) {
        const processed = this.processSccFile(lang, file, context);
        if (!processed) continue;
        files.push(processed.entry);
        totals.code += processed.entry.loc;
        totals.comment += processed.entry.commentLines;
        totals.blank += processed.blank;
        totals.lines += processed.lines;
        totals.complexity += processed.complexity;
      }
    }

    // files 与 fileDetails 由同一 entry 派生，避免两处字段双写漂移
    const fileDetails = files.map((file: SccFileEntry) => ({
      filePath: file.filePath,
      language: file.language,
      loc: file.loc,
      commentLines: file.commentLines
    }));

    console.log(`  - Total files: ${files.length}`);
    console.log(`  - Code lines (codeScale): ${totals.code}`);
    console.log(`  - Comment lines: ${totals.comment}`);
    console.log(`  - Blank lines: ${totals.blank}`);
    console.log(`  - Total lines: ${totals.lines}`);
    console.log(`  - Complexity: ${totals.complexity}`);
    console.log(`  - File details count: ${fileDetails.length}`);

    // scc --by-file 未产出任何文件明细时：若仓内文件均不在 scc 支持的语言表内或均被过滤，
    // 属于「没有可分析文件」的合法空结果；scc 报告语言计数但缺少 Files 明细的情况已抛错。
    // 配置了 allowed-extensions 却零文件时给出告警，避免扩展名误配静默产出全零指标。
    if (files.length === 0) {
      if ((this.allowedExtensions || []).length > 0) {
        console.warn(`[WARN] scc 未返回任何可分析文件：allowed-extensions=${this.allowedExtensions.join(',')}，请确认扩展名可被 scc 识别且仓内存在匹配文件`);
      } else {
        console.warn('[WARN] scc 未返回任何可分析文件：仓内可能没有 scc 支持的语言文件，或文件均被默认/exclude-dirs 规则过滤');
      }
    }

    return {
      codeScale: totals.code,
      rawLines: totals.lines,
      commentLines: totals.comment,
      blankLines: totals.blank,
      sourceLines: totals.code,
      complexity: totals.complexity,
      fileDetails: fileDetails,
      // 唯一文件集 S（内部传递给 lizard / duplication，不进入上报指标）
      files: files
    };
  }

  // 校验 scc 输出形态：按语言分组的数组
  static assertSccResult(sccResult: any): void {
    if (!Array.isArray(sccResult)) {
      throw new Error('scc 输出不是按语言分组的数组，无法统计代码规模');
    }
  }

  // 每个扫描源只解析一次根目录（上报路径基准），避免逐文件向上探测。
  // 扫描源可能是单个文件（path 输入指向文件）：此时以所在目录作为源根，上报相对路径取文件名。
  static resolveSourceRoots(sources: any): any[] {
    return sources.map((src: any) => {
      const resolved = path.resolve(src);
      try {
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          return path.dirname(resolved);
        }
      } catch {
        // 路径不可读时按目录处理（此时 scc 已执行完毕，后续由路径匹配与过滤处理）
      }
      return resolved;
    });
  }

  // 取语言条目的文件明细；Files 缺失，或计数大于 0 却无明细，均视为 scc 输出不完整
  static getLanguageFiles(lang: any): any[] {
    const langFiles = lang.Files;
    if (!langFiles || !Array.isArray(langFiles)) {
      throw new Error(`scc 输出缺少文件级明细（语言 ${lang.Name || '(unknown)'}），无法统计代码规模`);
    }
    if (langFiles.length === 0 && (lang.Count || 0) > 0) {
      // 语言计数为 0 表示没有可分析文件（例如扩展名不在 scc 语言表内），属于合法空结果；
      // 计数大于 0 却没有任何文件明细，说明 scc 输出不完整，按扫描失败处理
      throw new Error(`scc 输出缺少文件级明细（语言 ${lang.Name || '(unknown)'}），无法统计代码规模`);
    }
    return langFiles;
  }

  /**
   * 处理单个 scc 文件记录：范围匹配、默认排除目录与 exclude-dirs 过滤、上报路径计算、
   * 重复绝对路径与上报相对路径冲突检测；被过滤掉返回 null。
   */
  processSccFile(
    lang: any,
    file: any,
    context: SccFileSetContext
  ): { entry: SccFileEntry; lines: number; blank: number; complexity: number } | null {
    // scc 不同版本的 --by-file JSON 输出字段名可能不同：
    //   - 旧版：Name 是完整路径
    //   - 新版（3.x+）：Name 是文件名，Location 是完整路径
    // 优先取完整路径字段（Location），其次 Name（可能是文件名或完整路径）
    const fileName = file.Location || file.Name || file.Path || file.File || '';
    // 过滤掉语言汇总行（字段为空或不含路径分隔符/扩展名的语言名）
    if (!fileName || !this.isFilePath(fileName)) {
      return null;
    }
    const absolutePath = path.resolve(fileName);
    const sourceIndex = SlocDetector.matchingSource(absolutePath, context.sourceRoots);
    if (sourceIndex < 0) {
      console.warn(`[WARN] 跳过不在扫描源范围内的 scc 文件: ${path.basename(fileName)}`);
      return null;
    }
    // 相对扫描源目录的路径：用于目录排除规则匹配（规则锚定扫描根）
    const relToSource = path.relative(context.sourceRoots[sourceIndex], absolutePath).replace(/\\/g, '/');
    // 1. 内置默认排除目录（版本控制 / IDE 私有目录）下文件不参与任何指标
    if (SlocDetector.isUnderDefaultExcludedDir(relToSource)) {
      return null;
    }
    // 2. exclude-dirs 后置过滤：与 lizard / duplication 共用同一文件范围
    if (context.excludeDirs.length > 0 && FileCollector.isPathExcluded(relToSource, context.excludeDirs)) {
      return null;
    }
    // 上报路径：源目录位于 git 仓内时相对 git 根（path 子目录模式下平台可按仓根定位），否则相对源目录
    const filePath = SlocDetector.toReportPath(absolutePath, relToSource, context.pathBases[sourceIndex]);
    // 同一绝对路径只计一次（scc 对嵌套源可能重复输出同一文件）
    const normalizedAbsolute = absolutePath.replace(/\\/g, '/');
    if (context.seenAbsolutePaths.has(normalizedAbsolute)) {
      console.log(`[sloc] 跳过重复的 scc 文件条目: ${path.basename(fileName)}`);
      return null;
    }
    // 多源扫描下不同绝对路径映射到同一上报相对路径会导致下游 Map 静默覆盖、指标错配
    const existingAbsolute = context.reportPathToAbsolute.get(filePath);
    if (existingAbsolute !== undefined && existingAbsolute !== normalizedAbsolute) {
      throw new Error(
        `多源扫描下上报相对路径冲突（${filePath}）：${existingAbsolute} 与 ${normalizedAbsolute} 无法区分，` +
        '请避免多个扫描源使用相同的相对目录结构');
    }
    context.seenAbsolutePaths.add(normalizedAbsolute);
    context.reportPathToAbsolute.set(filePath, normalizedAbsolute);
    const code = file.Code || 0;
    const comment = file.Comment || 0;
    const blank = file.Blank || 0;
    return {
      entry: {
        filePath: filePath,
        absolutePath: absolutePath,
        language: lang.Name || '',
        loc: code,
        commentLines: comment
      },
      lines: file.Lines || (code + comment + blank),
      blank: blank,
      complexity: file.Complexity || 0
    };
  }

  // 判断 Name 是否为文件路径（而非语言名）
  isFilePath(name: any) {
    if (!name) return false;
    // 文件路径应包含扩展名（含点号）或路径分隔符
    return name.includes('.') || name.includes('/') || name.includes('\\');
  }

  // 找到 absolutePath 所属的扫描源目录（路径分隔符边界匹配，不匹配 /repo-other）；
  // 无匹配返回 -1
  static matchingSource(absolutePath: string, sources: any): number {
    for (let i = 0; i < sources.length; i++) {
      const rel = path.relative(path.resolve(sources[i]), absolutePath);
      // rel 为空表示路径就是源目录本身；.. 开头或绝对路径表示不在该源目录下
      if (rel !== '' && (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))) {
        continue;
      }
      return i;
    }
    return -1;
  }

  // 相对路径任一层级目录名命中内置默认排除目录（.git/.svn/.hg/.idea/.vscode）即排除
  static isUnderDefaultExcludedDir(relPath: string): boolean {
    const parts = String(relPath || '').split('/');
    // 最后一段是文件名，目录只看前面的层级
    for (let i = 0; i < parts.length - 1; i++) {
      if (FileCollector.isDefaultExcludedDir(parts[i])) {
        return true;
      }
    }
    return false;
  }

  // 上报路径：git 根非空且文件位于其下 → 相对 git 根；否则相对扫描源目录（统一 / 分隔符）
  static toReportPath(absolutePath: string, relToSource: string, gitRoot: string | null): string {
    if (gitRoot) {
      const rel = path.relative(gitRoot, absolutePath).replace(/\\/g, '/');
      if (rel !== '' && rel !== '..' && !rel.startsWith('../')) {
        return rel;
      }
    }
    return relToSource;
  }

  // 从扫描源目录向上查找 git 仓库根目录（.git 目录或文件），找不到返回 null
  resolvePathBase(src: any): string | null {
    let cur = path.resolve(src);
    try {
      if (fs.existsSync(cur) && fs.statSync(cur).isFile()) {
        cur = path.dirname(cur);
      }
    } catch {
      // 路径不可读时按目录处理
    }
    const root = path.parse(cur).root;
    while (cur && cur !== root) {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  getName() {
    return 'sloc';
  }
}

module.exports = SlocDetector;

export {};

export type { SccFileEntry };
