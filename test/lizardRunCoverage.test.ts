/**
 * lizard 运行路径剩余分支单测：文本输出解析返回、隔离目录与临时文件清理失败告警。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');
const os = require('os');
const path = require('path');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execFileSync: jestRef.fn()
}));

const childProcess = require('child_process');
const LizardDetector = require('../src/detectors/LizardDetector');
const { MIN_LIZARD_TIMEOUT_MS } = require('../src/utils/scanTimeout');

let tmpDir: string;

function outputPathFromArgs(args: string[]): string {
  const index = args.indexOf('-o');
  if (index < 0 || index + 1 >= args.length) {
    throw new Error(`unexpected lizard args: ${args.join(' ')}`);
  }
  return args[index + 1];
}

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(childProcess.execFileSync).mockReset();
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runLizard 在输出非 JSON 文本时走文本解析并返回结果', () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-text-output-'));
  const sourceFile = path.join(tmpDir, 'a.py');
  fs.writeFileSync(sourceFile, 'def f():\n    return 1\n', 'utf8');
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((_file: string, args: string[]) => {
    fs.writeFileSync(outputPathFromArgs(args), '=====\n  NLOC  CCN  token  PARAM  length location\n', 'utf8');
    return '';
  }) as never);

  const detector = new LizardDetector({});
  const result = detector.runLizard([sourceFile], MIN_LIZARD_TIMEOUT_MS);

  expect(result.totalFunctions).toBe(0);
  expect(result.totalNloc).toBe(0);
  expect(result.functions).toEqual([]);
});

test('runLizard 在清理临时文件与隔离目录均失败时告警不掩盖原始错误', () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lizard-cleanup-'));
  const sourceFile = path.join(tmpDir, 'a.py');
  fs.writeFileSync(sourceFile, 'def f():\n    return 1\n', 'utf8');
  jestRef.mocked(childProcess.execFileSync).mockImplementation((() => {
    throw new Error('Command failed: /usr/bin/python3: No module named lizard');
  }) as never);
  const warn = jestRef.spyOn(console, 'warn').mockImplementation(() => {});
  jestRef.spyOn(fs, 'unlinkSync').mockImplementation(() => {
    throw new Error('unlink failed');
  });
  jestRef.spyOn(fs, 'rmSync').mockImplementation(() => {
    throw new Error('rm failed');
  });

  const detector = new LizardDetector({});

  expect(() => detector.runLizard([sourceFile], MIN_LIZARD_TIMEOUT_MS)).toThrow(/No module named lizard/);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to remove lizard input file'));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to remove lizard run directory'));
});

export {};
