/**
 * ref → 所属分支解析（src/utils/branchResolver.ts）单测。
 *
 * git 调用全部通过注入的 runner 打桩，覆盖 6 条解析路径与全部降级分支；
 * @actions/core 打桩以断言日志级别（info / warning / debug）。
 */
// CJS 测试文件中 Jest 会自动注入全局 `jest`，从 @jest/globals 再解构同名 const 会触发
// "Identifier 'jest' has already been declared"；tsconfig types 又未含 jest 全局类型（TS2304），
// 因此以别名 jestRef 解构使用（与全局 jest 为同一实现），与 test/uploader.test.ts 保持一致。
const { describe, test, expect, jest: jestRef } = require('@jest/globals');

jestRef.mock('@actions/core', () => ({
  info: jestRef.fn(),
  warning: jestRef.fn(),
  debug: jestRef.fn()
}));

const core = require('@actions/core');

const {
  isSafeRef,
  parseContainingRefs,
  pickBranch,
  stripRemotePrefix,
  resolveDefaultBranch,
  resolveBranchForRef,
  resolveReportedBranch,
  logBranchResolution,
  runGit
} = require('../src/utils/branchResolver');

type Runner = (args: string[], cwd: string) => string;

/** 构造打桩 runner：key = 参数数组 join(' ')，value 为 stdout 或 Error（抛出）。 */
function makeRunner(table: Record<string, string | Error>): Runner {
  return (args: string[]) => {
    const key = args.join(' ');
    if (!Object.prototype.hasOwnProperty.call(table, key)) {
      throw new Error(`unstubbed git call: ${key}`);
    }
    const value = table[key];
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
}

/**
 * 有状态打桩 runner：同一 key 依次返回列表中的值（末项重复使用），用于验证
 * 「浅克隆补历史后重新查询」这类同命令多轮调用的分支。
 */
function sequentialRunner(responses: Record<string, Array<string | Error>>): Runner {
  const counts: Record<string, number> = {};
  return (args: string[]) => {
    const key = args.join(' ');
    const list = responses[key];
    if (!list || list.length === 0) {
      throw new Error(`unstubbed git call: ${key}`);
    }
    const idx = Math.min(counts[key] || 0, list.length - 1);
    counts[key] = (counts[key] || 0) + 1;
    const value = list[idx];
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
}

const CWD = '/ws/repo-a';
const SHA = '47730efd5742287fdc25d9d3b0a1839cb6951f07';

/** for-each-ref 调用参数（与实现保持一致） */
function feReArgs(sha: string): string[] {
  return ['for-each-ref', '--contains', sha, '--format=%(refname) %(objectname)', 'refs/remotes/'];
}

/** 组装 for-each-ref 打桩 key */
function feReKey(sha: string): string {
  return feReArgs(sha).join(' ');
}

describe('isSafeRef', () => {
  test('合法 ref 字符集', () => {
    expect(isSafeRef('master')).toBe(true);
    expect(isSafeRef('v1.0.5')).toBe(true);
    expect(isSafeRef('feat/multi-repo-scan')).toBe(true);
    expect(isSafeRef(SHA)).toBe(true);
    expect(isSafeRef('refs/tags/v1.0.5')).toBe(true);
    expect(isSafeRef('release_202611^0')).toBe(true);
  });

  test('非法 / 危险 ref 拒绝', () => {
    expect(isSafeRef('')).toBe(false);
    expect(isSafeRef('   ')).toBe(false);
    expect(isSafeRef('--upload-pack=evil')).toBe(false);
    expect(isSafeRef('a b')).toBe(false);
    expect(isSafeRef('a;b')).toBe(false);
    expect(isSafeRef('a|b')).toBe(false);
    expect(isSafeRef('a$(whoami)')).toBe(false);
    expect(isSafeRef('a`id`')).toBe(false);
    expect(isSafeRef('a"b')).toBe(false);
  });
});

describe('parseContainingRefs', () => {
  test('解析 origin 分支（name + sha 保序）', () => {
    const stdout = [
      'refs/remotes/origin/master 0e68ebf3a49e468ce6b2a254e2342ff29c7fb4de',
      'refs/remotes/origin/release_security_202611 b0344751aaaa'
    ].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([
      { name: 'master', sha: '0e68ebf3a49e468ce6b2a254e2342ff29c7fb4de' },
      { name: 'release_security_202611', sha: 'b0344751aaaa' }
    ]);
  });

  test('空输入 / 空行 / 畸形行 / 缺 sha 行被忽略', () => {
    expect(parseContainingRefs('')).toEqual([]);
    expect(parseContainingRefs('\n\n  \n')).toEqual([]);
    expect(parseContainingRefs('refs/remotes/origin/master')).toEqual([]);
    expect(parseContainingRefs('garbage-line-with-space')).toEqual([]);
    expect(parseContainingRefs('refs/remotes/origin/master ')).toEqual([]);
  });

  test('origin/HEAD 符号引用不作为候选', () => {
    const stdout = [
      'refs/remotes/origin/HEAD 0e68ebf',
      'refs/remotes/origin/master 0e68ebf'
    ].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'master', sha: '0e68ebf' }]);
  });

  test('仅有非 origin 远程时退化为取该远程分支', () => {
    const stdout = [
      'refs/remotes/upstream/dev abc123',
      'refs/remotes/upstream/main def456'
    ].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([
      { name: 'dev', sha: 'abc123' },
      { name: 'main', sha: 'def456' }
    ]);
  });

  test('origin 与其他远程并存时只取 origin', () => {
    const stdout = [
      'refs/remotes/upstream/dev abc123',
      'refs/remotes/origin/master def456'
    ].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'master', sha: 'def456' }]);
  });

  test('同名分支跨远程去重', () => {
    const stdout = [
      'refs/remotes/origin/master def456',
      'refs/remotes/other/master def456'
    ].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'master', sha: 'def456' }]);
  });

  test('非 refs/remotes 引用与缺 objectname 行被忽略', () => {
    const stdout = [
      'refs/heads/master abc123',
      'refs/tags/v1.0.5 def456',
      'refs/remotes/origin/master '
    ].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([]);
  });

  test('同远程同名引用重复出现时按远程+名去重', () => {
    const stdout = [
      'refs/remotes/origin/master aaa',
      'refs/remotes/origin/master bbb'
    ].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'master', sha: 'aaa' }]);
  });

  test('退化路径下跨远程同名分支二次去重', () => {
    const stdout = [
      'refs/remotes/upstream/dev aaa',
      'refs/remotes/other/dev bbb'
    ].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'dev', sha: 'aaa' }]);
  });
});

