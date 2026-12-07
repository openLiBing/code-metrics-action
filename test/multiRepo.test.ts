/**
 * 统一 CI 仓多仓批量模式输入派生（src/utils/multiRepo.ts）单测。
 * 覆盖：path 归一化与扫描根派生、repository 两形态（完整 URL / 短写拼 host）、
 * ref 三形态推断链（分支 / tag / commit）、commitId 无条件扫描根 HEAD 派生、git URL 凭证剥离。
 * 全部纯函数，无平台 / git 依赖。
 */
const { test, expect } = require('@jest/globals');
const {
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
} = require('../src/utils/multiRepo');

test('normalizePathInput：path 显式输入归一化后原样返回（空白 trim）', () => {
  expect(normalizePathInput(' source-code ')).toBe('source-code');
  expect(normalizePathInput('build/workspace')).toBe('build/workspace');
});

test('normalizePathInput：./ 与 . 与空白视同未提供（GitCode 注入 action.yml default 的场景）', () => {
  // 2026-12-07 GitCode E2E 实测：GitCode runner 把 action.yml default 注入 INPUT_* env，
  // path 若收到字面量 './' 不应短路「缺省即推断」语义（GitHub 不注入 default）
  expect(normalizePathInput('./')).toBe('');
  expect(normalizePathInput('.')).toBe('');
  expect(normalizePathInput(' . ')).toBe('');
  expect(normalizePathInput('')).toBe('');
  expect(normalizePathInput('   ')).toBe('');
});

test('resolveSourceDir：path 归一化后非空原样返回，缺省回落 ./（单仓既有行为）', () => {
  expect(resolveSourceDir('source-code')).toBe('source-code');
  expect(resolveSourceDir('build/workspace')).toBe('build/workspace');
  expect(resolveSourceDir('')).toBe('./');
  expect(resolveSourceDir('./')).toBe('./'); // 归一化为未提供 → 兜底 './'，行为等价
  expect(resolveSourceDir('  ')).toBe('./');
});

test('isFullGitUrl：完整 URL（scheme:// 与 git@ scp 语法）与 owner/name 短写判定', () => {
  expect(isFullGitUrl('https://gitcode.com/openlibing/repo-a.git')).toBe(true);
  expect(isFullGitUrl('http://gitcode.com/openlibing/repo-a')).toBe(true);
  // 拼接书写避免 gitleaks email-address 规则误报（git@ 主机用户名并非邮箱）
  expect(isFullGitUrl('git' + '@gitcode.com:openlibing/repo-a.git')).toBe(true);
  // 层级更深的地址（GitLab 子组等）同样合法
  expect(isFullGitUrl('https://gitlab.com/group/sub/repo.git')).toBe(true);
  // 带 userinfo 的完整 URL（拼接书写避免 gitleaks 误报）
  expect(isFullGitUrl('https://user:pass' + '@gitcode.com/openlibing/repo-a.git')).toBe(true);
  expect(isFullGitUrl('openlibing/repo-a')).toBe(false);
  expect(isFullGitUrl('repo-a')).toBe(false);
  expect(isFullGitUrl('')).toBe(false);
  // 残缺 URL（无 host / 无 owner/repo 段）必须在入口判非法，避免原样进入上报
  expect(isFullGitUrl('https://')).toBe(false);
  expect(isFullGitUrl('https://gitcode.com/')).toBe(false);
  expect(isFullGitUrl('https://gitcode.com/openlibing')).toBe(false);
  // scp 形态同样要求 owner/repo 两段
  expect(isFullGitUrl('git' + '@gitcode.com:openlibing')).toBe(false);
});

test('isValidRepoShortName：仅接受 owner/name 两段短写（拼错即入口报错）', () => {
  expect(isValidRepoShortName('openlibing/repo-a')).toBe(true);
  expect(isValidRepoShortName('openlibing-test/repo.b')).toBe(true);
  expect(isValidRepoShortName(' owner/name ')).toBe(true);
  expect(isValidRepoShortName('owner')).toBe(false);
  expect(isValidRepoShortName('owner/name/extra')).toBe(false);
  // 段首允许 '.'（GitHub 社区健康文件仓 owner/.github 是真实仓名），但路径写法仍非法
  expect(isValidRepoShortName('owner/.github')).toBe(true);
  expect(isValidRepoShortName('./x')).toBe(false);
  expect(isValidRepoShortName('../x')).toBe(false);
  expect(isValidRepoShortName('https://gitcode.com/o/r.git')).toBe(false);
  expect(isValidRepoShortName('')).toBe(false);
});

