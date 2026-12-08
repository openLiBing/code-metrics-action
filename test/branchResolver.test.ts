/**
 * ref → 所属分支解析（src/utils/branchResolver.ts）单测。
 *
 * git 调用全部通过注入的 runner 打桩；@actions/core 打桩以断言日志级别。
 * 网络型调用（fetch / ls-remote）单独注入 netRun：单测内绝不发起真实网络请求。
 */
// CJS 测试文件中 Jest 会自动注入全局 `jest`，从 @jest/globals 再解构同名 const 会触发
// "Identifier 'jest' has already been declared"；tsconfig types 又未含 jest 全局类型（TS2304），
// 因此以别名 jestRef 解构使用（与全局 jest 为同一实现），与 test/uploader.test.ts 保持一致。
const { describe, test, expect, jest: jestRef, beforeEach } = require('@jest/globals');

jestRef.mock('@actions/core', () => ({
  info: jestRef.fn(),
  warning: jestRef.fn(),
  debug: jestRef.fn()
}));

const core = require('@actions/core');

const {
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
  runGit,
  runGitNetwork
} = require('../src/utils/branchResolver');

type Runner = (args: string[], cwd: string) => string;

/** 所有用例的公共桩：远程名与「全量引用列表」（未命中即非分支引用）。 */
const BASE_STUBS: Record<string, string> = {
  remote: 'origin',
  'for-each-ref --format=%(refname) refs/heads/ refs/remotes/': ''
};

