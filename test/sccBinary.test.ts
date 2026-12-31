/**
 * scc 运行时解析单测：平台/架构选择、发行版与资产解析、URL 校验、sha256 校验、tar 解包、
 * 私有临时目录与清理、缓存与环境变量覆盖。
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

function releaseObj(asset: string, tag: string = TAG, extra: Record<string, unknown> = {}) {
  return {
    tag_name: tag,
    assets: [
      { name: asset, browser_download_url: `${RELEASE_BASE}/${tag}/${asset}` },
      { name: `${asset}.sha256`, browser_download_url: `${RELEASE_BASE}/${tag}/${asset}.sha256` }
    ],
    ...extra
  };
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
});

test('selectSccPlatform 仅支持 Linux x64/arm64', () => {
  expect(sccBinary.selectSccPlatform('linux', 'x64')).toEqual({ arch: 'amd64', assetName: AMD_ASSET });
  expect(sccBinary.selectSccPlatform('linux', 'arm64')).toEqual({ arch: 'arm64', assetName: ARM_ASSET });
  expect(() => sccBinary.selectSccPlatform('darwin', 'x64')).toThrow('不支持的运行平台 darwin');
  expect(() => sccBinary.selectSccPlatform('win32', 'x64')).toThrow('可通过 CODE_METRICS_SCC_PATH 指定本地 scc');
  expect(() => sccBinary.selectSccPlatform('linux', 'ia32')).toThrow('不支持的 CPU 架构 ia32');
});

test('selectLatestSccRelease 过滤预发布与缺资产发行版并选择列表中首个合规发行版', () => {
  expect(() => sccBinary.selectLatestSccRelease(null)).toThrow('scc 发行版列表格式异常');
  expect(sccBinary.selectLatestSccRelease([])).toBeNull();
  expect(sccBinary.selectLatestSccRelease([
    null,
    { tag_name: 123 },
    releaseObj(AMD_ASSET, 'scc-bins-4.2.0'),
    releaseObj(AMD_ASSET, 'v1')
  ], AMD_ASSET)).toEqual(releaseObj(AMD_ASSET, 'scc-bins-4.2.0'));
  expect(sccBinary.selectLatestSccRelease([
    { tag_name: 'v1.0.0' },
    releaseObj(AMD_ASSET, 'scc-bins-4.2.0'),
    releaseObj(AMD_ASSET, 'v1')
  ], AMD_ASSET)).toEqual(releaseObj(AMD_ASSET, 'scc-bins-4.2.0'));

  const draftRelease = releaseObj(AMD_ASSET, 'scc-bins-4.3.0', { draft: true });
  const preRelease = releaseObj(AMD_ASSET, 'scc-bins-4.2.0', { prerelease: true });
  const missingChecksum = {
    tag_name: 'scc-bins-4.1.5',
    assets: [{ name: AMD_ASSET, browser_download_url: `${RELEASE_BASE}/${TAG}/${AMD_ASSET}` }]
  };
  const noAssets = { tag_name: 'scc-bins-4.1.4', assets: 'invalid' };
  const complete = releaseObj(AMD_ASSET);
  expect(sccBinary.selectLatestSccRelease(
    [draftRelease, preRelease, missingChecksum, noAssets, complete],
    AMD_ASSET
  )).toEqual(complete);
  // 不传 assetName 时只按列表顺序选择（含 draft/prerelease 过滤）
  expect(sccBinary.selectLatestSccRelease([draftRelease, complete])).toEqual(complete);
  expect(sccBinary.selectLatestSccRelease([{ tag_name: 'v1.0.0' }, complete])).toEqual({ tag_name: 'v1.0.0' });
});

test('findSccReleaseByTag 精确匹配任意格式 tag 的非预发布发行版', () => {
  const release = releaseObj(AMD_ASSET);
  expect(sccBinary.findSccReleaseByTag([release], TAG)).toEqual(release);
  expect(sccBinary.findSccReleaseByTag([{ tag_name: TAG, draft: true }], TAG)).toBeNull();
  expect(sccBinary.findSccReleaseByTag([{ tag_name: TAG, prerelease: true }], TAG)).toBeNull();
  expect(sccBinary.findSccReleaseByTag([], TAG)).toBeNull();
  expect(sccBinary.findSccReleaseByTag([{ tag_name: 'scc-bins-v1' }], TAG)).toEqual({ tag_name: 'scc-bins-v1' });
  expect(() => sccBinary.findSccReleaseByTag(null, TAG)).toThrow('scc 发行版列表格式异常');
});

test('validateSccUrl 仅接受 gitcode 域名下的 https 地址', () => {
  expect(sccBinary.validateSccUrl(`${RELEASE_BASE}/${TAG}/${AMD_ASSET}`))
    .toBe(`${RELEASE_BASE}/${TAG}/${AMD_ASSET}`);
  expect(sccBinary.validateSccUrl('https://api.gitcode.com/api/v5/x')).toBe('https://api.gitcode.com/api/v5/x');
  expect(sccBinary.validateSccUrl('https://file-cdn.gitcode.com/10565146/releases/x.zip'))
    .toBe('https://file-cdn.gitcode.com/10565146/releases/x.zip');
  expect(() => sccBinary.validateSccUrl('not-a-url')).toThrow('scc 下载地址格式无效');
  expect(() => sccBinary.validateSccUrl('http://gitcode.com/x')).toThrow('scc 下载地址不受信任');
  expect(() => sccBinary.validateSccUrl('https://evil.example/x')).toThrow('scc 下载地址不受信任');
});

test('findAttachAssetUrl 仅在资产名称与可信下载地址均有效时返回 URL', () => {
  const release = {
    tag_name: TAG,
    assets: [{ name: AMD_ASSET, browser_download_url: `${RELEASE_BASE}/${TAG}/${AMD_ASSET}` }]
  };
  expect(sccBinary.findAttachAssetUrl(release, AMD_ASSET)).toBe(`${RELEASE_BASE}/${TAG}/${AMD_ASSET}`);
  expect(() => sccBinary.findAttachAssetUrl({ tag_name: TAG, assets: [{ name: AMD_ASSET }] }, AMD_ASSET))
    .toThrow(`scc 发行版 ${TAG} 缺少资产 ${AMD_ASSET}`);
  expect(() => sccBinary.findAttachAssetUrl({ tag_name: TAG }, ARM_ASSET))
    .toThrow(`scc 发行版 ${TAG} 缺少资产 ${ARM_ASSET}`);
  expect(() => sccBinary.findAttachAssetUrl(null, ARM_ASSET))
    .toThrow(`scc 发行版 (unknown) 缺少资产 ${ARM_ASSET}`);
  expect(() => sccBinary.findAttachAssetUrl({
    tag_name: TAG,
    assets: [{ name: AMD_ASSET, browser_download_url: 'http://gitcode.com/x' }]
  }, AMD_ASSET)).toThrow('scc 下载地址不受信任');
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
    expect(sccBinary.resolveSccBinary({ env: { CODE_METRICS_SCC_PATH: executable } })).toBe(executable);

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

test('resolveSccBinary 下载、校验并解压在私有目录，进程内命中缓存', () => {
  const tmp = newTemp('scc-resolve-');
  try {
    const archive = buildArchive();
    const sha = crypto.createHash('sha256').update(archive).digest('hex');
    const fetchText = jestRef.fn((url: string) => {
      if (url === sccBinary.SCC_RELEASES_API) return JSON.stringify([releaseObj(AMD_ASSET)]);
      expect(url).toBe(`${RELEASE_BASE}/${TAG}/${AMD_ASSET}.sha256`);
      return `${sha}  ${AMD_ASSET}\n`;
    });
    const fetchFile = jestRef.fn((_url: string, destPath: string) => {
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
    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(TAG));

    expect(sccBinary.resolveSccBinary(deps)).toBe(result);
    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(fetchFile).toHaveBeenCalledTimes(1);

    // 缓存路径被外部清理后需重新下载校验，不复用失效路径
    fs.rmSync(path.dirname(result), { recursive: true, force: true });
    const refreshed = sccBinary.resolveSccBinary(deps);
    expect(refreshed).not.toBe(result);
    expect(fs.readFileSync(refreshed, 'utf8')).toBe('scc-binary');
    expect(fetchText).toHaveBeenCalledTimes(4);
    expect(fetchFile).toHaveBeenCalledTimes(2);

    // 退出清理会删除成功路径创建的私有目录并清空进程内缓存
    sccBinary.cleanupResolvedSccDirs();
    expect(fs.existsSync(path.dirname(refreshed))).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 分页拉取发行版列表（第一页满 100 条时继续取下一页）', () => {
  const tmp = newTemp('scc-pages-');
  try {
    const archive = buildArchive();
    const sha = crypto.createHash('sha256').update(archive).digest('hex');
    const page1 = Array.from({ length: 100 }, (_v, i) => ({ tag_name: `v1.0.${i}`, assets: [] }));
    const fetchText = jestRef.fn((url: string) => {
      if (url === sccBinary.SCC_RELEASES_API) return JSON.stringify(page1);
      if (url === `${sccBinary.SCC_RELEASES_API}&page=2`) {
        return JSON.stringify([releaseObj(AMD_ASSET, 'scc-bins-4.2.0')]);
      }
      if (url.endsWith('.sha256')) return `${sha}  ${AMD_ASSET}\n`;
      throw new Error(`unexpected url: ${url}`);
    });
    const fetchFile = jestRef.fn((_url: string, destPath: string) => fs.writeFileSync(destPath, archive));
    const log = jestRef.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = sccBinary.resolveSccBinary({
        env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp,
        downloadText: fetchText, downloadFile: fetchFile
      });
      expect(fs.readFileSync(result, 'utf8')).toBe('scc-binary');
      expect(fetchText).toHaveBeenCalledWith(`${sccBinary.SCC_RELEASES_API}&page=2`);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('scc-bins-4.2.0'));
    } finally {
      log.mockRestore();
      sccBinary.cleanupResolvedSccDirs();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 支持 CODE_METRICS_SCC_TAG 固定版本并跳过更安全的更新版本', () => {
  const tmp = newTemp('scc-tag-');
  try {
    const archive = buildArchive();
    const sha = crypto.createHash('sha256').update(archive).digest('hex');
    const fetchText = jestRef.fn((url: string) => {
      if (url === sccBinary.SCC_RELEASES_API) {
        return JSON.stringify([
          releaseObj(AMD_ASSET, 'scc-bins-4.2.0'),
          releaseObj(AMD_ASSET, TAG)
        ]);
      }
      expect(url).toBe(`${RELEASE_BASE}/${TAG}/${AMD_ASSET}.sha256`);
      return `${sha}  ${AMD_ASSET}\n`;
    });
    const fetchFile = jestRef.fn((_url: string, destPath: string) => fs.writeFileSync(destPath, archive));
    const result = sccBinary.resolveSccBinary({
      env: { CODE_METRICS_SCC_TAG: TAG },
      platform: 'linux', arch: 'x64', tmpRoot: tmp,
      downloadText: fetchText, downloadFile: fetchFile
    });
    expect(result).toMatch(/[\\/]code-metrics-action-scc-/);
    expect(fetchText).toHaveBeenCalledWith(`${RELEASE_BASE}/${TAG}/${AMD_ASSET}.sha256`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 覆盖发行版列表异常、无可选发行版与 tag 未命中', () => {
  const tmp = newTemp('scc-errors-');
  try {
    const base = { env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp };
    expect(() => sccBinary.resolveSccBinary({
      ...base, downloadText: () => 'not-json', downloadFile: jestRef.fn()
    })).toThrow('scc 发行版列表解析失败');
    expect(() => sccBinary.resolveSccBinary({
      ...base, downloadText: () => '{"message":"not an array"}', downloadFile: jestRef.fn()
    })).toThrow('scc 发行版列表格式异常：期望数组');
    expect(() => sccBinary.resolveSccBinary({
      ...base, downloadText: () => '[]', downloadFile: jestRef.fn()
    })).toThrow('scc 发布包未就绪：未找到包含');
    expect(() => sccBinary.resolveSccBinary({
      env: { CODE_METRICS_SCC_TAG: TAG }, platform: 'linux', arch: 'x64', tmpRoot: tmp,
      downloadText: () => JSON.stringify([releaseObj(AMD_ASSET, 'scc-bins-4.2.0')]),
      downloadFile: jestRef.fn()
    })).toThrow(`scc 发布包未就绪：未找到发行版 ${TAG}`);
    // tag 不再限制格式，未命中时同样报「未找到发行版」
    expect(() => sccBinary.resolveSccBinary({
      env: { CODE_METRICS_SCC_TAG: 'not-exist' }, platform: 'linux', arch: 'x64', tmpRoot: tmp,
      downloadText: () => '[]',
      downloadFile: jestRef.fn()
    })).toThrow('scc 发布包未就绪：未找到发行版 not-exist');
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
      downloadText: (url: string) => (url === sccBinary.SCC_RELEASES_API
        ? JSON.stringify([releaseObj(AMD_ASSET)])
        : '0'.repeat(64))
    })).toThrow('scc 安装包校验失败');
    assertTempClean(tmp);

    const noSccArchive = zlib.gzipSync(buildTar([{ name: './README.md', content: 'x' }]));
    const noSccSha = crypto.createHash('sha256').update(noSccArchive).digest('hex');
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadFile: (_url: string, destPath: string) => fs.writeFileSync(destPath, noSccArchive),
      downloadText: (url: string) => (url === sccBinary.SCC_RELEASES_API
        ? JSON.stringify([releaseObj(AMD_ASSET)])
        : noSccSha)
    })).toThrow('scc 发布包中未找到 scc 可执行文件');
    assertTempClean(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 默认使用 curl 下载文本与安装包，参数受控且不重复 --max-time', () => {
  const tmp = newTemp('scc-curl-');
  try {
    const archive = buildArchive();
    const sha = crypto.createHash('sha256').update(archive).digest('hex');
    jestRef.mocked(childProcess.execFileSync).mockImplementation((_cmd: string, args: any[]) => {
      const url = args[args.length - 1];
      const outputIndex = args.indexOf('-o');
      const bodyPath = outputIndex >= 0 ? args[outputIndex + 1] : '';
      if (url === sccBinary.SCC_RELEASES_API) {
        fs.writeFileSync(bodyPath, JSON.stringify([releaseObj(AMD_ASSET)]));
      } else if (url.endsWith('.sha256')) {
        fs.writeFileSync(bodyPath, `${sha}  ${AMD_ASSET}\n`);
      } else if (url.endsWith(AMD_ASSET)) {
        fs.writeFileSync(bodyPath, archive);
      } else {
        throw new Error(`unexpected url: ${url}`);
      }
      return url;
    });
    const result = sccBinary.resolveSccBinary({ env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp });
    expect(fs.readFileSync(result, 'utf8')).toBe('scc-binary');
    const calls = jestRef.mocked(childProcess.execFileSync).mock.calls;
    expect(calls).toHaveLength(3);
    for (const [, args] of calls) {
      expect(args.filter((arg: string) => arg === '--max-time')).toHaveLength(1);
      expect(args).toContain('--');
      expect(args).toContain('--proto');
      expect(args).toContain('--proto-redir');
      expect(args).toContain('--max-redirs');
      const retryMaxTime = args[args.indexOf('--retry-max-time') + 1];
      expect(retryMaxTime).toBe(args[args.indexOf('--max-time') + 1]);
    }
    sccBinary.cleanupResolvedSccDirs();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 在 curl 实际落点重定向到白名单外主机时拒绝', () => {
  const tmp = newTemp('scc-redirect-');
  try {
    jestRef.mocked(childProcess.execFileSync).mockImplementation((_cmd: string, args: any[]) => {
      const url = args[args.length - 1];
      const bodyPath = args[args.indexOf('-o') + 1];
      if (url === sccBinary.SCC_RELEASES_API) {
        fs.writeFileSync(bodyPath, JSON.stringify([releaseObj(AMD_ASSET)]));
        return url;
      }
      return 'https://evil.example/redirected';
    });
    expect(() => sccBinary.resolveSccBinary({
      env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp
    })).toThrow('scc 下载地址不受信任');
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
      downloadText: (url: string) => {
        if (url === sccBinary.SCC_RELEASES_API) return JSON.stringify([releaseObj(AMD_ASSET)]);
        throw new Error('curl timeout');
      },
      downloadFile: jestRef.fn()
    })).toThrow('下载 scc 校验文件失败');
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: (url: string) => (url === sccBinary.SCC_RELEASES_API
        ? JSON.stringify([releaseObj(AMD_ASSET)])
        : `${'0'.repeat(64)}  ${AMD_ASSET}`),
      downloadFile: () => { throw new Error('curl exit 28'); }
    })).toThrow('下载 scc 安装包失败');
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: (url: string) => {
        if (url === sccBinary.SCC_RELEASES_API) return JSON.stringify([releaseObj(AMD_ASSET)]);
        throw new Error('curl timeout');
      },
      downloadFile: jestRef.fn()
    })).toThrow('请检查 runner 网络/代理');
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
      downloadText: (url: string) => (url === sccBinary.SCC_RELEASES_API
        ? JSON.stringify([releaseObj(AMD_ASSET)])
        : '0'.repeat(64))
    })).toThrow(/ENOENT|no such file/i);
    assertTempClean(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

export {};