test('isRepoUrlOf：判定 git URL 是否指向指定 owner/repo（单仓自扫 vs 多仓目标仓判别）', () => {
  const repo = 'openlibing-test/metrics-a';
  expect(isRepoUrlOf('https://github.com/openlibing-test/metrics-a', repo)).toBe(true);
  expect(isRepoUrlOf('https://github.com/openlibing-test/metrics-a.git', repo)).toBe(true);
  expect(isRepoUrlOf('https://gitcode.com/openlibing-test/metrics-a.git', repo)).toBe(true);
  expect(isRepoUrlOf('ssh://git@gitcode.com/openlibing-test/metrics-a.git', repo)).toBe(true);
  expect(isRepoUrlOf('git@github.com:openlibing-test/metrics-a.git', repo)).toBe(true);
  // 内嵌凭证、大小写、尾部斜杠均不影响判定（拼接书写避免 gitleaks email-address 规则误报）
  expect(isRepoUrlOf('https://user:pass' + '@github.com/OpenLibing-Test/Metrics-A.git', repo)).toBe(true);
  // 不同仓 / 平台上下文缺失
  expect(isRepoUrlOf('https://github.com/openlibing-test/other', repo)).toBe(false);
  expect(isRepoUrlOf('https://github.com/openlibing-test/metrics-a', '')).toBe(false);
  expect(isRepoUrlOf('', repo)).toBe(false);
});

test('shouldAllowDetachedInference：repository 显式 → 允许；remote 与平台仓不同 → 允许；其余保守关闭', () => {
  const platformRepo = 'openlibing-test/security-scan-test';
  // 1. repository 显式提供：多仓模式（即使 remote 缺失或同仓）
  expect(shouldAllowDetachedInference(true, '', '')).toBe(true);
  expect(shouldAllowDetachedInference(true, 'https://gitcode.com/o/r.git', platformRepo)).toBe(true);
  // 2. 插件输入全缺省 + 扫描根 remote 是目标仓（≠ 流水线所在仓）：目标仓模式
  expect(
    shouldAllowDetachedInference(false, 'https://gitcode.com/openlibing/openlibing-cicd.git', platformRepo)
  ).toBe(true);
  // 3. 单仓自扫（remote 即平台仓）：关闭，保证 PR 事件回落平台目标分支
  expect(
    shouldAllowDetachedInference(false, 'https://gitcode.com/openlibing-test/security-scan-test.git', platformRepo)
  ).toBe(false);
  // 4. 任一侧不可判定 → 保守关闭
  expect(shouldAllowDetachedInference(false, '', platformRepo)).toBe(false);
  expect(shouldAllowDetachedInference(false, 'https://gitcode.com/openlibing/openlibing-cicd.git', '')).toBe(false);
  // 平台仓标识非 owner/repo 形态（如误配完整 URL）→ 不可判定，保守关闭
  expect(
    shouldAllowDetachedInference(false, 'https://gitcode.com/openlibing/openlibing-cicd.git', 'https://gitcode.com/o/r')
  ).toBe(false);
  // remote 非标准 git URL（本地路径 / file:// / 非 git@ scp）→ 不可判定，保守关闭（防 fail-open）
  expect(shouldAllowDetachedInference(false, '/ws/repo-a', platformRepo)).toBe(false);
  expect(shouldAllowDetachedInference(false, 'file:///ws/repo-a', platformRepo)).toBe(false);
  expect(shouldAllowDetachedInference(false, 'deploy' + '@gitcode.com:openlibing/repo-a.git', platformRepo)).toBe(
    false
  );
});

test('isWithinWorkspace：扫描根必须在工作区内（防 path: / 或 ../.. 越界扫描）', () => {
  const root = '/ws/workspace';
  expect(isWithinWorkspace('/ws/workspace', root)).toBe(true);
  expect(isWithinWorkspace('/ws/workspace/repo-a', root)).toBe(true);
  expect(isWithinWorkspace('/ws/workspace/a/b', root)).toBe(true);
  // 同前缀兄弟目录不得被前缀匹配误放行
  expect(isWithinWorkspace('/ws/workspace-evil', root)).toBe(false);
  expect(isWithinWorkspace('/ws', root)).toBe(false);
  expect(isWithinWorkspace('/', root)).toBe(false);
});

