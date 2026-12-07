/**
 * 统一 CI 仓多仓批量模式输入派生（src/utils/multiRepo.ts）单测。
 * 覆盖：扫描根三段派生（显式 / 缺省 basename 派生 / 回落 './'）、git URL 凭证剥离、
 * commitId 双模式派生。全部纯函数，无平台 / git 依赖。
 */
const { test, expect } = require('@jest/globals');
const { resolveSourceDir, extractCleanGitUrl, deriveCommitId } = require('../src/utils/multiRepo');

test('resolveSourceDir：scan-root 显式输入优先级最高（原样返回，目录校验由 main.ts fail-fast）', () => {
  expect(resolveSourceDir('source-code', '')).toBe('source-code');
  expect(resolveSourceDir('build/workspace', 'https://gitcode.com/openlibing/repo-a.git')).toBe('build/workspace');
});

test('resolveSourceDir：scan-root 缺省 + repo-url 非空时派生 basename 去 .git（= 模板 checkout path 仓名约定）', () => {
  expect(resolveSourceDir('', 'https://gitcode.com/openlibing/repo-a.git')).toBe('repo-a');
  // 尾部斜杠：basename 忽略；先 replace 会漏 ".git/"，实现必须先 basename
  expect(resolveSourceDir('', 'https://github.com/openlibing-test/repo-b.git/')).toBe('repo-b');
  // 无 .git 后缀的 URL 同样取 basename
  expect(resolveSourceDir('', 'https://gitcode.com/openlibing/repo-c')).toBe('repo-c');
  // scp 语法（无 scheme）；字符串拼接书写避免 gitleaks email-address 规则误报（git@ 主机用户名并非邮箱）
  expect(resolveSourceDir('', 'git' + '@gitcode.com:openlibing/repo-d.git')).toBe('repo-d');
});

test('resolveSourceDir：scan-root 为 ./ 或 . 时视同未提供（GitCode 注入 action.yml default 的场景，不短路 repo-url 派生）', () => {
  // 2026-12-07 GitCode E2E 实测：GitCode runner 把 action.yml default 注入 INPUT_* env，
  // scan-root 若声明 default './'，未传时收到字面量 './' 会短路派生链（GitHub 不注入 default）
  expect(resolveSourceDir('./', 'https://gitcode.com/openlibing/repo-a.git')).toBe('repo-a');
  expect(resolveSourceDir(' . ', 'https://gitcode.com/openlibing/repo-b.git')).toBe('repo-b');
  // repo-url 也为空时保持单仓既有行为
  expect(resolveSourceDir('./', '')).toBe('./');
});

test('resolveSourceDir：repo-url basename 异常（纯空白 / 空）回落 ./（单仓既有行为）', () => {
  // 裸仓名 / owner-repo 简写按 basename 派生（与完整 URL 同语义），格式约束在 workflow 配置层不在插件层
  expect(resolveSourceDir('', '  ')).toBe('./');
  expect(resolveSourceDir('', '')).toBe('./');
  expect(resolveSourceDir('   ', '   ')).toBe('./');
});

test('resolveSourceDir：输入做 trim 处理（空白等同于未提供）', () => {
  expect(resolveSourceDir('  ', ' https://gitcode.com/openlibing/repo-e.git ')).toBe('repo-e');
});

test('resolveSourceDir：basename 跨平台一致（Windows path.basename 对 URL 正斜杠同样只取末段）', () => {
  expect(resolveSourceDir('', 'https://gitcode.com/openlibing/very/deep/path/repo-f.git')).toBe('repo-f');
});

test('extractCleanGitUrl：干净 URL 原样返回（含 ssh://git@ 标准用户名保留）', () => {
  expect(extractCleanGitUrl('https://gitcode.com/openlibing/repo-a.git')).toBe('https://gitcode.com/openlibing/repo-a.git');
  // 拼接书写避免 gitleaks email-address 规则误报
  expect(extractCleanGitUrl('ssh://git' + '@gitcode.com:22/openlibing/repo-a.git')).toBe('ssh://git' + '@gitcode.com:22/openlibing/repo-a.git');
});

test('extractCleanGitUrl：剥除 http(s) URL 内嵌 userinfo（显式 repo-url 与推断值同口径）', () => {
  // 拼接书写避免 gitleaks email-address 规则误报（userinfo 用户名并非邮箱）
  expect(extractCleanGitUrl('http://user:pass' + '@gitcode.com/openlibing/repo-a.git')).toBe('http://gitcode.com/openlibing/repo-a.git');
  expect(extractCleanGitUrl('https://pat' + '@gitcode.com/openlibing/repo-b.git')).toBe('https://gitcode.com/openlibing/repo-b.git');
});

test('deriveCommitId：repo-url 为空（单仓模式）使用平台触发 sha（既有行为不变）', () => {
  expect(deriveCommitId('', 'deadbeef', 'platformsha')).toBe('platformsha');
  // 空白同样视作未提供
  expect(deriveCommitId('   ', 'deadbeef', 'platformsha')).toBe('platformsha');
});

test('deriveCommitId：repo-url 非空（多仓模式）目标仓 HEAD 优先，取不到回落平台触发 sha', () => {
  expect(deriveCommitId('https://gitcode.com/openlibing/repo-a.git', '2c8bad10', 'platformsha')).toBe('2c8bad10');
  expect(deriveCommitId('https://gitcode.com/openlibing/repo-a.git', '', 'platformsha')).toBe('platformsha');
  expect(deriveCommitId('https://gitcode.com/openlibing/repo-a.git', '   ', 'platformsha')).toBe('platformsha');
});
