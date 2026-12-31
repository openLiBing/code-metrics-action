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

jestRef.mock('../src/utils/sccBinary', () => ({
  resolveSccBinary: jestRef.fn()
}));

const childProcess = require('child_process');
const SlocDetector = require('../src/detectors/SlocDetector');
const sccBinary = require('../src/utils/sccBinary');

afterEach(() => {
  jestRef.mocked(sccBinary.resolveSccBinary).mockReset();
  jestRef.mocked(childProcess.execFileSync).mockReset();
});

test('isFilePath 区分文件路径与语言汇总行', () => {
  const detector = new SlocDetector({});
  expect(detector.isFilePath('/repo/a.js')).toBe(true);
  expect(detector.isFilePath('a.js')).toBe(true);
  expect(detector.isFilePath('Java')).toBe(false);
  expect(detector.isFilePath('')).toBe(false);
});

test('toRelativePath 统一输出正斜杠相对路径', () => {
  const detector = new SlocDetector({});
  expect(detector.toRelativePath('/repo/src/a.js', ['/repo'])).toBe('src/a.js');
});

test('buildSccArgs 拼接 JSON/by-file 参数与扩展名覆盖参数', () => {
  const detector = new SlocDetector({ allowedExtensions: ['.js', '.cpp'] });
  expect(detector.buildSccArgs(['/repo'], ['node_modules'])).toEqual([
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
    'js,cpp',
    '/repo'
  ]);

  const noExt = new SlocDetector({});
  expect(noExt.buildSccArgs(['/repo'], [])).toEqual([
    '-f',
    'json',
    '--no-cocomo',
    '--no-size',
    '--by-file',
    '--no-gitignore',
    '--no-ignore',
    '--no-scc-ignore',
    '--no-config',
    '/repo'
  ]);
});

test('detect 在 scc 路径缺失且解析失败时抛错（不再回退本地统计）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-detect-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n');
    jestRef.mocked(sccBinary.resolveSccBinary).mockImplementation(() => {
      throw new Error('scc 发布包未就绪：未找到 scc-bins-* 发行版');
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
    const sccJson = JSON.stringify([
      { Name: 'JavaScript', Count: 1, Code: 1, Comment: 0, Blank: 0, Lines: 1, Files: [
        { Name: 'a.js', Location: path.join(dir, 'a.js'), Code: 1, Comment: 0, Blank: 0, Lines: 1 }
      ] }
    ]);
    execFileSync.mockReturnValue(sccJson);
    const detector = new SlocDetector({});
    const result = await detector.detect(dir);
    expect(sccBinary.resolveSccBinary).toHaveBeenCalledTimes(1);
    expect(detector.sccPath).toBe('/resolved/scc');
    expect(result.codeScale).toBe(1);

    await detector.detect(dir);
    expect(sccBinary.resolveSccBinary).toHaveBeenCalledTimes(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detect 在显式 sccPath 下不调用 resolveSccBinary', async () => {
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-explicit-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n');
    execFileSync.mockReturnValueOnce(JSON.stringify([
      { Name: 'JavaScript', Count: 1, Code: 1, Comment: 0, Blank: 0, Lines: 1, Files: [
        { Name: 'a.js', Location: path.join(dir, 'a.js'), Code: 1, Comment: 0, Blank: 0, Lines: 1 }
      ] }
    ]));
    const detector = new SlocDetector({ sccPath: '/fake/scc' });
    const result = await detector.detect(dir);
    expect(result.codeScale).toBe(1);
    expect(sccBinary.resolveSccBinary).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getName 返回 sloc', () => {
  expect(new SlocDetector({}).getName()).toBe('sloc');
});

// ============ runScc 解析路径（mock execFileSync 注入固定 scc JSON） ============

test('runScc 解析 by-file 明细并输出文件级与语言级汇总', async () => {
  const { execFileSync } = require('child_process');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-byfile-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'const x = 1;\nconst y = 2;\n', 'utf8');
    // 模拟 scc --by-file 的 JSON 输出：语言条目带 Files 明细，Location 为完整路径
    const sccJson = [
      {
        Name: 'JavaScript',
        Count: 1,
        Code: 12,
        Comment: 2,
        Blank: 1,
        Lines: 15,
        Files: [
          { Name: 'a.js', Location: path.join(tempDir, 'a.js'), Code: 12, Comment: 2, Blank: 1, Lines: 15 }
        ]
      }
    ];
    execFileSync.mockReturnValueOnce(JSON.stringify(sccJson));

    const detector = new SlocDetector({ sccPath: '/fake/scc' });
    const result = await detector.detect(tempDir);

    expect(result.codeScale).toBe(12);
    // by-file 明细转文件级记录：路径相对 sources、loc 取 Code、语言取语言条目名
    expect(result.fileDetails.length).toBe(1);
    expect(result.fileDetails[0].filePath).toBe('a.js');
    expect(result.fileDetails[0].loc).toBe(12);
    expect(result.fileDetails[0].commentLines).toBe(2);
    expect(result.fileDetails[0].language).toBe('JavaScript');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    execFileSync.mockReset();
  }
});

test('runScc 无 by-file 明细时直接抛错（不再回退本地逐文件统计）', async () => {
  const { execFileSync } = require('child_process');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-nofile-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'const x = 1;\nconst y = 2;\n', 'utf8');
    // Files 为空数组：scc 只有语言汇总、没有 by-file 明细 → 按扫描失败处理
    const sccJson = [
      { Name: 'JavaScript', Count: 2, Code: 3, Comment: 0, Blank: 0, Lines: 3, Files: [] }
    ];
    execFileSync.mockReturnValueOnce(JSON.stringify(sccJson));

    const detector = new SlocDetector({ sccPath: '/fake/scc' });
    await expect(detector.detect(tempDir)).rejects.toThrow('scc 扫描失败: scc 输出缺少文件级明细');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    execFileSync.mockReset();
  }
});

export {};