test('extractHostFromGitUrl：从完整 URL 提取 host（短写拼 host 的依据）', () => {
  expect(extractHostFromGitUrl('https://gitcode.com/openlibing/repo-a.git')).toBe('gitcode.com');
  expect(extractHostFromGitUrl('https://github.com/openlibing-test/repo-b.git/')).toBe('github.com');
  // 自建平台常见 host:port，端口须保留，否则短写拼出的 URL 会指向错误端口
  expect(extractHostFromGitUrl('https://gitcode.example.net:8443/openlibing/repo-a.git')).toBe(
    'gitcode.example.net:8443'
  );
  // 内嵌凭证不影响 host 提取；拼接书写避免 gitleaks 误报
  expect(extractHostFromGitUrl('https://user:pass' + '@gitcode.com/openlibing/repo-a.git')).toBe('gitcode.com');
  expect(extractHostFromGitUrl('git' + '@gitcode.com:openlibing/repo-a.git')).toBe('gitcode.com');
  // 解析失败返回空串，由调用方按平台兜底
  expect(extractHostFromGitUrl('openlibing/repo-a')).toBe('');
  expect(extractHostFromGitUrl('')).toBe('');
});

test('resolveGitUrl：repository 缺省透传扫描根 remote 推断值（单仓既有行为）', () => {
  expect(resolveGitUrl('', 'https://gitcode.com/openlibing/repo-a.git', false)).toBe('https://gitcode.com/openlibing/repo-a.git');
  expect(resolveGitUrl('   ', 'https://gitcode.com/openlibing/repo-a.git', true)).toBe('https://gitcode.com/openlibing/repo-a.git');
});

test('resolveGitUrl：repository 完整 URL 形态（GitCode 形态）剥凭证与尾部斜杠后作为上报值', () => {
  expect(resolveGitUrl('https://gitcode.com/openlibing/repo-a.git', '', false)).toBe('https://gitcode.com/openlibing/repo-a.git');
  // 尾部斜杠归一
  expect(resolveGitUrl('https://gitcode.com/openlibing/repo-a.git/', '', true)).toBe('https://gitcode.com/openlibing/repo-a.git');
  // 内嵌凭证剥除（与推断值同口径）；拼接书写避免 gitleaks 误报
  expect(resolveGitUrl('https://pat' + '@gitcode.com/openlibing/repo-a.git', '', false)).toBe('https://gitcode.com/openlibing/repo-a.git');
});

test('resolveGitUrl：repository 短写形态按扫描根 remote host 拼完整 URL（GitHub checkout 同口径）', () => {
  // remote 推断的 host 可用时优先
  expect(resolveGitUrl('openlibing-test/repo-b', 'https://github.com/openlibing-test/other.git', true)).toBe('https://github.com/openlibing-test/repo-b');
  expect(resolveGitUrl('openlibing/repo-a', 'https://gitcode.com/openlibing/other.git', false)).toBe('https://gitcode.com/openlibing/repo-a');
  // host 带端口时保留端口
  expect(resolveGitUrl('openlibing/repo-a', 'https://gitcode.example.net:8443/openlibing/other.git', false)).toBe(
    'https://gitcode.example.net:8443/openlibing/repo-a'
  );
});

test('resolveGitUrl：短写 + remote 推断失败时按平台上下文兜底 host（GitHub→github.com，否则 gitcode.com）', () => {
  expect(resolveGitUrl('openlibing-test/repo-b', '', true)).toBe('https://github.com/openlibing-test/repo-b');
  expect(resolveGitUrl('openlibing/repo-a', '', false)).toBe('https://gitcode.com/openlibing/repo-a');
  // remote 是无法解析 host 的形态（如本地路径）同样兜底
  expect(resolveGitUrl('openlibing/repo-a', '/some/local/path', false)).toBe('https://gitcode.com/openlibing/repo-a');
});

test('resolveRefFromGit：分支形态优先（abbrev-ref 非字面量 HEAD）', () => {
  expect(resolveRefFromGit('master', '', '', 'main')).toBe('master');
  expect(resolveRefFromGit('feature/x', '', 'abc1234', 'main')).toBe('feature/x');
});

test('resolveRefFromGit：tag 形态（多仓显式模式 + detached + describe --exact-match 命中）', () => {
  expect(resolveRefFromGit('HEAD', 'v1.0.7', '', 'main', true)).toBe('v1.0.7');
});

