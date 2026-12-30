/**
 * 运行时按 runner 架构从插件 release 的 scc-bins-* 发行版获取 scc 可执行文件。
 * 资产约定：scc-linux-<arch>.tar.gz + 同名 .sha256；新 scc 版本只需新建 release，无需改代码。
 * 下载、校验、解压均在进程私有临时目录完成，失败清理，避免共享目录预置与并发竞态。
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
const ALLOWED_DOWNLOAD_HOSTS = new Set(['gitcode.com', 'api.gitcode.com']);
const DOWNLOAD_TEXT_MAX_TIME = 60;
const DOWNLOAD_FILE_MAX_TIME = 600;
const MAX_TAR_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_TAR_ENTRIES = 1000;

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
    throw new Error(`不支持的运行平台 ${platform}：scc 发布包仅提供 Linux 版本，可通过 CODE_METRICS_SCC_PATH 指定本地 scc`);
  }
  if (arch === 'x64') {
    return { arch: 'amd64', assetName: 'scc-linux-amd64.tar.gz' };
  }
  if (arch === 'arm64') {
    return { arch: 'arm64', assetName: 'scc-linux-arm64.tar.gz' };
  }
  throw new Error(`不支持的 CPU 架构 ${arch}：scc 发布包仅支持 x64/arm64，可通过 CODE_METRICS_SCC_PATH 指定本地 scc`);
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

function hasAsset(release: any, name: string): boolean {
  const assets: any[] = Array.isArray(release && release.assets) ? release.assets : [];
  return assets.some((asset) => asset && asset.name === name);
}

function hasRequiredAssets(release: any, assetName: string): boolean {
  return hasAsset(release, assetName) && hasAsset(release, `${assetName}.sha256`);
}

export function selectLatestSccRelease(releases: unknown, assetName?: string): any {
  if (!Array.isArray(releases)) {
    throw new Error('scc 发行版列表格式异常：期望数组');
  }
  let latest: any = null;
  let latestVersion: number[] | null = null;
  for (const release of releases) {
    if (!release || typeof release.tag_name !== 'string') continue;
    if (release.draft === true || release.prerelease === true) continue;
    const version = parseTagVersion(release.tag_name);
    if (!version) continue;
    if (assetName && !hasRequiredAssets(release, assetName)) continue;
    if (!latestVersion || compareVersions(version, latestVersion) > 0) {
      latest = release;
      latestVersion = version;
    }
  }
  return latest;
}

export function findSccReleaseByTag(releases: unknown, tag: string): any {
  if (!SCC_TAG_RE.test(tag)) {
    throw new Error(`scc 发行版 tag 格式非法: ${tag}（应为 scc-bins-<version>）`);
  }
  if (!Array.isArray(releases)) {
    throw new Error('scc 发行版列表格式异常：期望数组');
  }
  for (const release of releases) {
    if (release && typeof release.tag_name === 'string' && release.tag_name === tag
      && release.draft !== true && release.prerelease !== true) {
      return release;
    }
  }
  return null;
}

export function validateSccUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`scc 下载地址格式无效: ${url}`);
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname)) {
    throw new Error(`scc 下载地址不受信任: ${url}`);
  }
  return url;
}

export function findAttachAssetUrl(release: any, name: string): string {
  const assets: any[] = Array.isArray(release && release.assets) ? release.assets : [];
  for (const asset of assets) {
    const url = asset && asset.browser_download_url;
    if (asset && asset.name === name && typeof url === 'string' && url.length > 0) {
      return validateSccUrl(url);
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

function isValidTarChecksum(header: Buffer): boolean {
  const stored = parseInt(header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim(), 8);
  if (!Number.isFinite(stored)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    sum += i >= 148 && i < 156 ? 32 : header[i];
  }
  return sum === stored;
}

export function extractSccFromTarGz(
  archivePath: string,
  destDir: string,
  maxOutputBytes: number = MAX_TAR_OUTPUT_BYTES
): string {
  const tarData = zlib.gunzipSync(fs.readFileSync(archivePath), { maxOutputLength: maxOutputBytes });
  let offset = 0;
  let entries = 0;
  while (offset + 512 <= tarData.length) {
    const header = tarData.subarray(offset, offset + 512);
    if (header.every((byte: number) => byte === 0)) break;
    if (entries >= MAX_TAR_ENTRIES) {
      throw new Error('scc 发布包条目数量超出上限');
    }
    if (!isValidTarChecksum(header)) {
      throw new Error('scc 发布包 tar 头校验失败');
    }
    entries++;
    const nameField = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeField = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeField, 8) || 0;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarData.length) {
      throw new Error('scc 发布包条目数据截断或大小异常');
    }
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

function buildCurlArgs(maxTimeSeconds: number, extra: string[] = []): string[] {
  return [
    '-sS',
    '-L',
    '--fail',
    '--retry',
    '3',
    '--connect-timeout',
    '10',
    '--retry-max-time',
    '60',
    '--proto',
    '=https',
    '--proto-redir',
    '=https',
    '--max-time',
    String(maxTimeSeconds),
    ...extra
  ];
}

function runCurl(args: string[], options: any): any {
  try {
    return execFileSync('curl', args, options);
  } catch (error: any) {
    if (error && error.code === 'ENOENT') {
      throw new Error('未找到 curl 可执行文件：请安装 curl，或通过 CODE_METRICS_SCC_PATH 指定本地 scc');
    }
    throw error;
  }
}

function downloadText(url: string): string {
  validateSccUrl(url);
  return runCurl([...buildCurlArgs(DOWNLOAD_TEXT_MAX_TIME), '--', url], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function downloadFile(url: string, destPath: string): void {
  validateSccUrl(url);
  runCurl([...buildCurlArgs(DOWNLOAD_FILE_MAX_TIME), '-o', destPath, '--', url], {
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
  const requestedTag = (env.CODE_METRICS_SCC_TAG || '').trim();
  const cacheKey = `${platform}|${arch}|${tmpRoot}|${requestedTag}`;
  const cached = resolvedCache.get(cacheKey);
  if (cached && fs.existsSync(cached)) {
    return cached;
  }
  if (cached) {
    resolvedCache.delete(cacheKey);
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
  const release = requestedTag
    ? findSccReleaseByTag(releases, requestedTag)
    : selectLatestSccRelease(releases, info.assetName);
  if (!release) {
    throw new Error(requestedTag
      ? `scc 发布包未就绪：未找到发行版 ${requestedTag}`
      : `scc 发布包未就绪：未找到包含 ${info.assetName} 与校验文件的 scc-bins-* 发行版`);
  }
  const archiveUrl = findAttachAssetUrl(release, info.assetName);
  const checksumUrl = findAttachAssetUrl(release, `${info.assetName}.sha256`);
  const expected = parseSha256(fetchText(checksumUrl));
  const workDir = fs.mkdtempSync(path.join(tmpRoot, 'code-metrics-action-scc-'));
  try {
    fs.chmodSync(workDir, 0o700);
    const archivePath = path.join(workDir, info.assetName);
    fetchFile(archiveUrl, archivePath);
    const actual = sha256File(archivePath);
    if (actual !== expected) {
      throw new Error(`scc 安装包校验失败: ${info.assetName} sha256 不匹配`);
    }
    const extracted = extractSccFromTarGz(archivePath, workDir);
    fs.rmSync(archivePath, { force: true });
    console.log(`[scc] 使用 scc 发行版 ${release.tag_name}（${info.assetName}），路径: ${extracted}`);
    resolvedCache.set(cacheKey, extracted);
    return extracted;
  } catch (error) {
    fs.rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}
