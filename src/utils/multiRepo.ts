const path = require('path');

/**
 * 统一 CI 仓多仓批量模式的输入派生（纯函数，供 main.ts 接线与单测覆盖）。
 *
 * 三个新增 action 输入（v1.0.7，全部 optional，缺省时保持单仓既有行为）：
 * - repo-url    ：扫描目标仓的 git URL。非空时上报 gitUrl 使用该值；commitId 优先取扫描目录 git HEAD；
 *                 scan-root 缺省时派生为 basename(repo-url) 去 .git（与模板 checkout path 仓名约定一致）。
 * - repo-branch ：扫描目标仓的分支名。非空时上报 branchName 使用该值，优先于 git 分支推断与平台分支兜底
 *                 （GitCode checkout 检出分支名、GitHub actions/checkout 检出 detached HEAD，双平台推断语义不同）。
 * - scan-root   ：源码扫描根目录。非空时优先级最高（非约定布局才显式覆盖）。
 */

/**
 * 派生扫描根目录：
 * 1. scan-root 非空（'./' 与 '.' 视同未提供，见下方说明）→ 原样返回（显式覆盖，目录存在性校验由调用方 fail-fast）；
 * 2. repo-url 非空  → basename(repo-url) 去 .git 后缀（= 模板 checkout path 仓名约定，零配置）；
 * 3. 两者均空      → './'（单仓既有行为，工作区根）。
 *
 * './' 视同未提供的原因（2026-12-07 GitCode E2E 实测）：GitCode runner 会把 action.yml 声明的
 * default 注入 INPUT_* 环境变量（GitHub 不注入）；若 scan-root 带 default './'，未传该输入时
 * 会收到字面量 './'，短路 repo-url 派生链。'./' 本身就是派生链的兜底值而非有效覆盖值，
 * 归一化后即使平台（或用户残留配置）注入 './' 也不影响派生。action.yml 侧已同步移除 default。
 */
function resolveSourceDir(scanRootInput: string, repoUrlInput: string) {
  const scanRoot = String(scanRootInput || '').trim();
  // './' 与 '.' 是派生链自身的兜底值，显式传入等价于未覆盖
  if (scanRoot && scanRoot !== './' && scanRoot !== '.') {
    return scanRoot;
  }
  const repoUrl = String(repoUrlInput || '').trim();
  if (repoUrl) {
    // 先 basename 再去 .git：basename 会忽略尾部斜杠，先 replace 会对 "xxx.git/" 漏匹配
    const base = path.basename(repoUrl).replace(/\.git$/, '');
    if (base) {
      return base;
    }
  }
  return './';
}

/**
 * 剥除 git URL 中任意 scheme 内嵌的凭证 userinfo（如 http://user:pass@host/），
 * 保留 ssh://git@ 标准用户名。显式传入的 repo-url 与 git remote 推断值统一过此函数，
 * 保证任何进入上报 payload 的 gitUrl 都不含凭证（Ref #45 #66 同款口径）。
 */
function extractCleanGitUrl(url: string) {
  const value = String(url || '');
  return value.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?!git@)[^@/]+@/, '$1');
}

/**
 * 派生上报 commitId：
 * - repo-url 为空（单仓模式）→ 平台触发 sha（既有行为：口径与 CodeQL 上报一致）；
 * - repo-url 非空（多仓模式）→ 目标仓真实 HEAD（扫描目录 git rev-parse 的结果），
 *   取不到（无 .git / 命令失败）回落平台触发 sha（统一 CI 仓的 sha，非目标仓提交，但可溯源流水线）。
 */
function deriveCommitId(repoUrlInput: string, targetHeadSha: string, platformSha: string) {
  const repoUrl = String(repoUrlInput || '').trim();
  const headSha = String(targetHeadSha || '').trim();
  if (!repoUrl) {
    return platformSha;
  }
  return headSha || platformSha;
}

module.exports = { resolveSourceDir, extractCleanGitUrl, deriveCommitId };

export {};
