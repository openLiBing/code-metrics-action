/**
 * ref 形态判定（src/utils/refKind.ts）单测。
 *
 * v1.0.7 修正：ref 只支持分支名；tag / commitId 仍可扫描但跳过上报。
 * 判定逻辑为纯函数（git 探测在入口），单测无需打桩 git。
 */
const { describe, test, expect } = require('@jest/globals');

const {
  isSafeRef,
  isCommitSha,
  stripRemotePrefix,
  needsInventory,
  classifyRef,
  parseRefInventory,
  buildUnsupportedRefMessage,
  planRefAttribution,
  selfCheckCandidates
} = require('../src/utils/refKind');

const SHA = 'a'.repeat(40);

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

describe('isCommitSha', () => {
  test('仅完整 40 位十六进制视为 commitId', () => {
    expect(isCommitSha(SHA)).toBe(true);
    expect(isCommitSha('ABCDEF0123456789ABCDEF0123456789ABCDEF01')).toBe(true);
    // 短 sha 与分支名有歧义（分支可以叫 deadbeef），不当 commitId 处理
    expect(isCommitSha('deadbeef')).toBe(false);
    expect(isCommitSha('abc1234')).toBe(false);
    expect(isCommitSha('')).toBe(false);
    expect(isCommitSha('master')).toBe(false);
  });
});

describe('stripRemotePrefix', () => {
  test('远程跟踪分支与 refs 全名都归一为短名', () => {
    expect(stripRemotePrefix('origin/master')).toBe('master');
    expect(stripRemotePrefix('upstream/release/1.0')).toBe('release/1.0');
    expect(stripRemotePrefix('refs/heads/feature/a')).toBe('feature/a');
    expect(stripRemotePrefix('refs/remotes/github/deep/branch')).toBe('deep/branch');
    expect(stripRemotePrefix('refs/tags/v1.0.6')).toBe('refs/tags/v1.0.6');
  });
});

describe('classifyRef', () => {
  const inv = (branches: string[], tags: string[], remotes: string[] = []) => ({ branches, tags, remotes });

  test('分支优先于同名 tag（本版只支持分支，同名时按分支意图处理）', () => {
    expect(classifyRef('v1.0.6', inv(['v1.0.6'], ['v1.0.6']))).toBe('branch');
  });

  test('完整 commitId 优先判定，即使本地存在同名分支/tag', () => {
    expect(classifyRef(SHA, inv([SHA], [SHA]))).toBe('commit');
  });

  test('本地存在的分支（含远程跟踪写法）判为 branch', () => {
    expect(classifyRef('master', inv(['master'], []))).toBe('branch');
    expect(classifyRef('origin/master', inv(['master'], []))).toBe('branch');
    expect(classifyRef('refs/remotes/github/feature/a', inv(['feature/a'], []))).toBe('branch');
    expect(classifyRef('feat/multi-repo-scan', inv(['feat/multi-repo-scan'], []))).toBe('branch');
  });

  test('任意 remote 的跟踪分支短写也判为 branch（不硬编码 origin/upstream）', () => {
    expect(classifyRef('action-package', inv(['action-package'], []))).toBe('branch');
    expect(classifyRef('fork/x', inv(['x'], [], ['fork']))).toBe('branch');
  });

  test('本地存在同名 tag 且无分支时判为 tag', () => {
    expect(classifyRef('v1.0.6', inv([], ['v1.0.6']))).toBe('tag');
    // 带 remote 前缀的 tag 短写（清单里有该 remote 时）
    expect(classifyRef('origin/v1.0.6', inv([], ['v1.0.6'], ['origin']))).toBe('tag');
    // refs/remotes 全名剥前缀后命中 tag
    expect(classifyRef('refs/remotes/origin/v1.0.6', inv([], ['v1.0.6']))).toBe('tag');
  });

  test('本地查不到的分支判为 unknown（防拼错 ref 挂错分支）', () => {
    expect(classifyRef('no-such-branch', inv(['master'], []))).toBe('unknown');
    expect(classifyRef('v1.0.05', inv([], []))).toBe('unknown');
  });

  test('非法 ref 判为 illegal，不进入 git 参数', () => {
    expect(classifyRef('master~1', inv(['master'], []))).toBe('illegal');
    expect(classifyRef('a b', inv(['a b'], []))).toBe('illegal');
  });

  test('本地无 .git（清单为 null）时按分支 best effort', () => {
    expect(classifyRef('master', null)).toBe('branch');
    expect(classifyRef(SHA, null)).toBe('commit');
    expect(classifyRef('master~1', null)).toBe('illegal');
    expect(classifyRef('refs/tags/v1.0.6', null)).toBe('tag');
  });

  test('显式 refs/tags/<name> 一律判 tag，不依赖本地清单', () => {
    expect(classifyRef('refs/tags/v1.0.6', inv(['master'], []))).toBe('tag');
  });

  test('远端跟踪写法自身是分支时不剥前缀（origin/x）', () => {
    expect(classifyRef('origin/x', inv(['origin/x', 'x'], []))).toBe('branch');
  });
});