describe('pickBranch', () => {
  test('顶端命中且含默认分支 → 默认分支', () => {
    expect(pickBranch(['master', 'release'], ['master', 'release'], 'master')).toEqual({
      branch: 'master',
      source: 'tip-match'
    });
  });

  test('顶端命中但不含默认分支 → 顶端命中里字典序首个', () => {
    expect(pickBranch(['zeta', 'alpha', 'master'], ['zeta', 'alpha'], 'master')).toEqual({
      branch: 'alpha',
      source: 'tip-match'
    });
  });

  test('无顶端命中 → 默认分支包含该提交', () => {
    expect(pickBranch(['master', 'release'], [], 'master')).toEqual({
      branch: 'master',
      source: 'default-branch'
    });
  });

  test('无顶端命中且默认分支不在候选 → 字典序首个', () => {
    expect(pickBranch(['zeta', 'alpha'], [], 'master')).toEqual({
      branch: 'alpha',
      source: 'lexicographic'
    });
  });

  test('候选为空 → null；脏数据被过滤', () => {
    expect(pickBranch([], [], 'master')).toBeNull();
    expect(pickBranch(['  ', ''], [''], '  ')).toBeNull();
  });
});

describe('stripRemotePrefix', () => {
  test('去远程前缀', () => {
    expect(stripRemotePrefix('origin/master')).toBe('master');
    expect(stripRemotePrefix('upstream/release/x')).toBe('release/x');
    expect(stripRemotePrefix('master')).toBe('master');
    expect(stripRemotePrefix('')).toBe('');
  });
});

