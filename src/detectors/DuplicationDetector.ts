const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const BaseDetector = require('./BaseDetector');
// 纯逻辑层模块以 ES import 引入，获得跨模块类型契约（strict 下不再退化为 any）
import { countCodeLinesByFile } from '../utils/sccCodeCounter';
import type { LineSegmentEntry } from '../utils/sccCodeCounter';
import { resolveSccBinary } from '../utils/sccBinary';
import { summarizeError } from '../utils/errorSummary';
import { classifySccLines } from '../utils/sccLineClassifier';

/** 逐文件原始字节 MD5 的分块读缓冲大小 */
const HASH_CHUNK_SIZE = 1024 * 1024;

class DuplicationDetector extends BaseDetector {
  minLines: number;

  constructor(config: any = {}) {
    super(config);
    // 与华为云 cmetrics 官方定义对齐："非空非注释行连续 10 行相同的代码片段是重复代码"
    // - minLines=10：连续源代码行至少 10 行才算一次重复
    this.minLines = config.minLines || 10;
  }

  async detect(slocResult: any = null) {
    // 文件集 S：只分析 scc 文件集中的文件，绝对路径 → 上报相对路径 / scc loc 均取自 sloc
    const sccFiles = (slocResult && Array.isArray(slocResult.files)) ? slocResult.files : [];
    // key 统一为 '/' 分隔符：行级检测等内部 Map 的 key 均已归一化，Windows 下需一致才能反查
    const relByAbsolute = new Map<string, string>();
    const locByRel = new Map<string, number>();
    const languageByAbsolute = new Map<string, string>();
    const uniqueFiles: string[] = [];
    for (const file of sccFiles) {
      const absolutePath = String(file.absolutePath);
      if (!relByAbsolute.has(absolutePath.replace(/\\/g, '/'))) {
        uniqueFiles.push(absolutePath);
      }
      relByAbsolute.set(absolutePath.replace(/\\/g, '/'), file.filePath);
      locByRel.set(file.filePath, Number(file.loc) || 0);
      languageByAbsolute.set(absolutePath.replace(/\\/g, '/'), String(file.language || ''));
    }

    // scc 的总体代码行数（codeScale），作为总重复率的分母（scc 唯一来源，缺失即失败）
    const codeScale = slocResult ? slocResult.codeScale : null;
    if (typeof codeScale !== 'number' || Number.isNaN(codeScale)) {
      throw new Error('duplication 缺少 scc 代码规模（codeScale），无法计算总重复率');
    }

    if (uniqueFiles.length === 0) {
      return this.getEmptyResult();
    }

    // 绝对路径 → 上报相对路径（与 sloc 的 fileDetails 完全一致；查不到即路径不一致，按失败处理）
    const toRel = (absolutePath: string): string =>
      DuplicationDetector.toSccRelativePath(relByAbsolute, absolutePath);

    // scc 口径有效行 < minLines 的文件不参与重复检测（第二道防线）：
    // 即使插件注释规则与 scc 口径出现不一致（如历史 bug：CMakeLists.txt 的 #[[ ]]
    // 注释体被当有效行），纯注释撑起的 10 行窗口也会在文件级被拦截，
    // 与 cmetrics "≥10 个有效代码行才算重复"的定义对齐。
    let locFiltered = 0;
    const effectiveFiles: string[] = [];
    for (const file of uniqueFiles) {
      const loc = locByRel.get(toRel(file));
      if (loc !== undefined && loc < this.minLines) {
        locFiltered++;
        continue;
      }
      effectiveFiles.push(file);
    }
    if (locFiltered > 0) {
      console.log(`[duplication] Skipped ${locFiltered} files with scc loc < ${this.minLines}`);
    }

    const fileContents = new Map<string, string>();
    const fileSourceLineMaps = new Map<string, any>();
    const analyzableFiles: string[] = [];
    // 可分析文件读取时顺带计算原始字节 MD5，避免指纹阶段二次整文件读取
    const fileFingerprints = new Map<string, string>();
    let binarySkipped = 0;
    for (const file of effectiveFiles) {
      try {
        // 二进制文件嗅探：前 8KB 含 \x00 字节即判定为二进制（与 Git 同款标准），
        // 跳过重复检测——二进制按 UTF-8 读取会产生 U+FFFD 乱码且大量伪重复块。
        // 用内容嗅探而非扩展名黑名单：.config/.cfg 等文本配置不能按扩展名误杀。
        if (DuplicationDetector.isBinaryFile(file)) {
          binarySkipped++;
          continue;
        }
        const buffer = fs.readFileSync(file);
        const content = buffer.toString('utf8');
        fileContents.set(file, content);
        fileFingerprints.set(file, crypto.createHash('md5').update(buffer).digest('hex'));
        const sourceLineMap = this.buildSourceLineMap(
            content, file, languageByAbsolute.get(file.replace(/\\/g, '/')));
        fileSourceLineMaps.set(file, sourceLineMap);
        analyzableFiles.push(file);
      } catch (error: any) {
        // 读取文件失败不再跳过：重复率统计缺少任一文件即视为本次扫描失败
        throw new Error(`duplication 读取文件失败（${path.basename(file)}）: ${summarizeError(error)}`);
      }
    }
    if (binarySkipped > 0) {
      console.log(`[duplication] Skipped ${binarySkipped} binary files (NUL byte sniffing)`);
    }

    // 完全一致文件计数（用于总文件重复率），分子与分母必须同属 scc 文件集 S：
    // 行级检测会跳过二进制与 loc < minLines 的文件，这里为 S 全集统一计算原始字节指纹。
    // 原始字节口径也用于重复块等价类判定，避免「trim 后内容相同」与「原始字节相同」不一致。
    // scc Code=0 的空文件 / 纯注释文件不参与分子（空占位文件会虚高文件重复率），分母仍为 |S|。
    for (const file of uniqueFiles) {
      if (fileFingerprints.has(file)) {
        continue;
      }
      if ((locByRel.get(toRel(file)) || 0) === 0) {
        continue;
      }
      try {
        fileFingerprints.set(file, DuplicationDetector.hashFileChunked(file));
      } catch (error: any) {
        throw new Error(`duplication 读取文件失败（${path.basename(file)}）: ${summarizeError(error)}`);
      }
    }

    // 行级跨文件匹配（与 cmetrics 官方定义对齐："非空非注释行连续 10 行相同"）；
    // 仅传入已构建源代码行映射的可分析文件，二进制等被跳过文件不参与行级匹配
    const lineResult = this.detectWithLineLevel(analyzableFiles, fileSourceLineMaps);
    // 用 scc 对每个文件的重复行重新计数（分子分母同工具同口径，保证与 loc 完全一致）
    const sccDupByRel = this.countDuplicatedLinesWithScc(
        lineResult.fileDuplicatedLines, fileContents, toRel);
    // 使用 let 声明：buildContextSegments 会返回带 snapshotData 的新 fileDetails
    let fileDetails = this.calculateFileDetailsFromLines(
        lineResult.fileDuplicatedLines, fileSourceLineMaps, toRel, locByRel, sccDupByRel);
    // 从共享滑动窗口构建重复块出现位置（窗口级 union-find 分组，自动去重）
    const duplicationOccurrences = this.buildDuplicationOccurrences(
        lineResult.fileSourceLines, fileContents, toRel, lineResult.sharedHashWindows, fileFingerprints);

    // 为有重复的文件构建上下文片段快照（重复块±5行），挂到 fileDetail.snapshotData
    fileDetails = this.buildContextSegments(fileDetails, duplicationOccurrences, fileContents, toRel);

    const duplicatedLines = fileDetails.reduce((sum: number, d: any) => sum + d.duplicationLineCount, 0);

    // 分母：scc 代码规模（与 cmetrics 和华为云保持一致，scc 唯一来源）
    const denominator = codeScale;

    const duplicationRate = denominator > 0
      ? parseFloat(((duplicatedLines / denominator) * 100).toFixed(2))
      : 0;

    // 完全一致文件计数（用于总文件重复率），分子与分母必须同属 scc 文件集 S：
    // 指纹已在行级检测前统一按原始字节计算。
    const identicalFileCount = this.calculateFileDuplication(fileFingerprints);
    const fileDuplicationRate = uniqueFiles.length > 0
      ? parseFloat(((identicalFileCount / uniqueFiles.length) * 100).toFixed(2))
      : 0;

    // 计算完全一致文件的详情（用于总文件重复率下钻）
    const identicalFileDetails = this.calculateIdenticalFileDetails(fileFingerprints, toRel);

    return {
      totalCodeDuplicationRate: duplicationRate,
      totalFileDuplicationRate: fileDuplicationRate,
      // 重复代码块数量：重复块出现位置总数（与 code_metrics_duplication_block 表行数一致）
      duplicatedBlocks: duplicationOccurrences.length,
      duplicatedLines: duplicatedLines,
      totalLines: denominator,
      duplicatedFiles: identicalFileCount,
      totalFiles: uniqueFiles.length,
      fileDetails: fileDetails,
      identicalFileDetails: identicalFileDetails,
      // 重复块出现位置列表（同一代码内容的所有出现位置归为同一 group_id），供后端入库 code_metrics_duplication_block
      duplicationOccurrences: duplicationOccurrences
    };
  }

