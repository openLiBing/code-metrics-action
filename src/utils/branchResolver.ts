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
 * 1. ref 本身就是分支（本地 / 远程分支引用存在）→ 直接沿用，零 git 图遍历；
 * 2. 否则 rev-parse 出提交 → for-each-ref --contains 取包含该提交的远程分支集；
 * 3. 选取规则：分支顶端命中 → 默认分支 → 字典序首个；候选分支写日志供复核；
 * 4. 解析不到 → 回落默认分支（origin/HEAD → master/main 探测）并告警；
 *    仍取不到 → 保留原值并告警（不中断扫描，fail-open）。
 *
 * 安全：所有 git 调用走 execFileSync 参数数组（不经 shell）；ref 值先过字符白名单；
 *      日志输出过 sanitize（防 CRLF 伪造日志行）。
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
  /** 降级/失败原因 */
  reason?: string;
}

export interface ContainingRef {
  /** 去掉 refs/remotes/<remote>/ 前缀后的分支名 */
  name: string;
  /** 该分支当前指向的提交 */
  sha: string;
}

/** git 执行器：args 为参数数组（不含 git 本体），cwd 为仓目录；失败抛错。 */
export type GitRunner = (args: string[], cwd: string) => string;

/** ref 字符白名单：分支/tag/commit 常见字符，排除空白、引号、shell 元字符。 */
const REF_SAFE_RE = /^[\w./@{}~^:-]+$/;

/** 默认执行器：参数数组直传（不经 shell），stdout 去尾空白。 */
function runGit(args: string[], cwd: string): string {
  return String(
    execFileSync('git', args, { encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  ).trim();
}

/** 网络型 git 调用的执行器：放宽超时（fetch/ls-remote），仍走参数数组不经 shell。 */
function runGitNetwork(args: string[], cwd: string): string {
  return String(
    execFileSync('git', args, {
      encoding: 'utf8',
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 180000
    })
  ).trim();
}

/** ref 是否可安全用于 git 参数（禁止空白/shell 元字符，防注入与参数错位）。 */
function isSafeRef(ref: string): boolean {
  const value = String(ref || '').trim();
  if (!value || value.startsWith('-')) {
    return false;
  }
  return REF_SAFE_RE.test(value);
}

/**
 * 解析 `git for-each-ref --contains <commit> --format='%(refname) %(objectname)' refs/remotes/`
 * 的输出为 {name, sha} 列表。
 * - 去掉 `refs/remotes/<remote>/` 前缀；`HEAD` 符号引用不作为候选；
 * - 优先只取指定远程（默认 origin）的分支，该远程无任何分支时才退化为任意远程（去重）。
 */
function parseContainingRefs(stdout: string, remote = 'origin'): ContainingRef[] {
  const primary: ContainingRef[] = [];
  const others: ContainingRef[] = [];
  const seen = new Set<string>();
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
    const sha = line.slice(sep + 1).trim();
    const matched = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(refname);
    if (!matched || !sha) {
      continue;
    }
    const name = matched[2];
    if (!name || name === 'HEAD') {
      continue;
    }
    const key = `${matched[1]}/${name}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    (matched[1] === remote ? primary : others).push({ name, sha });
  }
  const list = primary.length ? primary : others;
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

/**
 * 解析仓库默认分支：`symbolic-ref refs/remotes/origin/HEAD` → 去远程前缀；
 * 失败时探测 origin/master、origin/main；仍失败（浅克隆 / 单 ref checkout 无任何远程跟踪引用）
 * 时查询远端 `ls-remote --symref origin HEAD`。全部失败返回空串。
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
  for (const candidate of ['master', 'main']) {
    try {
      run(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${candidate}`], gitCwd);
      return candidate;
    } catch {
      // 继续探测下一个候选
    }
  }
  // 本地无远程跟踪引用（checkout 只拉了目标 ref）：问远端 HEAD 指向哪个分支
  try {
    const stdout = netRun(['ls-remote', '--symref', 'origin', 'HEAD'], gitCwd);
    const matched = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(stdout);
    if (matched && matched[1]) {
      return matched[1];
    }
  } catch {
    // 无法访问远端时保持降级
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
    return String(run(['rev-parse', '--is-shallow-repository'], gitCwd)).trim() === 'true';
  } catch {
    return false;
  }
}

/** 补全历史（仅浅克隆时调用）：`git fetch --unshallow --no-tags origin`，成功返回 true。 */
function deepenHistory(gitCwd: string, netRun: GitRunner): boolean {
  try {
    netRun(['fetch', '--unshallow', '--no-tags', 'origin'], gitCwd);
    return true;
  } catch {
    return false;
  }
}

