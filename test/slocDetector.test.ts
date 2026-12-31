/**
 * scc 检测器纯逻辑解析单测（不执行 scc 二进制；runScc 解析路径
 * 通过 mock child_process 注入固定 scc JSON）。
 */
// 以别名 jestRef 解构（与全局 jest 同一实现）：直接解构 jest 会与 Jest 注入的
// 全局名冲突（already declared），且 tsconfig types 未含 jest（TS2304）。
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

// mock child_process 的 execFileSync：SlocDetector 模块级解构引用该 mock，
// 用于向 runScc 注入固定的 scc JSON 输出；execSync 等其余能力透传真实实现
// （mock 必须在 require SlocDetector 之前注册才生效）。
jestRef.mock('child_process', () => {
  const actual = jestRef.requireActual('child_process');
  return { ...actual, execFileSync: jestRef.fn() };
});

// mock scc 可执行文件解析：测试不依赖真实发布包下载或宿主机 scc，
// 需要时通过 resolveSccBinary.mockReturnValue/mockImplementation 注入。
jestRef.mock('../src/utils/sccBinary', () => ({
  resolveSccBinary: jestRef.fn()
}));

const SlocDetector = require('../src/detectors/SlocDetector');
const sccBinary = require('../src/utils/sccBinary');

afterEach(() => {
  jestRef.mocked(sccBinary.resolveSccBinary).mockReset();
});

function makeSccJson(entries: Array<{ location: string; code: number; comment?: number }>, language = 'JavaScript'): any[] {
  return [
    {
      Name: language,
      Count: entries.length,
      Files: entries.map((e) => ({
        Name: path.basename(e.location),
        Location: e.location,
        Code: e.code,
        Comment: e.comment || 0,
        Blank: 0,
        Lines: e.code + (e.comment || 0)
      }))
    }
  ];
}

test('isFilePath 区分文件路径与语言汇总行', () => {
  const detector = new SlocDetector({});
  expect(detector.isFilePath('/repo/a.js')).toBe(true);
  expect(detector.isFilePath('a.js')).toBe(true);
  expect(detector.isFilePath('Java')).toBe(false);
  expect(detector.isFilePath('')).toBe(false);
});

test('matchingSource 按路径分隔符边界匹配扫描源，不误匹配同前缀目录', () => {
  const sources = ['/repo', '/repo-other'];
  expect(SlocDetector.matchingSource('/repo/src/a.js', sources)).toBe(0);
  expect(SlocDetector.matchingSource('/repo-other/a.js', sources)).toBe(1);
  expect(SlocDetector.matchingSource('/repo/x/y.js', ['/repo/x', '/repo'])).toBe(0);
  expect(SlocDetector.matchingSource('/outside/a.js', sources)).toBe(-1);
});