  /**
   * 行级跨文件重复检测（主路径）
   * 与华为云 cmetrics 官方定义对齐："非空非注释行连续 10 行相同的代码片段是重复代码"
   *
   * 算法：
   * 1. 提取每个文件的源代码行（非空非注释，含 import 行），保留原始行号
   * 2. 10 源代码行滑动窗口，md5 哈希每个窗口
   * 3. 同一 hash 有 2+ 个窗口即计为重复（含同文件内重复）
   * 4. 标记所有被匹配窗口覆盖的源代码行索引
   * 5. 合并连续的源代码行索引为最大区间 → 每个区间是一个重复块出现位置
   *
   * 相比 token 级窗口的优势：
   * - 按行对齐，30 行连续重复只产生 1 个块（而非多个 19 行碎片）
   * - 合并后同一 (file, startLine, endLine) 只产生一条记录（避免重复入库）
   *
   * @param {string[]} files 文件绝对路径列表
   * @param {Map} fileSourceLineMaps 每个文件的源代码行 map（含 sourceLines，分类口径与 scc 一致）
   * @returns {Object} {fileDuplicatedLines, fileSourceLines, sharedHashWindows}
   */
  detectWithLineLevel(files: any, fileSourceLineMaps: any) {
    const WINDOW_SIZE = this.minLines; // 10

    // Step 1: 提取每个文件的源代码行（与 scc 有效代码行语义一致），保留原始行号
    // 直接复用 buildSourceLineMap 已计算好的 sourceLines，避免分类口径不一致
    const fileSourceLines = new Map();
    for (const file of files) {
      const sourceLineMap = fileSourceLineMaps.get(file)
        || fileSourceLineMaps.get(file.replace(/\//g, '\\'));
      if (!sourceLineMap || !sourceLineMap.sourceLines) {
        throw new Error(`duplication 缺少文件源代码行映射（${path.basename(file)}）`);
      }
      fileSourceLines.set(file.replace(/\\/g, '/'), sourceLineMap.sourceLines);
    }

    // Step 2: 10 源代码行滑动窗口，md5 哈希
    const hashToWindows = new Map();
    for (const [normalizedFile, sourceLines] of fileSourceLines) {
      if (sourceLines.length < WINDOW_SIZE) continue;
      for (let i = 0; i <= sourceLines.length - WINDOW_SIZE; i++) {
        const windowText = sourceLines.slice(i, i + WINDOW_SIZE)
          .map((l: any) => l.text).join('\n');
        const hash = crypto.createHash('md5').update(windowText).digest('hex');
        if (!hashToWindows.has(hash)) hashToWindows.set(hash, []);
        hashToWindows.get(hash).push({
          file: normalizedFile,
          startIdx: i,
          endIdx: i + WINDOW_SIZE - 1
        });
      }
    }

    // Step 3: 标记重复行 + 收集共享 hash 的滑动窗口（供分组使用）
    const fileDuplicatedLines = new Map();
    // 仅含跨 2+ 个窗口的共享 hash：hash -> [{file, startIdx, endIdx}]
    const sharedHashWindows = new Map();

    for (const [hash, windows] of hashToWindows) {
      if (windows.length < 2) continue;
      sharedHashWindows.set(hash, windows);

      for (const win of windows) {
        // fileSourceLines 的 key 来自同一批文件路径（见 Step 2 归一化），此处必然存在
        const sourceLines = fileSourceLines.get(win.file);

        if (!fileDuplicatedLines.has(win.file)) fileDuplicatedLines.set(win.file, new Set());

        const lineSet = fileDuplicatedLines.get(win.file);

        for (let i = win.startIdx; i <= win.endIdx; i++) {
          lineSet.add(sourceLines[i].lineNum);
        }
      }
    }

    return { fileDuplicatedLines, fileSourceLines, sharedHashWindows };
  }

  /**
   * 把行级匹配得到的「文件→重复行号集合」转为 fileDetails 数组（Step 5）
   * - 过滤为源代码行（剔除空行/注释行）
   * - 只含有重复的文件入 fileDetails（无重复文件由 sloc 基础记录覆盖）
   */
  calculateFileDetailsFromLines(fileDuplicatedLines: any, fileSourceLineMaps: any, toRel: any, locByRel: any, sccDupByRel: any) {
    const fileDetails: any[] = [];
    for (const [file, duplicatedLineSet] of fileDuplicatedLines) {
      // 兼容路径分隔符：detectWithLineLevel 内部统一用 '/'，fileSourceLineMaps 的 key 是原始路径
      const sourceLineMap = fileSourceLineMaps.get(file)
        || fileSourceLineMaps.get(file.replace(/\//g, '\\'));
      if (!sourceLineMap) {
        throw new Error(`duplication 缺少文件源代码行映射（${path.basename(file)}）`);
      }

      // 分母：scc 每个文件的 loc（与上报的 loc 完全一致），scc 唯一来源，缺失即失败
      const filePath = toRel(file);
      const sccLoc = locByRel.get(filePath);
      if (sccLoc === undefined) {
        throw new Error(`duplication 缺少文件的 scc 代码行数（${path.basename(file)}）`);
      }
      const totalFileSourceLines = sccLoc;

      // 重复行数：scc 的重数结果（与分母同工具同口径，保证重复率明细中的
      // 有效代码行与代码规模文件级明细一致，杜绝 >100%）；整张统计缺失按扫描失败处理，
      // 单文件缺少条目同样按失败处理（文件集来自 scc，不应出现 scc 无结果的情况）
      if (!sccDupByRel) {
        throw new Error('duplication 缺少 scc 重复行统计结果');
      }
      if (!sccDupByRel.has(filePath)) {
        throw new Error(`duplication scc 未返回该文件的重复行统计（${path.basename(file)}）`);
      }
      // 块注释边界等极端情况下抽取行重数可能略超全集，按分母封顶
      const duplicatedSourceLines = Math.min(sccDupByRel.get(filePath), totalFileSourceLines);
      if (duplicatedSourceLines === 0) continue;  // 全是注释/空行：不入 fileDetails

      const duplicationRate = totalFileSourceLines > 0
        ? parseFloat(((duplicatedSourceLines / totalFileSourceLines) * 100).toFixed(2))
        : 0;

      fileDetails.push({
        filePath: filePath,
        duplicationRate,
        duplicationLineCount: duplicatedSourceLines
      });
    }
    return fileDetails;
  }

  /**
   * 用 scc 对每个文件的重复行重新计数，保证分子（重复有效行数）与分母（loc）完全同口径。
   *
   * <p>实现方式：把每个文件的重复物理行按行号顺序抽取到临时镜像目录（保持原相对路径与扩展名，
   * 让 scc 用与全量扫描完全相同的语言规则解析），单次 scc 扫描取每文件 Code 即为重复有效行数。
   * 任何异常直接抛出（按扫描失败处理，不再回退本地口径）。
   *
   * @param {Map<string, Set<number>>} fileDuplicatedLines 文件 → 重复物理行号集合
   * @param {Map<string, string>} fileContents 文件 → 内容
   * @param {Function} toRel 绝对路径 → 上报相对路径（scc 文件集 S 的映射）
   * @returns {Map<string, number>} 相对路径 → 重复有效行数（scc 口径）
   */
  countDuplicatedLinesWithScc(
    fileDuplicatedLines: Map<string, Set<number>>,
    fileContents: Map<string, string>,
    toRel: (absolutePath: string) => string
  ): Map<string, number> {
    if (!fileDuplicatedLines || fileDuplicatedLines.size === 0) {
      return new Map();
    }
    const sccPath = DuplicationDetector.getSccBinPath();
    const entries: LineSegmentEntry[] = [];
    for (const [file, lineSet] of fileDuplicatedLines) {
      // 兼容路径分隔符：fileDuplicatedLines 的 key 是归一化为 '/' 的路径，
      // Windows 下 fileContents 的 key 为原始反斜杠路径，需双向回退查找
      const content = fileContents.get(file)
        || fileContents.get(file.replace(/\//g, '\\'))
        || fileContents.get(file.replace(/\\/g, '/'));
      if (!content) {
        throw new Error(`duplication 缺少文件内容（${path.basename(file)}）`);
      }
      const lines = content.replace(/\r\n|\r/g, '\n').split('\n');
      const shebang = lines[0]?.startsWith('#!') ? lines[0] : undefined;
      // 按物理行号升序抽取重复行内容，保持原相对路径与扩展名写入镜像
      const dupTexts = [...lineSet].sort((a: number, b: number) => a - b)
        .filter((n: number) => lines[n - 1] !== undefined)
        .map((n: number) => lines[n - 1]);
      if (dupTexts.length === 0) continue;
      entries.push({ path: toRel(file), lines: dupTexts, shebang });
    }
    return countCodeLinesByFile(sccPath, entries, 'duplication 的 scc 重复行统计失败');
  }

  /**
   * 绝对路径 → 上报相对路径：只在 scc 文件集 S 的映射（key 已归一化为 '/'）中查找。
   * 查不到说明内部路径与 scc 文件集不一致，按失败处理，不再用 path.relative 自行推导。
   *
   * @param {Map<string, string>} relByAbsolute scc 文件集映射（'/' 归一化绝对路径 → 上报相对路径）
   * @param {string} absolutePath 待转换的绝对路径（任意分隔符）
   * @returns {string} 与 sloc 的 fileDetails 一致的上报相对路径
   */
  static toSccRelativePath(relByAbsolute: any, absolutePath: any) {
    const rel = relByAbsolute.get(String(absolutePath).replace(/\\/g, '/'));
    if (rel === undefined) {
      throw new Error(`duplication 文件不在 scc 文件集中（${path.basename(absolutePath)}）`);
    }
    return rel;
  }

  /**
   * 获取 scc 二进制路径：通过 utils/sccBinary 按 runner 架构从 release 发行版
   * （scc-bins-*）下载、校验、解压；保证重复率分子分母使用同一个 scc。
   * 保留静态方法形态作为测试 spy 入口。
   *
   * @returns {string} scc 可执行路径；获取失败抛出 Error（按扫描失败处理）
   */
  static getSccBinPath() {
    try {
      return resolveSccBinary();
    } catch (e: any) {
      throw new Error(`duplication 获取 scc 可执行文件失败: ${summarizeError(e)}`);
    }
  }

  // 逐文件构建"有效代码行"分析：语言规则来自 scc v4.1.0 languages.json，
  // 分类状态机逐字节移植 scc countLoopGeneric，保证与 scc 的 Code 行集合一致
  // 返回 { sourceLines: [{lineNum,text}] }（scc 分类出的代码行）
  buildSourceLineMap(content: any, filePath: any, languageName?: any) {
    const lines = content.split('\n');
    const classification = classifySccLines(
        String(content), filePath ? String(filePath) : '',
        languageName === undefined || languageName === null ? undefined : String(languageName));
    const sourceLines: any[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (classification.kinds[i] === 'code') {
        sourceLines.push({ lineNum: i + 1, text: lines[i].trim() });
      }
    }
    return { sourceLines };
  }

  calculateFileDuplication(fileFingerprints: any) {
    const hashCount = new Map();
    for (const hash of fileFingerprints.values()) {
      if (!hashCount.has(hash)) hashCount.set(hash, 0);
      hashCount.set(hash, hashCount.get(hash) + 1);
    }

    let identicalFileCount = 0;
    for (const count of hashCount.values()) {
      if (count > 1) identicalFileCount += count;
    }
    return identicalFileCount;
  }

  /**
   * 分块计算文件原始字节 MD5，避免二进制或大文件整文件读入内存。
   *
   * @param {string} file 文件绝对路径
   * @returns {string} 原始字节 MD5
   */
  static hashFileChunked(file: any): string {
    const hash = crypto.createHash('md5');
    const fd = fs.openSync(file, 'r');
    try {
      // 按文件实际大小分配读缓冲（上限 1 MiB）：小文件不固定占用整块 1 MiB，大文件仍分块流式读取
      const fileSize = Number(fs.fstatSync(fd).size);
      const buffer = Buffer.allocUnsafe(Math.min(HASH_CHUNK_SIZE, Math.max(1, fileSize)));
      let bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      while (bytesRead > 0) {
        hash.update(buffer.subarray(0, bytesRead));
        bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest('hex');
  }

  /**
   * 判断文件是否为二进制文件：读取前 8KB，包含 \x00（NUL）字节即判定为二进制。
   * 与 Git 的 binary 检测标准一致；UTF-8 文本不可能包含 \x00，因此不会误伤文本文件
   * （.config/.cfg/.json 等文本配置即使扩展名可疑也能正常参与扫描）。
   *
   * @param {string} file 文件绝对路径
   * @returns {boolean} true 表示二进制文件，应跳过重复检测
   */
  static isBinaryFile(file: any) {
    const SNIFF_BYTES = 8192;
    let fd = null;
    try {
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(SNIFF_BYTES);
      const bytesRead = fs.readSync(fd, buf, 0, SNIFF_BYTES, 0);
      return buf.slice(0, bytesRead).includes(0);
    } catch (error: any) {
      // 读取失败按非二进制处理，交给后续 readFileSync 的 catch 统一告警
      return false;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (e: any) { /* 忽略关闭异常 */ }
      }
    }
  }

  // 计算完全一致文件的详情（用于总文件重复率下钻）
  // 只在文件内容完全一致（MD5相同）时才认为是重复文件
  // 对于一组重复文件 A、B、C，只生成一条记录，duplicatedFiles 包含组内所有文件（含原始文件）
  // 前端将同一组的所有文件展示在一起，无需区分"原始文件"和"重复副本"
  calculateIdenticalFileDetails(fileFingerprints: any, toRel: any) {
    // 按原始字节指纹分组（与 calculateFileDuplication 同一口径）
    const hashGroups = new Map();
    for (const [file, hash] of fileFingerprints) {
      if (!hashGroups.has(hash)) {
        hashGroups.set(hash, []);
      }
      hashGroups.get(hash).push(file);
    }

    const details: any[] = [];
    for (const [hash, files] of hashGroups) {
      // 只处理有重复的组（2个及以上文件内容一致）
      if (files.length < 2) continue;

      // 每组只生成一条记录，duplicatedFiles 包含组内所有文件（含原始文件）
      // 前端展示时将同一组的所有文件列在一起，不再双向展示
      const duplicatedFiles = files.map((f: any) => toRel(f));

      details.push({
        duplicatedFiles: duplicatedFiles
      });
    }

    return details;
  }

  /**
   * 从行级检测的共享滑动窗口构建重复块出现位置列表（主路径）
   *
   * 分组策略（代表文件 + 对角线 run 扩展 + union-find 连通分量）：
   * - 内容完全一致的文件（原始字节 MD5 相同）视为同一「等价类」，每个等价类选一个代表；
   *   只纳入参与行级检测的文件，被跳过的 S 文件不参与行级重复块分组
   * - 每个代表文件计算 10 行窗口哈希数组；两两代表文件枚举最大连续相同 run，
   *   每个 run 在「文件 + 索引区间」节点上做 union，多文件共享同一段内容的出现位置合并成一组
   * - A-B(1-45) 与 A-B-C(14-45) 作为两条独立关系同时保留，互不截断
   * - 同文件内自重复按「对角线 run 扩展」合并长重复，并用连续性剪枝避免组合爆炸
   *
   * 重复代码行数/重复率仍由行级检测（fileDuplicatedLines）取并集计算，与分组无关，不受影响。
   *
   * @param {Map} fileSourceLines file → [{lineNum, text}]（key 为 '/' 归一化路径）
   * @param {Map} fileContents file(原始路径) → 内容
   * @param {Function} toRel 绝对路径 → 上报相对路径（scc 文件集 S 的映射）
   * @param {Map} sharedHashWindows hash → [{file, startIdx, endIdx}]（仅跨 2+ 窗口的共享 hash）
   * @param {Map} fileFingerprints 文件(原始路径) → 原始字节 MD5（与总文件重复率同口径）
   * @returns {Array} duplicationOccurrences 列表
   */
  buildDuplicationOccurrences(
    fileSourceLines: any,
    fileContents: any,
    toRel: any,
    sharedHashWindows: any,
    fileFingerprints: any
  ) {
    if (!sharedHashWindows || sharedHashWindows.size === 0) return [];

    // 1) 计算「完全一致文件」的等价类：原始字节 MD5 相同的文件归为一类
    //    （如 all_dup_cfile.cpp 与 test-codeql-cpp.cpp 完全相同）
    //    只把参与行级检测的文件（可分析文件）纳入重复块分组；被 loc < minLines 或二进制
    //    过滤掉的 S 文件仍计入总文件重复率，但不参与行级重复块分组。
    const contentHashToFiles = new Map(); // hash -> [归一化路径]
    const fileToRep = new Map();          // 归一化路径 -> 该类代表
    for (const [file, hash] of fileFingerprints) {
      const norm = file.replace(/\\/g, '/');
      const participates = fileSourceLines.has(norm) || fileContents.has(file);
      if (!participates) continue;
      if (!contentHashToFiles.has(hash)) contentHashToFiles.set(hash, []);
      contentHashToFiles.get(hash).push(norm);
    }
    for (const files of contentHashToFiles.values()) {
      const rep = files[0];
      for (const f of files) fileToRep.set(f, rep);
    }

    const occurrences: any[] = [];
    const W = this.minLines;

    // 2) 预计算每个「代表文件」的 10 行滑动窗口哈希数组（每代表一份，供两两匹配复用）
    //    repInfo: rep -> { src, winHashes: [idx], hashToPos: Map<hash, [idx]> }
    const repInfo = new Map();
    const allReps = new Set();
    for (const f of fileToRep.keys()) allReps.add(fileToRep.get(f));
    for (const rep of allReps) {
      const src = fileSourceLines.get(rep);
      if (!src) {
        throw new Error(`duplication 缺少文件源代码行（${path.basename(rep)}）`);
      }
      if (src.length < W) continue;
      const winHashes = new Array(src.length - W + 1);
      const hashToPos = new Map();
      for (let i = 0; i <= src.length - W; i++) {
        const h = crypto.createHash('md5')
          .update(src.slice(i, i + W).map((l: any) => l.text).join('\n')).digest('hex');
        winHashes[i] = h;
        if (!hashToPos.has(h)) hashToPos.set(h, []);
        hashToPos.get(h).push(i);
      }
      repInfo.set(rep, { src, winHashes, hashToPos });
    }

    // 3) 两两代表文件：枚举所有「最大连续相同源代码行」运行（run）。
    //    每个 run 代表一条独立的重复关系；对 run 内的两个出现位置建立连接（union），
    //    再以「文件+索引区间」为节点做 union-find，把多文件共享同一段内容的出现位置合并成一组。
    //    这样 A-B(1-45) 与 A-B-C(14-45) 作为两条独立关系同时保留，互不截断——
    //    不再像旧的「按精确文件集合分桶」那样，把长关系中的窗口让给超集关系导致长关系被截断。
    const parent = new Map();
    const find = (k: any) => {
      let root = k;
      while (parent.get(root) !== root) root = parent.get(root);
      while (parent.get(k) !== root) {
        const next = parent.get(k);
        parent.set(k, root);
        k = next;
      }
      return root;
    };
    const union = (a: any, b: any) => {
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    const nodeKey = (rep: any, s: any, e: any) => `${rep}\u0001${s}\u0001${e}`;

    const repList = [...repInfo.keys()];
    for (let a = 0; a < repList.length; a++) {
      const A = repInfo.get(repList[a]);
      for (let b = a + 1; b < repList.length; b++) {
        const B = repInfo.get(repList[b]);
        // 以 A 的窗口为基准，逐个匹配 B 中位置，并沿对角线扩展成最大 run
        const consumed = new Set(); // "i:j" 已归属某个 run，避免重复枚举
        for (let i = 0; i < A.winHashes.length; i++) {
          const positions = B.hashToPos.get(A.winHashes[i]) || [];
          for (const j of positions) {
            const ck = i + ':' + j;
            if (consumed.has(ck)) continue;
            let k = 0;
            while (i + k < A.winHashes.length && j + k < B.winHashes.length
                && A.winHashes[i + k] === B.winHashes[j + k]) k++;
            for (let t = 0; t < k; t++) consumed.add((i + t) + ':' + (j + t));
            // run 覆盖的源代码索引区间（含窗口内所有行）
            const sA = i, eA = i + W - 1 + (k - 1);
            const sB = j, eB = j + W - 1 + (k - 1);
            const kA = nodeKey(repList[a], sA, eA);
            const kB = nodeKey(repList[b], sB, eB);
            if (!parent.has(kA)) parent.set(kA, kA);
            if (!parent.has(kB)) parent.set(kB, kB);
            union(kA, kB);
          }
        }
      }
    }

    // 3.5) 同文件内自重复：同一文件中相同内容出现在 ≥2 个非重叠位置时，这些区间互相 union。
    //      行级检测（detectWithLineLevel）把同文件内重复计入重复行数，而上面两两匹配只覆盖跨文件，
    //      会导致"文件内自重复"的文件（如大型 JSON 配置）重复率有值却没有 occurrence 明细。
    //      按「对角线 run 扩展」合并长重复（8-36/72-100 不再被切成 10 行小块），并做了两项防爆保护：
    //      a) 不用 Set 标记已处理位置对：V8 的 Set/Map 元素上限为 2^24（nodejs/node#37320），
    //         大型配置文件的高频模板窗口对数可达千万级，Set.add 会抛
    //         RangeError: Value undefined out of range for undefined options property undefined。
    //         改用「对角线连续性剪枝」：若 (i-1, j-1) 处窗口哈希也相等，说明该对已被更早
    //         起点的 run 覆盖，直接跳过——每个 run 只从其最左端点完整扩展一次。
    //      b) 同一 hash 的出现段数超过 MAX_SELF_DUP_SEGS 时退回「所有段 union 成一组」：
    //         超高频模板（同内容出现上百次）两两配对组合爆炸且展示价值低，整组输出即可。
    const MAX_SELF_DUP_SEGS = 64;
    for (const [rep, info] of repInfo) {
      const winHashes = info.winHashes;
      const len = winHashes.length;
      for (const positions of info.hashToPos.values()) {
        if (positions.length < 2) continue;
        // 分段：连续窗口位置合段（段内为周期性重叠窗口，j-i < W 会被跳过，不参与配对）
        const segs: any[] = [];
        let segStart = positions[0];
        for (let p = 1; p <= positions.length; p++) {
          const cur = positions[p];
          if (cur === undefined || cur !== positions[p - 1] + 1) {
            segs.push([segStart, positions[p - 1]]);
            segStart = cur;
          }
        }
        if (segs.length < 2) continue;
        if (segs.length > MAX_SELF_DUP_SEGS) {
          // 超高频模板：所有段整组 union（每段一个节点），避免两两配对组合爆炸
          const segNodes = segs.map(([a, b]: any) => {
            const k = nodeKey(rep, a, b + W - 1);
            if (!parent.has(k)) parent.set(k, k);
            return k;
          });
          for (let i = 1; i < segNodes.length; i++) union(segNodes[0], segNodes[i]);
          continue;
        }
        // 常规场景：跨段位置对做对角线 run 扩展（段数 ≤ MAX_SELF_DUP_SEGS，组合可控）
        for (let si = 0; si < segs.length; si++) {
          for (let sj = si + 1; sj < segs.length; sj++) {
            for (let i = segs[si][0]; i <= segs[si][1]; i++) {
              for (let j = segs[sj][0]; j <= segs[sj][1]; j++) {
                // 只处理非重叠的后向重复位置：j ≥ i+W 保证两段窗口不重叠
                if (j < i + W) continue;
                // 对角线连续性剪枝：(i-1, j-1) 也同哈希 → 该对属于已扩展过的 run，跳过
                if (i > 0 && winHashes[i - 1] === winHashes[j - 1]) continue;
                // 从 (i, j) 沿对角线扩展最大 run：(i+k, j+k) 窗口内容一致即同属一段重复
                let k = 0;
                while (i + k < len && j + k < len
                    && winHashes[i + k] === winHashes[j + k]) {
                  k++;
                }
                // run 覆盖的源代码索引区间（含窗口内所有行）
                const kA = nodeKey(rep, i, i + W - 1 + (k - 1));
                const kB = nodeKey(rep, j, j + W - 1 + (k - 1));
                if (!parent.has(kA)) parent.set(kA, kA);
                if (!parent.has(kB)) parent.set(kB, kB);
                union(kA, kB);
              }
            }
          }
        }
      }
    }

    // 按连通分量分组：每个分量 = 一条独立的重复关系组
    const compNodes = new Map(); // root -> Set<nodeKey>
    for (const k of parent.keys()) {
      const r = find(k);
      if (!compNodes.has(r)) compNodes.set(r, new Set());
      compNodes.get(r).add(k);
    }
    for (const nodes of compNodes.values()) {
      if (nodes.size < 2) continue;
      const fileOccs: any[] = [];
      for (const nk of nodes) {
        const parts = nk.split('\u0001');
        const rep = parts[0];
        const s = Number(parts[1]), e = Number(parts[2]);
        // rep 在 Step 2 已校验必须存在 fileSourceLines 中
        const src = fileSourceLines.get(rep);
        fileOccs.push({
          file: rep,
          startLine: src[s].lineNum,
          endLine: src[e].lineNum
        });
      }
      if (fileOccs.length < 2) continue; // 少于 2 个出现位置不算重复
      this.pushGroup(occurrences, fileOccs, toRel, fileContents);
    }

    // 4) 处理「完全一致文件」组：同一内容哈希的 ≥2 个文件单独成一组，
    //    每个成员各占一条出现记录（整文件为重复块）
    //    只有源代码行数 ≥ minLines(10) 的文件才可能被滑窗检测为重复块，故以此作为阈值
    for (const files of contentHashToFiles.values()) {
      if (files.length < 2) continue;
      const fileOccs: any[] = [];
      for (const f of files) {
        const sourceLines = fileSourceLines.get(f);
        if (!sourceLines) {
          throw new Error(`duplication 缺少文件源代码行（${path.basename(f)}）`);
        }
        if (sourceLines.length < this.minLines) continue;
        fileOccs.push({
          file: f,
          startLine: sourceLines[0].lineNum,
          endLine: sourceLines[sourceLines.length - 1].lineNum
        });
      }
      if (fileOccs.length < 2) continue;
      this.pushGroup(occurrences, fileOccs, toRel, fileContents);
    }

    // 5) 跨组去重保险：同一 (file, startLine, endLine) 若出现在多个组，
    //    只保留行覆盖最大的那个组中的出现位置，从其余组删除。
    //    （理论上精确分桶后不应出现，此处作为防御性兜底，避免任何边界情形造成跨组重复）
    this.dedupOccurrencesAcrossGroups(occurrences);

    return occurrences;
  }

  // 跨组去重：同一 (filePath, startLine, endLine) 出现在多个组时，
  // 只保留组内「所有出现位置行覆盖并集」最大的那个组中的该出现位置，从其它组删除。
  // 删除后若某组不足 2 条出现位置，则整组丢弃。
  // 注意：此处以 occurrence 自身的 groupId 为分组依据，不依赖外部结构。
  dedupOccurrencesAcrossGroups(occurrences: any) {
    if (!occurrences || occurrences.length === 0) return;

    // 统计每个组的行覆盖并集大小，用于决定保留哪个组
    const groupLineSpan = new Map(); // groupId -> Set<lineKey>
    for (const o of occurrences) {
      if (!groupLineSpan.has(o.groupId)) groupLineSpan.set(o.groupId, new Set());
      const span = groupLineSpan.get(o.groupId);
      for (let ln = o.startLine; ln <= o.endLine; ln++) {
        span.add(`${o.filePath}:${ln}`);
      }
    }

    // 对每个 (filePath, startLine, endLine) 找出它所在的所有组，保留 span 最大者
    const blockToGroups = new Map(); // blockKey -> Set<groupId>
    for (const o of occurrences) {
      const k = `${o.filePath}\u0001${o.startLine}\u0001${o.endLine}`;
      if (!blockToGroups.has(k)) blockToGroups.set(k, new Set());
      blockToGroups.get(k).add(o.groupId);
    }
    const dropGroupForBlock = new Map(); // blockKey -> Set<groupId>(要删除的组)
    for (const [k, gids] of blockToGroups) {
      if (gids.size < 2) continue;
      let best = null, bestSize = -1;
      for (const gid of gids) {
        const sz = groupLineSpan.get(gid) ? groupLineSpan.get(gid).size : 0;
        if (sz > bestSize) { bestSize = sz; best = gid; }
      }
      const drop = new Set();
      for (const gid of gids) if (gid !== best) drop.add(gid);
      dropGroupForBlock.set(k, drop);
    }
    if (dropGroupForBlock.size === 0) return;

    // 执行删除：从被标记为删除的 (blockKey, groupId) 对中移除 occurrence
    for (let i = occurrences.length - 1; i >= 0; i--) {
      const o = occurrences[i];
      const k = `${o.filePath}\u0001${o.startLine}\u0001${o.endLine}`;
      const drop = dropGroupForBlock.get(k);
      if (drop && drop.has(o.groupId)) {
        occurrences.splice(i, 1);
      }
    }

    // 删除后若某组不足 2 条，整组丢弃
    const groupCount = new Map();
    for (const o of occurrences) {
      groupCount.set(o.groupId, (groupCount.get(o.groupId) || 0) + 1);
    }
    for (let i = occurrences.length - 1; i >= 0; i--) {
      if (groupCount.get(occurrences[i].groupId) < 2) {
        occurrences.splice(i, 1);
      }
    }
  }

  // 把一组出现位置(重复块)统一排序、生成 groupId 并写入 occurrences
  pushGroup(occurrences: any, fileOccs: any, toRel: any, fileContents: any) {
    // 按 (filePath, startLine) 排序，occurrenceIndex 从 0 递增
    fileOccs.sort((a: any, b: any) => {
      const relA = toRel(a.file);
      const relB = toRel(b.file);
      if (relA !== relB) return relA.localeCompare(relB);
      return a.startLine - b.startLine;
    });

    // groupId 用组内所有出现位置(文件+起止行)的结构化哈希，保证不同重复关系唯一。
    // 同一关系内各 occurrence 的内容可能不同（如共同部分与完全一致块），
    // 因此不能再用「单一内容哈希」作为组 ID，否则不同关系可能因首块内容相同而碰撞。
    const groupId = crypto.createHash('sha256')
      .update(fileOccs
          .map((o: any) => `${toRel(o.file)}:${o.startLine}-${o.endLine}`)
          .sort()
          .join('\u0001'))
      .digest('hex');

    fileOccs.forEach((occ: any, i: any) => {
      const content = this.extractBlockContent(occ.file, occ.startLine, occ.endLine, fileContents);
      occurrences.push({
        groupId: groupId,
        contentHash: groupId,
        occurrenceIndex: i,
        filePath: toRel(occ.file),
        startLine: occ.startLine,
        endLine: occ.endLine,
        content: content
      });
    });
  }

  /**
   * 提取文件中指定行号区间的代码内容
   *
   * @param {string} file 文件路径（可能是正斜杠或反斜杠格式）
   * @param {number} startLine 起始行（1-based）
   * @param {number} endLine 结束行（1-based）
   * @param {Map} fileContents file(原始路径) → 内容
   * @returns {string} 代码内容，找不到文件时返回空字符串
   */
  extractBlockContent(file: any, startLine: any, endLine: any, fileContents: any) {
    // 兼容路径分隔符：fileContents 的 key 是原始路径（Windows 下含反斜杠）
    const content = fileContents.get(file)
        || fileContents.get(file.replace(/\//g, '\\'));
    if (!content) {
      throw new Error(`duplication 缺少重复块原文内容（${path.basename(file)}）`);
    }
    const lines = content.split('\n');
    const start = Math.max(0, startLine - 1);
    const end = Math.min(lines.length, endLine);
    return lines.slice(start, end).join('\n');
  }

  /**
   * 合并重叠/相邻的行号区间
   *
   * @param {Array} intervals [{startLine, endLine}]
   * @param {boolean} mergeAdjacent 是否合并相邻区间（间隔 ≤1 行），默认 true。
   *   重复块本身合并传 true（相邻重复块视为一个连续重复区域）；
   *   扩展 ±contextLines 后的区间合并传 false（只有真正重叠才合并，避免上下文过长）。
   * @returns {Array} 合并后的区间列表（按 startLine 排序）
   */
  mergeIntervals(intervals: any, mergeAdjacent: any = true) {
    if (intervals.length === 0) return [];
    const sorted = intervals.slice().sort((a: any, b: any) => a.startLine - b.startLine);
    const merged = [Object.assign({}, sorted[0])];
    // mergeAdjacent=true: 间隔 ≤1 行也合并；false: 只有真正重叠（startLine ≤ last.endLine）才合并
    const overlapThreshold = mergeAdjacent ? 1 : 0;
    for (let i = 1; i < sorted.length; i++) {
      const last = merged[merged.length - 1];
      if (sorted[i].startLine <= last.endLine + overlapThreshold) {
        last.endLine = Math.max(last.endLine, sorted[i].endLine);
        // 合并时透传附加属性（如 oversized）：任一子区间为真则合并区间视为真
        if (sorted[i].oversized) last.oversized = true;
      } else {
        merged.push(Object.assign({}, sorted[i]));
      }
    }
    return merged;
  }

  /**
   * 为有重复的文件构建上下文片段快照（重复块±5行），挂到 fileDetail.snapshotData。
   *
   * segments 生成策略（完整输出，不截断）：
   * - 所有重复块（含超大块）均完整保留其代码内容（含 ±contextLines 上下文），
   *   保证前端能展示/高亮全部重复代码；相邻块的上下文重叠时会合并成一个连续区间。
   * - 超长内容仅按 MAX_SEGMENT_CHARS 字符预算拆分为多个 segment（分段不丢内容），
   *   不再对超大块做「头+省略+尾」截断；快照整体随全量上报文件上传 OBS。
   * - 未覆盖的行段由前端根据相邻片段的行号差用 "... N lines omitted ..." 占位。
   *
   * snapshotData 结构（整体 Base64 编码）：
   * {
   *   totalLines: 原始文件总行数,
   *   contextLines: 上下文行数(5),
   *   truncated: 固定 false（保留字段做结构兼容，现已完整输出不再截断）,
   *   segments: [{originalStartLine, originalEndLine, contentB64}]
   *   // 每个 segment 的 contentB64 为该片段代码内容再次 Base64 编码
   * }
   *
   * @param {Array} fileDetails 文件明细列表
   * @param {Array} duplicationOccurrences 重复块出现位置列表
   * @param {Map} fileContents file(原始路径) → 内容
   * @param {Function} toRel 绝对路径 → 上报相对路径（scc 文件集 S 的映射）
   * @param {number} contextLines 上下文行数，默认 5
   * @returns {Array} 更新后的 fileDetails（每个有重复的 fileDetail 增加 snapshotData 字段）
   */
  buildContextSegments(fileDetails: any, duplicationOccurrences: any, fileContents: any, toRel: any, contextLines: any = 5) {
    if (!duplicationOccurrences || duplicationOccurrences.length === 0) {
      return fileDetails;
    }

    // 按 filePath 分组出现位置，得到每个文件的重复块区间
    const blocksByFile = new Map(); // relativePath → [{startLine, endLine}]
    for (const occ of duplicationOccurrences) {
      if (!blocksByFile.has(occ.filePath)) blocksByFile.set(occ.filePath, []);
      blocksByFile.get(occ.filePath).push({ startLine: occ.startLine, endLine: occ.endLine });
    }

    // 构建 relativePath → content 的映射，便于按 fileDetail.filePath 查找
    const relativeToContent = new Map();
    for (const [absPath, content] of fileContents) {
      relativeToContent.set(toRel(absPath), content);
    }

    for (const fileDetail of fileDetails) {
      // 只有有重复的文件才生成快照
      if (!fileDetail.duplicationLineCount || fileDetail.duplicationLineCount === 0) continue;

      const blocks = blocksByFile.get(fileDetail.filePath);
      if (!blocks || blocks.length === 0) continue;

      // 1. 合并重叠的重复块区间
      const mergedBlocks = this.mergeIntervals(blocks);

      // 2. 获取文件内容和总行数
      const content = relativeToContent.get(fileDetail.filePath);
      if (!content) continue;
      const lines = content.split('\n');
      const totalLines = lines.length;

      // 3. 每个块扩展 ±contextLines，再次合并重叠的扩展区间
      //    传 mergeAdjacent=false：只有真正重叠才合并，避免相邻重复块的上下文被合并成大区间。
      const extended = mergedBlocks.map((b: any) => ({
        startLine: Math.max(1, b.startLine - contextLines),
        endLine: b.endLine + contextLines
      }));
      const mergedExtended = this.mergeIntervals(extended, false);

      // 4. 构建 segments：所有区间（含超大块）完整保留代码内容，不做任何省略。
      //    超长内容仅按 MAX_SEGMENT_CHARS 字符预算拆分为多段（分段不丢内容），
      //    避免 Base64/JSON 单字符串过大影响传输与解析。
      const MAX_SEGMENT_CHARS = 24 * 1024; // 单段原始内容字符数上限（仅分段用，不截断内容）
      const segments: any[] = [];
      // 闭合一段：把 [segStart, segEnd] 行内容写入 segments
      const pushSegment = (segStart: any, segEnd: any, contentText: any) => {
        segments.push({
          originalStartLine: segStart,
          originalEndLine: segEnd,
          contentB64: Buffer.from(contentText, 'utf8').toString('base64')
        });
      };
      for (const interval of mergedExtended) {
        const start = Math.max(1, interval.startLine);
        const end = Math.min(totalLines, interval.endLine);
        // 完整保留路径：按字符预算切段（分段间行号连续，内容无丢失）
        let segStart = start;
        let segChars = 0;
        for (let ln = start; ln <= end; ln++) {
          const lineText = lines[ln - 1] == null ? '' : lines[ln - 1];
          const lineLen = lineText.length + 1; // 行内容 + 换行符
          if (segChars > 0 && segChars + lineLen > MAX_SEGMENT_CHARS) {
            pushSegment(segStart, ln - 1, lines.slice(segStart - 1, ln - 1).join('\n'));
            segStart = ln;
            segChars = 0;
          }
          segChars += lineLen;
        }
        if (segChars > 0) {
          pushSegment(segStart, end, lines.slice(segStart - 1, end).join('\n'));
        }
      }

      // 5. 构建 snapshotData JSON 并整体 Base64 编码（完整内容随全量上报文件上传 OBS，
      //    DB snapshot_data 为 LONGTEXT 可承载 MB 级快照，不再做 512KB 截断兜底）
      const snapshotDataObj = {
        totalLines: totalLines,
        contextLines: contextLines,
        segments: segments,
        truncated: false // 结构兼容字段：现已完整输出，恒为 false
      };
      const snapshotJson = JSON.stringify(snapshotDataObj);
      fileDetail.snapshotData = Buffer.from(snapshotJson, 'utf8').toString('base64');
    }

    return fileDetails;
  }

  getEmptyResult() {
    return {
      totalCodeDuplicationRate: 0,
      totalFileDuplicationRate: 0,
      duplicatedBlocks: 0,
      duplicatedLines: 0,
      totalLines: 0,
      duplicatedFiles: 0,
      totalFiles: 0,
      fileDetails: [],
      identicalFileDetails: [],
      duplicationOccurrences: []
    };
  }

  getName() {
    return 'duplication';
  }
}

module.exports = DuplicationDetector;

export {};