/** 构造打桩 runner：key = 参数数组 join(' ')，value 为 stdout 或 Error（抛出）。 */
function makeRunner(table: Record<string, string | Error>): Runner {
  const merged = { ...BASE_STUBS, ...table };
  return (args: string[]) => {
    const key = args.join(' ');
    if (!Object.prototype.hasOwnProperty.call(merged, key)) {
      throw new Error(`unstubbed git call: ${key}`);
    }
    const value = merged[key];
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
}

/** 有状态打桩 runner：同一 key 依次返回列表中的值（末项重复），用于「补历史后重查」。 */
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

/** 网络关闭桩：任何网络型调用都失败（默认分支退化为本地探测）。 */
const NET_DOWN: Runner = (args: string[]) => {
  throw new Error(`network disabled: ${args.join(' ')}`);
};

const CWD = '/ws/repo-a';
const SHA = '47730efd5742287fdc25d9d3b0a1839cb6951f07';

/** for-each-ref --contains 调用参数（分别覆盖远程/本地引用命名空间）。 */
function feReKey(sha: string, namespace = 'refs/remotes/'): string {
  return ['for-each-ref', '--contains', sha, '--format=%(refname) %(objectname)', namespace].join(' ');
}

/** 全量引用列表桩 key。 */
const ALL_REFS_KEY = 'for-each-ref --format=%(refname) refs/heads/ refs/remotes/';

/** 捕获网络 fetch 的参数（断言补历史使用的远程与 refspec）。 */
const netFetchCalls: string[][] = [];

beforeEach(() => {
  jestRef.clearAllMocks();
});

describe('isSafeRef', () => {
  test('合法 ref 字符集（含 git 允许的特殊字符）', () => {
    expect(isSafeRef('master')).toBe(true);
    expect(isSafeRef('v1.0.5')).toBe(true);
    expect(isSafeRef('feat/multi-repo-scan')).toBe(true);
    expect(isSafeRef('release/1.0.x')).toBe(true);
    expect(isSafeRef(SHA)).toBe(true);
    expect(isSafeRef('refs/tags/v1.0.5')).toBe(true);
    // git check-ref-format 允许、且 argv 数组不经 shell，无注入语义
    expect(isSafeRef('a;b')).toBe(true);
    expect(isSafeRef('a|b')).toBe(true);
    expect(isSafeRef('a$(whoami)')).toBe(true);
    expect(isSafeRef('a"b')).toBe(true);
    // git 合法 UTF-8 ref（`git check-ref-format --branch "v1.0.0-发布"` exit 0）必须放行
    expect(isSafeRef('v1.0.0-发布')).toBe(true);
    expect(isSafeRef('功能/多仓扫描')).toBe(true);
  });

  test('非法 / 危险 ref 拒绝', () => {
    expect(isSafeRef('')).toBe(false);
    expect(isSafeRef('   ')).toBe(false);
    expect(isSafeRef('--upload-pack=evil')).toBe(false);
    expect(isSafeRef('a b')).toBe(false);
    expect(isSafeRef('a\tb')).toBe(false);
    // 修订表达式（~ ^ : @{ ..）会把解析目标改成别的提交/文件
    expect(isSafeRef('master~1')).toBe(false);
    expect(isSafeRef('release_202611^0')).toBe(false);
    expect(isSafeRef('v1.0.5:README.md')).toBe(false);
    expect(isSafeRef('master@{1}')).toBe(false);
    expect(isSafeRef('a..b')).toBe(false);
    expect(isSafeRef('master?')).toBe(false);
    expect(isSafeRef('a*b')).toBe(false);
    expect(isSafeRef('a[b')).toBe(false);
    expect(isSafeRef('a\\b')).toBe(false);
    // `]` 是 git 合法字符（check-ref-format 通过），不得与 `[` 一起被误拒
    expect(isSafeRef('a]b')).toBe(true);
    expect(isSafeRef('hotfix/issue-123]')).toBe(true);
    // 不可见 / 双向覆写字符（git 允许，但会破坏日志行结构或做视觉伪装）
    expect(isSafeRef('feat\u2028x')).toBe(false);
    expect(isSafeRef('feat\u202ex')).toBe(false);
    expect(isSafeRef('feat\u200bx')).toBe(false);
    // C1 控制符与其他 Cf 不可见字符（R7 回归）
    expect(isSafeRef('feat\u009bx')).toBe(false);
    expect(isSafeRef('feat\u0085x')).toBe(false);
    expect(isSafeRef('feat\u061cx')).toBe(false);
    expect(isSafeRef('feat\u3164x')).toBe(false);
    expect(isSafeRef('feat\u206ax')).toBe(false);
    expect(isSafeRef('feat\u0600x')).toBe(false);
    expect(isSafeRef('feat\ufff9x')).toBe(false);
    expect(isSafeRef('feat\ufe0fx')).toBe(false);
    expect(isSafeRef(`feat${String.fromCodePoint(0xe0100)}x`)).toBe(false);
    expect(isSafeRef(`feat${String.fromCodePoint(0xe0041)}x`)).toBe(false);
    // Unicode 空白分隔符（git 允许但属空白，R7 回归）
    expect(isSafeRef('feat\u00a0x')).toBe(false);
    expect(isSafeRef('feat\u2003x')).toBe(false);
    expect(isSafeRef('feat\u3000x')).toBe(false);
    // 单段上限 255 字节（文件系统 NAME_MAX），整串无总长限制 → 多段长 ref 合法
    expect(isSafeRef('发'.repeat(100))).toBe(false);
    expect(isSafeRef('发'.repeat(80))).toBe(true);
    expect(isSafeRef(`${'a'.repeat(100)}/${'b'.repeat(100)}/${'c'.repeat(100)}`)).toBe(true);
    expect(isSafeRef('a'.repeat(300))).toBe(false);
    expect(isSafeRef('@')).toBe(false);
    // 结构非法
    expect(isSafeRef('/master')).toBe(false);
    expect(isSafeRef('master/')).toBe(false);
    expect(isSafeRef('a//b')).toBe(false);
    expect(isSafeRef('.hidden')).toBe(false);
    expect(isSafeRef('feat/.hidden')).toBe(false);
    expect(isSafeRef('master.')).toBe(false);
    expect(isSafeRef('master.lock')).toBe(false);
    expect(isSafeRef('foo.lock/bar')).toBe(false);
    // `.lock` 只在段尾构成非法，段内子串合法（git 真值：a.lockx/b、a.locks/b 均 ACCEPT）
    expect(isSafeRef('release.lockx')).toBe(true);
    expect(isSafeRef('a.locks/b')).toBe(true);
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
    const stdout = ['refs/remotes/origin/HEAD 0e68ebf', 'refs/remotes/origin/master 0e68ebf'].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'master', sha: '0e68ebf' }]);
  });

  test('仅有非 origin 远程时退化为取该远程分支', () => {
    const stdout = ['refs/remotes/upstream/dev abc123', 'refs/remotes/upstream/main def456'].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([
      { name: 'dev', sha: 'abc123' },
      { name: 'main', sha: 'def456' }
    ]);
  });

  test('origin 与其他远程并存时只取 origin', () => {
    const stdout = ['refs/remotes/upstream/dev abc123', 'refs/remotes/origin/master def456'].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'master', sha: 'def456' }]);
  });

  test('同名分支跨远程去重', () => {
    const stdout = ['refs/remotes/origin/master def456', 'refs/remotes/other/master def456'].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'master', sha: 'def456' }]);
  });

  test('refs/tags 行被忽略；refs/heads 仅在无远程候选时作为退化来源', () => {
    const stdout = ['refs/heads/master abc123', 'refs/tags/v1.0.5 def456', 'refs/remotes/origin/master '].join(
      '\n'
    );
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'master', sha: 'abc123' }]);
  });

  test('同远程同名引用重复出现时按远程+名去重', () => {
    const stdout = ['refs/remotes/origin/master aaa', 'refs/remotes/origin/master bbb'].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'master', sha: 'aaa' }]);
  });

  test('退化路径下跨远程同名分支二次去重', () => {
    const stdout = ['refs/remotes/upstream/dev aaa', 'refs/remotes/other/dev bbb'].join('\n');
    expect(parseContainingRefs(stdout)).toEqual([{ name: 'dev', sha: 'aaa' }]);
  });

  test('已知远程名含 / 时按最长前缀剥离', () => {
    const stdout = ['refs/remotes/team/fork/main abc123'].join('\n');
    expect(parseContainingRefs(stdout, 'team/fork', ['team/fork', 'upstream'])).toEqual([
      { name: 'main', sha: 'abc123' }
    ]);
  });

  test('传入远程名列表时不匹配任何远程的行被丢弃', () => {
    const stdout = ['refs/remotes/other/main abc123'].join('\n');
    expect(parseContainingRefs(stdout, 'team/fork', ['team/fork'])).toEqual([]);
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

  test('指定远程名时按最长前缀剥离（远程名本身可含 /）', () => {
    expect(stripRemotePrefix('team/fork/main', 'team/fork')).toBe('main');
    // 名字不带该前缀时原样返回，避免把本地分支误切
    expect(stripRemotePrefix('feature/x', 'origin')).toBe('feature/x');
  });
});

