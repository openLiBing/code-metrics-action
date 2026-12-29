/**
 * Python 依赖（lizard）安装（参考 pre-commit-action 方案）。
 *
 * - 索引源：先测速 pypi.org 源站与华为云镜像，测速结果只用于判断可达性与决定先试哪一个；
 *   所选源在下载阶段变慢或失败时，按失败分类改用另一个源重试一次；
 * - 失败分类：网络类失败（读超时、连接失败、域名解析失败、SSL 错误、下载中断、镜像中找不到该版本）
 *   自动换源重试；非网络类失败（python3 缺失、pip 不可用、PEP 668 受管环境、权限不足）不重试；
 * - 成功判据：`python3 -m lizard --version` 退出码为 0，而不只看 pip 的退出码；
 * - 安装失败返回失败结果，由入口层终止整个插件执行（不再继续扫描并上报不完整指标）。
 *
 * 镜像地址由环境变量 PIP_MIRROR_DEFAULT 注入，未配置时回退默认值；
 * 索引地址只在本次安装子进程中通过 PIP_INDEX_URL 注入，不改写执行机的 pip 配置文件。
 */
import { errorText, meaningfulErrorLines, summarizeError } from './errorSummary';
const { sanitize } = require('./sanitize');

const core = require('@actions/core');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

export const PIP_INDEX_ORIGINAL = 'https://pypi.org/simple'; // gitleaks:allow 官方 PyPI 源，功能必需
export const PIP_INDEX_MIRROR_DEFAULT = 'https://mirrors.huaweicloud.com/repository/pypi/simple';
const SPEED_TEST_TIMEOUT_SECONDS = 5;
// 固定 lizard 版本，避免不同执行机装到不同版本导致指标基线不可比
const LIZARD_VERSION = '1.24.0';
// pip 读超时（默认 15 秒在镜像下载大包时容易超时）
const PIP_READ_TIMEOUT_SECONDS = 60;
// 单次安装（含下载）的整体超时
const INSTALL_TIMEOUT_MS = 300 * 1000;
const PROBE_TIMEOUT_MS = 30 * 1000;
const MAX_STDERR_BYTES = 10 * 1024 * 1024;

export interface InstallResult {
  ok: boolean;
  /** 失败原因摘要（最后一次错误的关键行），ok 时为 undefined */
  error?: string;
}

export type InstallFailureKind = 'network' | 'other';

/** 网络类失败特征：读超时 / 连接失败 / 域名解析失败 / SSL 错误 / 下载中断 / 镜像中找不到该版本 */
const NETWORK_ERROR_PATTERNS: RegExp[] = [
  /timed? ?out|timeout|ETIMEDOUT/i,
  /ECONNREFUSED|ECONNRESET|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|EPIPE/,
  /connection (reset|refused|aborted|broken|failed)|ConnectionError/i,
  /ENOTFOUND|EAI_AGAIN|getaddrinfo|name resolution|name or service not known|nodename nor servname/i,
  /\bssl\b|sslv|tlsv|certificate/i,
  /IncompleteRead|ProtocolError|ChunkedEncoding|ServerDisconnected|RemoteDisconnected/i,
  /No matching distribution|Could not find a version/i
];

/** 失败分类：只看去掉命令回显后的错误行（命令行参数里的 --timeout 不能触发网络类判定） */
export function classifyInstallFailure(error: unknown): InstallFailureKind {
  const text = meaningfulErrorLines(error).join('\n');
  return NETWORK_ERROR_PATTERNS.some((pattern) => pattern.test(text)) ? 'network' : 'other';
}

// 探测索引源首字节耗时（毫秒），超时或不可达返回 -1。
// 只请求该索引下 lizard 单包页面的首个字节（-r 0-0 + time_starttransfer）：
// 整个 simple 索引页面体积很大，5 秒内拉不完会被误判为不可达，导致测速失去区分度
function testUrlSpeed(indexUrl: string): Promise<number> {
  const probeUrl = `${indexUrl.replace(/\/$/, '')}/lizard/`;
  return new Promise<number>((resolve) => {
    childProcess.execFile(
      'curl',
      [
        '-s', '-o', '/dev/null', '-w', '%{time_starttransfer}',
        '--max-time', String(SPEED_TEST_TIMEOUT_SECONDS),
        '-r', '0-0', probeUrl
      ],
      { encoding: 'utf8', timeout: (SPEED_TEST_TIMEOUT_SECONDS + 2) * 1000 },
      (err: any, stdout: any) => {
        // 镜像忽略 Range 返回全量时会被 --max-time 截断（err 非空），
        // 但首字节耗时已由 -w 写出，仍可据此比较，故 err 非空也尝试解析
        const seconds = parseFloat((stdout || '').trim());
        resolve(isNaN(seconds) || seconds <= 0 ? -1 : Math.round(seconds * 1000));
      }
    );
  });
}

