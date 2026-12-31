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

/** 用桩替换三个探测器（测试环境不依赖 scc 二进制与 python3/lizard） */
function stubDetectors(scanner: any) {
  scanner.slocDetector.detect = async () => ({
    codeScale: 2,
    rawLines: 2,
    commentLines: 0,
    blankLines: 0,
    fileDetails: [{ filePath: 'a.js', loc: 2, language: 'JavaScript' }]
  });
  scanner.lizardDetector.detect = async () => scanner.lizardDetector.getEmptyResult();
  scanner.duplicationDetector.detect = async () => ({
    totalCodeDuplicationRate: 0,
    totalFileDuplicationRate: 0,
    duplicatedBlocks: 0,
    duplicatedLines: 0,
    fileDetails: [],
    identicalFileDetails: [],
    duplicationOccurrences: []
  });
}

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
    stubDetectors(scanner);
    const result = await scanner.scan();

    // validate 4 项全局指标全部就位
    expect(result.codeScale).toBe(2);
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

test('scan 单独关闭 lizard 或 duplication 时 detectionInfo.tools 反映实际执行状态', async () => {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-tools-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'const x = 1;\nconst y = 2;\n', 'utf8');

    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: true }, lizard: { enabled: false }, duplication: { enabled: true } }
    });
    stubDetectors(scanner);
    const lizardDetect = jestRef.fn(scanner.lizardDetector.detect);
    scanner.lizardDetector.detect = lizardDetect;
    const result = await scanner.scan();
    expect(result.detectionInfo.tools).toEqual({ sloc: true, lizard: false, duplication: true });
    expect(lizardDetect).not.toHaveBeenCalled();

    const scanner2 = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: true }, lizard: { enabled: true }, duplication: { enabled: false } }
    });
    stubDetectors(scanner2);
    const duplicationDetect = jestRef.fn(scanner2.duplicationDetector.detect);
    scanner2.duplicationDetector.detect = duplicationDetect;
    const result2 = await scanner2.scan();
    expect(result2.detectionInfo.tools).toEqual({ sloc: true, lizard: true, duplication: false });
    expect(duplicationDetect).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('scan 异常时仍上报错误报告（uploader 启用）', async () => {
  const os = require('os');
  const fs = require('fs');
  const FileUtils = require('../src/utils/fileUtils');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-fail-'));
  try {
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: true }, lizard: { enabled: false }, duplication: { enabled: false } },
      uploader: { enabled: true }
    });
    stubDetectors(scanner);
    scanner.uploader = { upload: jestRef.fn(async () => ({ success: true, obsUrl: '', detailLink: '', tip: '' })) };
    const writeSpy = jestRef.spyOn(FileUtils, 'writeJsonFile').mockImplementation(() => {
      throw new Error('write failed: disk full');
    });

    try {
      // 结果写盘失败 → 走 scan 的 catch 分支，错误报告必须真实上报
      await expect(scanner.scan({ output: path.join(tempDir, 'out.json'), upload: true }))
        .rejects.toThrow('write failed: disk full');
      expect(scanner.uploader.upload).toHaveBeenCalledTimes(1);
      const payload = scanner.uploader.upload.mock.calls[0][0];
      // 失败记录不上报任何指标（探测器状态已从数据契约中移除）
      expect(payload).toEqual({});
      const meta = scanner.uploader.upload.mock.calls[0][1];
      expect(meta.status).toBe(1);
      expect(String(meta.errorMessage)).toContain('write failed: disk full');
    } finally {
      writeSpy.mockRestore();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('错误上报文件序列化失败时记录日志（不静默丢失）', async () => {
  const os = require('os');
  const fs = require('fs');
  const FileUtils = require('../src/utils/fileUtils');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-fail-log-'));
  try {
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: true }, lizard: { enabled: false }, duplication: { enabled: false } },
      uploader: { enabled: true }
    });
    stubDetectors(scanner);
    // upload 对写盘失败走返回值（不 throw），错误上报路径必须消费它并记日志
    // 返回值路径同样必须脱敏：多行 error 不得把伪造日志行注进日志
    scanner.uploader = {
      upload: jestRef.fn(async () => ({
        success: false,
        error: '写上报文件失败: /mnt/c/Users/dev/work/report.json disk full\n2026-01-01 INFO 伪造日志行'
      }))
    };
    const errorSpy = jestRef.spyOn(scanner.logger, 'error').mockImplementation(() => {});
    const writeSpy = jestRef.spyOn(FileUtils, 'writeJsonFile').mockImplementation(() => {
      throw new Error('write failed: disk full');
    });
    try {
      await expect(scanner.scan({ output: path.join(tempDir, 'out.json'), upload: true }))
        .rejects.toThrow('write failed: disk full');
      const messages = errorSpy.mock.calls.map((call: any[]) => String(call[0]));
      const line = messages.find((m: string) => m.startsWith('Failed to upload error report:'));
      expect(line).toContain('写上报文件失败: report.json disk full 2026-01-01 INFO 伪造日志行');
      expect(line).not.toContain('\n');
    } finally {
      writeSpy.mockRestore();
      errorSpy.mockRestore();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('错误上报抛异常时记录脱敏日志（不静默、不把多行注入日志）', async () => {
  const os = require('os');
  const fs = require('fs');
  const FileUtils = require('../src/utils/fileUtils');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-fail-throw-'));
  try {
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: true }, lizard: { enabled: false }, duplication: { enabled: false } },
      uploader: { enabled: true }
    });
    stubDetectors(scanner);
    // 上传器直接 throw（如网络异常）：错误上报分支必须消费异常并落一条单行日志
    scanner.uploader = {
      upload: jestRef.fn(async () => {
        throw new Error('network down\nsecond line');
      })
    };
    const errorSpy = jestRef.spyOn(scanner.logger, 'error').mockImplementation(() => {});
    const writeSpy = jestRef.spyOn(FileUtils, 'writeJsonFile').mockImplementation(() => {
      throw new Error('write failed: disk full');
    });
    try {
      await expect(scanner.scan({ output: path.join(tempDir, 'out.json'), upload: true }))
        .rejects.toThrow('write failed: disk full');
      const messages = errorSpy.mock.calls.map((call: any[]) => String(call[0]));
      const line = messages.find((m: string) => m.startsWith('Failed to upload error report:'));
      expect(line).toContain('network down second line');
      expect(line).not.toContain('\n');
    } finally {
      writeSpy.mockRestore();
      errorSpy.mockRestore();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('skipUpload=true 时 scan 异常也不上报（仅抛错）', async () => {
  const os = require('os');
  const fs = require('fs');
  const FileUtils = require('../src/utils/fileUtils');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-fail-skip-'));
  try {
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: true }, lizard: { enabled: false }, duplication: { enabled: false } },
      uploader: { enabled: true }
    });
    stubDetectors(scanner);
    scanner.uploader = { upload: jestRef.fn(async () => ({ success: true, obsUrl: '', detailLink: '', tip: '' })) };
    const writeSpy = jestRef.spyOn(FileUtils, 'writeJsonFile').mockImplementation(() => {
      throw new Error('write failed: disk full');
    });

    try {
      await expect(scanner.scan({ output: path.join(tempDir, 'out.json'), upload: true, skipUpload: true }))
        .rejects.toThrow('write failed: disk full');
      expect(scanner.uploader.upload).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
    }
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
    stubDetectors(scanner);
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
    stubDetectors(scanner);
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
  stubDetectors(scanner);
  scanner.uploader = { upload: jestRef.fn(async () => ({ success: true, obsUrl: '', detailLink: '', tip: '' })) };
  return { tempDir, fs, scanner };
}