describe('isSafeRemoteName', () => {
  test('远程名白名单（防 --upload-pack 之类的选项注入）', () => {
    expect(isSafeRemoteName('origin')).toBe(true);
    // git 允许远程名含 /，不能因为「名字像分支」就拒绝
    expect(isSafeRemoteName('team/fork')).toBe(true);
    expect(isSafeRemoteName('--upload-pack=evil')).toBe(false);
    expect(isSafeRemoteName('')).toBe(false);
    expect(isSafeRemoteName('a b')).toBe(false);
  });
});

describe('resolveDefaultBranch', () => {
  test('origin/HEAD 命中 → 零网络直接返回', () => {
    const run = makeRunner({ 'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/develop' });
    const net = jestRef.fn();
    expect(resolveDefaultBranch(CWD, run, net as unknown as Runner)).toBe('develop');
    expect(net).not.toHaveBeenCalled();
  });

  test('origin/HEAD 为 HEAD 字面量 → 以远端 HEAD 指向为准（避免残留分支误判）', () => {
    const run = makeRunner({ 'symbolic-ref --short refs/remotes/origin/HEAD': 'HEAD' });
    const net = makeRunner({ 'ls-remote --symref -- origin HEAD': 'ref: refs/heads/trunk\tHEAD\nabc\tHEAD' });
    expect(resolveDefaultBranch(CWD, run, net)).toBe('trunk');
  });

  test('无 origin/HEAD 且远端不可达 → 本地探测 master', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': 'abc'
    });
    expect(resolveDefaultBranch(CWD, run, NET_DOWN)).toBe('master');
  });

  test('master 不存在 → 本地探测 main', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': 'abc'
    });
    expect(resolveDefaultBranch(CWD, run, NET_DOWN)).toBe('main');
  });

  test('本地无任何远程跟踪引用 → ls-remote --heads 里挑 master/main', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    const net = makeRunner({
      'ls-remote --symref -- origin HEAD': 'abc\tHEAD',
      'ls-remote --heads origin': 'sha1\trefs/heads/dev\nsha2\trefs/heads/main'
    });
    expect(resolveDefaultBranch(CWD, run, net)).toBe('main');
  });

  test('全部探测失败 → 空串（fail-open）', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    const net = makeRunner({
      'ls-remote --symref -- origin HEAD': new Error('network'),
      'ls-remote --heads origin': new Error('network')
    });
    expect(resolveDefaultBranch(CWD, run, net)).toBe('');
  });
});

