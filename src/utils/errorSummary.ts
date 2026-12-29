/**
 * 错误摘要：从子进程输出 / 异常对象中提取单行、限长的关键原因，
 * 用于上报的 errorMessage、探测器注解与本地 metrics.json，避免整段 stderr 灌入上报数据。
 */
const { sanitize } = require('./sanitize');

/** 日志噪音行：命令回显（含完整参数）、pip 重试告警、Python traceback 栈帧、依赖已满足提示等 */
const NOISE_LINE_RE = /^(\d+\s+)?Command failed:|^(WARNING: Retrying|Traceback \(most recent call last\):|\s*File "|Requirement already satisfied)/;

/** 关键行：错误、异常、模块缺失、超时、退出码/信号类错误、权限与 PEP 668 受管环境等 */
const KEY_LINE_RE = /(\bERROR\b|\w*Error\b|\w*Exception\b|No module named|timed out|timeout|ETIMEDOUT|ENOENT|EACCES|EPERM|ENOTFOUND|ECONN[A-Z]+|EAI_AGAIN|\bdenied\b|externally-managed|No matching distribution|Could not find a version|spawnSync|\bspawn\b)/i;

/** 上报 errorMessage 与探测器失败原因的最大长度（契约：截断到 500 字符以内） */
export const ERROR_MESSAGE_MAX_LENGTH = 500;

/** 按长度截断文本（超长时以 ... 结尾，总长不超过 maxLength） */
export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  if (maxLength <= 3) {
    return text.slice(0, maxLength);
  }
  return `${text.slice(0, maxLength - 3)}...`;
}

/** 把任意异常对象转成可读文本：退出码 / 错误码 + message（execSync 的 message 已含 stderr） */
export function errorText(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }
  if (error instanceof Error) {
    // Node 子进程错误对象带 code（退出码或 ENOENT / ETIMEDOUT 等错误码），标准 Error 类型上没有该字段
    return [String((error as { code?: unknown }).code ?? ''), error.message].filter(Boolean).join(' ');
  }
  if (error && typeof error === 'object') {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return [code, message].filter((part) => part !== undefined && part !== null && part !== '').join(' ');
  }
  return error === undefined || error === null ? '' : String(error);
}

/** 异常文本去掉噪音行后的非空行（保留原始顺序），供失败分类与摘要共用 */
export function meaningfulErrorLines(error: unknown): string[] {
  return errorText(error)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !NOISE_LINE_RE.test(line));
}

/**
 * 提取关键摘要：丢弃噪音行 → 优先保留关键行（去重）→ 没有关键行时保留全部非空行 → 以 " | " 连接。
 * 输出经 sanitize 处理为单行，并截断到 maxLength 以内。
 */
export function summarizeError(raw: unknown, maxLength = ERROR_MESSAGE_MAX_LENGTH): string {
  const lines = meaningfulErrorLines(raw);
  const keyLines = lines.filter((line) => KEY_LINE_RE.test(line));
  const picked: string[] = [];
  for (const line of keyLines.length > 0 ? keyLines : lines) {
    if (!picked.includes(line)) {
      picked.push(line);
    }
  }
  return truncateText(sanitize(picked.join(' | ')).trim(), maxLength);
}
