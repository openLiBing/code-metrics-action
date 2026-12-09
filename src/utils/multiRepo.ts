const path = require('path');

/**
 * 统一 CI 仓多仓批量模式的输入派生（纯函数，供 main.ts 接线与单测覆盖）。
 *
 * 三个 action 输入（v1.0.7，命名与 checkout 插件参数一致，全部 optional）：
 * - repository：目标仓标识两种形态——完整 .git URL（GitCode 形态）或 owner/name 短写（GitHub checkout 同口径）。
 *               非空时作为上报 gitUrl（短写按扫描根 git remote 的 host 拼完整 URL）；缺省从 git remote 推断。
 * - ref       ：目标仓引用（只支持分支名；tag / commitId 可检出但不支持上报，与 checkout ref 语义对齐）。
 *               非空时上报 branchName 使用该值；缺省走 分支→tag→短sha→平台分支 推断链。
 * - path      ：源码扫描根目录（相对 workspace）。缺省 './'（与 checkout path 缺省落工作区根对齐）。
 */

/**
 * 归一化 path 输入：'./' 与 '.' 视同未提供。
 * 原因（2026-12-07 GitCode E2E 实测）：GitCode runner 会把 action.yml 声明的 default
 * 注入 INPUT_* 环境变量（GitHub 不注入）；'./' 本是派生链兜底值而非有效覆盖值，
 * 归一化后即使平台（或用户残留配置）注入 './' 也不短路「缺省即推断」语义。
 */
function normalizePathInput(pathInput: any) {
  const value = String(pathInput || '').trim();
  if (!value || value === './' || value === '.') {
    return '';
  }
  return value;
}

/**
 * 派生扫描根目录：
 * 1. path 归一化后非空 → 原样返回（显式覆盖，目录存在性校验由调用方 fail-fast）；
 * 2. 缺省 → './'（单仓既有行为，与 checkout path 缺省落工作区根对齐）。
 */
function resolveSourceDir(pathInput: any) {
  return normalizePathInput(pathInput) || './';
}

/**
 * 剥除 git URL 中任意 scheme 内嵌的凭证 userinfo（如 http://user:pass@host/），
 * 保留 ssh://git@ 标准用户名。显式传入的 repository 与 git remote 推断值统一过此函数，
 * 保证任何进入上报 payload 的 gitUrl 都不含凭证（Ref #45 #66 同款口径）。
 */
function extractCleanGitUrl(url: string) {
  const value = String(url || '');
  // userinfo 段贪婪匹配到最后一个 '@'（密码含未编码 '@' 时也能整段剥除），保留 ssh://git@ 标准用户名
  return value.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?!git@)[^/]*@/, '$1');
}

/**
 * 判定 repository 输入是否为完整 git URL（含 scheme:// 或 git@host: scp 语法）。
 * 要求 host 后至少带 owner/repo 两段路径：`https://`、`https://gitcode.com/` 这类残缺值
 * 若被当作合法 URL 会原样进入上报，错误延后到服务端才暴露，故在入口即判非法。
 */
function isFullGitUrl(input: string) {
  // 尾部斜杠不影响判定（与 resolveGitUrl 的归一化口径一致）
  const value = String(input || '').trim().replace(/\/+$/, '');
  // scheme 形态：协议 + host（可带 userinfo/端口）+ 至少 owner/repo 两段路径
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^@/\s]+@)?[^/\s]+\/[^\s/]+(?:\/[^\s/]+)+$/;
  // scp 形态：git@host:owner/repo...
  const scp = /^git@[^:/\s]+:[^\s/]+(?:\/[^\s/]+)+$/;
  return scheme.test(value) || scp.test(value);
}

/**
 * 判定非 URL 形态的 repository 是否为合法 owner/name 短写。
 * 拼错（如 `owner`、`owner/name/extra`、`./x`）时若直接拼 host 会产出畸形 URL，
 * 错误延后到上报/OBS 阶段且难以定位，因此在入口 fail-fast。
 */