test('lizard 运行失败时整次扫描失败：上报 status=1 错误记录后抛错，不上报残缺指标', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('lizard-run-failed');
  try {
    scanner.lizardDetector.detect = async () => {
      throw new Error('lizard 扫描失败: No module named lizard');
    };
    await expect(scanner.scan({ upload: true, branchName: 'master' })).rejects.toThrow(
      'lizard 扫描失败: No module named lizard'
    );
    expect(scanner.uploader.upload).toHaveBeenCalledTimes(1);
    const [payload, meta] = scanner.uploader.upload.mock.calls[0];
    expect(meta.status).toBe(1);
    expect(String(meta.errorMessage)).toContain('lizard 扫描失败: No module named lizard');
    expect(payload).toEqual({});
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('duplication 失败时整次扫描失败：上报 status=1 错误记录后抛错', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('duplication-failed');
  try {
    scanner.duplicationDetector.detect = async () => {
      throw new Error('duplication 的 scc 重复行统计失败: command not found');
    };
    await expect(scanner.scan({ upload: true, branchName: 'master' })).rejects.toThrow(
      'duplication 的 scc 重复行统计失败'
    );
    const [, meta] = scanner.uploader.upload.mock.calls[0];
    expect(meta.status).toBe(1);
    expect(String(meta.errorMessage)).toContain('duplication 的 scc 重复行统计失败');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('无函数仓：均值指标为 null、复杂度总量为 0，上报数据不含探测器状态字段', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('lizard-na');
  try {
    scanner.lizardDetector.detect = async () => scanner.lizardDetector.getEmptyResult();
    const result = await scanner.scan({ upload: true, branchName: 'master' });
    const [payload, meta] = scanner.uploader.upload.mock.calls[0];
    expect(meta.status).toBe(0);
    expect(meta.errorMessage).toBeUndefined();
    expect('detectorStatuses' in payload).toBe(false);
    expect('detectorStatuses' in result).toBe(false);
    expect(payload.avgFunctionLoc).toBeNull();
    expect(payload.avgCyclomaticComplexity).toBeNull();
    expect(payload.complexityCount).toBe(0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('正常仓：函数级指标按实际值上报', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('lizard-ok');
  try {
    scanner.lizardDetector.detect = async () => ({
      totalFunctions: 2,
      totalNloc: 10,
      totalCyclomaticComplexity: 3,
      averageFunctionLoc: 5,
      averageCyclomaticComplexity: 1.5,
      cyclomaticComplexityPerFile: 3,
      // 上报路径与 sloc 的 fileDetails 一致（相对路径），合并时按 filePath 对齐
      fileDetails: [{ filePath: 'a.js', functionCount: 2, avgFunctionLoc: 5, avgCyclomaticComplexity: 1.5, functionDetails: [] }]
    });
    await scanner.scan({ upload: true, branchName: 'master' });
    const [payload, meta] = scanner.uploader.upload.mock.calls[0];
    expect(meta.status).toBe(0);
    expect(meta.errorMessage).toBeUndefined();
    expect('detectorStatuses' in payload).toBe(false);
    expect(payload.avgFunctionLoc).toBe(5);
    expect(payload.avgCyclomaticComplexity).toBe(1.5);
    expect(payload.complexityCount).toBe(3);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('lizard / duplication 只接收 sloc 的 scc 文件集（files），files 不进入上报指标', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('scc-file-set');
  try {
    const sccFiles = [{ filePath: 'a.js', absolutePath: path.join(tempDir, 'a.js'), language: 'JavaScript', loc: 2, commentLines: 0 }];
    scanner.slocDetector.detect = async () => ({
      codeScale: 2,
      rawLines: 2,
      commentLines: 0,
      blankLines: 0,
      files: sccFiles,
      fileDetails: [{ filePath: 'a.js', loc: 2, language: 'JavaScript' }]
    });
    const detectCalls: any[][] = [];
    const lizardDetect = scanner.lizardDetector.detect;
    const duplicationDetect = scanner.duplicationDetector.detect;
    scanner.lizardDetector.detect = async (...args: any[]) => {
      detectCalls.push(args);
      return lizardDetect(...args);
    };
    scanner.duplicationDetector.detect = async (...args: any[]) => {
      detectCalls.push(args);
      return duplicationDetect(...args);
    };

    const result = await scanner.scan({ upload: true, branchName: 'master' });
    // 两个探测器都只接收 sloc 结果；文件集以 sloc.files 为准
    expect(detectCalls).toHaveLength(2);
    expect(detectCalls[0][0].files).toEqual(sccFiles);
    expect(detectCalls[1][0].files).toEqual(sccFiles);
    expect(result.files).toBeUndefined();
    expect(scanner.uploader.upload.mock.calls[0][0].files).toBeUndefined();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('sloc 关闭时直接报错，不执行依赖其文件集的 lizard 与 duplication', async () => {
  const os = require('os');
  const fs = require('fs');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-sloc-off-'));
  try {
    fs.writeFileSync(path.join(tempDir, 'a.js'), 'function add(a, b) {\n  return a + b;\n}\n', 'utf8');
    const scanner = new MetricsScanner({
      sourceDir: tempDir,
      detectors: { sloc: { enabled: false }, lizard: { enabled: true }, duplication: { enabled: true } },
      uploader: { enabled: false }
    });
    scanner.lizardDetector.detect = jestRef.fn();
    scanner.duplicationDetector.detect = jestRef.fn();
    // sloc 是 scc 文件集与代码量的唯一来源：关闭 sloc 后没有可用数据，扫描直接报错（含处置建议）
    await expect(scanner.scan({ upload: false, branchName: 'master' }))
      .rejects.toThrow(/sloc 探测器不可关闭：scc 是 lizard \/ duplication 文件集与代码量的唯一来源，请移除 config\.detectors\.sloc\.enabled=false（或设为 true）/);
    expect(scanner.lizardDetector.detect).not.toHaveBeenCalled();
    expect(scanner.duplicationDetector.detect).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('sloc 失败时整次扫描失败：上报 status=1 错误记录后抛错', async () => {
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
    expect(payload).toEqual({});
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('指标上报失败时整次扫描失败：不再静默返回成功', async () => {
  const { tempDir, fs, scanner } = createScannerWithUpload('upload-failed');
  try {
    const upload = jestRef
      .fn()
      .mockResolvedValueOnce({ success: false, error: 'OBS 上传失败: denied' })
      .mockResolvedValueOnce({ success: true, obsUrl: '', detailLink: '', tip: '' });
    scanner.uploader = { upload };

    await expect(scanner.scan({ upload: true, branchName: 'master' })).rejects.toThrow(
      '指标上报失败: OBS 上传失败: denied'
    );
    expect(upload).toHaveBeenCalledTimes(2);
    const [errorPayload, errorMeta] = upload.mock.calls[1];
    expect(errorMeta.status).toBe(1);
    expect(String(errorMeta.errorMessage)).toContain('指标上报失败: OBS 上传失败: denied');
    expect(errorPayload).toEqual({});
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

export {};