describe('resolveBranchForRef', () => {
  test('ref 为空 → unresolvable，不调用 git', () => {
    const run = jestRef.fn();
    expect(resolveBranchForRef(CWD, '  ', run as unknown as Runner, NET_DOWN)).toEqual({
      branch: null,
      source: 'unresolvable',
      candidates: [],
      reason: 'ref 为空'
    });
    expect(run).not.toHaveBeenCalled();
  });

  test('ref 含非法字符 → unresolvable，不调用 git', () => {
    const run = jestRef.fn();
    const res = resolveBranchForRef(CWD, 'master~1', run as unknown as Runner, NET_DOWN);
    expect(res.source).toBe('unresolvable');
    expect(res.branch).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  test('ref 是本地分支引用 → ref-branch', () => {
    const run = makeRunner({
      [ALL_REFS_KEY]: 'refs/heads/master\nrefs/remotes/origin/master',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'master', run, NET_DOWN)).toEqual({
      branch: 'master',
      source: 'ref-branch',
      candidates: []
    });
  });

  test('ref 是其它远程的跟踪分支 → 归一去掉远程前缀', () => {
    const run = makeRunner({
      remote: 'upstream',
      [ALL_REFS_KEY]: 'refs/remotes/upstream/release/x',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'upstream/release/x', run, NET_DOWN).branch).toBe('release/x');
  });

  test('ref 形如 origin/x 且存在该远程跟踪引用 → 归一为 x', () => {
    const run = makeRunner({
      [ALL_REFS_KEY]: 'refs/remotes/origin/feat/x',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'origin/feat/x', run, NET_DOWN)).toEqual({
      branch: 'feat/x',
      source: 'ref-branch',
      candidates: []
    });
  });

  test('引用不存在 → 回落默认分支（带失败原因）', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet nope^{commit}': new Error('bad revision'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'nope', run, NET_DOWN)).toEqual({
      branch: 'master',
      source: 'fallback-default',
      candidates: [],
      reason: 'ref 无法解析为提交'
    });
  });

  test('for-each-ref 失败 → 回落默认分支并带原因与提交', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': SHA,
      [feReKey(SHA)]: new Error('fatal: bad object'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const res = resolveBranchForRef(CWD, 'v1.0.5', run, NET_DOWN);
    expect(res.source).toBe('fallback-default');
    expect(res.branch).toBe('master');
    expect(res.commit).toBe(SHA);
    expect(res.reason).toContain('读取分支引用失败');
    expect(res.reason).toContain('fatal: bad object');
  });

  test('tag：无顶端命中 → 默认分支（含候选集与 commit）', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: [
        'refs/remotes/origin/master 0e68ebf',
        'refs/remotes/origin/release_security_202611 b034475'
      ].join('\n'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, NET_DOWN)).toEqual({
      branch: 'master',
      source: 'default-branch',
      candidates: ['master', 'release_security_202611'],
      commit: 'aaa111'
    });
  });

  test('commitId：某分支顶端正好是该提交 → tip-match（默认分支不在顶端集合时取字典序）', () => {
    const run = makeRunner({
      [`rev-parse --verify --quiet ${SHA}^{commit}`]: SHA,
      [feReKey(SHA)]: [
        'refs/remotes/origin/master 0e68ebf',
        `refs/remotes/origin/zeta ${SHA}`,
        `refs/remotes/origin/alpha ${SHA}`
      ].join('\n'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, SHA, run, NET_DOWN)).toEqual({
      branch: 'alpha',
      source: 'tip-match',
      candidates: ['alpha', 'master', 'zeta'],
      commit: SHA
    });
  });

  test('commitId：默认分支顶端命中 → tip-match 取默认分支', () => {
    const run = makeRunner({
      [`rev-parse --verify --quiet ${SHA}^{commit}`]: SHA,
      [feReKey(SHA)]: [`refs/remotes/origin/master ${SHA}`, `refs/remotes/origin/zeta ${SHA}`].join('\n'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, SHA, run, NET_DOWN).branch).toBe('master');
  });

  test('无远程跟踪引用 → 退化为本地分支（refs/heads）', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      [feReKey('aaa111', 'refs/heads/')]: 'refs/heads/local-dev aaa111',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, NET_DOWN)).toEqual({
      branch: 'local-dev',
      source: 'tip-match',
      candidates: ['local-dev'],
      commit: 'aaa111'
    });
  });

  test('无包含该提交的分支引用 → 回落默认分支（fallback-default）', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      [feReKey('aaa111', 'refs/heads/')]: '',
      'rev-parse --is-shallow-repository': 'false',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, NET_DOWN)).toEqual({
      branch: 'master',
      source: 'fallback-default',
      candidates: [],
      commit: 'aaa111',
      reason: '无包含该提交的分支引用（浅克隆补历史未取得或远端不可达）'
    });
  });

  test('浅克隆：显式 refspec 补全历史后命中 → 解析所属分支', () => {
    const run = sequentialRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': ['aaa111'],
      [feReKey('aaa111')]: [
        '',
        ['refs/remotes/origin/release_security_202611 b034475', 'refs/remotes/origin/master 0e68ebf'].join('\n')
      ],
      // 首次查远程为空后会退化为本地分支，同样为空
      [feReKey('aaa111', 'refs/heads/')]: [''],
      'rev-parse --is-shallow-repository': ['true'],
      'symbolic-ref --short refs/remotes/origin/HEAD': ['origin/master']
    });
    const net = jestRef.fn(() => '');
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner)).toEqual({
      branch: 'master',
      source: 'default-branch',
      candidates: ['master', 'release_security_202611'],
      commit: 'aaa111'
    });
    // 单 ref 浅克隆必须显式给出 heads refspec，否则补完仍无远程分支引用
    expect(net).toHaveBeenCalledWith(
      [
        'fetch',
        '--unshallow',
        '--no-tags',
        '--no-write-fetch-head',
        'origin',
        '+refs/heads/*:refs/remotes/origin/*'
      ],
      CWD
    );
  });

  test('浅克隆但补历史失败 → 回落默认分支', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      [feReKey('aaa111', 'refs/heads/')]: '',
      'rev-parse --is-shallow-repository': 'true',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const net = jestRef.fn(() => {
      throw new Error('network down');
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner)).toEqual({
      branch: 'master',
      source: 'fallback-default',
      candidates: [],
      commit: 'aaa111',
      degraded: true,
      reason: '无包含该提交的分支引用（浅克隆补历史未取得或远端不可达）'
    });
  });

  test('浅克隆补历史后重查抛错 → 仍走降级', () => {
    const run = sequentialRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': ['aaa111'],
      [feReKey('aaa111')]: ['', new Error('fatal: bad object')],
      [feReKey('aaa111', 'refs/heads/')]: [''],
      'rev-parse --is-shallow-repository': ['true'],
      'symbolic-ref --short refs/remotes/origin/HEAD': ['origin/master']
    });
    const net = jestRef.fn(() => '');
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner).source).toBe('fallback-default');
  });

  test('无候选且默认分支不可得 → unresolvable', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      [feReKey('aaa111', 'refs/heads/')]: '',
      'rev-parse --is-shallow-repository': 'false',
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, NET_DOWN)).toEqual({
      branch: null,
      source: 'unresolvable',
      candidates: [],
      commit: 'aaa111',
      reason: '无包含该提交的分支引用且默认分支不可得'
    });
  });

  test('非浅克隆且无候选 → 不触发补历史 fetch', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      [feReKey('aaa111', 'refs/heads/')]: '',
      'rev-parse --is-shallow-repository': 'false',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const net = jestRef.fn();
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner).source).toBe('fallback-default');
    expect(net).not.toHaveBeenCalled();
  });

  test('浅克隆判定退化到 .git/shallow 探测：存在 → 视为浅克隆', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: 'refs/remotes/origin/master 0e68ebf',
      'rev-parse --is-shallow-repository': new Error('unknown option'),
      'rev-parse --git-dir': '.git',
      'rev-parse --verify --quiet .git/shallow': 'abc',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const net = jestRef.fn(() => '');
    // 有候选但无顶端命中 → 仍补一次历史（候选集可能不完整）
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner).branch).toBe('master');
    expect(net).toHaveBeenCalled();
  });

  test('git-dir 为空 → 判定为非浅克隆，不补历史', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: 'refs/remotes/origin/master 0e68ebf',
      'rev-parse --is-shallow-repository': new Error('unknown option'),
      'rev-parse --git-dir': '',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const net = jestRef.fn();
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner).branch).toBe('master');
    expect(net).not.toHaveBeenCalled();
  });

  test('默认分支可预取传入 → 跳过重复探测', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: 'refs/remotes/origin/master 0e68ebf'
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, NET_DOWN, 'master').branch).toBe('master');
  });

  test('远程名列表读取失败 → 退回默认 origin 语义', () => {
    const run = makeRunner({
      remote: new Error('git not found'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: 'refs/remotes/origin/master 0e68ebf',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, NET_DOWN).branch).toBe('master');
  });

  test('远程名读取失败时仍能识别 origin 跟踪分支（兼容路径）', () => {
    const run = makeRunner({
      remote: new Error('git not found'),
      [ALL_REFS_KEY]: 'refs/remotes/origin/feat/x',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'feat/x', run, NET_DOWN)).toEqual({
      branch: 'feat/x',
      source: 'ref-branch',
      candidates: []
    });
  });

  test('引用列表读取失败 → 按非分支处理并继续解析', () => {
    const run = makeRunner({
      [ALL_REFS_KEY]: new Error('fatal: bad ref'),
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: 'refs/remotes/origin/master 0e68ebf',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, NET_DOWN).branch).toBe('master');
  });
});