/** 决定尝试顺序：可达且更快的源先试，不可达的源排后（仍作为换源重试的候选）；都不可达时源站优先 */
export function rankPipIndexUrls(
  originalMs: number,
  mirrorMs: number,
  originalUrl: string,
  mirrorUrl: string
): string[] {
  if (originalMs < 0 && mirrorMs >= 0) {
    return [mirrorUrl, originalUrl];
  }
  if (mirrorMs < 0 && originalMs >= 0) {
    return [originalUrl, mirrorUrl];
  }
  return originalMs <= mirrorMs ? [originalUrl, mirrorUrl] : [mirrorUrl, originalUrl];
}

// 并行测速 PyPI 源站与华为云镜像（串行探测在双超时场景下要白等两倍时间），返回尝试顺序
export async function detectPipIndexUrls(
  mirrorUrl: string = process.env.PIP_MIRROR_DEFAULT || PIP_INDEX_MIRROR_DEFAULT
): Promise<string[]> {
  core.info('Probing pip index reachability...');
  const [originalMs, mirrorMs] = await Promise.all([
    testUrlSpeed(PIP_INDEX_ORIGINAL),
    testUrlSpeed(mirrorUrl)
  ]);
  core.info(`pypi.org: ${originalMs >= 0 ? originalMs + 'ms' : 'unreachable'}`);
  core.info(`huaweicloud mirror: ${mirrorMs >= 0 ? mirrorMs + 'ms' : 'unreachable'}`);
  if (originalMs < 0 && mirrorMs < 0) {
    // 两侧都不可达时按源站优先的顺序逐个尝试，由换源重试兜底
    core.warning('Both pypi.org and huaweicloud mirror are unreachable from the speed probe, will try each index in turn');
  }
  return rankPipIndexUrls(originalMs, mirrorMs, PIP_INDEX_ORIGINAL, mirrorUrl);
}

// --break-system-packages 是 pip 23.0.1 起才提供的 PEP 668 放行开关，旧版 pip 传入会直接报
// "no such option" 导致 lizard 安装失败，故先探测 pip 是否支持该参数，再决定是否携带
function supportsBreakSystemPackages(cwd: string): boolean {
  try {
    const pipInstallHelp = childProcess.execFileSync('python3', ['-m', 'pip', 'install', '--help'], {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: cwd
    });
    return String(pipInstallHelp).includes('--break-system-packages');
  } catch (e: any) {
    // 探测失败按不支持处理（旧版 pip 无该选项），走不带该参数的命令
    core.debug(`pip install --help probe failed: ${errorText(e)}`);
    return false;
  }
}

// pip 探测与安装统一在临时空目录执行（Ref #71，与 sec-comp #39 同款）：
// python -m 会把 cwd 置于 sys.path 首位，被测仓根目录的 pip.py / pip/ 可遮蔽官方 pip
// 实现任意代码执行；空目录 cwd 使工作区不再位于 sys.path，遮蔽面消除。
// 参数以数组直传不经 shell 解析（Ref #26 同类面）；stderr 捕获用于失败分类，stdout 透传到日志
function runPipInstall(cwd: string, indexUrl: string, version: string): void {
  const pipInstallArgs = [
    '-m', 'pip', 'install',
    ...(supportsBreakSystemPackages(cwd) ? ['--break-system-packages'] : []),
    `lizard==${version}`,
    '--timeout', String(PIP_READ_TIMEOUT_SECONDS)
  ];
  childProcess.execFileSync('python3', pipInstallArgs, {
    cwd: cwd,
    timeout: INSTALL_TIMEOUT_MS,
    env: { ...process.env, PIP_INDEX_URL: indexUrl },
    stdio: ['ignore', 'inherit', 'pipe'],
    maxBuffer: MAX_STDERR_BYTES
  });
}

