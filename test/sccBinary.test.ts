/**
 * scc 运行时解析单测：平台/架构选择、发行版与资产解析、sha256 校验、tar 解包、缓存与环境变量覆盖。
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

const TAG = 'scc-bins-4.1.0';
const AMD_ASSET = 'scc-linux-amd64.tar.gz';
const ARM_ASSET = 'scc-linux-arm64.tar.gz';

function buildTar(entries: Array<{ name: string; type?: string; content?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content || '');
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, 'utf8');
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(entry.type || '0', 156, 1, 'ascii');
    blocks.push(header, content);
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

function releaseObj(asset: string) {
  return {
    tag_name: TAG,
    assets: [
      { name: asset, browser_download_url: `https://dl.example/${asset}` },
      { name: `${asset}.sha256`, browser_download_url: `https://dl.example/${asset}.sha256` }
    ]
  };
}

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(childProcess.execFileSync).mockReset();
});

test('selectSccPlatform 仅支持 Linux x64/arm64', () => {
  expect(sccBinary.selectSccPlatform('linux', 'x64')).toEqual({ arch: 'amd64', assetName: AMD_ASSET });
  expect(sccBinary.selectSccPlatform('linux', 'arm64')).toEqual({ arch: 'arm64', assetName: ARM_ASSET });
  expect(() => sccBinary.selectSccPlatform('darwin', 'x64')).toThrow('不支持的运行平台 darwin');
  expect(() => sccBinary.selectSccPlatform('linux', 'ia32')).toThrow('不支持的 CPU 架构 ia32');
  expect(() => sccBinary.selectSccPlatform()).toThrow();
});

test('selectLatestSccRelease 过滤非数组与非法 tag 并选择最高版本', () => {
  expect(() => sccBinary.selectLatestSccRelease(null)).toThrow('scc 发行版列表格式异常');
  expect(sccBinary.selectLatestSccRelease([])).toBeNull();
  expect(sccBinary.selectLatestSccRelease([
    null,
    { tag_name: 'v1.0.0' },
    { tag_name: 123 },
    { tag_name: 'scc-bins-4.1' },
    { tag_name: 'scc-bins-4.1.0', name: 'old' },
    { tag_name: 'scc-bins-4.1.10', name: 'new' },
    { tag_name: 'scc-bins-4.1.10', name: 'dup' },
    { tag_name: 'scc-bins-4.0.9', name: 'old2' }
  ])).toEqual({ tag_name: 'scc-bins-4.1.10', name: 'new' });
});

test('findAttachAssetUrl 仅在资产名称与下载地址均有效时返回 URL', () => {
  const release = { tag_name: TAG, assets: [{ name: AMD_ASSET, browser_download_url: 'https://dl/amd' }] };
  expect(sccBinary.findAttachAssetUrl(release, AMD_ASSET)).toBe('https://dl/amd');
  expect(() => sccBinary.findAttachAssetUrl({ tag_name: TAG, assets: [{ name: AMD_ASSET }] }, AMD_ASSET))
    .toThrow(`scc 发行版 ${TAG} 缺少资产 ${AMD_ASSET}`);
  expect(() => sccBinary.findAttachAssetUrl({ tag_name: TAG }, ARM_ASSET))
    .toThrow(`scc 发行版 ${TAG} 缺少资产 ${ARM_ASSET}`);
  expect(() => sccBinary.findAttachAssetUrl(null, ARM_ASSET))
    .toThrow(`scc 发行版 (unknown) 缺少资产 ${ARM_ASSET}`);
});

test('parseSha256 解析校验文件并拒绝非法格式', () => {
  const hex = 'ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  expect(sccBinary.parseSha256(`${hex}  ${AMD_ASSET}`)).toBe(hex.toLowerCase());
  expect(() => sccBinary.parseSha256('')).toThrow('scc 校验文件格式异常：未找到 sha256');
  expect(() => sccBinary.parseSha256('not-a-hash')).toThrow('scc 校验文件格式异常');
});

test('extractSccFromTarGz 解出 scc 并保留其它条目跳过逻辑', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-extract-'));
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

test('resolveSccBinary 优先返回 CODE_METRICS_SCC_PATH 指定的本地路径', () => {
  expect(sccBinary.resolveSccBinary({ env: { CODE_METRICS_SCC_PATH: '/custom/scc' } })).toBe('/custom/scc');
});

test('resolveSccBinary 下载、校验并解压，且同参数命中缓存', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-resolve-'));
  try {
    const archive = buildArchive();
    const sha = crypto.createHash('sha256').update(archive).digest('hex');
    const fetchText = jestRef.fn((url: string) => {
      if (url === sccBinary.SCC_RELEASES_API) return JSON.stringify([releaseObj(AMD_ASSET)]);
      expect(url).toBe(`https://dl.example/${AMD_ASSET}.sha256`);
      return `${sha}  ${AMD_ASSET}\n`;
    });
    const fetchFile = jestRef.fn((_url: string, destPath: string) => {
      fs.writeFileSync(destPath, archive);
    });
    const deps = { env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp, downloadText: fetchText, downloadFile: fetchFile };
    const result = sccBinary.resolveSccBinary(deps);
    expect(result).toBe(path.join(tmp, 'code-metrics-action-scc', TAG, 'amd64', 'scc'));
    expect(fs.readFileSync(result, 'utf8')).toBe('scc-binary');
    expect(fs.existsSync(path.join(tmp, 'code-metrics-action-scc', TAG, 'amd64', AMD_ASSET))).toBe(false);
    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(fetchFile).toHaveBeenCalledTimes(1);

    expect(sccBinary.resolveSccBinary(deps)).toBe(result);
    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(fetchFile).toHaveBeenCalledTimes(1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 已有解压产物时直接复用', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-reuse-'));
  try {
    const workDir = path.join(tmp, 'code-metrics-action-scc', TAG, 'arm64');
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'scc'), 'existing');
    const fetchText = jestRef.fn(() => JSON.stringify([releaseObj(ARM_ASSET)]));
    const fetchFile = jestRef.fn(() => { throw new Error('should not download'); });
    const result = sccBinary.resolveSccBinary({
      env: {}, platform: 'linux', arch: 'arm64', tmpRoot: tmp, downloadText: fetchText, downloadFile: fetchFile
    });
    expect(result).toBe(path.join(workDir, 'scc'));
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(fetchFile).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 覆盖发行版列表异常与无匹配发行版', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-errors-'));
  try {
    const base = { env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp };
    expect(() => sccBinary.resolveSccBinary({
      ...base, downloadText: () => 'not-json', downloadFile: jestRef.fn()
    })).toThrow('scc 发行版列表解析失败');
    expect(() => sccBinary.resolveSccBinary({
      ...base, downloadText: () => '[]', downloadFile: jestRef.fn()
    })).toThrow('scc 发布包未就绪：未找到 scc-bins-* 发行版');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 校验失败与缺少 scc 时清理安装包并抛错', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-invalid-'));
  try {
    const archive = buildArchive();
    const archiveDir = path.join(tmp, 'code-metrics-action-scc', TAG, 'amd64');
    const fetchFile = jestRef.fn((_url: string, destPath: string) => fs.writeFileSync(destPath, archive));
    const base = { env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp, downloadFile: fetchFile };

    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadText: (url: string) => (url === sccBinary.SCC_RELEASES_API
        ? JSON.stringify([releaseObj(AMD_ASSET)])
        : '0'.repeat(64))
    })).toThrow('scc 安装包校验失败');
    expect(fs.existsSync(path.join(archiveDir, AMD_ASSET))).toBe(false);

    const noSccArchive = zlib.gzipSync(buildTar([{ name: './README.md', content: 'x' }]));
    const noSccSha = crypto.createHash('sha256').update(noSccArchive).digest('hex');
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadFile: (_url: string, destPath: string) => fs.writeFileSync(destPath, noSccArchive),
      downloadText: (url: string) => (url === sccBinary.SCC_RELEASES_API
        ? JSON.stringify([releaseObj(AMD_ASSET)])
        : noSccSha)
    })).toThrow('scc 发布包中未找到 scc 可执行文件');
    expect(fs.existsSync(path.join(archiveDir, AMD_ASSET))).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 默认使用 curl 下载文本与安装包', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-curl-'));
  try {
    const archive = buildArchive();
    const sha = crypto.createHash('sha256').update(archive).digest('hex');
    jestRef.mocked(childProcess.execFileSync).mockImplementation((_cmd: string, args: any[]) => {
      const outputIndex = args.indexOf('-o');
      if (outputIndex >= 0) {
        fs.writeFileSync(args[outputIndex + 1], archive);
        return Buffer.alloc(0);
      }
      const url = args[args.length - 1];
      if (url === sccBinary.SCC_RELEASES_API) return JSON.stringify([releaseObj(AMD_ASSET)]);
      if (url.endsWith('.sha256')) return `${sha}  ${AMD_ASSET}\n`;
      throw new Error(`unexpected url: ${url}`);
    });
    const result = sccBinary.resolveSccBinary({ env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp });
    expect(fs.readFileSync(result, 'utf8')).toBe('scc-binary');
    expect(childProcess.execFileSync).toHaveBeenCalledTimes(3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSccBinary 在安装包未落盘时异常退出且 finally 不误删', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scc-nofile-'));
  try {
    const base = { env: {}, platform: 'linux', arch: 'x64', tmpRoot: tmp };
    expect(() => sccBinary.resolveSccBinary({
      ...base,
      downloadFile: jestRef.fn(),
      downloadText: (url: string) => (url === sccBinary.SCC_RELEASES_API
        ? JSON.stringify([releaseObj(AMD_ASSET)])
        : '0'.repeat(64))
    })).toThrow();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

export {};