describe('resolveDefaultBranch', () => {
  test('symbolic-ref 命中 → 去 origin 前缀', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/develop'
    });
    expect(resolveDefaultBranch(CWD, run)).toBe('develop');
  });

  test('symbolic-ref 返回 HEAD 字面量 → 继续探测 master', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': 'HEAD',
      'rev-parse --verify --quiet refs/remotes/origin/master': 'abc'
    });
    expect(resolveDefaultBranch(CWD, run)).toBe('master');
  });

  test('symbolic-ref 失败 → 探测 master', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': 'abc'
    });
    expect(resolveDefaultBranch(CWD, run)).toBe('master');
  });

  test('master 不存在 → 探测 main', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': 'abc'
    });
    expect(resolveDefaultBranch(CWD, run)).toBe('main');
  });

  test('全部失败 → 空串', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    const net = makeRunner({
      'ls-remote --symref origin HEAD': new Error('network'),
      'ls-remote --heads origin': new Error('network')
    });
    expect(resolveDefaultBranch(CWD, run, net)).toBe('');
  });

  test('本地无远程跟踪引用 → ls-remote --symref 取远端 HEAD 指向的分支', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    const net = makeRunner({
      'ls-remote --symref origin HEAD': 'ref: refs/heads/trunk\tHEAD\nabc123\tHEAD'
    });
    expect(resolveDefaultBranch(CWD, run, net)).toBe('trunk');
  });

  test('ls-remote --symref 无 ref 行 → 按远端 heads 列表探测 master/main', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    const net = makeRunner({
      'ls-remote --symref origin HEAD': 'abc\tHEAD',
      'ls-remote --heads origin': 'sha1\trefs/heads/dev\nsha2\trefs/heads/main'
    });
    expect(resolveDefaultBranch(CWD, run, net)).toBe('main');
  });
});

