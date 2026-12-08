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

/** 默认执行器：参数数组直传（不经 shell），stdout 去尾空白。 */
function runGit(args: string[], cwd: string): string {
  return String(
    execFileSync('git', args, { encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  ).trim();
}

/**
 * 网络型执行器（fetch / ls-remote）：关闭交互式凭证提示（runner 无 TTY 时避免挂起），
 * 并设超时；仍走参数数组不经 shell。
 */
function runGitNetwork(args: string[], cwd: string): string {
  return String(
    execFileSync('git', args, {
      encoding: 'utf8',
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: NETWORK_TIMEOUT_MS,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never'
      }
    })
  ).trim();
}

/**
 * ref 是否可安全用于 git 参数：按 `git check-ref-format` 口径校验。
 * 拒绝控制字符/空白、`~ ^ : ? * [ \\`、`..`、`@{`、单 `@`、首尾 `/`、`//`、
 * 以 `.` 开头或结尾的路径段、`.lock` 结尾、前导 `-`。
 * 允许 git 合法的特殊字符（`+ = ! # $ % & ' ( ) , ; < > | " { }` 等）——
 * 调用走 argv 数组不经 shell，这些字符无命令注入语义。
 */
function isSafeRef(ref: string): boolean {
  const value = String(ref || '').trim();
  if (!value || value.startsWith('-')) {
    return false;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f]/.test(value)) {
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

/** 去远程前缀：`origin/master` → `master`（对任意远程名生效）。 */
function stripRemotePrefix(name: string): string {
  const value = String(name || '').trim();
  const idx = value.indexOf('/');
  if (idx <= 0) {
    return value;
  }
  return value.slice(idx + 1);
}

/** 读取仓的远程名列表（用于远程名含 `/` 时的最长前缀匹配）。 */
function listRemotes(gitCwd: string, run: GitRunner): string[] {
  try {
    return String(run(['remote'], gitCwd))
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * 解析仓库默认分支，按可靠性降序：
 * 1. 本地 `symbolic-ref refs/remotes/origin/HEAD`（全量克隆即命中，零网络）；
 * 2. 本地 `refs/remotes/origin/<name>` 探测 master / main；
 * 3. `ls-remote --symref origin HEAD`（浅克隆 / 单 ref checkout 拿远端真实默认分支）；
 * 4. `ls-remote --heads origin` 列表里找 master / main。
 * 全部失败返回空串（交由调用方 fail-open）。网络步骤仅在前两步无结果时执行。
 */
function resolveDefaultBranch(
  gitCwd: string,
  run: GitRunner = runGit,
  netRun: GitRunner = runGitNetwork
): string {
  try {
    const head = stripRemotePrefix(run(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], gitCwd));
    if (head && head !== 'HEAD') {
      return head;
    }
  } catch {
    // 静默降级：部分检出形态（浅克隆 / 单 ref checkout）没有 origin/HEAD
  }
  // 远端权威答案：先问远端 HEAD 指向，避免「残留 origin/master」误判
  try {
    const stdout = netRun(['ls-remote', '--symref', 'origin', 'HEAD'], gitCwd);
    const matched = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(stdout);
    if (matched && matched[1]) {
      return matched[1];
    }
  } catch {
    // 远端不可达：继续本地探测
  }
  for (const candidate of ['master', 'main']) {
    try {
      run(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${candidate}`], gitCwd);
      return candidate;
    } catch {
      // 继续探测下一个候选
    }
  }
  try {
    const heads = netRun(['ls-remote', '--heads', 'origin'], gitCwd);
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
 * 补全历史（仅浅克隆时调用）：`fetch --unshallow` 会沿用 remote.origin.fetch，
 * 单 ref 浅克隆（如 `--branch <tag>`）下该配置只含 tag，补完仍没有远程分支引用，
 * 因此显式给出 heads refspec（--no-tags 避免拖入多余 tag 对象）。
 */
function deepenHistory(gitCwd: string, netRun: GitRunner): boolean {
  try {
    netRun(
      ['fetch', '--unshallow', '--no-tags', 'origin', '+refs/heads/*:refs/remotes/origin/*'],
      gitCwd
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * 输入是否已是分支引用：本地分支 / 任一远程的跟踪分支。
 * 命中返回最终分支名（`origin/x` 归一为 `x`），否则返回空串。
 */
function matchBranchRef(gitCwd: string, ref: string, run: GitRunner): string {
  const remotes = listRemotes(gitCwd, run);
  let allRefs = '';
  try {
    allRefs = String(run(['for-each-ref', '--format=%(refname)'], gitCwd));
  } catch {
    return '';
  }
  const names = allRefs.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  if (names.indexOf(`refs/heads/${ref}`) >= 0) {
    return ref;
  }
  // 归一：origin/x / upstream/x → x（ref 本身已含远程前缀时）
  for (const remote of remotes.length ? remotes : ['origin']) {
    if (ref.startsWith(`${remote}/`) && names.indexOf(`refs/remotes/${ref}`) >= 0) {
      return ref.slice(remote.length + 1);
    }
  }
  // 兼容未列出远程名的情形
  if (names.indexOf(`refs/remotes/origin/${ref}`) >= 0) {
    return ref;
  }
  return '';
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
  defaultBranch?: string
): BranchResolution {
  const value = String(ref || '').trim();
  const fail = (reason: string): BranchResolution => ({ branch: null, source: 'unresolvable', candidates: [], reason });
  if (!value) {
    return fail('ref 为空');
  }
  if (!isSafeRef(value)) {
    return fail('ref 含非法字符，跳过解析');
  }
  // 默认分支只解析一次（网络步骤较贵），供选取与降级共用
  const cached = defaultBranch !== undefined ? defaultBranch : resolveDefaultBranch(gitCwd, run, netRun);
  const asBranch = matchBranchRef(gitCwd, value, run);
  if (asBranch) {
    return { branch: asBranch, source: 'ref-branch', candidates: [] };
  }
  let commit = '';
  try {
    commit = run(['rev-parse', '--verify', '--quiet', `${value}^{commit}`], gitCwd);
  } catch {
    // 引用不存在（既非分支也非 tag/commit）
    commit = '';
  }
  if (!commit) {
    return fail('ref 无法解析为提交');
  }
  const remotes = listRemotes(gitCwd, run);
  const containingArgs = ['for-each-ref', '--contains', commit, '--format=%(refname) %(objectname)'];
  const queryRefs = (): ContainingRef[] => {
    const remoteOut = String(run([...containingArgs, 'refs/remotes/'], gitCwd));
    const remoteRefs = parseContainingRefs(remoteOut, 'origin', remotes);
    if (remoteRefs.length > 0) {
      return remoteRefs;
    }
    // 无远程跟踪引用（如直接在本地分支上构建）时退化为本地分支
    return parseContainingRefs(String(run([...containingArgs, 'refs/heads/'], gitCwd)), 'origin', remotes);
  };
  let refs: ContainingRef[];
  try {
    refs = queryRefs();
  } catch (e: any) {
    return { ...fail(`读取分支引用失败：${e && e.message ? e.message : '未知错误'}`), commit };
  }
  const tipsOf = (list: ContainingRef[]): string[] =>
    list.filter((item) => item.sha === commit).map((item) => item.name);
  // 浅克隆：候选为空或没有顶端命中时都可能是不完整候选集，补一次历史后重查
  if (isShallowRepository(gitCwd, run) && (refs.length === 0 || tipsOf(refs).length === 0)) {
    if (deepenHistory(gitCwd, netRun)) {
      try {
        refs = queryRefs();
      } catch {
        // 补历史后仍读取失败：走下方降级
      }
    }
  }
  if (refs.length === 0) {
    if (cached) {
      return {
        branch: cached,
        source: 'fallback-default',
        candidates: [],
        commit,
        reason: '无包含该提交的分支引用（浅克隆补历史未取得或远端不可达）'
      };
    }
    return { ...fail('无包含该提交的分支引用且默认分支不可得'), commit };
  }
  const candidates = refs.map((item) => item.name);
  const tips = tipsOf(refs);
  // refs 非空 ⇒ candidates 非空（parseContainingRefs 已过滤空分支名），pickBranch 必有返回值
  const picked = pickBranch(candidates, tips, cached)!;
  return { branch: picked.branch, source: picked.source, candidates: candidates.slice().sort(), commit };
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
    core.info(`[branch] ref=${value} 不是分支，已解析为 ${branch}（依据：${basis}${candidates}）`);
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
 * - 解析成功 → 分支名；
 * - 解析失败 → 默认分支（再次兜底）；仍取不到 → 原 ref 值（保持旧行为 + 告警）。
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
  const defaultBranch = resolveDefaultBranch(gitCwd, run, netRun);
  const res = resolveBranchForRef(gitCwd, value, run, netRun, defaultBranch);
  if (res.branch) {
    logBranchResolution(value, res);
    return { branch: res.branch, commit: res.commit || null };
  }
  if (defaultBranch) {
    logBranchResolution(value, {
      branch: defaultBranch,
      source: 'fallback-default',
      candidates: res.candidates,
      commit: res.commit,
      reason: res.reason || '未知'
    });
    return { branch: defaultBranch, commit: res.commit || null };
  }
  logBranchResolution(value, res);
  return { branch: value, commit: res.commit || null };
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
  parseContainingRefs,
  pickBranch,
  stripRemotePrefix,
  resolveDefaultBranch,
  resolveBranchForRef,
  resolveReportedBranch,
  resolveReportedBranchWithMeta,
  logBranchResolution,
  // 导出默认执行器：仅供单测覆盖（验证参数数组直传、stdout 去空白），生产代码走默认参数
  runGit,
  runGitNetwork
};

export {};
