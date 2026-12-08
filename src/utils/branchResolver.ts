const core = require('@actions/core');
const { execFileSync } = require('child_process');
const { sanitize } = require('./sanitize');

/**
 * ref → 所属分支解析（服务端按「分支」注册扫描记录）。
 *
 * 背景（v1.0.7 / PR #61）：`ref` 为 tag 或 commitId 时，插件原先把该值直接写入上报
 * `branchName`，服务端提示「当前分支未录入平台」且不建记录。本模块把该提交解析回它
 * 所属的分支再上报，避免要求用户为每个 tag 手工建立分支视图。
 *
 * 设计（design.md §2）：
 * 1. ref 本身就是分支 / 远程跟踪分支（`origin/x` 归一为 `x`）→ 直接沿用，零图遍历；
 * 2. 否则 rev-parse 出提交 → for-each-ref --contains 取包含该提交的远程分支集
 *    （该仓无远程跟踪引用时退化为本地分支 refs/heads/）；
 * 3. 选取规则：分支顶端命中 → 默认分支 → 字典序首个；候选分支写日志供复核；
 * 4. 候选为空且为浅克隆 → `fetch --unshallow` 补全历史（显式 refspec 覆盖 heads）后重试；
 * 5. 解析不到 → 回落默认分支（origin/HEAD → ls-remote --symref → master/main 探测）并告警；
 *    仍取不到 → 保留原值并告警（不中断扫描，fail-open）。
 *
 * 安全：所有 git 调用走 execFileSync 参数数组（不经 shell）；ref 值按 git check-ref-format
 *      口径校验（拒绝 `~^:?*[\\`、`..`、`@{`、控制字符、首尾 `/`）；网络型调用关闭交互式
 *      凭证提示并设超时；日志输出过 sanitize（防 CRLF 伪造日志行）。
 */

export type BranchSource =
  | 'ref-branch'
  | 'tip-match'
  | 'default-branch'
  | 'lexicographic'
  | 'fallback-default'
  | 'unresolvable';

export interface BranchResolution {
  /** 解析出的分支名（不含远程前缀）；无法解析时为 null */
  branch: string | null;
  /** 取值依据，用于日志与单测断言 */
  source: BranchSource;
  /** 包含该提交的远程分支（字典序），用于日志复核 */
  candidates: string[];
  /** 被解析 ref 指向的提交（分支形态为 null），供调用方核对与 commitId 是否同源 */
  commit?: string;
  /** 降级/失败原因 */
  reason?: string;
  /**
   * 候选集可能不完整（浅克隆补历史或补后重查失败）。
   * 为 true 且依据为 tip-match / lexicographic 时，日志降为 warning，提示归因结果可存疑。
   */
  degraded?: boolean;
}

export interface ContainingRef {
  /** 去掉 refs/remotes/<remote>/ 或 refs/heads/ 前缀后的分支名 */
  name: string;
  /** 该分支当前指向的提交 */
  sha: string;
}

/** git 执行器：args 为参数数组（不含 git 本体），cwd 为仓目录；失败抛错。 */
export type GitRunner = (args: string[], cwd: string) => string;

/** 网络型 git 调用超时（毫秒）：连接失败会立即抛错，仅在黑洞网络下吃满该上限。 */
const NETWORK_TIMEOUT_MS = 60000;

/** 日志中候选分支的最大展示数（避免长候选集淹没日志）。 */
const MAX_LOGGED_CANDIDATES = 10;

/**
 * git 子进程 stdout 上限（Node 默认 1MB）：分支/标签极多的仓
 * （`for-each-ref` 全量引用、`ls-remote --heads`）会超限并抛 ENOBUFS。
 */
const MAX_GIT_BUFFER = 32 * 1024 * 1024;

/** 统一包装 execFileSync：超限时先告警再抛错，避免被上层当成「无该引用」静默降级。 */
function execGit(args: string[], options: Record<string, any>): string {
  try {
    return String(execFileSync('git', args, { ...options, maxBuffer: MAX_GIT_BUFFER })).trim();
  } catch (e: any) {
    const message = e && e.message ? String(e.message) : '';
    if ((e && e.code === 'ENOBUFS') || message.indexOf('maxBuffer') >= 0) {
      core.warning(
        `[branch] git ${args[0] || ''} 输出超过 ${Math.round(MAX_GIT_BUFFER / (1024 * 1024))}MB 上限，` +
          '引用列表可能不完整'
      );
    }
    throw e;
  }
}

