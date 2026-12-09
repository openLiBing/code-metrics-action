const core = require('@actions/core');
const { MetricsScanner, ConfigLoader } = require('./scanner');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync, execFile, execFileSync } = require('child_process');
const { sanitize } = require('./utils/sanitize');
const {
  normalizePathInput,
  resolveSourceDir,
  extractCleanGitUrl,
  isFullGitUrl,
  isValidRepoShortName,
  isWithinWorkspace,
  resolveGitUrl,
  resolveRefFromGit,
  shouldAllowDetachedInference,
  deriveCommitId
} = require('./utils/multiRepo');
const {
  planRefAttribution,
  parseRefInventory,
  needsInventory,
  isSafeRef,
  buildUnsupportedRefMessage,
  classifyRef,
  selfCheckCandidates
} = require('./utils/refKind');
const { IS_GITHUB, ciEnv, resolveCiBranch, resolveRepoUrlFromEnv, setCiOutput } = require('./utils/ciContext');
// 纯逻辑层模块以 ES import 引入，获得跨模块类型契约（strict 下不再退化为 any）
import { formatCstTime, buildSummaryMarkdown } from './utils/summary';

// 兼容下划线格式的环境变量名（CI 平台 env 块通常不支持连字符变量名）
// 优先读取 INPUT_<NAME> (连字符)，回退到 INPUT_<NAME> (下划线)
function getInput(name: any) {
  const hyphenKey = `INPUT_${name.toUpperCase().replace(/-/g, '-')}`;
  const underscoreKey = `INPUT_${name.toUpperCase().replace(/-/g, '_')}`;
  return process.env[hyphenKey] || process.env[underscoreKey] || core.getInput(name) || '';
}

/**
 * 写入运行摘要：
 * - GitHub Actions 写 GITHUB_STEP_SUMMARY；
 * - GitCode Actions 写 ATOMGIT_STEP_SUMMARY（流水线 summary 页面）。
 */
function appendStepSummary(markdown: any) {
  const targets = new Set(
    [process.env.GITHUB_STEP_SUMMARY, process.env.ATOMGIT_STEP_SUMMARY].filter(Boolean)
  );
  for (const file of targets) {
    try {
      fs.appendFileSync(file, markdown, 'utf8');
    } catch (e: any) {
      core.warning(`写入运行摘要失败: ${e.message}`);
    }
  }
}

/** 写入 GitCode 输出面板（ATOMGIT_OUTPUT，键值对） */
function appendAtomgitOutput(lines: any, logLabel: any) {
  const outputFile = process.env.ATOMGIT_OUTPUT;
  if (!outputFile) {
    return;
  }
  try {
    fs.appendFileSync(outputFile, lines.join('\n') + '\n', 'utf8');
  } catch (e: any) {
    core.warning(`写入${logLabel}失败: ${e.message}`);
  }
}

// ===== pip 依赖安装的索引源选择（参考 pre-commit-action 方案）=====
// 不硬编码单一镜像：先测速 PyPI 源站与华为镜像，选可用且更快的一个作为本次安装的 PIP_INDEX_URL，
// 避免执行机到某个源出网被重置（Connection reset by peer）时安装必然失败
// 镜像地址改为环境变量注入（PIP_MIRROR_DEFAULT），源码不再硬编码第三方镜像公网地址；
// 未配置时回退默认值（与原硬编码值一致，等价变换）（Ref #22，与 pre-commit-action #12 同款）
const PIP_MIRROR_DEFAULT = process.env.PIP_MIRROR_DEFAULT || 'https://mirrors.huaweicloud.com/repository/pypi/simple';
const PIP_ORIGINAL = 'https://pypi.org/simple'; // gitleaks:allow 官方 PyPI 源，功能必需
const PIP_SPEED_TEST_TIMEOUT = 5;

