/**
 * 运行时按 runner 架构从插件 release 的 scc-bins-* 发行版获取 scc 可执行文件。
 * 资产约定：scc-linux-<arch>.tar.gz + 同名 .sha256；新 scc 版本只需新建 release，无需改代码。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { execFileSync } from 'child_process';

export const SCC_RELEASES_API =
  'https://api.gitcode.com/api/v5/repos/openlibing/code-metrics-action/releases?per_page=100';
const SCC_TAG_RE = /^scc-bins-(\d+(?:\.\d+){0,3})$/;
const CURL_DOWNLOAD_ARGS = ['-sS', '-L', '--fail', '--retry', '3', '--connect-timeout', '30', '--max-time', '600'];

export type SccPlatformInfo = { arch: string; assetName: string };

export type SccResolverDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
  tmpRoot?: string;
  downloadText?: (url: string) => string;
  downloadFile?: (url: string, destPath: string) => void;
};

const resolvedCache = new Map<string, string>();

export function selectSccPlatform(
  platform: string = process.platform,
  arch: string = process.arch
): SccPlatformInfo {
  if (platform !== 'linux') {
    throw new Error(`不支持的运行平台 ${platform}：scc 发布包仅提供 Linux 版本`);
  }
  if (arch === 'x64') {
    return { arch: 'amd64', assetName: 'scc-linux-amd64.tar.gz' };
  }
  if (arch === 'arm64') {
    return { arch: 'arm64', assetName: 'scc-linux-arm64.tar.gz' };
  }
  throw new Error(`不支持的 CPU 架构 ${arch}：scc 发布包仅支持 x64/arm64`);
}

function parseTagVersion(tag: string): number[] | null {
  const match = SCC_TAG_RE.exec(tag);
  if (!match) return null;
  return match[1].split('.').map((part) => Number(part));
}

function compareVersions(a: number[], b: number[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function selectLatestSccRelease(releases: unknown): any {
  if (!Array.isArray(releases)) {
    throw new Error('scc 发行版列表格式异常：期望数组');
  }
  let latest: any = null;
  let latestVersion: number[] | null = null;
  for (const release of releases) {
    if (!release || typeof release.tag_name !== 'string') continue;
    const version = parseTagVersion(release.tag_name);
    if (!version) continue;
    if (!latestVersion || compareVersions(version, latestVersion) > 0) {
      latest = release;
      latestVersion = version;
    }
  }
  return latest;
}

export function findAttachAssetUrl(release: any, name: string): string {
  const assets: any[] = Array.isArray(release && release.assets) ? release.assets : [];
  for (const asset of assets) {
    const url = asset && asset.browser_download_url;
    if (asset && asset.name === name && typeof url === 'string' && url.length > 0) {
      return url;
    }
  }
  const tag = release && release.tag_name ? release.tag_name : '(unknown)';
  throw new Error(`scc 发行版 ${tag} 缺少资产 ${name}`);
}

export function parseSha256(text: string): string {
  const match = /^([0-9a-fA-F]{64})\b/.exec((text || '').trim());
  if (!match) {
    throw new Error('scc 校验文件格式异常：未找到 sha256');
  }
  return match[1].toLowerCase();
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function extractSccFromTarGz(archivePath: string, destDir: string): string {
  const tarData = zlib.gunzipSync(fs.readFileSync(archivePath));
  let offset = 0;
  while (offset + 512 <= tarData.length) {
    const header = tarData.subarray(offset, offset + 512);
    if (header.every((byte: number) => byte === 0)) break;
    const nameField = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeField = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeField, 8) || 0;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const typeFlag = String.fromCharCode(header[156]);
    const normalized = nameField.replace(/^\.\//, '');
    if (normalized === 'scc' && (typeFlag === '0' || typeFlag === '\0')) {
      fs.mkdirSync(destDir, { recursive: true });
      const target = path.join(destDir, 'scc');
      fs.writeFileSync(target, tarData.subarray(dataStart, dataEnd));
      fs.chmodSync(target, 0o755);
      return target;
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw new Error('scc 发布包中未找到 scc 可执行文件');
}

function downloadText(url: string): string {
  return execFileSync('curl', [...CURL_DOWNLOAD_ARGS, '--max-time', '60', url], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function downloadFile(url: string, destPath: string): void {
  execFileSync('curl', [...CURL_DOWNLOAD_ARGS, '-o', destPath, url], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

export function resolveSccBinary(deps: SccResolverDeps = {}): string {
  const env = deps.env || process.env;
  const override = env.CODE_METRICS_SCC_PATH;
  if (override) {
    return override;
  }
  const platform = deps.platform || process.platform;
  const arch = deps.arch || process.arch;
  const tmpRoot = deps.tmpRoot || os.tmpdir();
  const cacheKey = `${platform}|${arch}|${tmpRoot}`;
  const cached = resolvedCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const info = selectSccPlatform(platform, arch);
  const fetchText = deps.downloadText || downloadText;
  const fetchFile = deps.downloadFile || downloadFile;
  const rawReleases = fetchText(SCC_RELEASES_API);
  let releases: unknown;
  try {
    releases = JSON.parse(rawReleases);
  } catch (error: any) {
    throw new Error(`scc 发行版列表解析失败: ${error.message}`);
  }
  const release = selectLatestSccRelease(releases);
  if (!release) {
    throw new Error('scc 发布包未就绪：未找到 scc-bins-* 发行版');
  }
  const archiveUrl = findAttachAssetUrl(release, info.assetName);
  const checksumUrl = findAttachAssetUrl(release, `${info.assetName}.sha256`);
  const workDir = path.join(tmpRoot, 'code-metrics-action-scc', release.tag_name, info.arch);
  const sccPath = path.join(workDir, 'scc');
  if (fs.existsSync(sccPath)) {
    resolvedCache.set(cacheKey, sccPath);
    return sccPath;
  }
  fs.mkdirSync(workDir, { recursive: true });
  const archivePath = path.join(workDir, info.assetName);
  try {
    fetchFile(archiveUrl, archivePath);
    const expected = parseSha256(fetchText(checksumUrl));
    const actual = sha256File(archivePath);
    if (actual !== expected) {
      throw new Error(`scc 安装包校验失败: ${info.assetName} sha256 不匹配`);
    }
    const extracted = extractSccFromTarGz(archivePath, workDir);
    resolvedCache.set(cacheKey, extracted);
    return extracted;
  } finally {
    if (fs.existsSync(archivePath)) {
      fs.rmSync(archivePath, { force: true });
    }
  }
}