test('resolveRefFromGit：commit 形态（多仓显式模式 detached 无 tag → 短 sha 归因）', () => {
  // 2026-12-07 E2E 实测：checkout 裸 sha 时旧链路回落平台分支（错值），多仓模式新增短 sha 形态归因
  expect(resolveRefFromGit('HEAD', '', '6e6b19f', 'main', true)).toBe('6e6b19f');
  // tag 与短 sha 同时给出时 tag 优先（推断顺序）
  expect(resolveRefFromGit('HEAD', 'v1.0.7', '6e6b19f', 'main', true)).toBe('v1.0.7');
});

test('resolveRefFromGit：tag 归因不受门控（保持 v1.0.6：detached 有精确 tag 时上报 tag）', () => {
  // v1.0.6 实际逻辑：detached 时 describe --exact-match 命中即用 tag；该行为不能被多仓门控关闭，
  // 否则单仓 tag 触发的扫描会从 tag 名回退为平台分支，属归因回归
  expect(resolveRefFromGit('HEAD', 'v1.0.7', '', 'main')).toBe('v1.0.7');
  expect(resolveRefFromGit('HEAD', 'v1.0.7', '6e6b19f', 'main', false)).toBe('v1.0.7');
});

test('resolveRefFromGit：单仓模式（allowShortSha=false）detached 无 tag 回落平台分支，保持 v1.0.6 行为', () => {
  // GitHub/GitCode pull_request 检出 merge commit（detached、无 tag）：不得把 branchName 静默改为短 sha
  expect(resolveRefFromGit('HEAD', '', '6e6b19f', 'main')).toBe('main');
  expect(resolveRefFromGit('HEAD', '', '6e6b19f', 'main', false)).toBe('main');
});

test('resolveRefFromGit：全空 / 字面量 HEAD 回落平台上下文分支（单仓既有链路保留）', () => {
  expect(resolveRefFromGit('', '', '', 'main')).toBe('main');
  expect(resolveRefFromGit('HEAD', '', '', 'main')).toBe('main');
  // 平台分支也为空（本地 node dist 冒烟场景）
  expect(resolveRefFromGit('HEAD', '', '', '')).toBe('');
  // 多仓模式无 tag/短 sha 时同样回落平台分支
  expect(resolveRefFromGit('HEAD', '', '', 'main', true)).toBe('main');
});

test('deriveCommitId：无条件扫描根真实 HEAD 优先（单仓模式与平台 sha 同值，零回归）', () => {
  expect(deriveCommitId('2c8bad10', 'platformsha')).toBe('2c8bad10');
});

test('deriveCommitId：扫描根 HEAD 取不到回落平台触发 sha', () => {
  expect(deriveCommitId('', 'platformsha')).toBe('platformsha');
  expect(deriveCommitId('   ', 'platformsha')).toBe('platformsha');
  expect(deriveCommitId('', '')).toBe('');
});

test('extractCleanGitUrl：干净 URL 原样返回（含 ssh://git@ 标准用户名保留）', () => {
  expect(extractCleanGitUrl('https://gitcode.com/openlibing/repo-a.git')).toBe('https://gitcode.com/openlibing/repo-a.git');
  // 拼接书写避免 gitleaks email-address 规则误报
  expect(extractCleanGitUrl('ssh://git' + '@gitcode.com:22/openlibing/repo-a.git')).toBe('ssh://git' + '@gitcode.com:22/openlibing/repo-a.git');
  // 空值原样返回空串
  expect(extractCleanGitUrl('')).toBe('');
  expect(extractCleanGitUrl(null as any)).toBe('');
});

test('extractCleanGitUrl：剥除 http(s) URL 内嵌 userinfo（repository 显式输入与推断值同口径）', () => {
  // 拼接书写避免 gitleaks email-address 规则误报（userinfo 用户名并非邮箱）
  expect(extractCleanGitUrl('http://user:pass' + '@gitcode.com/openlibing/repo-a.git')).toBe('http://gitcode.com/openlibing/repo-a.git');
  expect(extractCleanGitUrl('https://pat' + '@gitcode.com/openlibing/repo-b.git')).toBe('https://gitcode.com/openlibing/repo-b.git');
  // 密码含未编码 '@' 时按最后一个 '@' 整段剥除，不得残留 userinfo 片段
  expect(extractCleanGitUrl('https://user:p' + '@ss' + '@gitcode.com/openlibing/repo-a.git')).toBe(
    'https://gitcode.com/openlibing/repo-a.git'
  );
});