// 探测索引源首字节耗时（毫秒），超时或不可达返回 -1。
// 只请求该索引下 lizard 单包页面的首个字节（-r 0-0 + time_starttransfer）：
// 整个 simple 索引页面体积很大，5 秒内拉不完会被误判为不可达，导致测速失去区分度
function testUrlSpeed(indexUrl: any) {
  const probeUrl = `${indexUrl.replace(/\/$/, '')}/lizard/`;
  return new Promise<number>((resolve) => {
    execFile(
      'curl',
      [
        '-s', '-o', '/dev/null', '-w', '%{time_starttransfer}',
        '--max-time', String(PIP_SPEED_TEST_TIMEOUT),
        '-r', '0-0', probeUrl
      ],
      { encoding: 'utf8', timeout: (PIP_SPEED_TEST_TIMEOUT + 2) * 1000 },
      (err: any, stdout: any) => {
        // 镜像忽略 Range 返回全量时会被 --max-time 截断（err 非空），
        // 但首字节耗时已由 -w 写出，仍可据此比较，故 err 非空也尝试解析
        const seconds = parseFloat((stdout || '').trim());
        resolve(isNaN(seconds) || seconds <= 0 ? -1 : Math.round(seconds * 1000));
      }
    );
  });
}

// 并行测速 PyPI 源站与华为镜像（串行探测在双超时场景下要白等两倍时间），
// 返回可用且更快的索引地址
async function detectPipIndexUrl() {
  core.info('Probing pip index reachability...');
  const [originalMs, mirrorMs] = await Promise.all([
    testUrlSpeed(PIP_ORIGINAL),
    testUrlSpeed(PIP_MIRROR_DEFAULT)
  ]);
  core.info(`pypi.org: ${originalMs >= 0 ? originalMs + 'ms' : 'unreachable'}`);
  core.info(`huaweicloud mirror: ${mirrorMs >= 0 ? mirrorMs + 'ms' : 'unreachable'}`);
  // 两侧都不可达时回退源站（与 pre-commit-action 行为一致）
  if (originalMs < 0 && mirrorMs < 0) {
    core.warning('Both pypi.org and huaweicloud mirror are unreachable, fallback to pypi.org');
    return PIP_ORIGINAL;
  }
  if (originalMs < 0) {
    return PIP_MIRROR_DEFAULT;
  }
  if (mirrorMs < 0) {
    return PIP_ORIGINAL;
  }
  return originalMs <= mirrorMs ? PIP_ORIGINAL : PIP_MIRROR_DEFAULT;
}

