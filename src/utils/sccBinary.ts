/**
 * 运行时按 runner 架构从指定 tag（默认 scc-bins-v1）的插件 release 直链下载 scc 二进制发行版。
 * 资产约定：scc-linux-<arch>.tar.gz + 同名 .sha256；不调用 GitCode 发行版 API，
 * 默认使用 tag scc-bins-v1；使用方切换版本可通过 CODE_METRICS_SCC_TAG 指定目标 release tag（无需改代码），
 * 插件默认版本升级则更新 DEFAULT_SCC_RELEASE_TAG 或原地更新该 tag 下的 scc 资产。
 * 下载、校验、解压均在进程私有临时目录完成，失败清理，避免共享目录预置与并发竞态。
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { execFileSync } from 'child_process';
import { errorText, summarizeError } from './errorSummary';

const DEFAULT_SCC_RELEASE_TAG = 'scc-bins-v1';
const SCC_RELEASE_DOWNLOAD_BASE =
  'https://gitcode.com/openlibing/code-metrics-action/releases/download';
const MAX_SCC_RELEASE_TAG_LENGTH = 100;
const ALLOWED_DOWNLOAD_HOSTS = new Set(['gitcode.com', 'file-cdn.gitcode.com']);
const DOWNLOAD_TEXT_MAX_TIME = 60;
const DOWNLOAD_FILE_MAX_TIME = 600;
const MAX_CURL_REDIRECTS = 5;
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
const createdWorkDirs = new Set<string>();
let exitCleanupRegistered = false;

// 进程退出时清理本次运行创建的私有目录与进程内缓存，避免成功路径残留临时目录
export function cleanupResolvedSccDirs(): void {
  for (const dir of createdWorkDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 退出清理尽力而为，忽略清理失败
    }
  }
  createdWorkDirs.clear();
  resolvedCache.clear();
}

function trackWorkDir(workDir: string): void {
  createdWorkDirs.add(workDir);
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.once('exit', cleanupResolvedSccDirs);
  }
}

// Windows 不按权限位判定可执行性，仅非 Windows 平台校验 mode 的执行位
export function assertSccOverrideMode(override: string, mode: number, platform: string): void {
  if (platform !== 'win32' && (mode & 0o111) === 0) {
    throw new Error(`CODE_METRICS_SCC_PATH 指向的 scc 不可执行: ${override}`);
  }
}

function validateSccOverride(override: string, platform: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(override);
  } catch {
    throw new Error(`CODE_METRICS_SCC_PATH 指向的 scc 不存在: ${override}`);
  }
  if (!stat.isFile()) {
    throw new Error(`CODE_METRICS_SCC_PATH 指向的不是文件: ${override}`);
  }
  assertSccOverrideMode(override, stat.mode, platform);
}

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

function resolveSccReleaseTag(env: NodeJS.ProcessEnv): string {
  const tag = (env.CODE_METRICS_SCC_TAG || '').trim() || DEFAULT_SCC_RELEASE_TAG;
  if (
    tag.length > MAX_SCC_RELEASE_TAG_LENGTH ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tag) ||
    tag.includes('..')
  ) {
    throw new Error(`CODE_METRICS_SCC_TAG 格式非法: ${tag}（须以字母数字开头，仅含字母数字、.、_、-，不含连续点且不超过 ${MAX_SCC_RELEASE_TAG_LENGTH} 字符）`);
  }
  return tag;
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
    // 重试预算与单次最大时间对齐，避免长下载被固定的 60s 重试窗口截断
    '--retry-max-time',
    String(maxTimeSeconds),
    '--max-redirs',
    String(MAX_CURL_REDIRECTS),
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

// 读取子进程错误的 stderr（execFileSync 可能单独挂在 error.stderr 上，而 summarizeError 只读 message）
function decodeStderr(error: unknown): string {
  const rawStderr = error && typeof error === 'object'
    ? (error as { stderr?: unknown }).stderr
    : undefined;
  if (rawStderr === undefined || rawStderr === null || rawStderr === '') {
    return '';
  }
  return Buffer.isBuffer(rawStderr) ? rawStderr.toString('utf8') : String(rawStderr);
}

// 把 message 与 stderr 并入 summarizeError 统一管线：过滤 Command failed 回显行、提取错误关键行并去重，再做凭证清洗/路径脱敏/500 字符截断。
// 不把 error.code 拼到首行开头，避免与 stderr 行只差退出码前缀而绕过去重
function curlErrorSummary(error: unknown): string {
  const msg = error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
    ? (error as { message: string }).message
    : errorText(error);
  return summarizeError(`${msg}\n${decodeStderr(error)}`);
}

// 识别 HTTP 404（curl --fail 对 404 退出码为 22，错误文本含 404 状态），用于区分 tag/资产缺失与网络故障。
// 子进程 error.code 是退出码或 ENOENT 等系统码而非 HTTP 状态，不作为 404 依据；
// 非英文 locale 只匹配 curl 自身 "curl: (22)" 错误行，避免命令回显 URL 含 404 词元或时间戳误命中。
function isHttpNotFoundError(error: unknown): boolean {
  const err = (error && typeof error === 'object') ? (error as { status?: unknown }) : {};
  if (err.status === 404) {
    return true;
  }
  const summary = curlErrorSummary(error);
  if (/returned error:\s*404\b/i.test(summary)
    || /\bHTTP\/\d(?:\.\d)?\s+404\b/.test(summary)
    || /\bstatus(?:\s*code)?\s*[:=]?\s*404\b/i.test(summary)) {
    return true;
  }
  return decodeStderr(error)
    .split(/\r?\n/)
    .some((line) => /^\s*curl:\s*\(22\)[^\r\n]*\b404\b/.test(line));
}

// 把 curl 的原始错误包装成带阶段与处置指引的错误：404 引导核对 tag/资产，其余引导检查网络/代理
function downloadStageError(stage: string, url: string, error: unknown): Error {
  if (isHttpNotFoundError(error)) {
    return new Error(
      `${stage}失败（${url}）：scc 发布包或对应架构资产不存在（HTTP 404），请核对 CODE_METRICS_SCC_TAG 是否拼写正确、该 release 资产是否已上传，或设置 CODE_METRICS_SCC_PATH 使用本地 scc（原始错误：${curlErrorSummary(error)}）`
    );
  }
  return new Error(
    `${stage}失败（${url}）: ${curlErrorSummary(error)}；请检查 runner 网络/代理，或设置 CODE_METRICS_SCC_PATH 使用本地 scc`
  );
}

function fetchTextWithStage(fetchText: (url: string) => string, url: string, stage: string): string {
  try {
    return fetchText(url);
  } catch (error: any) {
    throw downloadStageError(stage, url, error);
  }
}

function downloadText(url: string): string {
  validateSccUrl(url);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-metrics-action-curl-'));
  const bodyPath = path.join(tmpDir, 'body');
  try {
    const effectiveUrl = runCurl([
      ...buildCurlArgs(DOWNLOAD_TEXT_MAX_TIME),
      '-o', bodyPath,
      '-w', '%{url_effective}',
      '--', url
    ], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    // -L 会跟随跨主机重定向：用 curl 输出的最终 URL 复核落点仍在白名单内
    validateSccUrl(String(effectiveUrl).trim());
    return fs.readFileSync(bodyPath, 'utf8');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function downloadFile(url: string, destPath: string): void {
  validateSccUrl(url);
  const effectiveUrl = runCurl([
    ...buildCurlArgs(DOWNLOAD_FILE_MAX_TIME),
    '-o', destPath,
    '-w', '%{url_effective}',
    '--', url
  ], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  validateSccUrl(String(effectiveUrl).trim());
}

export function resolveSccBinary(deps: SccResolverDeps = {}): string {
  const env = deps.env || process.env;
  const platform = deps.platform || process.platform;
  const override = env.CODE_METRICS_SCC_PATH;
  if (override) {
    validateSccOverride(override, platform);
    return override;
  }
  const arch = deps.arch || process.arch;
  const tmpRoot = deps.tmpRoot || os.tmpdir();
  const tag = resolveSccReleaseTag(env);
  const cacheKey = `${platform}|${arch}|${tmpRoot}|${tag}`;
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
  const archiveUrl = validateSccUrl(`${SCC_RELEASE_DOWNLOAD_BASE}/${tag}/${info.assetName}`);
  const checksumUrl = `${archiveUrl}.sha256`;
  const expected = parseSha256(fetchTextWithStage(fetchText, checksumUrl, '下载 scc 校验文件'));
  const workDir = fs.mkdtempSync(path.join(tmpRoot, 'code-metrics-action-scc-'));
  trackWorkDir(workDir);
  try {
    fs.chmodSync(workDir, 0o700);
    const archivePath = path.join(workDir, info.assetName);
    try {
      fetchFile(archiveUrl, archivePath);
    } catch (error: any) {
      throw downloadStageError('下载 scc 安装包', archiveUrl, error);
    }
    const actual = sha256File(archivePath);
    if (actual !== expected) {
      throw new Error(`scc 安装包校验失败: ${info.assetName} sha256 不匹配`);
    }
    const extracted = extractSccFromTarGz(archivePath, workDir);
    fs.rmSync(archivePath, { force: true });
    console.log(`[scc] 使用 scc 发行版 ${tag}（${info.assetName}），下载地址: ${archiveUrl}，路径: ${extracted}`);
    resolvedCache.set(cacheKey, extracted);
    return extracted;
  } catch (error) {
    fs.rmSync(workDir, { recursive: true, force: true });
    createdWorkDirs.delete(workDir);
    throw error;
  }
}
