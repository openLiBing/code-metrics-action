/**
 * 扫描器构造与导出单测（不执行真实扫描）。
 */
const { test, expect, jest: jestRef } = require('@jest/globals');
const path = require('path');
const {
  MetricsScanner,
  ConfigLoader,
  SlocDetector,
  LizardDetector,
  DuplicationDetector,
  MetricsCalculator
} = require('../src/scanner');

test('scanner 模块导出各检测器与计算器', () => {
  expect(typeof MetricsScanner).toBe('function');
  expect(typeof SlocDetector).toBe('function');
  expect(typeof LizardDetector).toBe('function');
  expect(typeof DuplicationDetector).toBe('function');
  expect(typeof MetricsCalculator).toBe('function');
  expect(ConfigLoader.getDefaultConfig().output).toBe('metrics.json');
});

test('MetricsScanner 构造时按配置创建检测器与上报器', () => {
  const scanner = new MetricsScanner({
    sourceDir: '.',
    excludeDirs: [],
    allowedExtensions: [],
    detectors: {
      sloc: { enabled: false },
      lizard: { enabled: false },
      duplication: { enabled: false, minLines: 10 }
    },
    uploader: { enabled: false }
  });

  expect(scanner.slocDetector).toBeTruthy();
  expect(scanner.lizardDetector).toBeTruthy();
  expect(scanner.duplicationDetector).toBeTruthy();
  expect(scanner.uploader).toBeTruthy();
  expect(scanner.logger).toBeTruthy();
  expect(scanner.workingDir).toBe(process.cwd());
  expect(scanner.duplicationDetector.minLines).toBe(10);
  expect(path.isAbsolute(scanner.workingDir)).toBe(true);
});

test('scan 全流程返回总体指标与文件明细（不上传）', async () => {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-e2e-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'const x = 1;\nconst y = 2;\n', 'utf8');
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: true }, lizard: { enabled: true }, duplication: { enabled: true } }
    });
    const result = await scanner.scan();

    // validate 4 项全局指标全部就位（sloc 兜底统计保证 codeScale 有值）
    expect(result.codeScale).toBeGreaterThan(0);
    expect(typeof result.totalCodeDuplicationRate).toBe('number');
    expect(typeof result.totalFileDuplicationRate).toBe('number');
    // fileDetails 从格式化结果中分离后独立返回
    expect(Array.isArray(result.fileDetails)).toBe(true);
    expect(result.fileDetails.length).toBe(1);
    expect(result.fileDetails[0].filePath).toBe('a.js');
    // detectionInfo 携带解析后的 source 列表与三个探测器的启用状态
    expect(result.detectionInfo.sources).toEqual([tempDir]);
    expect(result.detectionInfo.tools).toEqual({ sloc: true, lizard: true, duplication: true });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('scan 异常时仍上报错误报告（uploader 启用）', async () => {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-fail-'));
  try {
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: false }, lizard: { enabled: false }, duplication: { enabled: false } },
      uploader: { enabled: true }
    });
    scanner.uploader = { upload: jestRef.fn(async () => ({ success: true, obsUrl: '', detailLink: '', tip: '' })) };

    // output 指向目录 → writeJsonFile 抛错，走 scan 的 catch 分支
    await expect(scanner.scan({ output: tempDir, upload: true })).rejects.toThrow();
    expect(scanner.uploader.upload).toHaveBeenCalledTimes(1);
    const payload = scanner.uploader.upload.mock.calls[0][0];
    // 失败记录带上三个探测器的最终状态（本用例三个探测器都未启用）
    expect(payload).toEqual({
      detectorStatuses: { sloc: 'not_applicable', lizard: 'not_applicable', duplication: 'not_applicable' }
    });
    const meta = scanner.uploader.upload.mock.calls[0][1];
    expect(meta.status).toBe(1);
    expect(String(meta.errorMessage)).toBeTruthy();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('错误上报文件序列化失败时记录日志（不静默丢失）', async () => {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-fail-log-'));
  try {
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: false }, lizard: { enabled: false }, duplication: { enabled: false } },
      uploader: { enabled: true }
    });
    // upload 对写盘失败走返回值（不 throw），错误上报路径必须消费它并记日志
    // 返回值路径同样必须脱敏：多行 error 不得把伪造日志行注进日志
    scanner.uploader = {
      upload: jestRef.fn(async () => ({
        success: false,
        error: '写上报文件失败: disk full\n2026-01-01 INFO 伪造日志行'
      }))
    };
    const errorSpy = jestRef.spyOn(scanner.logger, 'error').mockImplementation(() => {});
    try {
      await expect(scanner.scan({ output: tempDir, upload: true })).rejects.toThrow();
      const messages = errorSpy.mock.calls.map((call: any[]) => String(call[0]));
      const line = messages.find((m: string) => m.startsWith('Failed to upload error report:'));
      expect(line).toContain('写上报文件失败: disk full 2026-01-01 INFO 伪造日志行');
      expect(line).not.toContain('\n');
    } finally {
      errorSpy.mockRestore();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('错误上报抛异常时记录脱敏日志（不静默、不把多行注入日志）', async () => {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-fail-throw-'));
  try {
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: false }, lizard: { enabled: false }, duplication: { enabled: false } },
      uploader: { enabled: true }
    });
    // 上传器直接 throw（如网络异常）：错误上报分支必须消费异常并落一条单行日志
    scanner.uploader = {
      upload: jestRef.fn(async () => {
        throw new Error('network down\nsecond line');
      })
    };
    const errorSpy = jestRef.spyOn(scanner.logger, 'error').mockImplementation(() => {});
    try {
      await expect(scanner.scan({ output: tempDir, upload: true })).rejects.toThrow();
      const messages = errorSpy.mock.calls.map((call: any[]) => String(call[0]));
      const line = messages.find((m: string) => m.startsWith('Failed to upload error report:'));
      expect(line).toContain('network down second line');
      expect(line).not.toContain('\n');
    } finally {
      errorSpy.mockRestore();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('skipUpload=true 时 scan 异常也不上报（仅抛错）', async () => {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-fail-skip-'));
  try {
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: false }, lizard: { enabled: false }, duplication: { enabled: false } },
      uploader: { enabled: true }
    });
    scanner.uploader = { upload: jestRef.fn(async () => ({ success: true, obsUrl: '', detailLink: '', tip: '' })) };

    await expect(scanner.scan({ output: tempDir, upload: true, skipUpload: true })).rejects.toThrow();
    expect(scanner.uploader.upload).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});