test('normalizeSources 去重并剔除被其他源包含的嵌套源', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-sources-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-sources-other-'));
  try {
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'const a = 1;\n');
    expect(SlocDetector.normalizeSources([dir, dir, sub, file])).toEqual([dir]);
    expect(SlocDetector.normalizeSources([dir, other])).toEqual([dir, other]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('buildFileSet 对 scc 重复输出的同一文件只统计一次', () => {
  const detector = new SlocDetector({});
  const base = path.resolve('/repo');
  const file = path.join(base, 'a.js');
  const sccJson = [
    {
      Name: 'JavaScript',
      Count: 2,
      Files: [
        { Location: file, Code: 3 },
        { Location: file, Code: 3 }
      ]
    }
  ];
  const result = detector.buildFileSet(sccJson, [base]);
  expect(result.codeScale).toBe(3);
  expect(result.fileDetails).toHaveLength(1);
  expect(result.files).toHaveLength(1);
});

test('buildFileSet 多源下上报相对路径冲突时抛错，避免下游静默覆盖', () => {
  const detector = new SlocDetector({});
  const baseA = path.resolve('/repo-a');
  const baseB = path.resolve('/repo-b');
  const sccJson = [
    {
      Name: 'JavaScript',
      Count: 2,
      Files: [
        { Location: path.join(baseA, 'a.js'), Code: 1 },
        { Location: path.join(baseB, 'a.js'), Code: 2 }
      ]
    }
  ];
  expect(() => detector.buildFileSet(sccJson, [baseA, baseB])).toThrow('多源扫描下上报相对路径冲突（a.js）');
});

test('isUnderDefaultExcludedDir 只看目录层级，不把文件名当成目录', () => {
  expect(SlocDetector.isUnderDefaultExcludedDir('.git/config')).toBe(true);
  expect(SlocDetector.isUnderDefaultExcludedDir('src/.idea/x.xml')).toBe(true);
  expect(SlocDetector.isUnderDefaultExcludedDir('src/.git')).toBe(false);
  expect(SlocDetector.isUnderDefaultExcludedDir('a.js')).toBe(false);
});

test('toReportPath 优先相对 git 根，不在 git 根下时回退相对扫描源', () => {
  expect(SlocDetector.toReportPath('/repo/sub/a.js', 'a.js', '/repo')).toBe('sub/a.js');
  expect(SlocDetector.toReportPath('/repo/sub/a.js', 'a.js', null)).toBe('a.js');
  expect(SlocDetector.toReportPath('/outside/a.js', 'a.js', '/repo')).toBe('a.js');
});

test('buildSccArgs 拼接 JSON/by-file 参数，allowed-extensions 透传 --include-ext', () => {
  // allowed-extensions 由 scc --include-ext 过滤；exclude-dirs 仍由 buildFileSet 后置过滤
  //（scc 的 --exclude-dir 不支持 ** 通配）
  const detector = new SlocDetector({ allowedExtensions: ['.js', '.JS', '.CPP', 'cpp', 'h'], excludeDirs: ['node_modules'] });
  expect(detector.buildSccArgs(['/repo'])).toEqual([
    '-f',
    'json',
    '--no-cocomo',
    '--no-size',
    '--by-file',
    '--no-gitignore',
    '--no-ignore',
    '--no-scc-ignore',
    '--no-config',
    '--include-ext',
    'js,cpp,h',
    '/repo'
  ]);

  const bare = new SlocDetector({});
  expect(bare.buildSccArgs(['/a', '/b'])).toEqual([
    '-f',
    'json',
    '--no-cocomo',
    '--no-size',
    '--by-file',
    '--no-gitignore',
    '--no-ignore',
    '--no-scc-ignore',
    '--no-config',
    '/a',
    '/b'
  ]);
});

test('detect 在 scc 路径缺失且解析失败时抛错（不再回退本地统计）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-detect-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n');
    jestRef.mocked(sccBinary.resolveSccBinary).mockImplementation(() => {
      throw new Error('scc 发布包未就绪：未找到包含 scc-linux-amd64.tar.gz 与校验文件的发行版');
    });
    const detector = new SlocDetector({});
    detector.sccPath = null;
    await expect(detector.detect([dir])).rejects.toThrow('scc 扫描失败: scc 发布包未就绪');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 在 sccPath 为空时通过 resolveSccBinary 解析并缓存路径', async () => {
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-resolve-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n');
    jestRef.mocked(sccBinary.resolveSccBinary).mockReturnValue('/resolved/scc');
    execFileSync.mockReturnValue(JSON.stringify(makeSccJson([{ location: path.join(dir, 'a.js'), code: 1 }])));
    const detector = new SlocDetector({});
    const result = await detector.detect(dir);
    expect(sccBinary.resolveSccBinary).toHaveBeenCalledTimes(1);
    expect(detector.sccPath).toBe('/resolved/scc');
    expect(result.codeScale).toBe(1);

    await detector.detect(dir);
    expect(sccBinary.resolveSccBinary).toHaveBeenCalledTimes(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    require('child_process').execFileSync.mockReset();
  }
});