describe('resolveReportedBranch / WithMeta', () => {
  test('解析成功 → 返回分支、提交并打 info', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: 'refs/remotes/origin/master 0e68ebf',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveReportedBranchWithMeta(CWD, 'v1.0.5', run, NET_DOWN)).toEqual({
      branch: 'master',
      commit: 'aaa111'
    });
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining('[branch] ref=v1.0.5 不是分支，已解析为 master')
    );
  });

  test('resolveReportedBranch 兼容旧调用：只返回 branchName', () => {
    const run = makeRunner({
      [ALL_REFS_KEY]: 'refs/heads/master',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveReportedBranch(CWD, 'master', run, NET_DOWN)).toBe('master');
    expect(core.debug).toHaveBeenCalledWith('[branch] ref=master 为分支名，直接上报');
  });

  test('解析不到但默认分支可得 → 回落默认分支并告警', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': new Error('bad revision'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveReportedBranch(CWD, 'v1.0.5', run, NET_DOWN)).toBe('master');
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('已回落默认分支 master'));
  });

  test('解析不到且默认分支不可得 → 保留原值并告警', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': new Error('bad revision'),
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': new Error('not found'),
      'rev-parse --verify --quiet refs/remotes/origin/main': new Error('not found')
    });
    expect(resolveReportedBranch(CWD, 'v1.0.5', run, NET_DOWN)).toBe('v1.0.5');
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('保留原值上报（服务端可能提示分支未录入）')
    );
  });

  test('未解析出提交时 meta.commit 为 null', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': new Error('bad revision'),
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    expect(resolveReportedBranchWithMeta(CWD, 'v1.0.5', run, NET_DOWN).commit).toBeNull();
  });

  test('多个远程时优先当前分支 upstream 远程（ref 归一与顶端提交同源）', () => {
    const run = makeRunner({
      remote: 'origin\nupstream',
      'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': 'upstream/master',
      [ALL_REFS_KEY]: 'refs/remotes/upstream/master',
      'rev-parse --verify --quiet refs/remotes/upstream/master^{commit}': 'aaa111'
    });
    expect(resolveBranchForRef(CWD, 'master', run, NET_DOWN)).toEqual({
      branch: 'master',
      source: 'ref-branch',
      candidates: [],
      commit: 'aaa111'
    });
  });

  test('无远程时按 origin 语义解析', () => {
    const run = makeRunner({
      remote: '',
      [ALL_REFS_KEY]: 'refs/heads/master',
      'rev-parse --verify --quiet refs/heads/master^{commit}': 'bbb222'
    });
    const res = resolveBranchForRef(CWD, 'master', run, NET_DOWN);
    expect(res.branch).toBe('master');
    expect(res.commit).toBe('bbb222');
  });

  test('有多个远程但无 upstream 且无 origin → 取第一个远程', () => {
    const run = makeRunner({
      remote: 'aaa\nbbb',
      'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
      [ALL_REFS_KEY]: 'refs/remotes/aaa/master',
      'rev-parse --verify --quiet refs/remotes/aaa/master^{commit}': new Error('not local')
    });
    expect(resolveBranchForRef(CWD, 'master', run, NET_DOWN).branch).toBe('master');
  });

  test('git 输出超限（ENOBUFS）→ 先告警再抛错', () => {
    jestRef.resetModules();
    jestRef.doMock('child_process', () => ({
      execFileSync: () => {
        const err: any = new Error('spawnSync git ENOBUFS');
        err.code = 'ENOBUFS';
        throw err;
      }
    }));
    try {
      const fresh = require('../src/utils/branchResolver');
      const freshCore = require('@actions/core');
      expect(() => fresh.runGit(['for-each-ref'], CWD)).toThrow(/ENOBUFS/);
      expect(freshCore.warning).toHaveBeenCalledWith(expect.stringContaining('输出超过 32MB 上限'));
    } finally {
      jestRef.dontMock('child_process');
      jestRef.resetModules();
    }
  });

  test('分支 ref 不触发默认分支探测（惰性求值，零网络调用）', () => {
    const run = makeRunner({ [ALL_REFS_KEY]: 'refs/heads/master' });
    const net = jestRef.fn(() => {
      throw new Error('network must not be called for branch ref');
    });
    expect(resolveReportedBranchWithMeta(CWD, 'master', run, net as unknown as Runner)).toEqual({
      branch: 'master',
      commit: null
    });
    expect(net).not.toHaveBeenCalled();
  });

  test('浅克隆补历史失败 → 仍归因但标记 degraded 并降级为 warning', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: 'refs/remotes/origin/release 0e68ebf\nrefs/remotes/origin/master 0e68ebf',
      'rev-parse --is-shallow-repository': 'true',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const net = jestRef.fn(() => {
      throw new Error('network down');
    });
    const res = resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner);
    expect(res.branch).toBe('master');
    expect(res.degraded).toBe(true);
    expect(resolveReportedBranchWithMeta(CWD, 'v1.0.5', run, net as unknown as Runner).branch).toBe(
      'master'
    );
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('浅克隆补历史失败'));
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('候选集可能不完整'));
  });

  test('补历史后重查失败 → 沿用补前候选并告警、标记 degraded', () => {
    const run = sequentialRunner({
      remote: ['origin'],
      [ALL_REFS_KEY]: [''],
      'rev-parse --verify --quiet v1.0.5^{commit}': ['aaa111'],
      [feReKey('aaa111')]: ['refs/remotes/origin/master 0e68ebf', new Error('bad object')],
      'rev-parse --is-shallow-repository': ['true'],
      'symbolic-ref --short refs/remotes/origin/HEAD': ['origin/master']
    });
    const net = jestRef.fn(() => '');
    const res = resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner);
    expect(res.branch).toBe('master');
    expect(res.degraded).toBe(true);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('补历史后重查包含分支失败')
    );
  });

  test('浅克隆补历史成功 → 不标记 degraded、不打告警', () => {
    const run = sequentialRunner({
      remote: ['origin'],
      [ALL_REFS_KEY]: [''],
      'rev-parse --verify --quiet v1.0.5^{commit}': ['aaa111'],
      [feReKey('aaa111')]: [
        'refs/remotes/origin/release 0e68ebf',
        'refs/remotes/origin/master 0e68ebf'
      ],
      'rev-parse --is-shallow-repository': ['true'],
      'symbolic-ref --short refs/remotes/origin/HEAD': ['origin/master']
    });
    const net = jestRef.fn(() => '');
    const res = resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner);
    expect(res.branch).toBe('master');
    expect(res.degraded).toBeUndefined();
    expect(core.warning).not.toHaveBeenCalled();
  });
});