/** 默认执行器：参数数组直传（不经 shell），stdout 去尾空白。 */
function runGit(args: string[], cwd: string): string {
  return execGit(args, { encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * 网络型执行器（fetch / ls-remote）：关闭交互式凭证提示（runner 无 TTY 时避免挂起），
 * 并设超时；仍走参数数组不经 shell。
 */
function runGitNetwork(args: string[], cwd: string): string {
  return execGit(args, {
    encoding: 'utf8',
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: NETWORK_TIMEOUT_MS,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never'
    }
  });
}

/** git ref 名长度上限（git 自身对 refname 的上限为 255 字节）。 */
const MAX_REF_NAME_LEN = 255;

/**
 * 不可见 / 双向覆写字符：`git check-ref-format` 允许它们，但会让日志行结构错乱
 * （U+2028 行分隔符、U+009B 8-bit CSI）或做分支名视觉伪装（U+202E RLO、U+061C ALM、
 * U+3164 Hangul Filler），故 ref 入口与日志输出一律拒绝/剔除。
 */
const INVISIBLE_CHARS_RE =
  /[\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufeff\u{e0000}-\u{e007f}]/u;
/** 变体选择符（U+FE00–FE0F）：会与前一字符组合，单独成类避免字符类误判。 */
const VARIATION_SELECTOR_RE = /[\ufe00-\ufe0f]/;
/** C0 控制符与 ASCII 空白（含空格）：git 拒绝，作为 ref 校验的必拒集合。 */
// eslint-disable-next-line no-control-regex
const C0_CONTROL_RE = /[\u0000-\u0020\u007f]/;

/** C1 控制符（U+0080–U+009F）：含 NEL 行分隔与 8-bit CSI，可伪造日志行（git 允许，故单独拒绝）。 */
const C1_CONTROL_RE = /[\u0080-\u009f]/;

/** Unicode 空白分隔符（NBSP、EM SPACE、IDEOGRAPHIC SPACE 等）：git 允许但属「空白」，一律拒绝。 */
const UNICODE_SPACE_RE = /[\p{Zs}\p{Zl}\p{Zp}]/u;

/**
 * ref 是否可安全用于 git 参数：按 `git check-ref-format` 口径校验。
 * 拒绝控制字符/空白、不可见与双向覆写字符、`~ ^ : ? * [ \\`、`..`、`@{`、单 `@`、
 * 首尾 `/`、`//`、以 `.` 开头或结尾的路径段、`.lock` 结尾、前导 `-`、超长（>255）。
 * 允许 git 合法的特殊字符（`+ = ! # $ % & ' ( ) , ; < > | " { }` 等）——
 * 调用走 argv 数组不经 shell，这些字符无命令注入语义；非 ASCII 的 CJK 等可见字符
 * 是 git 合法 ref（`git check-ref-format --branch "v1.0.0-发布"` 通过），必须放行，
 * 只拒绝会把日志/上报值搞乱或视觉伪装的不可见字符。
 */
function isSafeRef(ref: string): boolean {
  const value = String(ref || '').trim();
  // git 的 refname 上限是 255 **字节**（UTF-8），CJK ref 按字节计可能远超字符数
  if (!value || value.startsWith('-') || Buffer.byteLength(value, 'utf8') > MAX_REF_NAME_LEN) {
    return false;
  }
  if (
    C0_CONTROL_RE.test(value) ||
    C1_CONTROL_RE.test(value) ||
    UNICODE_SPACE_RE.test(value) ||
    INVISIBLE_CHARS_RE.test(value) ||
    VARIATION_SELECTOR_RE.test(value)
  ) {
    return false;
  }
  if (/[~^:?*[\]\\]/.test(value)) {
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
  return value.split('/').every((part) => Boolean(part) && !part.startsWith('.'));
}

/**
 * 解析 `git for-each-ref --contains <commit> --format='%(refname) %(objectname)'` 的输出
 * 为 {name, sha} 列表。
 * - 支持 `refs/remotes/<remote>/<name>` 与 `refs/heads/<name>`；`HEAD` 符号引用不作为候选；
 * - 传 remotes（已知远程名列表）时按最长前缀匹配剥远程名，兼容远程名自身含 `/`；
 * - 优先只取指定远程（默认 origin）的分支，该远程无任何分支时才退化为任意远程（去重）。
 */
function parseContainingRefs(
  stdout: string,
  remote: string = 'origin',
  remotes?: string[]
): ContainingRef[] {
  const primary: ContainingRef[] = [];
  const others: ContainingRef[] = [];
  const local: ContainingRef[] = [];
  const seen = new Set<string>();
  const knownRemotes = (remotes || [])
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const splitRemote = (refname: string): { remote: string; name: string } | null => {
    const rest = refname.slice('refs/remotes/'.length);
    if (knownRemotes.length > 0) {
      for (const candidate of knownRemotes) {
        if (rest.startsWith(`${candidate}/`)) {
          return { remote: candidate, name: rest.slice(candidate.length + 1) };
        }
      }
      return null;
    }
    const matched = /^([^/]+)\/(.+)$/.exec(rest);
    return matched ? { remote: matched[1], name: matched[2] } : null;
  };

  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    // format 为「refname + 空格 + objectname」，refname 不含空格，取最后一个空格切分更稳
    const sep = line.lastIndexOf(' ');
    if (sep <= 0) {
      continue;
    }
    const refname = line.slice(0, sep).trim();
    // line 已 trim 且 sep > 0，故 sha 必然非空
    const sha = line.slice(sep + 1).trim();
    if (refname.startsWith('refs/heads/')) {
      const name = refname.slice('refs/heads/'.length);
      if (name && name !== 'HEAD' && !seen.has(`local/${name}`)) {
        seen.add(`local/${name}`);
        local.push({ name, sha });
      }
      continue;
    }
    if (!refname.startsWith('refs/remotes/')) {
      continue;
    }
    const parsed = splitRemote(refname);
    if (!parsed || !parsed.name || parsed.name === 'HEAD') {
      continue;
    }
    const key = `${parsed.remote}/${parsed.name}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    (parsed.remote === remote ? primary : others).push({ name: parsed.name, sha });
  }
  const list = primary.length ? primary : others.length ? others : local;
  const deduped: ContainingRef[] = [];
  const names = new Set<string>();
  for (const item of list) {
    if (names.has(item.name)) {
      continue;
    }
    names.add(item.name);
    deduped.push(item);
  }
  return deduped;
}

/**
 * 三级选取规则（纯函数）：
 * 1. 有「分支顶端命中」（分支 HEAD 正好是该提交）→ 优先默认分支，其次字典序首个；
 * 2. 否则默认分支在候选集内 → 默认分支；
 * 3. 否则候选集字典序首个。
 */
function pickBranch(
  candidates: string[],
  tipBranches: string[],
  defaultBranch: string
): { branch: string; source: BranchSource } | null {
  const values = Array.from(
    new Set((candidates || []).map((item) => String(item || '').trim()).filter(Boolean))
  ).sort();
  if (values.length === 0) {
    return null;
  }
  const tips = new Set((tipBranches || []).map((item) => String(item || '').trim()).filter(Boolean));
  const def = String(defaultBranch || '').trim();
  if (tips.size > 0) {
    if (def && tips.has(def)) {
      return { branch: def, source: 'tip-match' };
    }
    return { branch: Array.from(tips).sort()[0], source: 'tip-match' };
  }
  if (def && values.indexOf(def) >= 0) {
    return { branch: def, source: 'default-branch' };
  }
  return { branch: values[0], source: 'lexicographic' };
}

/**
 * 远程名白名单：远程名会进入 `git fetch/ls-remote` 的 argv，`--upload-pack=evil` 这类名字
 * 虽然以数组传参不会有 shell 语义，但仍可能被 git 当成选项（参数注入），必须拒绝。
 */
const SAFE_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** 远程名长度上限：超长视作不可信输入，直接忽略。 */
const MAX_REMOTE_NAME_LEN = 128;

/** 远程名是否安全可进 argv（与 isSafeRef 同口径的纵深防御）。 */
function isSafeRemoteName(name: string): boolean {
  const value = String(name || '').trim();
  return value.length > 0 && value.length <= MAX_REMOTE_NAME_LEN && SAFE_REMOTE_NAME_RE.test(value);
}

/**
 * 去远程前缀：`origin/master` → `master`。
 * 远程名可能含 `/`（如 `team/fork`），因此优先按调用方给的远程名做前缀剥离；
 * 未给远程名时退化为按第一个 `/` 切分（只有本地分支名时不受影响）。
 */
function stripRemotePrefix(name: string, remote?: string): string {
  const value = String(name || '').trim();
  const prefix = String(remote || '').trim();
  if (prefix) {
    return value.startsWith(`${prefix}/`) ? value.slice(prefix.length + 1) : value;
  }
  const idx = value.indexOf('/');
  if (idx <= 0) {
    return value;
  }
  return value.slice(idx + 1);
}

/**
 * 读取仓的远程名列表（用于远程名含 `/` 时的最长前缀匹配）。
 * 非法远程名直接丢弃并告警：它们不该出现在本仓配置里，出现即是被污染的 remote。
 */
function listRemotes(gitCwd: string, run: GitRunner): string[] {
  try {
    const names = String(run(['remote'], gitCwd))
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
    const safe: string[] = [];
    for (const name of names) {
      if (isSafeRemoteName(name)) {
        safe.push(name);
      } else {
        core.warning(`[branch] 忽略非法远程名：${sanitize(name)}`);
      }
    }
    return safe;
  } catch {
    return [];
  }
}

/**
 * 解析仓库默认分支，按可靠性降序：
 * 1. 本地 `symbolic-ref refs/remotes/<remote>/HEAD`（全量克隆即命中，零网络）；
 * 2. `ls-remote --symref <remote> HEAD`（浅克隆 / 单 ref checkout 拿远端真实默认分支）；
 * 3. 本地 `refs/remotes/<remote>/<name>` 探测 master / main；
 * 4. `ls-remote --heads <remote>` 列表里找 master / main。
 * 全部失败返回空串（交由调用方 fail-open）。网络步骤仅在前一步无结果时执行。
 */
function resolveDefaultBranch(
  gitCwd: string,
  run: GitRunner = runGit,
  netRun: GitRunner = runGitNetwork,
  remote: string = 'origin'
): string {
  try {
    const head = stripRemotePrefix(run(['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`], gitCwd), remote);
    if (head && head !== 'HEAD') {
      return head;
    }
  } catch {
    // 静默降级：部分检出形态（浅克隆 / 单 ref checkout）没有 <remote>/HEAD
  }
  // 远端权威答案：先问远端 HEAD 指向，避免「残留 <remote>/master」误判
  try {
    const stdout = netRun(['ls-remote', '--symref', '--', remote, 'HEAD'], gitCwd);
    const matched = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(stdout);
    // 远端返回的默认分支名同样是不可信输入（会进入上报 payload / 日志），必须过白名单
    if (matched && matched[1] && isSafeRef(matched[1])) {
      return matched[1];
    }
  } catch {
    // 远端不可达：继续本地探测
  }
  for (const candidate of ['master', 'main']) {
    try {
      run(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${candidate}`], gitCwd);
      return candidate;
    } catch {
      // 继续探测下一个候选
    }
  }
  try {
    const heads = netRun(['ls-remote', '--heads', remote], gitCwd);
    const names = heads
      .split('\n')
      .map((line) => (line.split('\t')[1] || '').replace(/^refs\/heads\//, '').trim())
      .filter(Boolean);
    for (const candidate of ['master', 'main']) {
      if (names.indexOf(candidate) >= 0) {
        return candidate;
      }
    }
  } catch {
    // 远端不可达，交由调用方 fail-open
  }
  return '';
}

/** 仓是否为浅克隆：浅克隆下 for-each-ref --contains 看不到未拉取的历史。 */
function isShallowRepository(gitCwd: string, run: GitRunner): boolean {
  try {
    if (String(run(['rev-parse', '--is-shallow-repository'], gitCwd)).trim() === 'true') {
      return true;
    }
  } catch {
    // 老版本 git 无该参数：退化为检查 .git/shallow 是否存在
  }
  try {
    const gitDir = String(run(['rev-parse', '--git-dir'], gitCwd)).trim();
    if (!gitDir) {
      return false;
    }
    run(['rev-parse', '--verify', '--quiet', `${gitDir}/shallow`], gitCwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * 补全历史（仅浅克隆时调用）：`fetch --unshallow` 在单 ref 浅克隆（如 `--branch <tag>`）下
 * 只补该 ref 的历史，补完仍没有远程分支引用，因此显式给出 heads refspec
 * （`--no-tags` 避免拖入多余 tag 对象；`--no-write-fetch-head` 避免改动 FETCH_HEAD，
 * 该选项需 git ≥ 2.29，老版本命中「unknown option」时自动去掉重试一次）。
 */
function deepenHistory(gitCwd: string, netRun: GitRunner, remote: string = 'origin'): { ok: boolean; error?: string } {
  const target = [remote, `+refs/heads/*:refs/remotes/${remote}/*`];
  try {
    try {
      netRun(['fetch', '--unshallow', '--no-tags', '--no-write-fetch-head', ...target], gitCwd);
    } catch (e: any) {
      if (!/no-write-fetch-head|unknown option|unknown switch/i.test(String((e && e.message) || ''))) {
        throw e;
      }
      // 老版本 git 不认 --no-write-fetch-head：去掉该选项后重试一次
      netRun(['fetch', '--unshallow', '--no-tags', ...target], gitCwd);
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? String(e.message) : '未知错误' };
  }
}

/**
 * 选定探测/补历史使用的远程：唯一远程 → 当前分支的 upstream 远程 → origin → 第一个远程。
 * 只有多个远程且 upstream 检测不出时才产生差异；唯一远程时提前返回，省掉一次 git 调用。
 */
function selectRemote(gitCwd: string, run: GitRunner, remotes: string[]): string {
  if (remotes.length === 0) {
    return 'origin';
  }
  if (remotes.length === 1) {
    core.debug(`[branch] 选用远程 ${sanitize(remotes[0])}（依据：唯一远程）`);
    return remotes[0];
  }
  try {
    const upstream = String(
      run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], gitCwd)
    ).trim();
    // upstream 形如 `<remote>/<branch>`，远程名本身可能含 `/`：按最长前缀匹配
    const sorted = remotes.slice().sort((a, b) => b.length - a.length);
    const name = sorted.find((item) => upstream === item || upstream.startsWith(`${item}/`));
    if (name) {
      core.debug(`[branch] 选用远程 ${sanitize(name)}（依据：当前分支 upstream）`);
      return name;
    }
  } catch {
    // detached HEAD / 无 upstream：继续按远程列表选择
  }
  if (remotes.indexOf('origin') >= 0) {
    core.debug('[branch] 选用远程 origin（依据：origin 在远程列表中）');
    return 'origin';
  }
  core.debug(`[branch] 选用远程 ${sanitize(remotes[0])}（依据：第一个远程）`);
  return remotes[0];
}

/**
 * 分支顶端提交：本地分支优先，其次远程跟踪分支。用于「声明 ref 与实际检出是否同源」自检，
 * 分支形态也能拿到提交（否则 ref: master 而检出别的提交会静默）。
 * 传入的 remote 顺序即查找优先级：ref 本身带远程前缀时把命中的远程排在最前，
 * 避免只查选定远程而取不到 `upstream/x` 这类分支的顶端提交。
 */
function resolveBranchTip(
  gitCwd: string,
  branch: string,
  run: GitRunner,
  remotes: string[],
  options: { remoteFirst?: boolean } = {}
): string {
  // ref 带远程前缀（如 upstream/x）时必须优先用该远程的跟踪分支：
  // 否则仓内陈旧同名本地分支会抢先命中，使同源自检拿到错误的顶端提交。
  if (!options.remoteFirst) {
    try {
      return String(run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], gitCwd)).trim();
    } catch {
      // 继续尝试远程跟踪分支
    }
  }
  for (const remote of remotes) {
    try {
      return String(
        run(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}^{commit}`], gitCwd)
      ).trim();
    } catch {
      // 尝试下一个远程
    }
  }
  return '';
}

/**
 * 输入是否已是分支引用：本地分支 / 任一远程的跟踪分支。
 * 命中返回最终分支名（`origin/x` 归一为 `x`）与所属远程，否则返回 null。
 * 远程前缀按「长度降序」遍历，`origin` 与 `origin/fork` 并存时不会把 `origin/fork/x`
 * 误归一成 `fork/x`（与 parseContainingRefs 的最长前缀口径一致）。
 */
function matchBranchRef(
  gitCwd: string,
  ref: string,
  run: GitRunner,
  knownRemotes?: string[],
  remote: string = 'origin'
): { branch: string; remote: string; viaRemote?: boolean } | null {
  const remotes = knownRemotes || listRemotes(gitCwd, run);
  let allRefs = '';
  try {
    // 只列分支引用：全量列举会把 tag 一并带出，引用数极多的仓上是无谓开销
    allRefs = String(run(['for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/'], gitCwd));
  } catch {
    return null;
  }
  const names = allRefs.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  if (names.indexOf(`refs/heads/${ref}`) >= 0) {
    return { branch: ref, remote };
  }
  // 归一：origin/x / upstream/x → x（ref 本身已含远程前缀时）
  const candidates = (remotes.length ? remotes : [remote]).slice().sort((a, b) => b.length - a.length);
  for (const item of candidates) {
    if (ref.startsWith(`${item}/`) && names.indexOf(`refs/remotes/${ref}`) >= 0) {
      return { branch: ref.slice(item.length + 1), remote: item, viaRemote: true };
    }
  }
  // 兼容未列出远程名的情形
  if (names.indexOf(`refs/remotes/${remote}/${ref}`) >= 0) {
    return { branch: ref, remote };
  }
  return null;
}

/**
 * 把 ref（分支 / tag / commitId）解析为所属分支。
 * 分支形态返回 source='ref-branch'（调用方零变更路径）；解析失败返回 branch=null + reason，
 * 由 resolveReportedBranch 决定降级策略。本函数不抛错。
 */
function resolveBranchForRef(
  gitCwd: string,
  ref: string,
  run: GitRunner = runGit,
  netRun: GitRunner = runGitNetwork,
  /**
   * 默认分支：字符串或惰性取值函数。分支形态（ref 本身是分支名）用不到它，
   * 传入函数可避免每个 job 白白执行 1–2 次 `ls-remote`（缺 origin/HEAD 时）而不用。
   */
  defaultBranch?: string | (() => string)
): BranchResolution {
  const value = String(ref || '').trim();
  const fail = (reason: string): BranchResolution => ({ branch: null, source: 'unresolvable', candidates: [], reason });
  if (!value) {
    return fail('ref 为空');
  }
  if (!isSafeRef(value)) {
    return fail('ref 含非法字符，跳过解析');
  }
  // 远程名只取一次：选默认远程 + 归一 ref 前缀 + 拼 refspec 共用
  const remotes = listRemotes(gitCwd, run);
  const remote = selectRemote(gitCwd, run, remotes);
  // 默认分支按需解析且只解析一次（网络步骤较贵），供选取与降级共用
  let cachedDefault: string | undefined;
  const getDefaultBranch = (): string => {
    if (cachedDefault === undefined) {
      cachedDefault =
        typeof defaultBranch === 'function'
          ? String(defaultBranch() || '')
          : defaultBranch !== undefined
            ? String(defaultBranch || '')
            : resolveDefaultBranch(gitCwd, run, netRun, remote);
    }
    return cachedDefault;
  };
  const matched = matchBranchRef(gitCwd, value, run, remotes, remote);
  if (matched) {
    // 分支形态也带回顶端提交，供调用方与扫描根 HEAD 做同源自检；
    // 命中的远程排最前（ref 写成 upstream/x 时才查得到该远程的跟踪分支）；
    // ref 自带远程前缀时跳过本地分支，避免陈旧同名本地分支抢走顶端提交
    const tipRemotes = [matched.remote].concat(remotes.filter((item) => item !== matched.remote));
    const tip = resolveBranchTip(gitCwd, matched.branch, run, tipRemotes, { remoteFirst: matched.viaRemote });
    return { branch: matched.branch, source: 'ref-branch', candidates: [], commit: tip || undefined };
  }
  /** ref 无法归因时回落默认分支（README 契约：解析不到 → 默认分支 → 仍取不到才保留原值）。 */
  const failOrFallback = (reason: string, knownCommit?: string): BranchResolution => {
    const fallback = getDefaultBranch();
    if (fallback) {
      return {
        branch: fallback,
        source: 'fallback-default',
        candidates: [],
        commit: knownCommit || undefined,
        reason
      };
    }
    return { ...fail(reason), commit: knownCommit || undefined };
  };
  let commit = '';
  try {
    commit = run(['rev-parse', '--verify', '--quiet', `${value}^{commit}`], gitCwd);
  } catch {
    // 引用不存在（既非分支也非 tag/commit）
    commit = '';
  }
  if (!commit) {
    return failOrFallback('ref 无法解析为提交');
  }
  const containingArgs = ['for-each-ref', '--contains', commit, '--format=%(refname) %(objectname)'];
  const queryRefs = (): ContainingRef[] => {
    const remoteOut = String(run([...containingArgs, 'refs/remotes/'], gitCwd));
    const remoteRefs = parseContainingRefs(remoteOut, remote, remotes);
    if (remoteRefs.length > 0) {
      return remoteRefs;
    }
    // 无远程跟踪引用（如直接在本地分支上构建）时退化为本地分支
    return parseContainingRefs(String(run([...containingArgs, 'refs/heads/'], gitCwd)), remote, remotes);
  };
  let refs: ContainingRef[];
  try {
    refs = queryRefs();
  } catch (e: any) {
    return failOrFallback(`读取分支引用失败：${e && e.message ? e.message : '未知错误'}`, commit);
  }
  const tipsOf = (list: ContainingRef[]): string[] =>
    list.filter((item) => item.sha === commit).map((item) => item.name);
  // 浅克隆：候选为空或没有顶端命中时都可能是不完整候选集，补一次历史后重查。
  // 补历史失败/重查失败都不可静默——否则会拿残缺候选集按字典序归因且事后无法追溯。
  let degraded = false;
  if (isShallowRepository(gitCwd, run) && (refs.length === 0 || tipsOf(refs).length === 0)) {
    const deepened = deepenHistory(gitCwd, netRun, remote);
    if (!deepened.ok) {
      degraded = true;
      core.warning(
        `[branch] 远程 ${sanitize(remote)} 浅克隆补历史失败（fetch --unshallow）：` +
          `${sanitize(deepened.error || '未知错误')}；候选分支可能不完整`
      );
    } else {
      try {
        refs = queryRefs();
      } catch (e: any) {
        degraded = true;
        core.warning(
          `[branch] 补历史后重查包含分支失败：${sanitize(e && e.message ? e.message : '未知错误')}；` +
            `沿用补前的 ${refs.length} 个候选`
        );
      }
    }
  }
  if (refs.length === 0) {
    const fallback = getDefaultBranch();
    if (fallback) {
      return {
        branch: fallback,
        source: 'fallback-default',
        candidates: [],
        commit,
        degraded: degraded || undefined,
        reason: '无包含该提交的分支引用（浅克隆补历史未取得或远端不可达）'
      };
    }
    return { ...fail('无包含该提交的分支引用且默认分支不可得'), commit, degraded: degraded || undefined };
  }
  const candidates = refs.map((item) => item.name);
  const tips = tipsOf(refs);
  // refs 非空 ⇒ candidates 非空（parseContainingRefs 已过滤空分支名），pickBranch 必有返回值
  const picked = pickBranch(candidates, tips, getDefaultBranch())!;
  return {
    branch: picked.branch,
    source: picked.source,
    candidates: candidates.slice().sort(),
    commit,
    degraded: degraded || undefined
  };
}

/**
 * 输出解析结果日志（[branch] 前缀，E2E 取证锚点）。
 * ref / 分支名 / 候选 / 原因均过 sanitize：ref 来自 action 输入（外部可控），
 * 原因可能来自 git stderr（含换行）。
 */
function logBranchResolution(ref: string, res: BranchResolution): void {
  const value = sanitize(String(ref || '').trim());
  const branch = res.branch ? sanitize(res.branch) : '';
  if (res.source === 'ref-branch') {
    core.debug(`[branch] ref=${value} 为分支名，直接上报`);
    return;
  }
  if (branch && (res.source === 'tip-match' || res.source === 'default-branch' || res.source === 'lexicographic')) {
    const basis =
      res.source === 'tip-match'
        ? '分支顶端命中'
        : res.source === 'default-branch'
          ? '默认分支包含该提交'
          : '多个分支包含该提交，按字典序取首个';
    const shown = res.candidates.slice(0, MAX_LOGGED_CANDIDATES).map((item) => sanitize(item));
    const more = res.candidates.length - shown.length;
    const candidates = shown.length
      ? `；候选：${shown.join(', ')}${more > 0 ? ` 等 ${res.candidates.length} 个` : ''}`
      : '';
    // 候选集可能不完整时必须升级为 warning：字典序首选的归因结果需要人工复核
    const note = res.degraded ? '（注意：浅克隆补历史未成功，候选集可能不完整）' : '';
    const message = `[branch] ref=${value} 不是分支，已解析为 ${branch}（依据：${basis}${candidates}）${note}`;
    if (res.degraded) {
      core.warning(message);
    } else {
      core.info(message);
    }
    return;
  }
  if (branch) {
    core.warning(
      `[branch] ref=${value} 未能解析到所属分支（原因：${sanitize(res.reason || '未知')}），已回落默认分支 ${branch}`
    );
    return;
  }
  core.warning(
    `[branch] ref=${value} 未能解析到所属分支（原因：${sanitize(res.reason || '未知')}）且默认分支不可得，` +
      '保留原值上报（服务端可能提示分支未录入）'
  );
}

/**
 * 产出最终上报的 branchName：
 * - 解析成功 → 所属分支（分支名 / 包含该提交的分支 / 默认分支兜底）；
 * - 解析失败 → 原 ref 值（剥内嵌凭证后，保持旧行为 + 告警）。
 * 本函数不抛错，保证扫描主流程不因归因而中断。
 * 返回值附带解析出的提交，供调用方与 commitId 做同源性核对。
 */
function resolveReportedBranchWithMeta(
  gitCwd: string,
  ref: string,
  run: GitRunner = runGit,
  netRun: GitRunner = runGitNetwork
): { branch: string; commit: string | null } {
  const value = String(ref || '').trim();
  // 默认分支在 resolveBranchForRef 内部惰性解析：ref 本身是分支名时零网络探测
  const res = resolveBranchForRef(gitCwd, value, run, netRun);
  if (res.branch) {
    logBranchResolution(value, res);
    return { branch: res.branch, commit: res.commit || null };
  }
  logBranchResolution(value, res);
  // 仍取不到时保留原值上报（保持旧行为），但先剥内嵌凭证/控制字符，避免进入 payload
  return { branch: fallbackReportedBranch(value, ''), commit: res.commit || null };
}

/**
 * 解析失败时的上报兜底值：优先沿用平台注入的分支（ciBranch），否则回报剥过凭证/控制字符的 ref 原值。
 * 抽成纯函数是为了让「非法 ref 也绝不上报原始串」可被单测锚定（main.ts 不在覆盖率采集范围）。
 */
function fallbackReportedBranch(refInput: string, ciBranch: string): string {
  const fromCi = String(ciBranch || '').trim();
  if (fromCi) {
    return sanitize(fromCi);
  }
  return sanitize(String(refInput || '').trim());
}

/**
 * 归因自检的判定核心：解析出的分支顶端提交是否与扫描根 HEAD 同源。
 * 任一侧不可得时不做判断（返回 true，不误报）。
 */
function isSameOrigin(resolvedCommit: string | null | undefined, headSha: string | null | undefined): boolean {
  const left = String(resolvedCommit || '').trim();
  const right = String(headSha || '').trim();
  if (!left || !right) {
    return true;
  }
  return left === right;
}

/** 兼容旧调用：只返回 branchName。 */
function resolveReportedBranch(
  gitCwd: string,
  ref: string,
  run: GitRunner = runGit,
  netRun: GitRunner = runGitNetwork
): string {
  return resolveReportedBranchWithMeta(gitCwd, ref, run, netRun).branch;
}

module.exports = {
  isSafeRef,
  isSafeRemoteName,
  parseContainingRefs,
  pickBranch,
  stripRemotePrefix,
  selectRemote,
  resolveDefaultBranch,
  resolveBranchForRef,
  resolveReportedBranch,
  resolveReportedBranchWithMeta,
  fallbackReportedBranch,
  isSameOrigin,
  logBranchResolution,
  // 导出默认执行器：仅供单测覆盖（验证参数数组直传、stdout 去空白），生产代码走默认参数
  runGit,
  runGitNetwork
};

export {};
