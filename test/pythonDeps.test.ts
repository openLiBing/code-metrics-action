/**
 * Python 依赖安装单测：失败分类、源排序、测速探测与换源重试流程。
 * 全程 mock child_process（本机不依赖真实 python3 / curl）。
 */
const { test, describe, expect, jest: jestRef, beforeEach } = require('@jest/globals');

jestRef.mock('@actions/core', () => ({
  info: jestRef.fn(),
  warning: jestRef.fn(),
  error: jestRef.fn(),
  debug: jestRef.fn()
}));

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execFile: jestRef.fn(),
  execFileSync: jestRef.fn()
}));

const childProcess = require('child_process');
const core = require('@actions/core');
const {
  PIP_INDEX_MIRROR_DEFAULT,
  PIP_INDEX_ORIGINAL,
  classifyInstallFailure,
  detectPipIndexUrls,
  ensurePythonDependencies,
  parseLizardVersion,
  rankPipIndexUrls
} = require('../src/utils/pythonDeps');

const ORIGINAL = 'https://pypi.org/simple';
const MIRROR = 'https://repo.huaweicloud.com/repository/pypi/simple';

/** pip 回显行（含 --timeout 参数）：分类时必须被当作噪音行，不能误判为网络类失败 */
const PIP_ECHO = 'python3 -m pip install lizard==1.24.0 --timeout 60';

beforeEach(() => {
  jestRef.mocked(childProcess.execFileSync).mockReset();
  jestRef.mocked(childProcess.execFile).mockReset();
});

describe('classifyInstallFailure 失败分类', () => {
  test('网络类：读超时 / 连接失败 / 域名解析失败 / SSL 错误 / 下载中断 / 镜像缺版本', () => {
    const networkSamples = [
      "Command failed: " +
        PIP_ECHO +
        "\npip._vendor.urllib3.exceptions.ReadTimeoutError: HTTPSConnectionPool(host='files.pythonhosted.org', port=443): Read timed out.",
      'ConnectionResetError: [Errno 104] Connection reset by peer',
      'Failed to establish a new connection: [Errno -3] Temporary failure in name resolution',
      'SSLError: SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed',
      'requests.exceptions.ChunkedEncodingError: Connection broken: IncompleteRead(0 bytes read)',
      "ERROR: Could not find a version that satisfies the requirement lizard==9.9.9 (from versions: none)",
      'ERROR: No matching distribution found for lizard==9.9.9'
    ];
    for (const sample of networkSamples) {
      expect(classifyInstallFailure(sample)).toBe('network');
    }
  });

  test('网络类：子进程错误码 ETIMEDOUT / ENOTFOUND / ECONNRESET', () => {
    for (const code of ['ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET']) {
      const err = new Error('Command failed: ' + PIP_ECHO);
      (err as { code?: string }).code = code;
      expect(classifyInstallFailure(err)).toBe('network');
    }
  });

  test('非网络类：python3 缺失 / pip 不可用 / PEP 668 受管环境 / 权限不足 / 未知输出', () => {
    const otherSamples = [
      'Error: spawnSync python3 ENOENT',
      '/usr/bin/python3: No module named pip',
      'error: externally-managed-environment\n\n× This environment is externally managed',
      "PermissionError: [Errno 13] Permission denied: '/usr/lib/python3/dist-packages'",
      '/usr/bin/python3: No module named lizard',
      'error: no such option: --break-system-packages',
      'something went wrong'
    ];
    for (const sample of otherSamples) {
      expect(classifyInstallFailure(sample)).toBe('other');
    }
  });

  test('pip 命令回显中的 --timeout 与包名不算网络类失败', () => {
    const text = `Command failed: ${PIP_ECHO}\nERROR: externally-managed-environment`;
    expect(classifyInstallFailure(text)).toBe('other');
  });
});

describe('rankPipIndexUrls 测速结果只决定先后顺序', () => {
  test('两个源都可达时按响应时间排序', () => {
    expect(rankPipIndexUrls(800, 200, ORIGINAL, MIRROR)).toEqual([MIRROR, ORIGINAL]);
    expect(rankPipIndexUrls(200, 800, ORIGINAL, MIRROR)).toEqual([ORIGINAL, MIRROR]);
  });

  test('只有一个源可达时可达的源优先', () => {
    expect(rankPipIndexUrls(-1, 200, ORIGINAL, MIRROR)).toEqual([MIRROR, ORIGINAL]);
    expect(rankPipIndexUrls(200, -1, ORIGINAL, MIRROR)).toEqual([ORIGINAL, MIRROR]);
  });

  test('两个源都不可达或耗时相同时先试 pypi.org', () => {
    expect(rankPipIndexUrls(-1, -1, ORIGINAL, MIRROR)).toEqual([ORIGINAL, MIRROR]);
    expect(rankPipIndexUrls(300, 300, ORIGINAL, MIRROR)).toEqual([ORIGINAL, MIRROR]);
  });
});

