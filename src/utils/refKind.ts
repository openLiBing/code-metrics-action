/**
 * ref 形态判定（v1.0.7 修正：只支持分支名）。
 *
 * 背景：openLiBing 服务端按分支登记扫描记录，上报 tag / commitId 会命中「分支未录入」。
 * 本次修正按用户要求收敛口径：ref 只接受分支名；tag / commitId 仍可检出并完成扫描，
 * 但跳过上报（warning 提示），用户在流水线输出与步骤摘要中仍能看到扫描结果。
 *
 * 本模块只放纯函数（不执行 git），git 探测留在入口（src/main.ts），便于单测覆盖判定逻辑。
 */

const { sanitize } = require('./sanitize');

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

/** 符号引用（HEAD）或其远程形态（refs/remotes/<remote>/HEAD）不是可上报的分支名。 */
function isHeadRefName(ref: string): boolean {
  return ref === 'HEAD' || /^refs\/remotes\/[^/]+\/HEAD$/.test(ref);
}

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
  if (value.endsWith('.')) {
    return false;
  }
  return value.split('/').every((part) => Boolean(part) && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** 是否形如完整 commitId（40 位十六进制）。 */
function isCommitSha(ref: string): boolean {
  return FULL_COMMIT_SHA_RE.test(String(ref || '').trim());
}

/** 本地 ref 清单（入口一次性用 for-each-ref 读出，零网络）。 */
export interface RefInventory {
  /** 本地分支与远程跟踪分支短名（已剥 `refs/heads/`、`refs/remotes/<remote>/`） */
  branches: string[];
  /** tag 短名（已剥 `refs/tags/`） */
  tags: string[];
  /** 清单中出现过的 remote 名（来自 `refs/remotes/<remote>/...`），用于 `fork/x` 这类短写的精确归一 */
  remotes: string[];
}

export type RefKind = 'branch' | 'tag' | 'commit' | 'unknown' | 'illegal';

/**
 * 把 ref 归一到短名：`refs/heads/x`、`refs/remotes/<remote>/x`、`origin/x`、`upstream/x` 都归一为 `x`。
 * 只剥一层远程名（`refs/remotes/origin/feature/a` → `feature/a`），避免误伤含 `/` 的分支名。
 * 注意：`origin/x` 也可能是合法分支名本身，是否剥前缀由调用方按清单是否存在决定。
 */
function stripRemotePrefix(ref: string): string {
  const value = String(ref || '').trim();
  if (value.startsWith('refs/heads/')) {
    return value.slice('refs/heads/'.length);
  }
  if (value.startsWith('refs/remotes/')) {
    const rest = value.slice('refs/remotes/'.length);
    const slash = rest.indexOf('/');
    return slash >= 0 ? rest.slice(slash + 1) : rest;
  }
  const remoteMatch = /^(?:origin|upstream)\/(.+)$/.exec(value);
  return remoteMatch ? remoteMatch[1] : value;
}

/** 解析 for-each-ref 输出行，得到分支/tag 短名与 remote 名清单（过滤 HEAD 符号引用与重复项）。 */
function parseRefInventory(refnames: string[]): RefInventory {
  const branches: string[] = [];
  const tags: string[] = [];
  const remotes: string[] = [];
  for (const raw of refnames) {
    const name = String(raw || '').trim();
    if (!name || isHeadRefName(name)) {
      continue;
    }
    if (name.startsWith('refs/tags/')) {
      tags.push(name.slice('refs/tags/'.length));
    } else if (name.startsWith('refs/remotes/')) {
      const rest = name.slice('refs/remotes/'.length);
      const slash = rest.indexOf('/');
      if (slash > 0) {
        remotes.push(rest.slice(0, slash));
      }
      branches.push(stripRemotePrefix(name));
    } else if (name.startsWith('refs/')) {
      branches.push(stripRemotePrefix(name));
    }
  }
  const unique = (items: string[]) => items.filter((item, index) => Boolean(item) && items.indexOf(item) === index);
  return { branches: unique(branches), tags: unique(tags), remotes: unique(remotes) };
}

/** 把 ref 解析成上报用的分支短名：清单命中才归一，避免把 `origin/x` 静默上报成不存在的 `x`。 */
function resolveBranchName(ref: string, inventory: RefInventory | null): string {
  const value = String(ref || '').trim();
  if (!inventory) {
    return value;
  }
  if (inventory.branches.indexOf(value) >= 0) {
    return value;
  }
  const remote = inventory.remotes.find((name) => value.startsWith(`${name}/`));
  if (remote) {
    const short = value.slice(remote.length + 1);
    if (inventory.branches.indexOf(short) >= 0) {
      return short;
    }
  }
  const stripped = stripRemotePrefix(value);
  return stripped !== value && inventory.branches.indexOf(stripped) >= 0 ? stripped : value;
}

/**
 * 判定 ref 形态：commit > 分支 > tag > 未知。
 * - 完整 40 位 sha 直接判定，不依赖本地清单；
 * - 分支优先于同名 tag：本版只支持分支名，同名时按分支处理才符合用户意图；
 * - 清单为 null（无 .git、探测失败）时按分支 best effort，交由后续扫描与 HEAD 校验兜底；
 * - 本地查不到的一律 unknown（拼错的 ref 不能当合法分支上报）。
 */
function classifyRef(ref: string, inventory: RefInventory | null): RefKind {
  const value = String(ref || '').trim();
  if (!isSafeRef(value)) return 'illegal';
  if (isCommitSha(value)) return 'commit';
  if (isHeadRefName(value)) return 'unknown';
  // 显式 refs/tags/<name> 本身就是 tag 形态，不必依赖清单（清单只用于区分同名分支/未知拼写）
  if (value.startsWith('refs/tags/')) return 'tag';
  if (!inventory) return 'branch';
  if (inventory.branches.indexOf(value) >= 0) return 'branch';
  const remote = inventory.remotes.find((name) => value.startsWith(`${name}/`));
  if (remote) {
    const short = value.slice(remote.length + 1);
    if (inventory.branches.indexOf(short) >= 0) return 'branch';
    if (inventory.tags.indexOf(short) >= 0) return 'tag';
  }
  const name = stripRemotePrefix(value);
  if (name !== value) {
    if (inventory.branches.indexOf(name) >= 0) return 'branch';
    if (inventory.tags.indexOf(name) >= 0) return 'tag';
  }
  if (inventory.tags.indexOf(value) >= 0) return 'tag';
  return 'unknown';
}

/**
 * 是否需要读取本地 ref 清单：完整 sha / 非法 ref / tag 显式写法 / HEAD 符号引用
 * 在 classifyRef 里都会先行判定，不必白跑一次 `git for-each-ref`。
 */
function needsInventory(ref: string): boolean {
  const value = String(ref || '').trim();
  return (
    isSafeRef(value) &&
    !isCommitSha(value) &&
    !isHeadRefName(value) &&
    !value.startsWith('refs/tags/')
  );
}

/** 上报前给用户的统一提示（tag / commitId / 未知 ref 不支持上报，仅扫描）。 */
function buildUnsupportedRefMessage(kind: RefKind): string {
  if (kind === 'tag') {
    return (
      '指向 tag。tag 无法上传到 openLiBing 平台（服务端按分支登记扫描记录），' +
      '本次仅执行扫描并输出结果，跳过上报；如需上报请改用分支名'
    );
  }
  if (kind === 'commit') {
    return (
      '为 commitId。commitId 无法上传到 openLiBing 平台（服务端按分支登记扫描记录），' +
      '本次仅执行扫描并输出结果，跳过上报；如需上报请改用分支名'
    );
  }
  if (kind === 'illegal') {
    return '不是合法的 git 分支名（含非法字符），本次仅执行扫描并输出结果，跳过上报';
  }
  return (
    '在本地未找到对应分支（也不是 tag/commitId）。' +
    '为避免把数据挂到错误分支，本次仅执行扫描并输出结果，跳过上报；请确认 ref 为分支名'
  );
}

/** ref 归因计划：上报用的分支名 + 跳过上报的原因（空串表示正常上报）。 */
export interface RefPlan {
  branchName: string;
  skipUploadReason: string;
}

/**
 * 依据显式 ref 生成归因计划。
 * 分支：上报剥远程前缀后的短名；tag/commit/未知/非法：保留用户原值展示，并给出跳过上报原因。
 */
function planRefAttribution(refInput: string, inventory: RefInventory | null, ciBranch: string): RefPlan {
  const value = String(refInput || '').trim();
  if (!value) {
    return { branchName: ciBranch || '', skipUploadReason: '' };
  }
  const kind = classifyRef(value, inventory);
  if (kind === 'branch') {
    return { branchName: resolveBranchName(value, inventory), skipUploadReason: '' };
  }
  // 跳过原因自带归因主体（ref=<value>）：warning / 结果面板 / 步骤摘要三处复用同一文案，
  // 用户在任何一处都能看到是哪个 ref 被跳过。value 先 sanitize，避免控制字符伪造日志行。
  return {
    branchName: sanitize(value),
    skipUploadReason: `ref=${sanitize(value)} ${buildUnsupportedRefMessage(kind)}`
  };
}

/**
 * 归因自检要解析的引用候选。
 *
 * 必须用全限定引用：`git rev-parse <name>` 按 gitrevisions(7) 先命中 refs/tags/<name>，
 * 同名分支 + tag 并存时会拿 tag 的提交去比 HEAD，产出假告警（与 classifyRef「分支优先」相反）。
 * 远端跟踪分支无法枚举 remote 名，用 for-each-ref 的 `refs/remotes/<any-remote>/<branch>` 通配。
 */
function selfCheckCandidates(
  kind: RefKind,
  refValue: string,
  branchName: string
): { revParse: string[]; forEachRef?: string } {
  if (kind === 'branch') {
    return {
      revParse: branchName ? [`refs/heads/${branchName}^{commit}`] : [],
      forEachRef: branchName ? `refs/remotes/*/${branchName}` : undefined
    };
  }
  if (kind === 'tag') {
    return { revParse: [`refs/tags/${refValue}^{commit}`] };
  }
  if (kind === 'commit') {
    return { revParse: [`${refValue}^{commit}`] };
  }
  return { revParse: [] };
}

export {
  isSafeRef,
  isCommitSha,
  stripRemotePrefix,
  parseRefInventory,
  needsInventory,
  classifyRef,
  buildUnsupportedRefMessage,
  planRefAttribution,
  selfCheckCandidates
};
export {};