test('scan 成功时按 upload 开关上报', async () => {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-ok-upload-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n');
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: true }, lizard: { enabled: true }, duplication: { enabled: true } },
      uploader: { enabled: true }
    });
    scanner.uploader = {
      upload: jestRef.fn(async () => ({ success: true, obsUrl: '', detailLink: '', tip: 'ok' }))
    };

    const result = await scanner.scan({
      output: path.join(tempDir, 'out.json'),
      upload: true,
      gitUrl: 'https://gitcode.com/openlibing/demo.git',
      branchName: 'master',
      commitId: 'abc1234',
      skipUpload: false
    });

    expect(result.codeScale).toBeGreaterThan(0);
    expect(scanner.uploader.upload).toHaveBeenCalledTimes(1);
    const meta = scanner.uploader.upload.mock.calls[0][1];
    expect(meta.gitUrl).toBe('https://gitcode.com/openlibing/demo.git');
    expect(meta.branchName).toBe('master');
    expect(result.uploadInfo.tip).toBe('ok');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('scan 成功但 skipUpload=true 时不上报（tag / commitId 场景）', async () => {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-ok-skip-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n');
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: true }, lizard: { enabled: true }, duplication: { enabled: true } },
      uploader: { enabled: true }
    });
    scanner.uploader = { upload: jestRef.fn(async () => ({ success: true, obsUrl: '', detailLink: '', tip: '' })) };

    const result = await scanner.scan({
      output: path.join(tempDir, 'out.json'),
      upload: true,
      branchName: 'v1.0.6',
      skipUpload: true
    });

    expect(result.codeScale).toBeGreaterThan(0);
    expect(scanner.uploader.upload).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