describe('detectPipIndexUrls 可达性探测', () => {
  /** 按 URL 返回 curl 的 time_starttransfer 输出；返回 undefined 表示 curl 回调返回错误 */
  function mockProbe(outputs: Record<string, string | Error>) {
    jestRef.mocked(childProcess.execFile).mockImplementation(((...args: unknown[]) => {
      const argv = args[1] as string[];
      const callback = args[3] as (err: Error | null, stdout: string) => void;
      const url = argv[argv.length - 1].replace(/\/lizard\/$/, '');
      const output = outputs[url];
      if (output instanceof Error) {
        callback(output, '');
      } else {
        callback(null, output ?? '');
      }
      return undefined;
    }) as never);
  }

  test('两个源都可达时按响应时间返回源列表', async () => {
    mockProbe({ [ORIGINAL]: '0.800', [MIRROR]: '0.200' });
    await expect(detectPipIndexUrls(MIRROR)).resolves.toEqual([MIRROR, ORIGINAL]);
  });

  test('输出无法解析为耗时（含 curl 失败）时视为不可达，仍返回两个源', async () => {
    mockProbe({ [ORIGINAL]: new Error('curl: (28) timeout'), [MIRROR]: 'not-a-number' });
    await expect(detectPipIndexUrls(MIRROR)).resolves.toEqual([ORIGINAL, MIRROR]);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('Both pypi.org and huaweicloud mirror are unreachable')
    );
  });
});