test('detect 在显式 sccPath 下不调用 resolveSccBinary', async () => {
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-explicit-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n');
    execFileSync.mockReturnValueOnce(JSON.stringify(makeSccJson([{ location: path.join(dir, 'a.js'), code: 1 }])));
    const detector = new SlocDetector({ sccPath: '/fake/scc' });
    const result = await detector.detect(dir);
    expect(result.codeScale).toBe(1);
    expect(sccBinary.resolveSccBinary).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    require('child_process').execFileSync.mockReset();
  }
});

test('getName 返回 sloc', () => {
  expect(new SlocDetector({}).getName()).toBe('sloc');
});

// ============ runScc 解析路径（mock execFileSync 注入固定 scc JSON） ============

test('runScc 解析 by-file 明细并输出文件集与语言级汇总', async () => {
  const { execFileSync } = require('child_process');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-byfile-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'const x = 1;\nconst y = 2;\n', 'utf8');
    // 模拟 scc --by-file 的 JSON 输出：语言条目带 Files 明细，Location 为完整路径
    const sccJson = makeSccJson([{ location: path.join(tempDir, 'a.js'), code: 12, comment: 2 }]);
    sccJson[0].Blank = 1;
    sccJson[0].Files[0].Blank = 1;
    // scc 的 Lines = Code + Comment + Blank
    sccJson[0].Files[0].Lines = 15;
    execFileSync.mockImplementation(((_cmd: unknown, args: string[]) => {
      // detect() 会先做一次 scc --version 校验，返回匹配版本；其余调用返回扫描 JSON
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      return JSON.stringify(sccJson);
    }) as never);

    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    const result = await detector.detect(tempDir);

    expect(result.codeScale).toBe(12);
    // by-file 明细转文件级记录：路径相对 sources、loc 取 Code、语言取语言条目名
    expect(result.fileDetails).toEqual([
      { filePath: 'a.js', language: 'JavaScript', loc: 12, commentLines: 2 }
    ]);
    // 唯一文件集 S：带绝对路径供 lizard / duplication 读取，filePath 与 fileDetails 完全一致
    expect(result.files).toEqual([
      { filePath: 'a.js', absolutePath: path.join(tempDir, 'a.js'), language: 'JavaScript', loc: 12, commentLines: 2 }
    ]);
    expect(result.rawLines).toBe(15);
    expect(result.blankLines).toBe(1);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    execFileSync.mockReset();
  }
});

test('buildFileSet 后置过滤默认排除目录与 exclude-dirs，汇总只累加保留文件', () => {
  const detector = new SlocDetector({ excludeDirs: ['vendor/'] });
  const base = path.resolve('/repo');
  const sccJson = [
    {
      Name: 'JavaScript',
      Count: 4,
      Files: [
        { Location: path.join(base, 'src', 'a.js'), Code: 10 },
        { Location: path.join(base, '.idea', 'ws.xml'), Code: 5 },
        { Location: path.join(base, 'vendor', 'b.js'), Code: 7 },
        { Location: path.join(base, 'c.py'), Code: 3 }
      ]
    }
  ];

  const result = detector.buildFileSet(sccJson, [base]);

  // .idea 内置排除；vendor/ 命中 exclude-dirs；.py 是否进入由 scc 决定（此处模拟 scc 已返回）
  expect(result.fileDetails.map((d: any) => d.filePath)).toEqual(['src/a.js', 'c.py']);
  expect(result.codeScale).toBe(13);
  expect(result.files.map((f: any) => f.absolutePath)).toEqual([
    path.join(base, 'src', 'a.js'),
    path.join(base, 'c.py')
  ]);
});