describe('parseRefInventory', () => {
  test('过滤符号引用 HEAD，保留分支/tag 短名与 remote 名', () => {
    expect(
      parseRefInventory([
        'refs/heads/main',
        'refs/remotes/origin/main',
        'refs/remotes/origin/HEAD',
        'refs/remotes/fork/x',
        'refs/tags/v1.0.6'
      ])
    ).toEqual({ branches: ['main', 'x'], tags: ['v1.0.6'], remotes: ['origin', 'fork'] });
  });
});

describe('buildUnsupportedRefMessage', () => {
  test('tag / commit 提示说明无法上传 openLiBing、跳过上报但不阻断扫描', () => {
    const tagMsg = buildUnsupportedRefMessage('tag');
    expect(tagMsg).toContain('tag');
    expect(tagMsg).toContain('openLiBing');
    expect(tagMsg).toContain('跳过上报');
    const shaMsg = buildUnsupportedRefMessage('commit');
    expect(shaMsg).toContain('commitId');
    expect(shaMsg).toContain('跳过上报');
  });

  test('unknown 提示要求确认分支名', () => {
    const msg = buildUnsupportedRefMessage('unknown');
    expect(msg).toContain('未找到');
    expect(msg).toContain('跳过上报');
  });

  test('illegal 提示指明非法分支名', () => {
    const msg = buildUnsupportedRefMessage('illegal');
    expect(msg).toContain('不是合法的 git 分支名');
    expect(msg).toContain('跳过上报');
  });
});

describe('planRefAttribution', () => {
  const inv = (branches: string[], tags: string[], remotes: string[] = []) => ({ branches, tags, remotes });

  test('分支：清单命中时上报短名，不跳过上报', () => {
    expect(planRefAttribution('origin/master', inv(['master'], []), 'main')).toEqual({
      branchName: 'master',
      skipUploadReason: ''
    });
  });

  test('清单为 null（无 .git）时不剥前缀：origin/x 原样上报', () => {
    expect(planRefAttribution('origin/x', null, 'main')).toEqual({
      branchName: 'origin/x',
      skipUploadReason: ''
    });
  });

  test('任意 remote 的跟踪分支短写（fork/x）归一为 x', () => {
    expect(planRefAttribution('fork/x', inv(['x'], [], ['fork']), 'main')).toEqual({
      branchName: 'x',
      skipUploadReason: ''
    });
  });

  test('tag / commitId：保留原值展示并跳过上报', () => {
    const tagPlan = planRefAttribution('v1.0.6', inv([], ['v1.0.6']), 'main');
    expect(tagPlan.skipUploadReason.startsWith('ref=v1.0.6 指向 tag。')).toBe(true);
    expect(tagPlan.branchName).toBe('v1.0.6');
    expect(tagPlan.skipUploadReason).toContain('tag');
    const shaPlan = planRefAttribution(SHA, inv([], []), 'main');
    expect(shaPlan.skipUploadReason.startsWith(`ref=${SHA} 为 commitId。`)).toBe(true);
    expect(shaPlan.branchName).toBe(SHA);
    expect(shaPlan.skipUploadReason).toContain('commitId');
  });

  test('未传 ref：回落到平台上下文分支，不跳过上报', () => {
    expect(planRefAttribution('', inv(['main'], []), 'main')).toEqual({
      branchName: 'main',
      skipUploadReason: ''
    });
  });

  test('本地分支精确命中：原样上报（不剥前缀）', () => {
    expect(planRefAttribution('master', inv(['master'], []), 'main')).toEqual({
      branchName: 'master',
      skipUploadReason: ''
    });
  });
});

describe('needsInventory：只有可能落在分支/tag 清单上的 ref 才需要读清单', () => {
  test('分支名需要清单', () => {
    expect(needsInventory('master')).toBe(true);
    expect(needsInventory('origin/feature-x')).toBe(true);
  });

  test('commitId / 显式 tag / HEAD / 非法 ref 不需要清单', () => {
    expect(needsInventory('a'.repeat(40))).toBe(false);
    expect(needsInventory('refs/tags/v1.0.6')).toBe(false);
    expect(needsInventory('HEAD')).toBe(false);
    expect(needsInventory('bad..ref')).toBe(false);
  });
});

export {};

describe('selfCheckCandidates', () => {
  test('分支：全限定 heads 引用 + 远端跟踪通配', () => {
    expect(selfCheckCandidates('branch', 'origin/master', 'master')).toEqual({
      revParse: ['refs/heads/master^{commit}'],
      forEachRef: 'refs/remotes/*/master'
    });
  });

  test('分支：短名为空时不下发候选', () => {
    expect(selfCheckCandidates('branch', 'x', '')).toEqual({ revParse: [], forEachRef: undefined });
  });

  test('tag：用全限定 tags 引用，避免同名分支抢先命中', () => {
    expect(selfCheckCandidates('tag', 'v1.0.6', 'v1.0.6')).toEqual({
      revParse: ['refs/tags/v1.0.6^{commit}']
    });
  });

  test('commit：直接用 sha 解析', () => {
    expect(selfCheckCandidates('commit', SHA, SHA)).toEqual({ revParse: [`${SHA}^{commit}`] });
  });

  test('unknown / illegal：不自检', () => {
    expect(selfCheckCandidates('unknown', 'nope', 'nope')).toEqual({ revParse: [] });
    expect(selfCheckCandidates('illegal', 'bad name', 'bad name')).toEqual({ revParse: [] });
  });
});