describe('runGit', () => {
  test('默认执行器以参数数组调用 git 并去除尾空白', () => {
    const out = runGit(['--version'], process.cwd());
    expect(out).toMatch(/^git version /);
    expect(out).toBe(out.trim());
  });

  test('网络执行器同样以参数数组调用 git（关闭交互凭证提示）', () => {
    expect(runGitNetwork(['--version'], process.cwd())).toMatch(/^git version /);
  });

  test('git 报错（非法子命令）时抛出，由调用方降级', () => {
    expect(() => runGit(['this-subcommand-does-not-exist'], process.cwd())).toThrow();
    expect(() => runGitNetwork(['this-subcommand-does-not-exist'], process.cwd())).toThrow();
  });
});

describe('logBranchResolution', () => {
  test('字典序依据文案（含候选）', () => {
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

  test('fallback-default 文案带原因', () => {
    logBranchResolution('abc1234', {
      branch: 'master',
      source: 'fallback-default',
      candidates: [],
      reason: '浅克隆'
    });
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('已回落默认分支 master'));
  });

  test('候选过多时截断展示并给出总数', () => {
    const many = Array.from({ length: 15 }, (_, i) => `b${i}`);
    logBranchResolution('abc1234', { branch: 'b0', source: 'lexicographic', candidates: many });
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('等 15 个'));
  });

  test('候选为空时文案不含候选段', () => {
    logBranchResolution('abc1234', { branch: 'master', source: 'default-branch', candidates: [] });
    const msg = (core.info as any).mock.calls[0][0] as string;
    expect(msg).toContain('依据：默认分支包含该提交');
    expect(msg).not.toContain('候选');
  });

  test('unresolvable 且无分支 → 告警原文（原因经 sanitize 折叠换行）', () => {
    logBranchResolution('abc1234', {
      branch: null,
      source: 'unresolvable',
      candidates: [],
      reason: 'line1\nline2'
    });
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('原因：line1 line2'));
  });

  test('ref 中的换行/控制字符在日志里被折叠', () => {
    logBranchResolution('bad\nref', { branch: null, source: 'unresolvable', candidates: [], reason: 'x' });
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('ref=bad ref'));
  });
});