test('buildFileSet 不再做 allowed-extensions 后置过滤（由 scc --include-ext 决定候选集）', () => {
  const detector = new SlocDetector({ allowedExtensions: ['.js'] });
  const base = path.resolve('/repo');
  const sccJson = makeSccJson([
    { location: path.join(base, 'a.js'), code: 5 },
    { location: path.join(base, 'b.py'), code: 3 }
  ]);
  const result = detector.buildFileSet(sccJson, [base]);
  expect(result.fileDetails.map((d: any) => d.filePath)).toEqual(['a.js', 'b.py']);
});

test('buildFileSet 对不在任何扫描源下的文件直接忽略', () => {
  const detector = new SlocDetector({});
  const base = path.resolve('/repo');
  const result = detector.buildFileSet(
    makeSccJson([{ location: path.resolve('/elsewhere', 'x.js'), code: 9 }]),
    [base]
  );
  expect(result.codeScale).toBe(0);
  expect(result.files).toEqual([]);
});

test('runScc 无 by-file 明细时直接抛错（不再回退本地逐文件统计）', async () => {
  const { execFileSync } = require('child_process');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-nofile-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'const x = 1;\nconst y = 2;\n', 'utf8');
    // Files 为空数组但语言计数非 0：scc 只有语言汇总、没有 by-file 明细 → 按扫描失败处理
    const sccJson = [
      { Name: 'JavaScript', Count: 2, Code: 3, Comment: 0, Blank: 0, Lines: 3, Files: [] }
    ];
    execFileSync.mockImplementation(((_cmd: unknown, args: string[]) => {
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      return JSON.stringify(sccJson);
    }) as never);

    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    await expect(detector.detect(tempDir)).rejects.toThrow('scc 扫描失败: scc 输出缺少文件级明细');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    execFileSync.mockReset();
  }
});

test('runScc 语言条目缺少 Files 字段时抛错', async () => {
  const { execFileSync } = require('child_process');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-nofiles-'));
  try {
    execFileSync.mockImplementation(((_cmd: unknown, args: string[]) => {
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      return JSON.stringify([{ Name: 'JavaScript', Count: 1, Code: 1 }]);
    }) as never);
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    await expect(detector.detect(tempDir)).rejects.toThrow('scc 扫描失败: scc 输出缺少文件级明细');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    execFileSync.mockReset();
  }
});

test('runScc 输出不是按语言分组的数组时抛错', async () => {
  const { execFileSync } = require('child_process');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-shape-'));
  try {
    execFileSync.mockImplementation(((_cmd: unknown, args: string[]) => {
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      return JSON.stringify({ Name: 'JavaScript' });
    }) as never);
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    await expect(detector.detect(tempDir)).rejects.toThrow('scc 扫描失败: scc 输出不是按语言分组的数组');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    execFileSync.mockReset();
  }
});

test('runScc 语言计数为 0 且无文件明细时视为合法空结果', async () => {
  const { execFileSync } = require('child_process');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-empty-'));
  try {
    execFileSync.mockImplementation(((_cmd: unknown, args: string[]) => {
      if (args[0] === '--version') return 'scc version 4.1.0\n';
      return JSON.stringify([{ Name: 'JavaScript', Count: 0, Code: 0, Files: [] }]);
    }) as never);
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';
    const result = await detector.detect(tempDir);
    expect(result.codeScale).toBe(0);
    expect(result.fileDetails).toEqual([]);
    expect(result.files).toEqual([]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    execFileSync.mockReset();
  }
});

test('runScc 零文件且配置 allowed-extensions 时告警并返回空结果', () => {
  const detector = new SlocDetector({ allowedExtensions: ['.js'] });
  const warnSpy = jestRef.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = detector.buildFileSet([{ Name: 'JavaScript', Count: 0, Files: [] }], [path.resolve('/repo')]);
    expect(result.codeScale).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('allowed-extensions=.js'));
  } finally {
    warnSpy.mockRestore();
  }
});