describe('resolveBranchForRef', () => {
  test('ref 为空 → unresolvable，不调用 git', () => {
    const run = jestRef.fn();
    expect(resolveBranchForRef(CWD, '  ', run as unknown as Runner)).toEqual({
      branch: null,
      source: 'unresolvable',
      candidates: [],
      reason: 'ref 为空'
    });
    expect(run).not.toHaveBeenCalled();
  });

  test('ref 含非法字符 → unresolvable，不调用 git（防注入）', () => {
    const run = jestRef.fn();
    const res = resolveBranchForRef(CWD, 'a;rm -rf /', run as unknown as Runner);
    expect(res.source).toBe('unresolvable');
    expect(res.branch).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  test('ref 是本地分支引用 → ref-branch', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/master': 'abc',
      'rev-parse --verify --quiet master^{commit}': 'abc'
    });
    expect(resolveBranchForRef(CWD, 'master', run)).toEqual({
      branch: 'master',
      source: 'ref-branch',
      candidates: []
    });
  });

  test('ref 是远程跟踪分支引用 → ref-branch', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/feat/x': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/feat/x': 'abc',
      'rev-parse --verify --quiet feat/x^{commit}': 'abc'
    });
    expect(resolveBranchForRef(CWD, 'feat/x', run).source).toBe('ref-branch');
  });

  test('引用不存在且无分支引用 → unresolvable', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/nope': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/nope': new Error('not found'),
      'rev-parse --verify --quiet nope^{commit}': new Error('bad revision')
    });
    expect(resolveBranchForRef(CWD, 'nope', run)).toEqual({
      branch: null,
      source: 'unresolvable',
      candidates: [],
      reason: 'ref 无法解析为提交'
    });
  });

  test('分支引用存在但提交解析失败 → 仍按分支名上报', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/master': 'abc',
      'rev-parse --verify --quiet master^{commit}': new Error('bad revision')
    });
    expect(resolveBranchForRef(CWD, 'master', run).source).toBe('ref-branch');
  });

  test('for-each-ref 失败 → unresolvable 并带原因', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': SHA,
      [feReKey(SHA)]: new Error('fatal: bad object')
    });
    const res = resolveBranchForRef(CWD, 'v1.0.5', run);
    expect(res.source).toBe('unresolvable');
    expect(res.reason).toContain('读取远程分支失败');
    expect(res.reason).toContain('fatal: bad object');
  });

  test('tag：无顶端命中 → 默认分支（含候选集）', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: [
        'refs/remotes/origin/master 0e68ebf',
        'refs/remotes/origin/release_security_202611 b034475'
      ].join('\n'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run)).toEqual({
      branch: 'master',
      source: 'default-branch',
      candidates: ['master', 'release_security_202611']
    });
  });

  test('commitId：某分支顶端正好是该提交 → tip-match（默认分支不在顶端集合时取字典序）', () => {
    const run = makeRunner({
      [`rev-parse --verify --quiet refs/heads/${SHA}`]: new Error('not found'),
      [`rev-parse --verify --quiet refs/remotes/origin/${SHA}`]: new Error('not found'),
      [`rev-parse --verify --quiet ${SHA}^{commit}`]: SHA,
      [feReKey(SHA)]: [
        'refs/remotes/origin/master 0e68ebf',
        `refs/remotes/origin/zeta ${SHA}`,
        `refs/remotes/origin/alpha ${SHA}`
      ].join('\n'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, SHA, run)).toEqual({
      branch: 'alpha',
      source: 'tip-match',
      candidates: ['alpha', 'master', 'zeta']
    });
  });

  test('commitId：默认分支顶端命中 → tip-match 取默认分支', () => {
    const run = makeRunner({
      [`rev-parse --verify --quiet refs/heads/${SHA}`]: new Error('not found'),
      [`rev-parse --verify --quiet refs/remotes/origin/${SHA}`]: new Error('not found'),
      [`rev-parse --verify --quiet ${SHA}^{commit}`]: SHA,
      [feReKey(SHA)]: [
        `refs/remotes/origin/master ${SHA}`,
        `refs/remotes/origin/zeta ${SHA}`
      ].join('\n'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, SHA, run)).toEqual({
      branch: 'master',
      source: 'tip-match',
      candidates: ['master', 'zeta']
    });
  });

  test('无包含该提交的远程分支 → 回落默认分支（fallback-default）', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run)).toEqual({
      branch: 'master',
      source: 'fallback-default',
      candidates: [],
      reason: '无包含该提交的远程分支（可能为浅克隆）'
    });
  });

  test('浅克隆：补全历史后 for-each-ref 命中 → 解析所属分支', () => {
    const run = sequentialRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': [new Error('not found')],
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': [new Error('not found')],
      'rev-parse --verify --quiet v1.0.5^{commit}': ['aaa111'],
      [feReKey('aaa111')]: [
        '',
        ['refs/remotes/origin/release_security_202611 b034475', 'refs/remotes/origin/master 0e68ebf'].join('\n')
      ],
      'rev-parse --is-shallow-repository': ['true'],
      'symbolic-ref --short refs/remotes/origin/HEAD': ['origin/master']
    });
    const net = makeRunner({ 'fetch --unshallow --no-tags origin': '' });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net)).toEqual({
      branch: 'master',
      source: 'default-branch',
      candidates: ['master', 'release_security_202611']
    });
  });

  test('浅克隆但补全历史失败 → 回落默认分支（general fallback 原因）', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      'rev-parse --is-shallow-repository': 'true',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const net = makeRunner({ 'fetch --unshallow --no-tags origin': new Error('network down') });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net)).toEqual({
      branch: 'master',
      source: 'fallback-default',
      candidates: [],
      reason: '无包含该提交的远程分支（可能为浅克隆）'
    });
  });

  test('浅克隆补历史成功但仍无候选 → fallback-default（补历史原因）', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      'rev-parse --is-shallow-repository': 'true',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const net = makeRunner({ 'fetch --unshallow --no-tags origin': '' });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net)).toEqual({
      branch: 'master',
      source: 'fallback-default',
      candidates: [],
      reason: '补全历史后仍无包含该提交的远程分支'
    });
  });

  test('浅克隆补历史成功、仍无候选且默认分支不可得 → unresolvable', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      'rev-parse --is-shallow-repository': 'true',
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    const net = makeRunner({
      'fetch --unshallow --no-tags origin': '',
      'ls-remote --symref origin HEAD': new Error('network'),
      'ls-remote --heads origin': new Error('network')
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net)).toEqual({
      branch: null,
      source: 'unresolvable',
      candidates: [],
      reason: '补全历史后仍无包含该提交的远程分支且默认分支不可得'
    });
  });

  test('无候选且默认分支不可得 → unresolvable', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    const net = makeRunner({
      'ls-remote --symref origin HEAD': new Error('network'),
      'ls-remote --heads origin': new Error('network')
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net)).toEqual({
      branch: null,
      source: 'unresolvable',
      candidates: [],
      reason: '无包含该提交的远程分支且默认分支不可得'
    });
  });

  test('非浅克隆且无候选 → 不触发补历史 fetch', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      'rev-parse --is-shallow-repository': 'false',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const net = jestRef.fn();
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner)).toEqual({
      branch: 'master',
      source: 'fallback-default',
      candidates: [],
      reason: '无包含该提交的远程分支（可能为浅克隆）'
    });
    expect(net).not.toHaveBeenCalled();
  });
});

