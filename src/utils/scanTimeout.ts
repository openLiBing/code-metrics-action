/**
 * lizard 扫描超时计算工具。
 *
 * 固定 300 秒超时会让大仓库扫描在未完成时被强制中止，因此按仓库规模
 * （由调用方传入的文件数与代码行数，字段缺失或非法时按 0 处理）估算 lizard 的合理超时时间：
 * - 以保守吞吐预算（2 万代码行/秒、100 文件/秒）估算基础耗时，再乘 1.5 倍安全系数；
 * - 保留原固定 300 秒作为下限，小仓库行为不变；
 * - 设置 2 小时上限，避免异常规模把超时推到失控值。
 * 规模数据缺失或非法时按 0 处理，结果落在下限上。
 */

/** lizard 超时下限（毫秒），与原固定超时一致 */
export const MIN_LIZARD_TIMEOUT_MS = 300000;
/** lizard 超时上限（毫秒），避免异常规模下超时失控 */
export const MAX_LIZARD_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** 吞吐预算：每秒可解析的代码行数（保守估计，真实环境通常更快） */
const LINES_PER_SECOND_BUDGET = 20000;
/** 吞吐预算：每秒可处理的文件数（保守估计，真实环境通常更快） */
const FILES_PER_SECOND_BUDGET = 100;
/** 估算耗时安全系数 */
const SAFETY_FACTOR = 1.5;

/** 仓库规模：由 scc 统计的规模信息（各字段允许缺省或非法） */
export interface RepoScale {
  fileCount?: number;
  codeLines?: number;
}

/** 仅接受有限正数，其余（undefined/NaN/Infinity/<=0）按 0 处理 */
export function toPositiveNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 按仓库规模计算 lizard 扫描超时（毫秒）。
 * 结果被限制在 [MIN_LIZARD_TIMEOUT_MS, MAX_LIZARD_TIMEOUT_MS] 之间。
 */
export function computeLizardTimeoutMs(scale: RepoScale = {}): number {
  const fileCount = toPositiveNumber(scale.fileCount);
  const codeLines = toPositiveNumber(scale.codeLines);
  const estimatedMs = Math.ceil(
    (codeLines / LINES_PER_SECOND_BUDGET + fileCount / FILES_PER_SECOND_BUDGET) *
      1000 *
      SAFETY_FACTOR
  );
  return Math.min(MAX_LIZARD_TIMEOUT_MS, Math.max(MIN_LIZARD_TIMEOUT_MS, estimatedMs));
}
