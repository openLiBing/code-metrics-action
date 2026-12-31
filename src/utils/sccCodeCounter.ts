const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// 纯逻辑层模块以 ES import 引入，获得跨模块类型契约（strict 下不再退化为 any）
import { summarizeError } from './errorSummary';
import { SCC_COMMON_ARGS } from './sccArgs';
import { SCC_LANGUAGE_RULES, SCC_SHEBANG_LANGUAGES } from './sccLanguageRules';

/**
 * 合成 shebang 会被 scc 计为 Code 的语言集合：
 * 由 scc v4.1.0 语言表推导（支持 shebang 识别且 `#` 不是其行注释前缀），
 * 不再硬编码语言名列表，随语言表更新自动同步。
 */
function getShebangAsCodeLanguages(): Set<string> {
  const result = new Set<string>();
  for (const name of new Set<string>(Object.values(SCC_SHEBANG_LANGUAGES))) {
    const rule = SCC_LANGUAGE_RULES[name];
    if (!rule) continue;
    if (rule.lineComments.some((c: string) => c.startsWith('#'))) continue;
    result.add(name);
  }
  return result;
}

/** 待计数的行片段：path 为镜像目录内的相对路径（各段由调用方生成，不含 ..），lines 为物理行内容 */
interface LineSegmentEntry {
  path: string;
  lines: string[];
  /** 原文件首行 shebang；无扩展名脚本的切片需保留，否则 scc 无法按语言识别 */
  shebang?: string;
}

/**
 * 用 scc 对「抽取出的物理行片段」按文件重新计数有效代码行（分子分母同工具同口径）。
 *
 * <p>实现方式：把每个条目的行片段写入临时镜像目录（保持调用方给定的相对路径与扩展名，
 * 让 scc 用与全量扫描完全相同的语言规则解析），单次 scc 扫描取每文件 Code 即为该片段的有效行数。
 * 任何异常直接抛出（由调用方按扫描失败处理，不回退本地口径）。
 *
 * @param {string|null} sccPath scc 可执行路径（null 表示无可用 scc，直接抛错）
 * @param {LineSegmentEntry[]} entries 待计数片段列表（为空时返回空 Map，不执行 scc）
 * @param {string} errorPrefix 抛错消息前缀（区分调用环节，如 lizard 函数代码行统计失败）
 * @returns {Map<string, number>} entry.path → 有效代码行数（scc 口径）
 */
function countCodeLinesByFile(
  sccPath: string | null,
  entries: LineSegmentEntry[],
  errorPrefix: string
): Map<string, number> {
  if (!entries || entries.length === 0) {
    return new Map();
  }
  // 未找到可用 scc：片段统计失败，直接抛出
  if (!sccPath) {
    throw new Error(`${errorPrefix}: 未找到可用的 scc 可执行文件`);
  }
  // 临时镜像目录：mkdtemp 防并发冲突，finally 统一清理
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-segments-'));
  console.log(`[scc] 片段计数开始：${entries.length} 个条目`);
  // 合成 shebang 仅用于让 scc 识别无扩展名脚本；对 JavaScript 等 #! 不是注释的语言，
  // scc 会把合成行计入 Code，需要在结果中扣掉这一行（真实切片首行自带的 shebang 不扣）。
  const syntheticShebangPaths = new Set<string>();
  const shebangAsCodeLanguages = getShebangAsCodeLanguages();
  try {
    for (const entry of entries) {
      if (entry.lines.length === 0) continue;
      const relPath = entry.path.replace(/\\/g, '/');
      const dest = path.resolve(tmpRoot, ...entry.path.split('/'));
      // 防御条目路径越出临时镜像目录（正常调用方不会构造 .. 路径）
      if (dest !== path.resolve(tmpRoot) && !dest.startsWith(path.resolve(tmpRoot) + path.sep)) {
        throw new Error(`${errorPrefix}: 非法的切片路径（${entry.path}）`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      // 仅无扩展名文件需要 shebang 识别语言；有扩展名的文件按扩展名识别，补 shebang 会被
      // JavaScript 等语言当成代码行，导致每个切片多计 1 行。
      const firstLine = entry.lines[0] || '';
      const shouldPrefix = entry.shebang && !firstLine.startsWith('#!') && path.extname(relPath) === '';
      if (shouldPrefix) syntheticShebangPaths.add(relPath);
      const prefix = shouldPrefix ? [entry.shebang] : [];
      fs.writeFileSync(dest, [...prefix, ...entry.lines].join('\n') + '\n', 'utf8');
    }
    // 隔离仓库可控配置：不读 .sccconfig / .ignore / .sccignore / .gitignore，
    // 与全量扫描口径一致（避免仓库内 scc 配置改变片段计数结果）
    const output = execFileSync(
      sccPath,
      [...SCC_COMMON_ARGS, tmpRoot],
      {
        encoding: 'utf8',
        maxBuffer: 100 * 1024 * 1024,
        timeout: 300000,
        stdio: ['pipe', 'pipe', 'pipe']
      }
    );
    const sccResult = JSON.parse(output.trim());
    const codeByPath = new Map<string, number>();
    for (const lang of sccResult) {
      for (const file of (lang.Files || [])) {
        const name = String(file.Location || file.Name || '');
        if (!name) continue;
        // Location 为绝对路径（相对镜像根还原）；旧版 scc 仅给相对 Name 时直接使用
        const rel = (path.isAbsolute(name) ? path.relative(tmpRoot, name) : name).replace(/\\/g, '/');
        let code = file.Code || 0;
        if (syntheticShebangPaths.has(rel) && shebangAsCodeLanguages.has(String(lang.Name || ''))) {
          code = Math.max(0, code - 1);
        }
        codeByPath.set(rel, code);
      }
    }
    console.log(`[scc] 片段计数完成：${entries.length} 个条目`);
    return codeByPath;
  } catch (error: any) {
    if (error && String(error.message || '').startsWith(errorPrefix)) {
      throw error;
    }
    throw new Error(`${errorPrefix}: ${summarizeError(error)}`);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 忽略清理异常 */ }
  }
}

export { countCodeLinesByFile };
export type { LineSegmentEntry };