describe('resolveReportedBranch', () => {
  test('解析成功 → 返回分支并打 info', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: 'refs/remotes/origin/master 0e68ebf',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveReportedBranch(CWD, 'v1.0.5', run)).toBe('master');
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining('[branch] ref=v1.0.5 不是分支，已解析为 master')
    );
  });

  test('解析不到但默认分支可得 → 回落默认分支并告警', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': new Error('bad revision'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveReportedBranch(CWD, 'v1.0.5', run)).toBe('master');
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('已回落默认分支 master')
    );
  });

  test('解析不到且默认分支不可得 → 保留原值并告警', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/v1.0.5': new Error('not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': new Error('bad revision'),
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    expect(resolveReportedBranch(CWD, 'v1.0.5', run)).toBe('v1.0.5');
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('保留原值上报（服务端可能提示分支未录入）')
    );
  });

  test('分支形态 → 返回原值且只打 debug', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet refs/heads/master': 'abc',
      'rev-parse --verify --quiet master^{commit}': 'abc'
    });
    expect(resolveReportedBranch(CWD, 'master', run)).toBe('master');
    expect(core.debug).toHaveBeenCalledWith('[branch] ref=master 为分支名，直接上报');
  });
});

describe('runGit', () => {
  test('默认执行器以参数数组调用 git 并去除尾空白', () => {
    const out = runGit(['--version'], process.cwd());
    expect(out).toMatch(/^git version /);
    expect(out).toBe(out.trim());
  });

  test('git 报错（非法子命令）时抛出，由调用方降级', () => {
    expect(() => runGit(['this-subcommand-does-not-exist'], process.cwd())).toThrow();
  });
});

describe('logBranchResolution', () => {
  test('字典序依据文案', () => {
    logBranchResolution('abc1234', {
      branch: 'alpha',
      source: 'lexicographic',
      candidates: ['alpha', 'zeta']
    });
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining('多个分支包含该提交，按字典序取首个；候选：alpha, zeta')
    );
  });

  test('顶端命中依据文案', () => {
    logBranchResolution('abc1234', { branch: 'alpha', source: 'tip-match', candidates: ['alpha'] });
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('依据：分支顶端命中'));
  });

  test('unresolvable 且无分支 → 告警原文', () => {
    logBranchResolution('abc1234', { branch: null, source: 'unresolvable', candidates: [], reason: 'x' });
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('原因：x'));
  });
});

export {};