test('runScc 零文件且未配置 allowed-extensions 时提示仓内无可分析文件', () => {
  const detector = new SlocDetector({});
  const warnSpy = jestRef.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = detector.buildFileSet([], [path.resolve('/repo')]);
    expect(result.codeScale).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('仓内可能没有 scc 支持的语言文件'));
  } finally {
    warnSpy.mockRestore();
  }
});

test('runScc 跳过非文件条目（语言汇总行混入 Files）', () => {
  const detector = new SlocDetector({});
  const base = path.resolve('/repo');
  const sccJson = [
    { Name: 'JavaScript', Count: 2, Files: [{ Name: 'JavaScript', Code: 99 }, { Location: path.join(base, 'a.js'), Code: 3 }] }
  ];
  const result = detector.buildFileSet(sccJson, [base]);
  expect(result.codeScale).toBe(3);
  expect(result.fileDetails).toHaveLength(1);
});

test('buildFileSet 跳过不在扫描源范围内的 scc 文件并输出告警日志', () => {
  const detector = new SlocDetector({});
  const base = path.resolve('/repo');
  const sccJson = [
    { Name: 'JavaScript', Count: 1, Files: [{ Location: path.resolve('/outside/b.js'), Code: 4 }] }
  ];
  const warnSpy = jestRef.spyOn(console, 'warn').mockImplementation(() => {});
  const result = detector.buildFileSet(sccJson, [base]);
  expect(result.codeScale).toBe(0);
  expect(result.files).toEqual([]);
  // 告警只输出文件名，不暴露绝对路径
  expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('跳过不在扫描源范围内的 scc 文件: b.js'));
});

test('resolvePathBase 向上查找 .git，支持目录与文件扫描源', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-gitroot-'));
  try {
    fs.mkdirSync(path.join(root, '.git'));
    const nested = path.join(root, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    const sourceFile = path.join(nested, 'x.js');
    fs.writeFileSync(sourceFile, 'const x = 1;\n');
    const detector = new SlocDetector({});
    expect(detector.resolvePathBase(nested)).toBe(root);
    expect(detector.resolvePathBase(sourceFile)).toBe(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildFileSet 扫描源为单个文件时，上报路径取文件名而非空字符串', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-single-file-'));
  try {
    const sourceFile = path.join(base, 'a.js');
    fs.writeFileSync(sourceFile, 'const a = 1;\n');
    const detector = new SlocDetector({});
    detector.resolvePathBase = () => null;
    const result = detector.buildFileSet(
      makeSccJson([{ location: sourceFile, code: 4 }]),
      [sourceFile]
    );
    expect(result.fileDetails[0].filePath).toBe('a.js');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runScc 扫描源位于 git 仓内时上报路径相对 git 根', () => {
  const base = path.resolve('/repo');
  const detector = new SlocDetector({});
  // 用 mock 替换 git 根探测，避免依赖真实文件系统中的 .git
  detector.resolvePathBase = () => base;
  const result = detector.buildFileSet(
    makeSccJson([{ location: path.join(base, 'sub', 'a.js'), code: 5 }]),
    [path.join(base, 'sub')]
  );
  expect(result.fileDetails[0].filePath).toBe('sub/a.js');
  expect(result.files[0].filePath).toBe('sub/a.js');
});

test('resolvePathBase 支持 .git 文件（worktree/submodule）且找不到时返回 null', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-gitfile-'));
  try {
    fs.writeFileSync(path.join(root, '.git'), 'gitdir: /somewhere\n');
    const nested = path.join(root, 'a');
    fs.mkdirSync(nested, { recursive: true });
    const detector = new SlocDetector({});
    expect(detector.resolvePathBase(nested)).toBe(root);
    const existsSpy = jestRef.spyOn(fs, 'existsSync').mockReturnValue(false);
    try {
      expect(detector.resolvePathBase(nested)).toBeNull();
    } finally {
      existsSpy.mockRestore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

export {};
