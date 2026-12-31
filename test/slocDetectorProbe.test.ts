/**
 * scc 路径配置与语言条目缺少 Files 字段的失败路径单测。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execFileSync: jestRef.fn()
}));

jestRef.mock('../src/utils/sccBinary', () => ({
  resolveSccBinary: jestRef.fn()
}));

const childProcess = require('child_process');
const sccBinary = require('../src/utils/sccBinary');
const SlocDetector = require('../src/detectors/SlocDetector');

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(sccBinary.resolveSccBinary).mockReset();
  jestRef.mocked(childProcess.execFileSync).mockReset();
});

test('构造时只使用显式 sccPath，环境变量由 sccBinary 统一解析', () => {
  const prev = process.env.CODE_METRICS_SCC_PATH;
  try {
    process.env.CODE_METRICS_SCC_PATH = '/env/scc';
    expect(new SlocDetector({}).sccPath).toBeNull();
    expect(new SlocDetector({ sccPath: '/cfg/scc' }).sccPath).toBe('/cfg/scc');
    delete process.env.CODE_METRICS_SCC_PATH;
    expect(new SlocDetector({}).sccPath).toBeNull();
  } finally {
    if (prev === undefined) {
      delete process.env.CODE_METRICS_SCC_PATH;
    } else {
      process.env.CODE_METRICS_SCC_PATH = prev;
    }
  }
});

test('runScc 在语言条目缺少 Files 字段时按扫描失败抛错', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sloc-missingfiles-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n', 'utf8');
    jestRef.mocked(childProcess.execFileSync).mockReturnValueOnce(
      JSON.stringify([{ Name: 'JavaScript', Count: 1 }])
    );
    const detector = new SlocDetector({});
    detector.sccPath = '/fake/scc';

    await expect(detector.detect([dir])).rejects.toThrow(
      'scc 输出缺少文件级明细（语言 JavaScript），无法统计代码规模'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

export {};