// 成功判据：lizard 已可执行且能输出版本（退出码 0）；同样在空目录执行，避免被测仓的 lizard.py 遮蔽
function verifyLizard(cwd: string): string {
  const version = childProcess.execFileSync('python3', ['-m', 'lizard', '--version'], {
    cwd: cwd,
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return String(version).trim();
}

/** 从 lizard --version 输出中提取版本号（兼容 "1.24.0" 与 "lizard 1.24.0" 形态） */
export function parseLizardVersion(output: string): string {
  const match = String(output || '').match(/\d+\.\d+(?:\.\d+)?/);
  return match ? match[0] : '';
}

function isExpectedLizardVersion(output: string, version: string): boolean {
  return parseLizardVersion(output) === version;
}

/**
 * 安装 lizard：按尝试顺序逐个索引源执行 pip install，网络类失败或装完后 lizard 不可用时换下一个源；
 * 非网络类失败立即停止。两个源都失败时返回最后一次错误的关键摘要。
 */
export async function ensurePythonDependencies(
  options: { indexUrls?: string[]; version?: string } = {}
): Promise<InstallResult> {
  const version = options.version || LIZARD_VERSION;
  const indexUrls =
    options.indexUrls && options.indexUrls.length > 0 ? options.indexUrls : await detectPipIndexUrls();
  const pipCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pip-install-'));
  let lastError: unknown;
  try {
    // 预检：runner 镜像可能已预装 lizard，且版本必须与固定基线一致时才无需 pip install
    try {
      const existingVersion = verifyLizard(pipCwd);
      if (isExpectedLizardVersion(existingVersion, version)) {
        core.info(`Python dependencies already available (lizard ${existingVersion}), skip installation`);
        return { ok: true };
      }
      core.warning(
        `Python dependency version mismatch: found lizard ${existingVersion}, expected ${version}; installing pinned version`
      );
    } catch {
      // lizard 尚未安装，继续安装流程
    }
    for (const indexUrl of indexUrls) {
      const safeIndexUrl = sanitize(indexUrl);
      try {
        core.info(`Installing Python dependencies (lizard==${version}) via ${safeIndexUrl}...`);
        runPipInstall(pipCwd, indexUrl, version);
      } catch (e) {
        lastError = e;
        const kind = classifyInstallFailure(e);
        core.warning(`lizard install via ${safeIndexUrl} failed (${kind}): ${summarizeError(e)}`);
        // 非网络类失败（python3 缺失、pip 不可用、受管环境、权限不足）换源也无济于事
        if (kind === 'other') {
          break;
        }
        continue;
      }
      try {
        const lizardVersion = verifyLizard(pipCwd);
        if (!isExpectedLizardVersion(lizardVersion, version)) {
          throw new Error(`lizard 版本不匹配: 期望 ${version}，实际 ${lizardVersion || '未知'}`);
        }
        core.info(`Python dependencies installed successfully (lizard ${lizardVersion})`);
        return { ok: true };
      } catch (e) {
        // pip 退出码为 0 但 lizard 不可用或版本不符合固定基线：视为该源安装失败，换下一个源重试
        lastError = e;
        core.warning(`lizard is not usable after installing via ${safeIndexUrl}: ${summarizeError(e)}`);
      }
    }
    // 安装流程全部失败时兜底再验证一次：环境里确实已有符合固定版本的 lizard（例如并发/预装）时仍可恢复
    try {
      const lizardVersion = verifyLizard(pipCwd);
      if (!isExpectedLizardVersion(lizardVersion, version)) {
        throw new Error(`lizard 版本不匹配: 期望 ${version}，实际 ${lizardVersion || '未知'}`);
      }
      core.info(`Python dependencies are available after install failure (lizard ${lizardVersion})`);
      return { ok: true };
    } catch {
      // 保留安装阶段记录的 lastError
    }
  } finally {
    // 清理临时目录，不在 runner 上残留
    try {
      fs.rmSync(pipCwd, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
  const error = summarizeError(lastError);
  core.error(`Python dependency installation failed: ${error}. Code metrics scan aborted.`);
  return { ok: false, error: error };
}
