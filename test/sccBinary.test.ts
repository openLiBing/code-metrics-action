/**
 * scc 运行时解析单测：平台/架构选择、release 直链拼装与 tag 校验、URL 白名单、sha256 校验、tar 解包、
 * 私有临时目录与清理、缓存与环境变量覆盖。断言直链模式只下载资产与 .sha256，不请求 GitCode API。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execFileSync: jestRef.fn()
}));

const childProcess = require('child_process');
const sccBinary = require('../src/utils/sccBinary');

const TAG = 'scc-bins-v1';
const AMD_ASSET = 'scc-linux-amd64.tar.gz';
const ARM_ASSET = 'scc-linux-arm64.tar.gz';
const RELEASE_BASE = 'https://gitcode.com/openlibing/code-metrics-action/releases/download';
const DEFAULT_ARCHIVE_URL = `${RELEASE_BASE}/${TAG}/${AMD_ASSET}`;
const DEFAULT_CHECKSUM_URL = `${DEFAULT_ARCHIVE_URL}.sha256`;

function buildHeader(name: string, content: Buffer, type: string = '0', sizeOverride?: number): Buffer {
  const header = Buffer.alloc(512);
  const size = sizeOverride === undefined ? content.length : sizeOverride;
  header.write(name, 0, 100, 'utf8');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(type, 156, 1, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    sum += i >= 148 && i < 156 ? 32 : header[i];
  }
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function buildTar(entries: Array<{ name: string; type?: string; content?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content || '');
    blocks.push(buildHeader(entry.name, content, entry.type || '0'), content);
    const padding = Math.ceil(content.length / 512) * 512 - content.length;
    if (padding > 0) blocks.push(Buffer.alloc(padding));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function buildArchive(): Buffer {
  return zlib.gzipSync(buildTar([
    { name: './', type: '5' },
    { name: './LICENSE', content: 'license-text' },
    { name: './scc', type: '\0', content: 'scc-binary' }
  ]));
}

function sha256Of(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function newTemp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function assertTempClean(root: string): void {
  expect(fs.readdirSync(root).filter((name: string) => name.startsWith('code-metrics-action-scc-'))).toEqual([]);
}

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(childProcess.execFileSync).mockReset();
  sccBinary.cleanupResolvedSccDirs();
});

test('selectSccPlatform 仅支持 Linux x64/arm64', () => {
  expect(sccBinary.selectSccPlatform('linux', 'x64')).toEqual({ arch: 'amd64', assetName: AMD_ASSET });
  expect(sccBinary.selectSccPlatform('linux', 'arm64')).toEqual({ arch: 'arm64', assetName: ARM_ASSET });
  expect(() => sccBinary.selectSccPlatform('darwin', 'x64')).toThrow('不支持的运行平台 darwin');
  expect(() => sccBinary.selectSccPlatform('win32', 'x64')).toThrow('可通过 CODE_METRICS_SCC_PATH 指定本地 scc');
  expect(() => sccBinary.selectSccPlatform('linux', 'ia32')).toThrow('不支持的 CPU 架构 ia32');
});

test('validateSccUrl 仅接受 gitcode.com 与 file-cdn.gitcode.com 的 https 下载地址，拒绝 API 域名', () => {
  expect(sccBinary.validateSccUrl(DEFAULT_ARCHIVE_URL)).toBe(DEFAULT_ARCHIVE_URL);
  expect(sccBinary.validateSccUrl('https://file-cdn.gitcode.com/10565146/releases/x.zip'))
    .toBe('https://file-cdn.gitcode.com/10565146/releases/x.zip');
  expect(() => sccBinary.validateSccUrl('https://api.gitcode.com/api/v5/x')).toThrow('scc 下载地址不受信任');
  expect(() => sccBinary.validateSccUrl('not-a-url')).toThrow('scc 下载地址格式无效');
  expect(() => sccBinary.validateSccUrl('http://gitcode.com/x')).toThrow('scc 下载地址不受信任');
  expect(() => sccBinary.validateSccUrl('https://evil.example/x')).toThrow('scc 下载地址不受信任');
});

test('parseSha256 解析校验文件并拒绝非法格式', () => {
  const hex = 'ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  expect(sccBinary.parseSha256(`${hex}  ${AMD_ASSET}`)).toBe(hex.toLowerCase());
  expect(() => sccBinary.parseSha256('')).toThrow('scc 校验文件格式异常：未找到 sha256');
  expect(() => sccBinary.parseSha256('not-a-hash')).toThrow('scc 校验文件格式异常');
});

test('extractSccFromTarGz 解出 scc 并跳过其它条目', () => {
  const tmp = newTemp('scc-extract-');
  try {
    const archive = path.join(tmp, 'a.tar.gz');
    fs.writeFileSync(archive, buildArchive());
    const dest = path.join(tmp, 'out');
    const target = sccBinary.extractSccFromTarGz(archive, dest);
    expect(target).toBe(path.join(dest, 'scc'));
    expect(fs.readFileSync(target, 'utf8')).toBe('scc-binary');
    fs.chmodSync(target, 0o755);

    const emptyArchive = path.join(tmp, 'empty.tar.gz');
    fs.writeFileSync(emptyArchive, zlib.gzipSync(buildTar([{ name: './README.md', content: 'x' }])));
    expect(() => sccBinary.extractSccFromTarGz(emptyArchive, tmp)).toThrow('scc 发布包中未找到 scc 可执行文件');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractSccFromTarGz 拒绝校验环损坏、条目超限、数据截断与超限解压', () => {
  const tmp = newTemp('scc-extract-guard-');
  try {
    const badChecksum = buildTar([{ name: './scc', content: 'x' }]);
    badChecksum[0] = (badChecksum[0] + 1) % 256;
    const badArchive = path.join(tmp, 'bad.tar.gz');
    fs.writeFileSync(badArchive, zlib.gzipSync(badChecksum));
    expect(() => sccBinary.extractSccFromTarGz(badArchive, tmp)).toThrow('scc 发布包 tar 头校验失败');

    const tooMany = buildTar(Array.from({ length: 1001 }, (_v, i) => ({ name: `./f${i}`, content: '' })));
    const tooManyArchive = path.join(tmp, 'many.tar.gz');
    fs.writeFileSync(tooManyArchive, zlib.gzipSync(tooMany));
    expect(() => sccBinary.extractSccFromTarGz(tooManyArchive, tmp)).toThrow('scc 发布包条目数量超出上限');

    const truncatedHeader = buildHeader('./scc', Buffer.alloc(0), '0', 1000);
    const truncatedArchive = path.join(tmp, 'trunc.tar.gz');
    fs.writeFileSync(truncatedArchive, zlib.gzipSync(truncatedHeader));
    expect(() => sccBinary.extractSccFromTarGz(truncatedArchive, tmp)).toThrow('scc 发布包条目数据截断或大小异常');

    const archive = path.join(tmp, 'limit.tar.gz');
    fs.writeFileSync(archive, buildArchive());
    expect(() => sccBinary.extractSccFromTarGz(archive, tmp, 10)).toThrow();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 校验 CODE_METRICS_SCC_PATH 存在、为文件且可执行', () => {
  const tmp = newTemp('scc-override-');
  try {
    const missing = path.join(tmp, 'missing-scc');
    expect(() => sccBinary.resolveSccBinary({ env: { CODE_METRICS_SCC_PATH: missing }, platform: 'linux' }))
      .toThrow('CODE_METRICS_SCC_PATH 指向的 scc 不存在');
    expect(() => sccBinary.resolveSccBinary({ env: { CODE_METRICS_SCC_PATH: tmp }, platform: 'linux' }))
      .toThrow('CODE_METRICS_SCC_PATH 指向的不是文件');

    const executable = path.join(tmp, 'scc');
    fs.writeFileSync(executable, '#!/bin/sh\n');
    fs.chmodSync(executable, 0o755);
    const fetchText = jestRef.fn();
    expect(sccBinary.resolveSccBinary({
      env: { CODE_METRICS_SCC_PATH: executable },
      downloadText: fetchText,
      downloadFile: fetchText
    })).toBe(executable);
    expect(fetchText).not.toHaveBeenCalled();

    // 本地 scc 覆盖优先于 CODE_METRICS_SCC_TAG 校验：即使配置了非法 tag 也直接使用本地 scc、不校验也不下载
    expect(sccBinary.resolveSccBinary({
      env: { CODE_METRICS_SCC_PATH: executable, CODE_METRICS_SCC_TAG: '../bad tag' },
      downloadText: fetchText, downloadFile: fetchText
    })).toBe(executable);
    expect(fetchText).not.toHaveBeenCalled();

    const notExecutable = path.join(tmp, 'scc-noexec');
    fs.writeFileSync(notExecutable, '#!/bin/sh\n');
    fs.chmodSync(notExecutable, 0o644);
    expect(() => sccBinary.resolveSccBinary({
      env: { CODE_METRICS_SCC_PATH: notExecutable }, platform: 'linux'
    })).toThrow('CODE_METRICS_SCC_PATH 指向的 scc 不可执行');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 默认直链下载 scc-bins-v1 不请求发行版 API，空 tag 与未设置共用缓存', () => {
  const tmp = newTemp('scc-direct-');
  try {
    const archive = buildArchive();
    const sha = sha256Of(archive);
    const fetchText = jestRef.fn((url: string) => {
      expect(url).toBe(DEFAULT_CHECKSUM_URL);
      return `${sha}  ${AMD_ASSET}\n`;
    });
    const fetchFile = jestRef.fn((url: string, destPath: string) => {
      expect(url).toBe(DEFAULT_ARCHIVE_URL);
      fs.writeFileSync(destPath, archive);
    });
    const log = jestRef.spyOn(console, 'log').mockImplementation(() => {});
    const deps = {
      env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp,
      downloadText: fetchText, downloadFile: fetchFile
    };
    const result = sccBinary.resolveSccBinary(deps);
    expect(path.dirname(result)).toMatch(/[\\/]code-metrics-action-scc-/);
    expect(fs.readFileSync(result, 'utf8')).toBe('scc-binary');
    expect(fs.existsSync(path.join(path.dirname(result), AMD_ASSET))).toBe(false);
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(fetchText).toHaveBeenCalledWith(DEFAULT_CHECKSUM_URL);
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(fetchFile).toHaveBeenCalledWith(DEFAULT_ARCHIVE_URL, expect.any(String));
    expect(log).toHaveBeenCalledWith(expect.stringContaining(TAG));
    expect(log).toHaveBeenCalledWith(expect.stringContaining(DEFAULT_ARCHIVE_URL));

    // 缓存命中与空白 tag 归一后共用同一缓存，不重复下载
    expect(sccBinary.resolveSccBinary(deps)).toBe(result);
    expect(sccBinary.resolveSccBinary({ ...deps, env: { CODE_METRICS_SCC_TAG: '' } })).toBe(result);
    expect(sccBinary.resolveSccBinary({ ...deps, env: { CODE_METRICS_SCC_TAG: '   ' } })).toBe(result);
    expect(sccBinary.resolveSccBinary({ ...deps, env: { CODE_METRICS_SCC_TAG: 'scc-bins-v1' } })).toBe(result);
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(fetchFile).toHaveBeenCalledTimes(1);

    // 缓存路径被外部清理后需重新下载校验，不复用失效路径
    fs.rmSync(path.dirname(result), { recursive: true, force: true });
    const refreshed = sccBinary.resolveSccBinary(deps);
    expect(refreshed).not.toBe(result);
    expect(fs.readFileSync(refreshed, 'utf8')).toBe('scc-binary');
    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(fetchFile).toHaveBeenCalledTimes(2);

    // 退出清理会删除成功路径创建的私有目录并清空进程内缓存
    sccBinary.cleanupResolvedSccDirs();
    expect(fs.existsSync(path.dirname(refreshed))).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 按 CODE_METRICS_SCC_TAG 直链下载对应 tag 与 arm64 资产且不同 tag 缓存隔离', () => {
  const tmp = newTemp('scc-tag-');
  try {
    const archive = buildArchive();
    const sha = sha256Of(archive);
    const customTag = 'scc-bins-4.2.0';
    const fetchText = jestRef.fn(() => `${sha}  ${ARM_ASSET}\n`);
    const fetchFile = jestRef.fn((_url: string, destPath: string) => fs.writeFileSync(destPath, archive));
    const log = jestRef.spyOn(console, 'log').mockImplementation(() => {});

    const armResult = sccBinary.resolveSccBinary({
      env: { CODE_METRICS_SCC_TAG: `  ${customTag}  ` }, platform: 'linux', arch: 'arm64', tmpRoot: tmp,
      downloadText: fetchText, downloadFile: fetchFile
    });
    expect(fs.readFileSync(armResult, 'utf8')).toBe('scc-binary');
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(fetchText).toHaveBeenCalledWith(`${RELEASE_BASE}/${customTag}/${ARM_ASSET}.sha256`);
    expect(fetchFile).toHaveBeenCalledWith(`${RELEASE_BASE}/${customTag}/${ARM_ASSET}`, expect.any(String));
    expect(log).toHaveBeenCalledWith(expect.stringContaining(customTag));

    // 同 tag 命中缓存，切换到其它 tag（含默认 tag）不串缓存、重新按新 tag 下载
    sccBinary.resolveSccBinary({
      env: { CODE_METRICS_SCC_TAG: customTag }, platform: 'linux', arch: 'arm64', tmpRoot: tmp,
      downloadText: fetchText, downloadFile: fetchFile
    });
    expect(fetchText).toHaveBeenCalledTimes(1);

    sccBinary.resolveSccBinary({
      env: {}, platform: 'linux', arch: 'arm64', tmpRoot: tmp,
      downloadText: fetchText, downloadFile: fetchFile
    });
    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(fetchFile).toHaveBeenLastCalledWith(`${RELEASE_BASE}/${TAG}/${ARM_ASSET}`, expect.any(String));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 拒绝非法 CODE_METRICS_SCC_TAG 且不发起任何下载', () => {
  const tmp = newTemp('scc-bad-tag-');
  try {
    const invalidTags = [
      '../evil',
      'scc-bins-v1/../v2',
      'a..b',
      '/abs/path',
      'a/b',
      'a\\b',
      'tag?x=1',
      'tag#frag',
      'tag%2Fname',
      'tag name',
      '内测tag',
      '-leading-dash',
      '.hidden',
      '_leading',
      'a'.repeat(101)
    ];
    for (const badTag of invalidTags) {
      const fetchText = jestRef.fn();
      const fetchFile = jestRef.fn();
      expect(() => sccBinary.resolveSccBinary({
        env: { CODE_METRICS_SCC_TAG: badTag }, platform: 'linux', arch: 'x64', tmpRoot: tmp,
        downloadText: fetchText, downloadFile: fetchFile
      })).toThrow('CODE_METRICS_SCC_TAG 格式非法');
      expect(fetchText).not.toHaveBeenCalled();
      expect(fetchFile).not.toHaveBeenCalled();
    }
    assertTempClean(tmp);

    // 边界合法 tag：恰好 100 字符、数字开头带连字符
    const archive = buildArchive();
    const sha = sha256Of(archive);
    const okTag = `1-${'a'.repeat(98)}`;
    expect(okTag).toHaveLength(100);
    const result = sccBinary.resolveSccBinary({
      env: { CODE_METRICS_SCC_TAG: okTag }, platform: 'linux', arch: 'x64', tmpRoot: tmp,
      downloadText: () => sha,
      downloadFile: (_url: string, destPath: string) => fs.writeFileSync(destPath, archive)
    });
    expect(fs.readFileSync(result, 'utf8')).toBe('scc-binary');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 校验失败与缺少 scc 时清理私有临时目录并抛错', () => {
  const tmp = newTemp('scc-invalid-');
  try {
    const archive = buildArchive();
    const fetchFile = jestRef.fn((_url: string, destPath: string) => fs.writeFileSync(destPath, archive));
    const base = { env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp, downloadFile: fetchFile };

    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: () => '0'.repeat(64)
    })).toThrow('scc 安装包校验失败');
    assertTempClean(tmp);

    const badShaText = () => 'not-a-sha';
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: badShaText
    })).toThrow('scc 校验文件格式异常');
    assertTempClean(tmp);

    const noSccArchive = zlib.gzipSync(buildTar([{ name: './README.md', content: 'x' }]));
    const noSccSha = sha256Of(noSccArchive);
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadFile: (_url: string, destPath: string) => fs.writeFileSync(destPath, noSccArchive),
      downloadText: () => noSccSha
    })).toThrow('scc 发布包中未找到 scc 可执行文件');
    assertTempClean(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 默认 curl 只请求 gitcode.com 直链两次（校验文件+安装包），参数受控', () => {
  const tmp = newTemp('scc-curl-');
  try {
    const archive = buildArchive();
    const sha = sha256Of(archive);
    jestRef.mocked(childProcess.execFileSync).mockImplementation((_cmd: string, args: any[]) => {
      const url = args[args.length - 1];
      const outputIndex = args.indexOf('-o');
      const bodyPath = outputIndex >= 0 ? args[outputIndex + 1] : '';
      expect(url.startsWith('https://gitcode.com/openlibing/code-metrics-action/releases/download/')).toBe(true);
      if (url === DEFAULT_CHECKSUM_URL) {
        fs.writeFileSync(bodyPath, `${sha}  ${AMD_ASSET}\n`);
      } else if (url === DEFAULT_ARCHIVE_URL) {
        fs.writeFileSync(bodyPath, archive);
      } else {
        throw new Error(`unexpected url: ${url}`);
      }
      return url;
    });
    const result = sccBinary.resolveSccBinary({ env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp });
    expect(fs.readFileSync(result, 'utf8')).toBe('scc-binary');
    const calls = jestRef.mocked(childProcess.execFileSync).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls.map(([, args]: any[]) => args[args.length - 1])).toEqual([DEFAULT_CHECKSUM_URL, DEFAULT_ARCHIVE_URL]);
    for (const [cmd, args] of calls) {
      expect(cmd).toBe('curl');
      expect(args.filter((arg: string) => arg === '--max-time')).toHaveLength(1);
      expect(args).toContain('--');
      expect(args).toContain('--proto');
      expect(args).toContain('--proto-redir');
      expect(args).toContain('--max-redirs');
      const retryMaxTime = args[args.indexOf('--retry-max-time') + 1];
      expect(retryMaxTime).toBe(args[args.indexOf('--max-time') + 1]);
      // curl 遵循 -- 后的参数即 URL 本身，不会把 URL 当选项解析
      expect(args.indexOf('--')).toBe(args.length - 2);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 在 curl 实际落点重定向到非白名单主机（含 api.gitcode.com）时拒绝', () => {
  for (const target of ['https://evil.example/redirected', 'https://api.gitcode.com/api/v5/x']) {
    const tmp = newTemp('scc-redirect-');
    try {
      // 校验文件下载重定向到非白名单落点 → 直接拒绝
      jestRef.mocked(childProcess.execFileSync).mockReset();
      jestRef.mocked(childProcess.execFileSync).mockImplementation(() => target);
      expect(() => sccBinary.resolveSccBinary({
        env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp
      })).toThrow('scc 下载地址不受信任');
      assertTempClean(tmp);

      // 校验文件正常、安装包下载重定向到非白名单落点 → 同样拒绝并清理私有目录
      const archive = buildArchive();
      const sha = sha256Of(archive);
      jestRef.mocked(childProcess.execFileSync).mockReset();
      jestRef.mocked(childProcess.execFileSync).mockImplementation((_cmd: string, args: any[]) => {
        const url = args[args.length - 1];
        const bodyPath = args[args.indexOf('-o') + 1];
        if (url === DEFAULT_CHECKSUM_URL) {
          fs.writeFileSync(bodyPath, `${sha}  ${AMD_ASSET}\n`);
          return url;
        }
        fs.writeFileSync(bodyPath, archive);
        return target;
      });
      expect(() => sccBinary.resolveSccBinary({
        env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp
      })).toThrow('下载 scc 安装包失败');
      assertTempClean(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('resolveSccBinary 识别 curl/HTTP 404 文本，但不凭子进程退出码 code/status 字段误判', () => {
  const tmp = newTemp('scc-code-404-');
  try {
    const base = { env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp };
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: () => { throw Object.assign(new Error('HTTP 404 Not Found'), { status: 404, code: 22 }); }
    })).toThrow(/HTTP 404.*CODE_METRICS_SCC_TAG/);
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: () => { throw Object.assign(new Error('child process failed'), { status: 404 }); }
    })).toThrow('请检查 runner 网络/代理');
    assertTempClean(tmp);

    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: () => { throw Object.assign(new Error('child process failed'), { code: 404 }); }
    })).toThrow('请检查 runner 网络/代理');
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: () => { throw Object.assign(new Error('child process failed'), { code: 404 }); }
    })).not.toThrow(/HTTP 404/);
    assertTempClean(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 404 识别与摘要：stderr 补充/Buffer/去重/HTTP 状态行/locale 兜底/脱敏截断与防误判', () => {
  const tmp = newTemp('scc-404-branches-');
  const runWith = (err: unknown, tag?: string): string => {
    try {
      sccBinary.resolveSccBinary({
        env: tag ? { CODE_METRICS_SCC_TAG: tag } : {},
        platform: 'linux',
        arch: 'x64',
        tmpRoot: tmp,
        downloadText: () => { throw err; }
      });
      throw new Error('expected resolveSccBinary to fail');
    } catch (e: any) {
      return String(e && e.message ? e.message : e);
    } finally {
      assertTempClean(tmp);
    }
  };
  try {
    // 1) message 只有噪音命令回显，404 原因只在 stderr：经 summarizeError 提取 stderr 关键行并去重，丢弃命令回显行
    const stderrOnly = runWith(Object.assign(
      new Error('Command failed: curl -sS https://gitcode.com/openlibing/code-metrics-action/releases/download/scc-bins-v1/x.sha256'),
      {
        code: 22,
        stderr: 'curl: (22) The requested URL returned error: 404\n'
      }
    ));
    expect(stderrOnly).toContain('HTTP 404');
    expect(stderrOnly).toContain('curl: (22) The requested URL returned error: 404');
    expect(stderrOnly).not.toContain('Command failed');

    // 2) Buffer stderr 且与 message 行重复：命中 HTTP/1.1 404 正则，摘要去重后只出现一次；附带无 stderr 对象路径
    const dupBuf = runWith(Object.assign(new Error('curl: (22) HTTP/1.1 404 Not Found'), {
      code: 22,
      stderr: Buffer.from('curl: (22) HTTP/1.1 404 Not Found\n')
    }));
    expect(dupBuf).toContain('HTTP 404');
    expect(dupBuf.split('HTTP/1.1 404 Not Found').length - 1).toBe(1);
    const plainNoStderr = runWith(new Error('HTTP/2 404'));
    expect(plainNoStderr).toContain('HTTP 404');

    // 3) status / status code 文本写法与空字符串 stderr
    expect(runWith(Object.assign(new Error('remote responded status code=404'), { stderr: '' }))).toContain('HTTP 404');

    // 4) 非英文 locale：不含英文 returned error / HTTP / status，回退按 stderr 中 "curl: (22)" 行识别
    const locale404 = runWith(Object.assign(new Error('Command failed: curl ...'), {
      code: 22,
      stderr: 'curl: (22) Demande URL a echoue, code retour 404 introuvable\n'
    }));
    expect(locale404).toContain('HTTP 404');

    // 5) URL 路径含 404 词元但真实状态为 500，或仅时间戳含 .404 与数字 22：均不得误判为 404
    const tagWith404 = runWith(Object.assign(
      new Error('Command failed: curl https://gitcode.com/openlibing/code-metrics-action/releases/download/scc-404/a.tar.gz.sha256'),
      { code: 22, stderr: 'curl: (22) The requested URL returned error: 500\n' }
    ), 'scc-404');
    expect(tagWith404).not.toContain('HTTP 404');
    expect(tagWith404).toContain('请检查 runner 网络/代理');
    expect(tagWith404).toContain('returned error: 500');
    const timestamp404 = runWith(new Error('2026-12-31 19:22:40.404 exit 22 failed'));
    expect(timestamp404).not.toContain('HTTP 404');
    expect(timestamp404).toContain('请检查 runner 网络/代理');

    // 6) 超长 stderr（2000 字符）经 summarizeError 截断到 500 以内，且内嵌凭证被 sanitize 剥离
    const noisy = runWith(new Error(`fetch failed https://user:pwd123` + `@gitcode.com/x ${'z'.repeat(2000)}`));
    expect(noisy).not.toContain('pwd123');
    expect(noisy).not.toContain('z'.repeat(600));
    expect(noisy.length).toBeLessThan(800);

    // 7) 非标准 Error 抛出值与 stderr 非字符串对象：走 errorText / String 回退且不抛未包装异常
    const plainString = runWith('plain string failure');
    expect(plainString).toContain('plain string failure');
    expect(plainString).toContain('请检查 runner 网络/代理');
    const objStderr = runWith({ stderr: { toString: () => 'ECONNRESET custom stderr detail' } });
    expect(objStderr).toContain('ECONNRESET custom stderr detail');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 在下载校验文件或安装包失败时补充阶段与处置指引', () => {
  const tmp = newTemp('scc-stage-');
  try {
    const base = { env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp };
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: () => { throw new Error('curl timeout'); },
      downloadFile: jestRef.fn()
    })).toThrow('下载 scc 校验文件失败');
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: () => `${'0'.repeat(64)}  ${AMD_ASSET}`,
      downloadFile: () => { throw new Error('curl exit 28'); }
    })).toThrow('下载 scc 安装包失败');
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: () => { throw new Error('curl timeout'); },
      downloadFile: jestRef.fn()
    })).toThrow('请检查 runner 网络/代理');
    assertTempClean(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 直链 404 提示核对 CODE_METRICS_SCC_TAG 与资产（不误导为网络问题），非 404 仍提示网络/代理', () => {
  const tmp = newTemp('scc-404-');
  const httpErr = (status: number) => Object.assign(
    new Error(`Command failed: curl ...\ncurl: (22) The requested URL returned error: ${status}\n`),
    { code: 22, status: 22, stderr: `curl: (22) The requested URL returned error: ${status}\n` }
  );
  try {
    // 1) 校验文件阶段 404（tag 拼错、release 不存在或 .sha256 未上传）
    jestRef.mocked(childProcess.execFileSync).mockImplementation(() => { throw httpErr(404); });
    let msg = '';
    try {
      sccBinary.resolveSccBinary({
        env: { CODE_METRICS_SCC_TAG: 'scc-bins-typo' }, platform: 'linux', arch: 'x64', tmpRoot: tmp
      });
    } catch (e: any) {
      msg = String(e.message || e);
    }
    expect(msg).toContain('下载 scc 校验文件失败');
    expect(msg).toContain('HTTP 404');
    expect(msg).toContain('scc-bins-typo');
    expect(msg).toContain('CODE_METRICS_SCC_TAG');
    expect(msg).not.toContain('请检查 runner 网络/代理');
    expect(jestRef.mocked(childProcess.execFileSync).mock.calls).toHaveLength(1);
    expect(jestRef.mocked(childProcess.execFileSync).mock.calls[0][0]).toBe('curl');
    expect(JSON.stringify(jestRef.mocked(childProcess.execFileSync).mock.calls[0][1])).not.toContain('api.gitcode.com');
    assertTempClean(tmp);

    // 2) 安装包阶段 404（.sha256 存在但对应架构资产未上传）→ 同样提示 HTTP 404 且清理 workDir
    jestRef.mocked(childProcess.execFileSync).mockReset();
    const archive = buildArchive();
    const sha = sha256Of(archive);
    jestRef.mocked(childProcess.execFileSync).mockImplementation((_cmd: string, args: any[]) => {
      const url = args[args.length - 1];
      if (url === DEFAULT_CHECKSUM_URL) {
        fs.writeFileSync(args[args.indexOf('-o') + 1], `${sha}  ${AMD_ASSET}\n`);
        return url;
      }
      throw httpErr(404);
    });
    msg = '';
    try {
      sccBinary.resolveSccBinary({ env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp });
    } catch (e: any) {
      msg = String(e.message || e);
    }
    expect(msg).toContain('下载 scc 安装包失败');
    expect(msg).toContain('HTTP 404');
    expect(msg).toContain(AMD_ASSET);
    expect(msg).not.toContain('请检查 runner 网络/代理');
    expect(jestRef.mocked(childProcess.execFileSync).mock.calls).toHaveLength(2);
    assertTempClean(tmp);

    // 3) 非 404 的 HTTP 失败（如 403）仍走网络/代理提示分支
    jestRef.mocked(childProcess.execFileSync).mockReset();
    jestRef.mocked(childProcess.execFileSync).mockImplementation(() => { throw httpErr(403); });
    expect(() => sccBinary.resolveSccBinary({
      env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp
    })).toThrow('请检查 runner 网络/代理');
    assertTempClean(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 在 curl 缺失时提示可操作错误，其它 curl 失败原样抛出', () => {
  const tmp = newTemp('scc-curl-err-');
  try {
    jestRef.mocked(childProcess.execFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('spawn curl ENOENT'), { code: 'ENOENT' });
    });
    expect(() => sccBinary.resolveSccBinary({
      env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp
    })).toThrow('未找到 curl 可执行文件');

    jestRef.mocked(childProcess.execFileSync).mockImplementationOnce(() => {
      throw new Error('boom');
    });
    expect(() => sccBinary.resolveSccBinary({
      env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp
    })).toThrow('boom');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 在安装包未落盘时抛出 ENOENT 并清理临时目录', () => {
  const tmp = newTemp('scc-nofile-');
  try {
    expect(() => sccBinary.resolveSccBinary({
      env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp,
      downloadFile: jestRef.fn(),
      downloadText: () => '0'.repeat(64)
    })).toThrow(/ENOENT|no such file/i);
    assertTempClean(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

export {};