function isValidRepoShortName(input: string) {
  const segments = String(input || '')
    .trim()
    .split('/');
  // 必须恰好 owner/name 两段；段允许以 '.' 开头（如社区健康文件仓 owner/.github），
  // 但排除 '.'/'..' 路径段与空段（即 './x'、'../x' 这类路径写法在此判非法）
  if (segments.length !== 2) {
    return false;
  }
  return segments.every(
    (seg) => seg !== '.' && seg !== '..' && /^[A-Za-z0-9._-][\w.-]*$/.test(seg)
  );
}

/**
 * 判定 git URL 是否指向指定 owner/repo（用于区分「单仓自扫」与「多仓目标仓」）。
 * 兼容 https://host/owner/repo(.git)、ssh://git@host/owner/repo、git@host:owner/repo 形态，
 * 忽略内嵌凭证、尾部斜杠、`.git` 后缀与大小写。
 */
function isRepoUrlOf(url: string, ownerRepo: string) {
  const repo = String(ownerRepo || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '');
  if (!repo) {
    return false;
  }
  const value = extractCleanGitUrl(String(url || '').trim())
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const scp = value.match(/^git@[^/:?#]+:(.+)$/);
  const http = value.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+\/(.+)$/);
  const pathPart = scp ? scp[1] : http ? http[1] : '';
  return pathPart.toLowerCase() === repo.toLowerCase();
}

/**
 * 判定路径是否位于工作区内（扫描根边界校验，防 path: '/' 或 '../..' 扫描工作区外文件）。
 * 基于 path.relative 判断，避免 `/ws-evil` 被 `/ws` 前缀匹配误放行；调用方须先 realpath 消解符号链接。
 */
function isWithinWorkspace(resolvedPath: string, workspaceRoot: string) {
  const child = path.resolve(resolvedPath);
  const root = path.resolve(workspaceRoot);
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * 从完整 git URL 提取 host（供 owner/name 短写拼完整 URL）：
 * https://gitcode.com/o/r.git → gitcode.com；git@host:path → host。
 * 解析失败返回空串，由调用方按平台上下文兜底。
 */
function extractHostFromGitUrl(url: string) {
  const value = String(url || '').trim();
  // 保留端口（自建 GitCode/GHES 常见 host:port），只剔 userinfo
  const httpMatch = value.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^@/]+@)?([^/?#]+)/);
  if (httpMatch) {
    return httpMatch[1];
  }
  const scpMatch = value.match(/^git@([^/:?#]+)/);
  if (scpMatch) {
    return scpMatch[1];
  }
  return '';
}

/**
 * 派生上报 gitUrl（repository 输入与推断链的决策纯函数）：
 * 1. repository 为空（单仓模式/推断）→ 透传 git remote 推断值（已过凭证剥离，调用方口径）；
 * 2. repository 为完整 URL（GitCode 形态）→ 剥凭证、去尾部斜杠后作为上报值；
 * 3. repository 为 owner/name 短写（GitHub 形态）→ host 取扫描根 remote 推断的 host，
 *    推断不出按平台上下文兜底（GitHub → github.com，否则 gitcode.com），
 *    拼 https://<host>/owner/name 成完整 URL。
 */
function resolveGitUrl(repositoryInput: string, inferredUrl: string, isGitHub: boolean) {
  const input = String(repositoryInput || '').trim();
  const inferred = String(inferredUrl || '').trim();
  if (!input) {
    return inferred;
  }
  if (isFullGitUrl(input)) {
    // 完整 URL：剥内嵌凭证、去尾部斜杠（同一 URL 多种书写归一）
    return extractCleanGitUrl(input).replace(/\/+$/, '');
  }
  // owner/name 短写：按 host 拼完整 URL（host 优先取扫描根 remote 推断，兜底取平台上下文）
  const host = extractHostFromGitUrl(inferred) || (isGitHub ? 'github.com' : 'gitcode.com');
  return `https://${host}/${input}`;
}

/**
 * 派生上报 branchName（ref 缺省时的推断链决策纯函数，git 原始输出由调用方采集）：
 * 1. abbrev-ref 非字面量 HEAD → 分支名（分支形态）；
 * 2. detached 且精确匹配 tag → tag 名（tag 形态，**不受门控**：v1.0.6 即如此，
 *    保证单仓 tag 触发的扫描归因不回归）；
 * 3. detached 且允许短 sha 推断（多仓/目标仓模式）→ 短 sha（commitId 形态）；
 * 4. 其余（含单仓模式的 detached HEAD）→ 平台上下文分支兜底。
 *
 * allowShortShaInference 默认 false：GitHub/GitCode 的 pull_request 事件检出 PR 合并提交（detached、无 tag），
 * 单仓模式必须保持 v1.0.6「回落平台目标分支」的行为，否则既有单仓 PR 扫描会把 branchName 静默改为短 sha。
 * 仅多仓/目标仓模式才按短 sha 归因。
 */
function resolveRefFromGit(
  abbrevRef: string,
  tagName: string,
  shortSha: string,
  ciBranch: string,
  allowShortShaInference = false
) {
  const ref = String(abbrevRef || '').trim();
  if (ref && ref !== 'HEAD') {
    return ref;
  }
  const tag = String(tagName || '').trim();
  if (tag) {
    return tag;
  }
  if (allowShortShaInference) {
    const sha = String(shortSha || '').trim();
    if (sha) {
      return sha;
    }
  }
  return String(ciBranch || '').trim();
}

/**
 * 判定 detached HEAD 是否允许「短 sha」归因（多仓/目标仓模式）。
 * 1. repository 显式提供 → 多仓模式，允许；
 * 2. 扫描根 git remote 与流水线所在仓（平台上下文）不同 → 目标仓模式，允许
 *    （覆盖插件输入全缺省的 GitCode 标准模板）；
 * 3. 任一侧不可判定（remote 缺失或非标准 git URL / 平台上下文为空或非 owner/repo 形态）→ 保守关闭，优先保证单仓 PR 归因正确。
 * 注意：仅 path 显式不算多仓信号——单仓 monorepo 传 path 时 PR 事件仍须回落平台目标分支。
 */
function shouldAllowDetachedInference(
  hasExplicitRepository: boolean,
  inferredUrl: string,
  platformRepo: string
) {
  if (hasExplicitRepository) {
    return true;
  }
  const repo = String(platformRepo || '').trim();
  // 平台仓标识必须是 owner/repo 形态；异常形态（如误配完整 URL）视为不可判定，保守关闭
  if (!/^[^/]+\/[^/]+$/.test(repo)) {
    return false;
  }
  // remote 必须是可解析的 git URL 才可与平台仓比较；本地路径 / file:// / 非标准 scp 等
  // 不可解析值一律视为不可判定，保守关闭（否则 isRepoUrlOf 恒 false 会 fail-open 放开短 sha 归因）
  return isFullGitUrl(inferredUrl) && !isRepoUrlOf(inferredUrl, repo);
}

/**
 * 派生上报 commitId：无条件取扫描根（目标仓）git HEAD 真实提交
 * （单仓模式与平台触发 sha 同值，零回归）；取不到回落平台触发 sha
 * （统一 CI 仓的 sha，非目标仓提交，但可溯源流水线）。
 */
function deriveCommitId(targetHeadSha: string, platformSha: string) {
  const headSha = String(targetHeadSha || '').trim();
  const platform = String(platformSha || '').trim();
  return headSha || platform;
}

module.exports = {
  normalizePathInput,
  resolveSourceDir,
  extractCleanGitUrl,
  isFullGitUrl,
  isValidRepoShortName,
  isRepoUrlOf,
  isWithinWorkspace,
  extractHostFromGitUrl,
  resolveGitUrl,
  resolveRefFromGit,
  shouldAllowDetachedInference,
  deriveCommitId
};

export {};
