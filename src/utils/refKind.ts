/**
 * ref 形态判定（v1.0.7 修正：只支持分支名）。
 *
 * 背景：openLiBing 服务端按分支登记扫描记录，上报 tag / commitId 会命中「分支未录入」。
 * v1.0.7 初版在本地把 tag / commitId 解析到「包含该提交的分支」再上报，但同一提交常同时
 * 位于多个分支（master / release_* / 特性分支），解析结果可能把数据挂到错误分支——归因不可靠。
 * 本次修正按用户要求收敛口径：ref 只接受分支名；tag / commitId 仍可检出并完成扫描，
 * 但跳过上报（warning 提示），用户在流水线输出与步骤摘要中仍能看到扫描结果。
 *
 * 本模块只放纯函数（不执行 git），git 探测留在入口（src/main.ts），便于单测覆盖判定逻辑。
 */

/** 单段 refname 长度上限（文件系统 NAME_MAX；git 本身不限制 refname 总长）。 */
const MAX_REF_SEGMENT_LEN = 255;

/**
 * 会被日志/上报值搞乱的字符类：
 * - `\p{Cc}` 控制字符（含 C0、C1 的 NEL / 8-bit CSI）
 * - `\p{Z}` 各种 Unicode 空白分隔符（NBSP、EM SPACE、IDEOGRAPHIC SPACE 等）
 * - `\p{Cf}` 全部格式字符（零宽、双向覆写、ALM、Hangul Filler、标签字符、prepend 等）
 */
const UNSAFE_REF_CHARS_RE = /[\p{Cc}\p{Z}\p{Cf}]/u;

/** 变体选择符（BMP U+FE00–FE0F + 补充平面 U+E0100–E01EF）：会与前一字符组合。 */
const VARIATION_SELECTOR_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;

/** Hangul 填充字符（U+115F/1160/3164/FFA0）：属字母类（Lo）但视觉为空，可做分支名伪装。 */
const FILLER_CHARS_RE = /[\u115f\u1160\u3164\uffa0]/u;

/** 完整 commitId（40 位十六进制）。短 sha 与分支名有歧义（如分支叫 deadbeef），只按完整 sha 判定。 */
const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * ref 是否可安全用于 git 参数：按 `git check-ref-format` 口径校验。
 * 拒绝控制字符/空白、不可见与双向覆写字符、`~ ^ : ? * [ \`、`..`、`@{`、单 `@`、
 * 首尾 `/`、`//`、以 `.` 开头或结尾的路径段、`.lock` 结尾、前导 `-`、超长（>255）。
 * 允许 git 合法的特殊字符（`+ = ! # $ % & ' ( ) , ; < > | " { }` 等）——
 * 调用走 argv 数组不经 shell，这些字符无命令注入语义；非 ASCII 的 CJK 等可见字符
 * 是 git 合法 ref，必须放行，只拒绝会把日志/上报值搞乱的不可见字符。
 */
function isSafeRef(ref: string): boolean {
  const value = String(ref || '').trim();
  if (
    !value ||
    value.startsWith('-') ||
    value.split('/').some((seg) => Buffer.byteLength(seg, 'utf8') > MAX_REF_SEGMENT_LEN)
  ) {
    return false;
  }
  if (UNSAFE_REF_CHARS_RE.test(value) || VARIATION_SELECTOR_RE.test(value) || FILLER_CHARS_RE.test(value)) {
    return false;
  }
  if (/[~^:?*[\\]/.test(value)) {
    return false;
  }
  if (value === '@' || value.indexOf('..') >= 0 || value.indexOf('@{') >= 0) {
    return false;
  }
  if (value.startsWith('/') || value.endsWith('/') || value.indexOf('//') >= 0) {
    return false;
  }
  if (value.endsWith('.') || value.endsWith('.lock')) {
    return false;
  }
  return value.split('/').every((part) => Boolean(part) && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** 是否形如完整 commitId（40 位十六进制）。 */
function isCommitSha(ref: string): boolean {
  return FULL_COMMIT_SHA_RE.test(String(ref || '').trim());
}

export type RefKind = 'branch' | 'tag' | 'commit' | 'unknown';

export interface RefProbe {
  /** `refs/tags/<ref>` 是否存在 */
  tagExists: boolean;
  /** 本地分支或远程跟踪分支是否存在（refs/heads/<ref> 或 refs/remotes/<remote>/<ref>） */
  branchExists: boolean;
}

/**
 * 判定 ref 形态：tag > commit > 分支 > 未知。
 * tag 优先：同名 tag/分支时 git 检出本身也有歧义（需 refs/ 全名消歧），按 tag 处理即跳过上报，宁可不报也不错挂分支。
 * 未知（本地查不到分支/标签）按不支持处理，避免把拼错的 ref 当成合法分支上报。
 */
function classifyRef(ref: string, probe: RefProbe): RefKind {
  if (!isSafeRef(ref)) return 'unknown';
  if (probe.tagExists) return 'tag';
  if (isCommitSha(ref)) return 'commit';
  if (probe.branchExists) return 'branch';
  return 'unknown';
}

/** 上报前给用户的统一提示（tag / commitId 不支持上报，仅扫描）。 */
function buildUnsupportedRefMessage(ref: string, kind: RefKind): string {
  const safeRef = String(ref || '').replace(/[\r\n\t]/g, ' ');
  if (kind === 'tag') {
    return (
      `ref=${safeRef} 指向 tag。tag 无法上传到 openLiBing 平台（服务端按分支登记扫描记录），` +
      '本次仅执行扫描并输出结果，跳过上报；如需上报请改用分支名'
    );
  }
  if (kind === 'commit') {
    return (
      `ref=${safeRef} 是 commitId。commitId 无法上传到 openLiBing 平台（服务端按分支登记扫描记录），` +
      '本次仅执行扫描并输出结果，跳过上报；如需上报请改用分支名'
    );
  }
  return (
    `ref=${safeRef} 既不是本地可识别的分支，也不是 tag/commitId。` +
    '为避免把数据挂到错误分支，本次仅执行扫描并输出结果，跳过上报；请确认 ref 为分支名'
  );
}

export { isSafeRef, isCommitSha, classifyRef, buildUnsupportedRefMessage };
export {};