/** 本地是否已存在该分支引用（heads 或 origin 远程跟踪分支）。 */
function hasBranchRef(gitCwd: string, ref: string, run: GitRunner): boolean {
  for (const full of [`refs/heads/${ref}`, `refs/remotes/origin/${ref}`]) {
    try {
      run(['rev-parse', '--verify', '--quiet', full], gitCwd);
      return true;
    } catch {
      // 该引用不存在，继续探测
    }
  }
  return false;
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
  netRun: GitRunner = runGitNetwork
): BranchResolution {
  const value = String(ref || '').trim();
  const fail = (reason: string): BranchResolution => ({ branch: null, source: 'unresolvable', candidates: [], reason });
  if (!value) {
    return fail('ref 为空');
  }
  if (!isSafeRef(value)) {
    return fail('ref 含非法字符，跳过解析');
  }
  const isBranch = hasBranchRef(gitCwd, value, run);
  let commit = '';
  try {
    commit = run(['rev-parse', '--verify', '--quiet', `${value}^{commit}`], gitCwd);
  } catch {
    // 引用不存在（既非分支也非 tag/commit）
    commit = '';
  }
  if (!commit) {
    if (isBranch) {
      return { branch: value, source: 'ref-branch', candidates: [] };
    }
    return fail('ref 无法解析为提交');
  }
  if (isBranch) {
    return { branch: value, source: 'ref-branch', candidates: [] };
  }
  const containingArgs = ['for-each-ref', '--contains', commit, '--format=%(refname) %(objectname)', 'refs/remotes/'];
  let stdout = '';
  try {
    stdout = run(containingArgs, gitCwd);
  } catch (e: any) {
    return fail(`读取远程分支失败：${e && e.message ? e.message : '未知错误'}`);
  }
  let refs = parseContainingRefs(stdout);
  // 浅克隆（checkout 只拉目标 ref / 截断历史）看不到包含关系：补全历史后重试一次
  if (refs.length === 0 && isShallowRepository(gitCwd, run)) {
    if (deepenHistory(gitCwd, netRun)) {
      try {
        refs = parseContainingRefs(run(containingArgs, gitCwd));
      } catch {
        // 补历史后仍读取失败：走下方降级
      }
      if (refs.length === 0) {
        const fallbackBranch = resolveDefaultBranch(gitCwd, run, netRun);
        if (fallbackBranch) {
          return {
            branch: fallbackBranch,
            source: 'fallback-default',
            candidates: [],
            reason: '补全历史后仍无包含该提交的远程分支'
          };
        }
        return fail('补全历史后仍无包含该提交的远程分支且默认分支不可得');
      }
    }
  }
  if (refs.length === 0) {
    const fallback = resolveDefaultBranch(gitCwd, run, netRun);
    if (fallback) {
      return {
        branch: fallback,
        source: 'fallback-default',
        candidates: [],
        reason: '无包含该提交的远程分支（可能为浅克隆）'
      };
    }
    return fail('无包含该提交的远程分支且默认分支不可得');
  }
  const candidates = refs.map((item) => item.name);
  const tips = refs.filter((item) => item.sha === commit).map((item) => item.name);
  // refs 非空 ⇒ candidates 非空（parseContainingRefs 已过滤空分支名），pickBranch 必有返回值
  const picked = pickBranch(candidates, tips, resolveDefaultBranch(gitCwd, run, netRun))!;
  return { branch: picked.branch, source: picked.source, candidates: candidates.slice().sort() };
}

/**
 * 输出解析结果日志（[branch] 前缀，E2E 取证锚点）。
 * ref / 分支名均过 sanitize：ref 来自 action 输入（外部可控），分支名来自仓库引用。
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
    const candidates = res.candidates.length
      ? `；候选：${res.candidates.map((item) => sanitize(item)).join(', ')}`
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
 */
function resolveReportedBranch(
  gitCwd: string,
  ref: string,
  run: GitRunner = runGit,
  netRun: GitRunner = runGitNetwork
): string {
  const value = String(ref || '').trim();
  const res = resolveBranchForRef(gitCwd, value, run, netRun);
  if (res.branch) {
    logBranchResolution(value, res);
    return res.branch;
  }
  const fallback = resolveDefaultBranch(gitCwd, run, netRun);
  if (fallback) {
    const withFallback: BranchResolution = {
      branch: fallback,
      source: 'fallback-default',
      candidates: res.candidates,
      reason: res.reason || '未知'
    };
    logBranchResolution(value, withFallback);
    return fallback;
  }
  logBranchResolution(value, res);
  return value;
}

module.exports = {
  isSafeRef,
  parseContainingRefs,
  pickBranch,
  stripRemotePrefix,
  resolveDefaultBranch,
  resolveBranchForRef,
  resolveReportedBranch,
  logBranchResolution,
  // 导出默认执行器：仅供单测覆盖（验证参数数组直传、stdout 去空白），生产代码走默认参数
  runGit
};

export {};