async function run() {
  try {
    // ===== 统一 CI 仓多仓批量模式输入（v1.0.7，与 checkout 参数同名，全部 optional）=====
    // 缺省即推断：单仓自扫沿用 v1.0.6 行为（tag 归因不受影响，短 sha 归因仅多仓/目标仓模式启用）
    // repository：目标仓标识（完整 .git URL 或 owner/name 短写）。非空时作为上报 gitUrl（短写拼 host 成完整 URL）
    const repositoryInput = getInput('repository').trim();
    // ref：目标仓引用（v1.0.7 修正后只支持分支名）。非空时优先于 git 推断链与平台分支兜底；
    // tag / commitId 仍可检出扫描，但跳过上报（warning 提示）
    const refInput = getInput('ref').trim();
    // path：显式扫描根目录（'./' 与 '.' 归一化为未提供，见 multiRepo.ts 说明）
    const pathInput = normalizePathInput(getInput('path'));
    // 显式输入判定（仅用于日志/提示，不参与归因门控）：repository 或 path 显式提供时成立。
    // 注意 path 不是「多仓归因」信号（见 multiRepo.ts shouldAllowDetachedInference：单仓 monorepo 传 path 不算多仓）
    const explicitInputMode = !!(repositoryInput || pathInput);

    // repository 形态入口校验：只接受完整 git URL 或 owner/name 短写，拼错即失败（避免畸形 URL 延后到上报阶段）
    // 错误信息先剥凭证再 sanitize，防输入内嵌凭证进入日志（Ref #45 #64）
    if (repositoryInput && !isFullGitUrl(repositoryInput) && !isValidRepoShortName(repositoryInput)) {
      throw new Error(
        `repository 仅支持完整 git URL 或 owner/name 短写，实际输入: ${sanitize(extractCleanGitUrl(repositoryInput))}`
      );
    }

    // 扫描根派生：path 归一化后非空（显式覆盖）> './'（单仓既有行为，与 checkout path 缺省落工作区根对齐）
    const sourceDir = resolveSourceDir(pathInput);
    if (pathInput) {
      // fail-fast：显式扫描根不存在即失败，不静默回退扫描错误目录（只回显用户输入，不落绝对路径，Ref #60）
      const resolvedScanRoot = path.resolve(pathInput);
      // stat/realpath 的原生异常可能带 runner 绝对路径（EACCES/ELOOP/TOCTOU），统一转成只含用户输入的提示
      let scanRootUsable = false;
      try {
        scanRootUsable = fs.existsSync(resolvedScanRoot) && fs.statSync(resolvedScanRoot).isDirectory();
      } catch (e) {
        scanRootUsable = false;
      }
      if (!scanRootUsable) {
        throw new Error(`path 目录不存在或不是目录: ${sanitize(pathInput)}`);
      }
      // 边界校验：扫描根必须位于工作区内（防 path: '/' 或 '../..' 扫描并上传工作区外文件）
      // realpath 消解符号链接后再比较，避免链接绕过；workspace 根以进程 cwd 为准（CI runner 即工作区）
      let workspaceRoot = '';
      let realScanRoot = '';
      try {
        workspaceRoot = fs.realpathSync(process.cwd());
        realScanRoot = fs.realpathSync(resolvedScanRoot);
      } catch (e) {
        throw new Error(`path 无法解析（权限不足或符号链接异常）: ${sanitize(pathInput)}`);
      }
      if (!isWithinWorkspace(realScanRoot, workspaceRoot)) {
        // 不输出 runner 绝对路径（Ref #60），只提示相对 workspace 的输入值
        throw new Error(`path 必须位于工作区内（不允许 '../' 或绝对路径越界）: ${sanitize(pathInput)}`);
      }
    }
    const excludeDirs = getInput('exclude-dirs')
      ? getInput('exclude-dirs').split(',').map((s: any) => s.trim())
      : [];
    const allowedExtensions = getInput('allowed-extensions')
      ? getInput('allowed-extensions').split(',').map((s: any) => s.trim())
      : [];
    // 重复检测阈值：与华为云 cmetrics 官方定义对齐
    // 官方定义："连续超过 10 行代码块在其他地方重复记为一次重复"
    // - minLines=10：连续代码块至少 10 行才算一次重复
    const minLines = parseInt(getInput('min-lines') || '10', 10);
    const outputFile = getInput('output') || 'metrics.json';

    // CI 上下文兜底分支：GitHub 取 GITHUB_REF_NAME（PR 取目标分支），GitCode 取 ATOMGIT_REF_NAME
    const ciBranch = resolveCiBranch();

    // coderepo 服务地址硬编码到插件（部署时确定的固定值）；
    // 自家平台 APIG 网关端点，非第三方地址，登记白名单（合规例外）（Ref #22）
    const coderepoUrl = 'https://apig.openlibing.com:443'; // gitleaks:allow 自家平台 APIG 网关，功能必需
    // 认证模式判定（OIDC 联邦认证标识）：workflow 声明 permissions: id-token: write 时，
    // runner 注入 ACTIONS_ID_TOKEN_REQUEST_URL，走新接口（/action-api/...）+ OIDC 免密认证；
    // 未声明时走旧接口（/openlibing-coderepo/...）+ AK/SK 签名，兼容尚未适配的存量脚本
    const useOidc = !!process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    // AK/SK 凭证（仅 AK/SK 模式使用，OIDC 模式无需传入）：
    // apig-app-key/apig-app-secret 用于 APIG 上报签名，obs-ak/obs-sk 用于 OBS 全量文件上传
    const apigAppKey = getInput('apig-app-key') || '';
    const apigAppSecret = getInput('apig-app-secret') || '';
    const obsAk = getInput('obs-ak') || '';
    const obsSk = getInput('obs-sk') || '';

    // 上报用 git_url 和 branch_name：
    // 从 sourceDir 沿目录树向上找 .git（修复：sourceDir 是构建产物子目录如 source-code/target 时，
    //   .git 在 source-code/ 而非 sourceDir 内，旧逻辑只看 sourceDir/.git 会误用工作区根目录的 git）
    // 沿目录树向上查找包含 .git 的目录。.git 既可能是目录（普通仓库），
    // 也可能是文件（worktree/submodule 指向真正的 git dir），fs.existsSync 对二者均返回 true。
    // 设置向上查找最大深度为 8 层，避免异常文件系统结构下死循环或越界。
    function findGitRoot(startDir: any) {
      let cur = path.resolve(startDir);
      const root = path.parse(cur).root; // Windows: "D:\", Linux: "/"
      for (let i = 0; i < 8 && cur && cur !== root; i++) {
        const gitPath = path.join(cur, '.git');
        if (fs.existsSync(gitPath)) return cur;
        const parent = path.dirname(cur);
        if (parent === cur) break; // 已到文件系统根
        cur = parent;
      }
      return ''; // 找不到，返回空字符串让上层 fallback
    }
    let gitUrl = '';
    let branchName = '';
    let targetHeadSha = '';
    const gitRoot = findGitRoot(sourceDir);
    const gitCwd = gitRoot || process.cwd();
    if (!gitRoot) {
      core.warning(
        `未在 sourceDir(${sanitize(sourceDir)}) 的上级目录找到 .git，` +
          '将使用工作区根目录的 git remote，可能与被扫描仓库不一致'
      );
    }
    try {
      const remoteUrl = execSync('git remote get-url origin', { encoding: 'utf8', cwd: gitCwd }).trim();
      // 清洗掉 url 中可能存在的内嵌凭证（任意 scheme 的 userinfo，如 http://user:pass@host/），
      // 保留 ssh://git@ 标准用户名（Ref #45 #66，与 sec-comp #38 已批准实施同款）
      gitUrl = extractCleanGitUrl(remoteUrl);
    } catch (e: any) {
      core.warning(`从 git 命令获取仓库 remote 失败: ${sanitize(e && e.message)}`);
    }
    // 多仓模式归因可观测性：输入与扫描根不在目标仓时，若 commitId 只能回落平台 sha 须显式提示
    // repository 可能内嵌凭证，先剥凭证再 sanitize（Ref #45 #64）
    if (explicitInputMode || refInput) {
      core.info(
        `多仓模式输入: repository=${sanitize(extractCleanGitUrl(repositoryInput)) || '(推断)'} ` +
          `ref=${sanitize(refInput) || '(推断)'} path=${sanitize(pathInput) || './'}`
      );
    }
    if (!gitRoot && (explicitInputMode || refInput)) {
      core.warning('多仓模式未找到扫描根 .git，commitId 将回落平台触发 sha，可能不代表目标仓');
    }
    // git 推断链原始输出采集（决策纯函数在 multiRepo.ts；ref 推断链 = 分支→tag→短sha→平台兜底）
    let abbrevRef = '';
    let tagName = '';
    let shortSha = '';
    // ref 显式传入时整条推断链短路（结果会被 ref 覆盖），省去 3 次 git 子进程
    if (!refInput) {
      try {
        abbrevRef = execSync('git rev-parse --abbrev-ref HEAD', { encoding: 'utf8', cwd: gitCwd }).trim();
      } catch (e: any) {
        core.warning(`从 git 命令获取引用失败: ${sanitize(e && e.message)}`);
      }
      // detached HEAD（checkout 了 tag / commitId）时依次尝试 tag 名与短 sha（commit 形态归因）
      if (abbrevRef === 'HEAD') {
        try {
          tagName = execSync('git describe --tags --exact-match', { encoding: 'utf8', cwd: gitCwd }).trim();
        } catch (e: any) {
          core.warning(`当前为 detached HEAD 且无精确匹配 tag（${sanitize(e && e.message)}），采集短 sha 备用`);
        }
        if (!tagName) {
          try {
            shortSha = execSync('git rev-parse --short HEAD', { encoding: 'utf8', cwd: gitCwd }).trim();
          } catch (e: any) {
            core.warning(`当前为 detached HEAD 且无法获取短 sha: ${sanitize(e && e.message)}`);
          }
        }
      }
    }
    // 短 sha 归因门控（tag 归因不受门控，保持 v1.0.6 行为）：
    // repository 显式提供 → 多仓模式；或扫描根 remote 与流水线所在仓（平台上下文）不同 → 目标仓模式。
    // 仅 path 显式（单仓 monorepo）不算多仓信号，PR 事件 detached HEAD 须回落平台目标分支；
    // 平台上下文兼容 GitCode 的 ATOMGIT_REPOSITORY / ATOMGIT_REPO / GIT_REPOSITORY 三种写法。
    const platformRepo = IS_GITHUB
      ? ciEnv('repository')
      : String(
          process.env.ATOMGIT_REPOSITORY || process.env.ATOMGIT_REPO || process.env.GIT_REPOSITORY || ''
        ).trim();
    const allowShortShaInference = shouldAllowDetachedInference(!!repositoryInput, gitUrl, platformRepo);
    // 推断链决策：分支名 → tag 名（始终）→ 短 sha（仅多仓/目标仓模式）→ 平台上下文分支兜底（单仓既有链路保留）
    branchName = resolveRefFromGit(abbrevRef, tagName, shortSha, ciBranch, allowShortShaInference);
    // repository 显式覆盖（完整 URL 归一化 / owner/name 短写拼 host），非空时优先于推断
    gitUrl = resolveGitUrl(repositoryInput, gitUrl, IS_GITHUB);
    // GitHub 兜底：git 命令不可用时（如浅克隆异常），用平台上下文拼仓库地址（仅推断模式）
    if (!gitUrl) {
      gitUrl = resolveRepoUrlFromEnv();
    }
    // ref 显式覆盖：v1.0.7 修正后只支持分支名（参数名不变）。
    // 服务端按分支登记扫描记录，tag / commitId 无法准确归因（同一提交常位于多个分支），
    // 因此 tag / commitId 仍然执行扫描并输出结果，但跳过上报，用 warning 告知用户。
    let skipUploadReason = '';
    // 本地 ref 清单（一次 for-each-ref，不触网）：本地分支 + 任意 remote 的跟踪分支 + tag 短名。
    // 无 .git 或 git 命令失败时返回 null，ref 形态按分支 best effort 处理（后续 HEAD 自检兜底）。
    const readRefInventory = () => {
      // 完整 sha / 非法 ref / tag 显式写法在 classifyRef 里先行判定，无需清单，省一次 git 进程
      if (!gitRoot || !needsInventory(refInput)) {
        return null;
      }
      try {
        const out = execFileSync(
          'git',
          ['for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/', 'refs/tags/'],
          { cwd: gitCwd, encoding: 'utf8' }
        );
        return parseRefInventory(out.split('\n'));
      } catch (e: any) {
        core.warning(`读取本地 ref 清单失败，ref 形态按分支 best effort 处理: ${sanitize(e && e.message)}`);
        return null;
      }
    };
    // 显式 ref 的形态判定结果：归因自检据此选全限定引用，避免同名 tag 抢先命中
    let explicitRefKind: ReturnType<typeof classifyRef> | '' = '';
    if (refInput) {
      const inventory = readRefInventory();
      explicitRefKind = classifyRef(refInput, inventory);
      const plan = planRefAttribution(refInput, inventory, ciBranch);
      branchName = plan.branchName;
      skipUploadReason = plan.skipUploadReason;
    } else if (gitRoot && branchName && (branchName === tagName || (shortSha && branchName === shortSha))) {
      // 未显式传 ref，但检出的是 tag / 短 sha（detached HEAD）：同样无法按分支上报，仅扫描并输出。
      // 文案自带主语（检出引用 + 形态），避免日志出现「指向 tag。」这类缺主语的行
      const kind = branchName === tagName ? 'tag' : 'commit';
      skipUploadReason = `检出引用 ${sanitize(branchName)} ${buildUnsupportedRefMessage(kind)}`;
    }

    // commitId 无条件取扫描根（目标仓）真实 HEAD：多仓模式 = 目标仓提交；
    // 单仓模式与平台触发 sha 同值，零回归。取不到回落平台触发 sha（可溯源流水线）
    if (gitRoot) {
      try {
        targetHeadSha = execSync('git rev-parse HEAD', { encoding: 'utf8', cwd: gitRoot }).trim();
      } catch (e: any) {
        core.warning(`获取扫描根 HEAD 失败，commitId 回落平台触发 sha: ${sanitize(e && e.message)}`);
      }
    }
    // 归因自检：ref 指向的提交与实际扫描 HEAD 不一致时，说明检出内容与声明 ref 不符
    // （checkout 未生效 / path 指向错仓 / 检出后被覆盖）。不阻断扫描但必须可观测。
    // ref 是外部输入，进 git argv 前先过 ref 安全白名单（与上报路径同一口径）
    if (refInput && isSafeRef(refInput) && gitRoot && targetHeadSha && explicitRefKind) {
      // 按全限定引用解析（分支用 refs/heads/<branch>，tag 用 refs/tags/<tag>）：
      // 裸名按 gitrevisions(7) 先命中 refs/tags/<name>，同名分支 + tag 并存时会拿 tag 的提交去比 HEAD
      const { revParse, forEachRef } = selfCheckCandidates(explicitRefKind, refInput, branchName);
      let resolved = '';
      for (const ref of revParse) {
        try {
          resolved = execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], {
            cwd: gitCwd,
            encoding: 'utf8'
          }).trim();
        } catch (e) {
          resolved = '';
        }
        if (resolved) {
          break;
        }
      }
      if (!resolved && forEachRef) {
        try {
          resolved = execFileSync(
            'git',
            ['for-each-ref', '--format=%(objectname)', '--count=1', forEachRef],
            { cwd: gitCwd, encoding: 'utf8' }
          ).trim();
        } catch (e) {
          resolved = '';
        }
      }
      if (resolved && resolved !== targetHeadSha) {
        core.warning(
          `ref=${sanitize(refInput)} 指向的提交 ${sanitize(resolved)} 与扫描根 HEAD ${sanitize(
            targetHeadSha
          )} 不一致，commitId 以扫描根为准（请确认 checkout 的 ref 与 path 是否指向目标仓）`
        );
      }
    }
    // tag / commitId / 非法 ref / 未知 ref：warning 告知用户「可扫描但不上报」，不阻断扫描过程。
    // 原因文案只含固定文本 + 用户原值（已 sanitize），避免控制字符伪造日志行；
    // 跳过原因已自带归因主体（显式 ref 为 `ref=<value> …`，推断路径为 `检出引用 <value> …`）
    const refWarningText = sanitize(skipUploadReason);
    if (skipUploadReason) {
      core.warning(refWarningText);
    }

    // payload 的 repository 字段已移除（勿与 v1.0.7 新增的同名输入混淆）：
    // 单仓模式下工作流所在仓 git_url 即扫描仓，后端从 gitUrl 提取 owner/repo 拼接流水线链接；
    // 多仓模式（repository 非空）下 gitUrl 已被显式覆盖为目标仓 URL
    // pipelineRunId / runNumber / commitId / pipelineName：
    // 按已判定的平台只读取对应变量（GitHub: GITHUB_*，GitCode: ATOMGIT_*）
    const pipelineRunId = ciEnv('runId');
    // runNumber 从环境变量获取，仅作记录
    const runNumber = ciEnv('runNumber');
    // commitId：无条件 = 扫描根真实提交（单仓与平台 sha 同值，口径与 CodeQL 上报 openlibing-upload-sarif 一致；
    // 多仓 = 目标仓真实 HEAD），取不到回落平台触发 sha
    const commitId = deriveCommitId(targetHeadSha, ciEnv('sha'));
    // pipelineName：流水线名称，供度量数据下钻页展示来源流水线
    const pipelineName = ciEnv('workflow');

    // 加载内置默认配置（配置文件能力已移除，运行参数统一由 action 输入覆盖）
    const config = ConfigLoader.getDefaultConfig();

    // 用 action 输入覆盖配置
    config.sourceDir = path.resolve(sourceDir);
    // excludeDirs: 如果用户显式传入了值，则覆盖默认值
    // 空数组表示不排除任何目录
    if (getInput('exclude-dirs') !== '') {
      config.excludeDirs = excludeDirs;
    }
    // allowedExtensions: 如果用户显式传入了值（包括空字符串），则覆盖默认值
    // 空数组表示不限制扩展名（检查所有文件）
    if (getInput('allowed-extensions') !== '') {
      config.allowedExtensions = allowedExtensions;
    }
    config.detectors.duplication.minLines = minLines;
    config.output = outputFile;

    // 上传配置：插件默认上传到 openLiBing（已移除 upload 开关）
    if (coderepoUrl) {
      config.uploader = {
        enabled: true,
        coderepoUrl: coderepoUrl,
        timeout: 60000,
        useOidc: useOidc,
        apigAppKey: apigAppKey,
        apigAppSecret: apigAppSecret,
        obsAk: obsAk,
        obsSk: obsSk
      };
    }

    core.info(`Upload auth mode: ${useOidc ? 'oidc (new endpoint /action-api)' : 'aksk (legacy endpoint /openlibing-coderepo)'}`);

    // 自动安装 Python 依赖（用户无需在 workflow 中手动配置 install_dependency 步骤）
    // 固定 lizard 版本，避免不同执行机装到不同版本导致指标基线不可比
    const LIZARD_VERSION = '1.24.0';
    // 先测速选定 pip 索引源；仅在本次安装子进程中通过 PIP_INDEX_URL 注入，
    // 不改写执行机的 pip 配置文件（self-hosted 常驻机上写全局配置会跨任务持久生效）
    const pipIndexUrl = await detectPipIndexUrl();
    // pip 探测与安装统一在临时空目录执行（Ref #71，与 sec-comp #39 同款）：
    // python -m 会把 cwd 置于 sys.path 首位，被测仓根目录的 pip.py / pip/ 可遮蔽官方 pip
    // 实现任意代码执行；空目录 cwd 使工作区不再位于 sys.path，遮蔽面消除。
    // 同时改用 execFileSync 参数数组直传，不经 shell 解析（Ref #26 同类面）
    const pipCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pip-install-'));
    try {
      // --break-system-packages 是 pip 23.0.1 起才提供的 PEP 668 放行开关，旧版 pip 传入会直接报
      // "no such option" 导致 lizard 安装失败，故先探测 pip 是否支持该参数，再决定是否携带
      let supportsBreakSystemPackages = false;
      try {
        const pipInstallHelp = execFileSync('python3', ['-m', 'pip', 'install', '--help'], {
          encoding: 'utf8',
          timeout: 30000,
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: pipCwd
        });
        supportsBreakSystemPackages = pipInstallHelp.includes('--break-system-packages');
      } catch (e: any) {
        // 探测失败按不支持处理（旧版 pip 无该选项），走不带该参数的命令
        core.debug(`pip install --help probe failed: ${e.message}`);
      }
      const pipInstallArgs = [
        '-m', 'pip', 'install',
        ...(supportsBreakSystemPackages ? ['--break-system-packages'] : []),
        `lizard==${LIZARD_VERSION}`
      ];
      try {
        core.info(`Installing Python dependencies (lizard==${LIZARD_VERSION}) via ${pipIndexUrl}...`);
        execFileSync('python3', pipInstallArgs, {
          stdio: 'inherit',
          timeout: 120000,
          env: { ...process.env, PIP_INDEX_URL: pipIndexUrl },
          cwd: pipCwd
        });
        core.info('Python dependencies installed successfully');
      } catch (e: any) {
        // lizard 装不上时函数级指标会静默上报为 0，故按 error 记录便于及时发现
        core.error(`Python dependency installation failed: ${e.message}. Function-level metrics may be 0.`);
      }
    } finally {
      // 清理临时目录，不在 runner 上残留
      try {
        fs.rmSync(pipCwd, { recursive: true, force: true });
      } catch (e: any) {
        // 忽略清理失败
      }
    }

    core.info('Starting code metrics scan...');
    // 只输出目录基名，不落 runner 绝对路径（Ref #60，与 sec-comp #36 同款）
    core.info(`Source directory: ${path.basename(config.sourceDir)}`);
    // 输出上报关键字段，便于排查 atomgit 上下文异常；
    // gitUrl/branchName 为外部可控字符串（git remote / 环境变量），过 sanitize 防换行注入（Ref #64）
    core.info(`gitUrl: ${sanitize(gitUrl) || '(empty)'}`);
    core.info(`branchName: ${sanitize(branchName) || '(empty)'}`);
    core.info(`pipelineRunId: ${pipelineRunId || '(empty)'}`);
    core.info(`commitId: ${commitId || '(empty)'}`);
    core.info(`pipelineName: ${pipelineName || '(empty)'}`);

    const scanner = new MetricsScanner(config);
    const result = await scanner.scan({
      sourceDir: config.sourceDir,
      output: config.output,
      upload: true,
      // tag / commitId / 非法 ref：跳过上报（仍完成扫描并输出结果）
      skipUpload: Boolean(skipUploadReason),
      gitUrl: gitUrl,
      // 分支名可能来自远端 for-each-ref（外部可控）：上报前去不可见/双向字符与凭证
      branchName: sanitize(branchName),
      pipelineRunId: pipelineRunId,
      runNumber: runNumber,
      commitId: commitId,
      pipelineName: pipelineName
    });

    // 设置输出（仅 GitHub 写 action outputs；GitCode 结果面板只保留中文概览行，不写重复英文键）
    setCiOutput('code-scale', result.codeScale);
    setCiOutput('avg-function-loc', result.avgFunctionLoc);
    setCiOutput('avg-cyclomatic-complexity', result.avgCyclomaticComplexity);
    setCiOutput('total-code-duplication-rate', result.totalCodeDuplicationRate);
    setCiOutput('total-file-duplication-rate', result.totalFileDuplicationRate);

    // 平台详情链接输出：固定 1 行（链接行或提示行，服务端保证二者互斥）
    // 单一通道独立判环境变量与兜底：未设置环境变量或写入失败仅告警降级，不影响上报结果；无链接且无提示（上报失败/链接构建异常）不输出
    const DETAIL_LINK_LABEL = '代码度量指标扫描结果';
    // detailLink/tip 为服务端响应字段，拼进日志/输出行前过 sanitize 防换行注入（Ref #64）
    // tag / commitId 跳过上报时给固定提示，避免复用「上报失败」文案造成误解
    const detailLink = skipUploadReason ? '' : sanitize(result.uploadInfo?.detailLink || '');
    const detailTip = skipUploadReason ? `本次未上报：${skipUploadReason}` : sanitize(result.uploadInfo?.tip || '');
    if (detailLink) {
      core.info(`${DETAIL_LINK_LABEL}: ${detailLink}`);
    } else if (detailTip) {
      core.info(`${DETAIL_LINK_LABEL}: ${detailTip}`);
    } else {
      core.info(`${DETAIL_LINK_LABEL}: 无链接（上报失败或链接构建异常，不输出）`);
    }

    // GitCode 输出面板：保持原有键值对输出（概览 + 详情链接），供流水线结果面板展示
    // 无函数（分母为 0）时两个均值指标为 null，统一展示 -- 而不是 null
    const displayValue = (value: unknown) => (value === null || value === undefined ? '--' : String(value));
    const overviewDisplay = [
      ['codeScale', '代码规模（codeScale）', String(result.codeScale)],
      ['avgFunctionLoc', '平均代码行数（avgFunctionLoc）', displayValue(result.avgFunctionLoc)],
      ['avgCyclomaticComplexity', '平均圈复杂度（avgCyclomaticComplexity）', displayValue(result.avgCyclomaticComplexity)],
      ['totalCodeDuplicationRate', '总代码重复率（totalCodeDuplicationRate）', `${result.totalCodeDuplicationRate}%`],
      ['totalFileDuplicationRate', '总文件重复率（totalFileDuplicationRate）', `${result.totalFileDuplicationRate}%`]
    ];
    appendAtomgitOutput(overviewDisplay.map((item: any) => `${item[1]}=${item[2]}`), '概览结果');
    if (detailLink || detailTip) {
      // 链接行 key 以 url 结尾：GitCode 按 key 末尾小写 url 判定 type=link 渲染为可点击链接
      appendAtomgitOutput(
        [detailLink ? `扫描结果url=${detailLink}` : `扫描结果=${detailTip}`],
        '扫描结果链接'
      );
    }

    // 运行摘要：GitHub 写 GITHUB_STEP_SUMMARY，GitCode 写 ATOMGIT_STEP_SUMMARY，统一使用 Markdown 表格
    // GitHub 平台摘要固定输出全英文，GitCode 保持原有中文文案
    appendStepSummary(
      buildSummaryMarkdown(
        {
          gitUrl: sanitize(gitUrl),
          branchName: sanitize(branchName),
          uploadSkipped: Boolean(skipUploadReason),
          commitId,
          pipelineRunId,
          runNumber,
          finishedAt: formatCstTime(new Date()),
          detailLink,
          detailTip
        },
        result,
        { english: IS_GITHUB }
      )
    );

    core.info('Code metrics scan completed successfully');
    core.info(`Code scale: ${result.codeScale}`);
    core.info(`Avg function LOC: ${displayValue(result.avgFunctionLoc)}`);
    core.info(`Avg cyclomatic complexity: ${displayValue(result.avgCyclomaticComplexity)}`);
    core.info(`Code duplication rate: ${result.totalCodeDuplicationRate}%`);
    core.info(`File duplication rate: ${result.totalFileDuplicationRate}%`);

  } catch (error: any) {
    core.setFailed(`Action failed with error: ${error.message}`);
  }
}

// 业务主流程由入口壳 src/index.ts 调用；此处导出 run 供入口与调试复用
module.exports = { run };

export {};