describe('ensurePythonDependencies 安装流程', () => {
  type Scenario = {
    /** 每个源一次 pip install 的结果；缺省为成功 */
    pip?: Record<string, Error | undefined>;
    /** lizard --version 依次返回的结果（字符串或 Error）；用尽后重复最后一个；缺省为一直失败 */
    verify?: Array<string | Error>;
  };

  const NO_MODULE_LIZARD = new Error("Command failed: python3 -m lizard --version\n/usr/bin/python3: No module named lizard");

  /**
   * 按 python3 子命令分发 mock：
   * - `pip install --help`：成功（支持 --break-system-packages）
   * - `pip install lizard==x`：按 PIP_INDEX_URL 查 scenario.pip
   * - `lizard --version`：按 scenario.verify 序列（第 1 次是安装前预检）
   */
  function mockPython(scenario: Scenario) {
    const verifyResults: Array<string | Error> = scenario.verify ?? [NO_MODULE_LIZARD];
    let verifyCallIndex = 0;
    jestRef.mocked(childProcess.execFileSync).mockImplementation(((...args: unknown[]) => {
      const command = String(args[0]);
      const argv = args[1] as string[];
      const options = args[2] as { env?: Record<string, string> } | undefined;
      if (command !== 'python3') {
        throw new Error(`unexpected command: ${command}`);
      }
      if (argv.includes('--help')) {
        return '--break-system-packages  Allow pip to modify the system environment';
      }
      if (argv.some((arg) => arg.includes('lizard=='))) {
        const indexUrl = options?.env?.PIP_INDEX_URL ?? '';
        const outcome = scenario.pip?.[indexUrl];
        if (outcome) {
          throw outcome;
        }
        return '';
      }
      if (argv.includes('--version')) {
        const result = verifyResults[Math.min(verifyCallIndex, verifyResults.length - 1)];
        verifyCallIndex += 1;
        if (result instanceof Error) {
          throw result;
        }
        return result;
      }
      throw new Error(`unexpected argv: ${argv.join(' ')}`);
    }) as never);
  }

  function pipInstallCalls() {
    return jestRef
      .mocked(childProcess.execFileSync)
      .mock.calls.filter((call: any[]) => (call[1] as string[]).some((arg) => arg.includes('lizard==')))
      .map((call: any[]) => ({
        args: call[1] as string[],
        timeout: (call[2] as { timeout?: number }).timeout,
        env: (call[2] as { env: Record<string, string> }).env
      }));
  }

  const NETWORK_ERROR = new Error(
    `Command failed: ${PIP_ECHO}\npip._vendor.urllib3.exceptions.ReadTimeoutError: HTTPSConnectionPool(host='files.pythonhosted.org', port=443): Read timed out.`
  );
  const PEP668_ERROR = new Error(
    `Command failed: ${PIP_ECHO}\nerror: externally-managed-environment\n× This environment is externally managed`
  );

  test('pip 命令带 --timeout 60 与 300 秒整体超时，并用 PIP_INDEX_URL 指定源', async () => {
    mockPython({ verify: [NO_MODULE_LIZARD, '1.24.0'] });
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL, MIRROR] });
    expect(result).toEqual({ ok: true });
    const [call] = pipInstallCalls();
    expect(call.args).toEqual(['-m', 'pip', 'install', '--break-system-packages', 'lizard==1.24.0', '--timeout', '60']);
    expect(call.timeout).toBe(300000);
    expect(call.env.PIP_INDEX_URL).toBe(ORIGINAL);
  });

  test('第一个源出现网络类失败时改用另一个源重试并成功', async () => {
    mockPython({ pip: { [ORIGINAL]: NETWORK_ERROR }, verify: [NO_MODULE_LIZARD, '1.24.0'] });
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL, MIRROR] });
    expect(result).toEqual({ ok: true });
    expect(pipInstallCalls().map((call: { env: Record<string, string> }) => call.env.PIP_INDEX_URL)).toEqual([ORIGINAL, MIRROR]);
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining(`lizard install via ${ORIGINAL} failed (network)`)
    );
  });

  test('第一个源出现非网络类失败时不重试', async () => {
    mockPython({ pip: { [ORIGINAL]: PEP668_ERROR } });
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL, MIRROR] });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('externally-managed-environment');
    expect(pipInstallCalls().map((call: { env: Record<string, string> }) => call.env.PIP_INDEX_URL)).toEqual([ORIGINAL]);
  });

  test('两个源都失败时返回最后一次错误的关键摘要', async () => {
    const lastError = new Error(`Command failed: ${PIP_ECHO}\nERROR: No matching distribution found for lizard==1.24.0`);
    mockPython({ pip: { [ORIGINAL]: NETWORK_ERROR, [MIRROR]: lastError } });
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL, MIRROR] });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('ERROR: No matching distribution found for lizard==1.24.0');
    expect(pipInstallCalls()).toHaveLength(2);
    expect(core.error).toHaveBeenCalledWith(expect.stringContaining('Python dependency installation failed'));
  });

  test('pip 成功但 lizard --version 失败时视为失败并换源重试', async () => {
    const verifyError = NO_MODULE_LIZARD;
    mockPython({ verify: [NO_MODULE_LIZARD, verifyError] });
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL, MIRROR] });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('No module named lizard');
    expect(pipInstallCalls()).toHaveLength(2);
  });

  test('python3 缺失时不重试', async () => {
    const enoent = new Error('spawnSync python3 ENOENT');
    (enoent as { code?: string }).code = 'ENOENT';
    jestRef.mocked(childProcess.execFileSync).mockImplementation((() => {
      throw enoent;
    }) as never);
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL, MIRROR] });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('ENOENT');
    expect(pipInstallCalls()).toHaveLength(1);
  });

  test('已预装 lizard 时跳过 pip install 直接成功', async () => {
    mockPython({ verify: ['1.24.0'] });
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL, MIRROR] });
    expect(result).toEqual({ ok: true });
    expect(pipInstallCalls()).toHaveLength(0);
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('already available'));
  });

  test('安装全部失败但环境里已有可用 lizard 时兜底验证成功', async () => {
    mockPython({ pip: { [ORIGINAL]: NETWORK_ERROR, [MIRROR]: NETWORK_ERROR }, verify: [NO_MODULE_LIZARD, '1.24.0'] });
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL, MIRROR] });
    expect(result).toEqual({ ok: true });
    expect(pipInstallCalls()).toHaveLength(2);
  });

  test('parseLizardVersion 提取版本号并兼容带前缀的输出', () => {
    expect(parseLizardVersion('1.24.0')).toBe('1.24.0');
    expect(parseLizardVersion('lizard 1.24.0')).toBe('1.24.0');
    expect(parseLizardVersion('')).toBe('');
  });

  test('预装 lizard 版本与固定基线不一致时触发安装并在匹配后成功', async () => {
    mockPython({ verify: ['1.23.0', '1.24.0'] });
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL] });
    expect(result).toEqual({ ok: true });
    expect(pipInstallCalls()).toHaveLength(1);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('version mismatch'));
  });

  test('安装后 lizard 版本仍不匹配时按失败处理并换源', async () => {
    mockPython({ verify: ['1.23.0', '1.24.1', '1.24.1'] });
    const result = await ensurePythonDependencies({ indexUrls: [ORIGINAL, MIRROR] });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('lizard 版本不匹配');
    expect(pipInstallCalls()).toHaveLength(2);
  });
});

export {};