/** 创建带 a.js 的临时仓与三个探测器全开、上报器已 mock 的扫描器 */
function createScannerWithUpload(tag: string) {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `scan-${tag}-`));
  fs.writeFileSync(path.join(tempDir, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n', 'utf8');
  const scanner = new MetricsScanner({
    sourceDir: tempDir,
    detectors: { sloc: { enabled: true }, lizard: { enabled: true }, duplication: { enabled: true } },
    uploader: { enabled: true }
  });
  scanner.uploader = { upload: jestRef.fn(async () => ({ success: true, obsUrl: '', detailLink: '', tip: '' })) };
  return { tempDir, fs, scanner };
}

const LIZARD_FAILED_STATUSES = { sloc: 'ok', lizard: 'failed', duplication: 'ok' };

test('lizard 安装失败时 scan 以 status=0 上报，函数级指标为 null、detectorStatuses.lizard 为 failed', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('lizard-install-failed');
  try {
    // 安装阶段已失败：不再运行 lizard 探测器
    const detectSpy = jestRef.spyOn(scanner.lizardDetector, 'detect');
    const installError = 'ERROR: No matching distribution found for lizard==1.24.0';
    const result = await scanner.scan({
      output: path.join(tempDir, 'out.json'),
      upload: true,
      branchName: 'master',
      lizardInstallError: installError
    });

    expect(detectSpy).not.toHaveBeenCalled();
    expect(result.detectorStatuses).toEqual(LIZARD_FAILED_STATUSES);
    expect(result.detectorErrors).toEqual({ lizard: installError });
    expect(result.avgFunctionLoc).toBeNull();
    expect(result.avgCyclomaticComplexity).toBeNull();
    expect(result.complexityCount).toBeNull();
    expect(result.cyclomaticComplexityPerFile).toBeNull();

    // 上报：status 仍为 0，errorMessage 为 "lizard: <原因>"
    expect(scanner.uploader.upload).toHaveBeenCalledTimes(1);
    const [payload, meta] = scanner.uploader.upload.mock.calls[0];
    expect(meta.status).toBe(0);
    expect(meta.errorMessage).toBe(`lizard: ${installError}`);
    expect(payload.detectorStatuses).toEqual(LIZARD_FAILED_STATUSES);
    expect(payload.avgFunctionLoc).toBeNull();
    expect(payload.avgCyclomaticComplexity).toBeNull();
    expect(payload.complexityCount).toBeNull();
    expect(payload.cyclomaticComplexityPerFile).toBeNull();
    // 其他指标正常上报
    expect(payload.codeScale).toBeGreaterThan(0);

    // 本地 metrics.json 同样带 detectorStatuses
    const local = JSON.parse(fs.readFileSync(path.join(tempDir, 'out.json'), 'utf8'));
    expect(local.detectorStatuses).toEqual(LIZARD_FAILED_STATUSES);
    expect(local.avgFunctionLoc).toBeNull();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('lizard 运行失败时 scan 正常结束并按 failed 上报（不再上报 0）', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('lizard-run-failed');
  try {
    scanner.lizardDetector.detect = async () => scanner.lizardDetector.getFailedResult('/usr/bin/python3: No module named lizard');
    const result = await scanner.scan({ upload: true, branchName: 'master' });
    expect(result.detectorStatuses).toEqual(LIZARD_FAILED_STATUSES);
    const [payload, meta] = scanner.uploader.upload.mock.calls[0];
    expect(meta.status).toBe(0);
    expect(meta.errorMessage).toBe('lizard: /usr/bin/python3: No module named lizard');
    expect(payload.detectorStatuses).toEqual(LIZARD_FAILED_STATUSES);
    expect(payload.avgFunctionLoc).toBeNull();
    expect(payload.complexityCount).toBeNull();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('无函数仓：lizard 为 not_applicable，上报数据与正常流程一致只是多了 detectorStatuses', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('lizard-na');
  try {
    scanner.lizardDetector.detect = async () => scanner.lizardDetector.getEmptyResult();
    const result = await scanner.scan({ upload: true, branchName: 'master' });
    expect(result.detectorStatuses).toEqual({ sloc: 'ok', lizard: 'not_applicable', duplication: 'ok' });
    expect(result.detectorErrors).toEqual({});
    const [payload, meta] = scanner.uploader.upload.mock.calls[0];
    expect(meta.status).toBe(0);
    expect(meta.errorMessage).toBeUndefined();
    expect(payload.detectorStatuses).toEqual({ sloc: 'ok', lizard: 'not_applicable', duplication: 'ok' });
    // 沿用现状：均值 null，复杂度总量为 0
    expect(payload.avgFunctionLoc).toBeNull();
    expect(payload.avgCyclomaticComplexity).toBeNull();
    expect(payload.complexityCount).toBe(0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('正常仓：lizard 为 ok，函数级指标按实际值上报', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('lizard-ok');
  try {
    scanner.lizardDetector.detect = async () => ({
      status: 'ok',
      totalFunctions: 2,
      totalNloc: 10,
      totalCyclomaticComplexity: 3,
      averageFunctionLoc: 5,
      averageCyclomaticComplexity: 1.5,
      cyclomaticComplexityPerFile: 3,
      fileDetails: [{ filePath: path.join(tempDir, 'a.js'), functionCount: 2, avgFunctionLoc: 5, avgCyclomaticComplexity: 1.5, functionDetails: [] }]
    });
    const result = await scanner.scan({ upload: true, branchName: 'master' });
    expect(result.detectorStatuses).toEqual({ sloc: 'ok', lizard: 'ok', duplication: 'ok' });
    const [payload, meta] = scanner.uploader.upload.mock.calls[0];
    expect(meta.status).toBe(0);
    expect(meta.errorMessage).toBeUndefined();
    expect(payload.detectorStatuses).toEqual({ sloc: 'ok', lizard: 'ok', duplication: 'ok' });
    expect(payload.avgFunctionLoc).toBe(5);
    expect(payload.avgCyclomaticComplexity).toBe(1.5);
    expect(payload.complexityCount).toBe(3);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('sloc 失败时整次扫描失败：上报 status=1 且 detectorStatuses.sloc 为 failed 的记录后抛错', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('sloc-failed');
  try {
    scanner.slocDetector.detect = async () => {
      throw new Error('scc exploded');
    };
    await expect(scanner.scan({ upload: true, branchName: 'master' })).rejects.toThrow('scc exploded');
    expect(scanner.uploader.upload).toHaveBeenCalledTimes(1);
    const [payload, meta] = scanner.uploader.upload.mock.calls[0];
    expect(meta.status).toBe(1);
    expect(String(meta.errorMessage)).toContain('scc exploded');
    expect(payload).toEqual({ detectorStatuses: { sloc: 'failed', lizard: 'not_applicable', duplication: 'not_applicable' } });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

export {};