describe('多远程选择、远程名白名单与降级上报', () => {
  test('selectRemote：唯一远程直接返回，不查 @{upstream}', () => {
    const run = jestRef.fn();
    expect(selectRemote(CWD, run as unknown as Runner, ['upstream'])).toBe('upstream');
    expect(run).not.toHaveBeenCalled();
  });

  test('selectRemote：@{upstream} 含远程名时按最长前缀匹配', () => {
    const run = makeRunner({
      'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': 'team/fork/main'
    });
    expect(selectRemote(CWD, run, ['origin', 'team', 'team/fork'])).toBe('team/fork');
  });

  test('selectRemote：无 upstream 时优先 origin，再退第一个远程', () => {
    const noUpstream = makeRunner({
      'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('detached')
    });
    expect(selectRemote(CWD, noUpstream, ['team', 'origin'])).toBe('origin');
    expect(selectRemote(CWD, noUpstream, ['team', 'fork'])).toBe('team');
  });

  test('非法远程名被丢弃，不会出现在任何 git 参数里', () => {
    const calls: string[] = [];
    const run = (args: string[]): string => {
      calls.push(args.join(' '));
      const key = args.join(' ');
      if (key === 'remote') {
        return 'origin\n--upload-pack=evil\n';
      }
      if (key === ALL_REFS_KEY) {
        return 'refs/heads/master';
      }
      throw new Error(`unstubbed git call: ${key}`);
    };
    expect(resolveBranchForRef(CWD, 'master', run as Runner, NET_DOWN).source).toBe('ref-branch');
    expect(calls.some((item) => item.indexOf('evil') >= 0)).toBe(false);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('忽略非法远程名'));
  });

  test('ref 带非选定远程前缀时，顶端提交按命中远程取（同源自检可用）', () => {
    const run = makeRunner({
      remote: 'origin\nupstream',
      'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': 'origin/master',
      [ALL_REFS_KEY]: 'refs/remotes/upstream/feat',
      'rev-parse --verify --quiet refs/remotes/upstream/feat^{commit}': SHA
    });
    expect(resolveBranchForRef(CWD, 'upstream/feat', run, NET_DOWN)).toEqual({
      branch: 'feat',
      source: 'ref-branch',
      candidates: [],
      commit: SHA
    });
  });

  test('老版本 git 不认 --no-write-fetch-head 时去掉该选项重试一次', () => {
    const run = makeRunner({
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      [feReKey('aaa111', 'refs/heads/')]: '',
      'rev-parse --is-shallow-repository': 'true',
      'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/master'
    });
    const net = jestRef.fn((args: string[]) => {
      if (args.indexOf('--no-write-fetch-head') >= 0) {
        throw new Error("error: unknown option 'no-write-fetch-head'");
      }
      return '';
    });
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, net as unknown as Runner).source).toBe(
      'fallback-default'
    );
    expect(net).toHaveBeenCalledTimes(2);
    expect(net.mock.calls[1][0]).toEqual([
      'fetch',
      '--unshallow',
      '--no-tags',
      'origin',
      '+refs/heads/*:refs/remotes/origin/*'
    ]);
  });

  test('非 origin 远程补历史时使用该远程的 refspec', () => {
    const run = makeRunner({
      remote: 'upstream',
      'rev-parse --verify --quiet v1.0.5^{commit}': 'aaa111',
      [feReKey('aaa111')]: '',
      [feReKey('aaa111', 'refs/heads/')]: '',
      'rev-parse --is-shallow-repository': 'true',
      'symbolic-ref --short refs/remotes/upstream/HEAD': 'upstream/master'
    });
    const net = makeRunner({});
    netFetchCalls.length = 0;
    const netTraced: Runner = (args, cwd) => {
      if (args[0] === 'fetch') {
        netFetchCalls.push(args);
        return '';
      }
      return net(args, cwd);
    };
    expect(resolveBranchForRef(CWD, 'v1.0.5', run, netTraced).source).toBe('fallback-default');
    expect(netFetchCalls).toEqual([
      [
        'fetch',
        '--unshallow',
        '--no-tags',
        '--no-write-fetch-head',
        'upstream',
        '+refs/heads/*:refs/remotes/upstream/*'
      ]
    ]);
  });

  test('ref 带远程前缀且本地存在同名分支时，顶端提交按远程跟踪分支取', () => {
    // 本地 refs/heads/feat 打桩成另一个提交：若仍「本地优先」就会拿到 staleSha 而失败，
    // 锁死 remoteFirst 行为（不打桩会被 try/catch 吞掉并回落，属于假绿）。
    const staleSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const run = makeRunner({
      remote: 'origin\nupstream',
      'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': 'origin/master',
      [ALL_REFS_KEY]: 'refs/remotes/upstream/feat',
      'rev-parse --verify --quiet refs/heads/feat^{commit}': staleSha,
      'rev-parse --verify --quiet refs/remotes/origin/feat^{commit}': new Error('missing'),
      'rev-parse --verify --quiet refs/remotes/upstream/feat^{commit}': SHA
    });
    expect(resolveBranchForRef(CWD, 'upstream/feat', run, NET_DOWN)).toEqual({
      branch: 'feat',
      source: 'ref-branch',
      candidates: [],
      commit: SHA
    });
  });

  test('远端返回的默认分支名不合法时忽略（不写进上报值）', () => {
    const run = makeRunner({
      'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symbolic ref'),
      'rev-parse --verify --quiet refs/remotes/origin/master': 'abc'
    });
    const net = makeRunner({
      'ls-remote --symref -- origin HEAD': 'ref: refs/heads/bad\u0001name\tHEAD'
    });
    expect(resolveDefaultBranch(CWD, run, net)).toBe('master');
  });

  test('fallbackReportedBranch：优先平台分支，否则剥凭证后的原值', () => {
    expect(fallbackReportedBranch('v1.0.5', 'master')).toBe('master');
    expect(fallbackReportedBranch('bad\nref', '')).toBe('bad ref');
    expect(fallbackReportedBranch('bad\tref', '  ')).toBe('bad ref');
  });

  test('isSameOrigin：任一侧缺失不误报，两侧都有则严格比较', () => {
    expect(isSameOrigin(null, SHA)).toBe(true);
    expect(isSameOrigin(SHA, null)).toBe(true);
    expect(isSameOrigin(SHA, SHA)).toBe(true);
    expect(isSameOrigin('aaa', 'bbb')).toBe(false);
  });
});

export {};
