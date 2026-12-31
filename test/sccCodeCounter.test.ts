/**
 * sccCodeCounter（行片段 scc 计数）单测：
 * - 空条目不执行 scc、缺少 scc 抛错、执行失败摘要、已带前缀的错误原样抛出、
 *   Location / Name 两种路径字段的解析。
 */
const { test, expect, jest: jestRef, afterEach } = require('@jest/globals');
const fs = require('fs');
const path = require('path');

jestRef.mock('child_process', () => ({
  ...jestRef.requireActual('child_process'),
  execFileSync: jestRef.fn()
}));

const childProcess = require('child_process');
const { countCodeLinesByFile } = require('../src/utils/sccCodeCounter');

const PREFIX = 'duplication 的 scc 重复行统计失败';

afterEach(() => {
  jestRef.restoreAllMocks();
  jestRef.mocked(childProcess.execFileSync).mockReset();
  delete (global as any).__nccwpck_require__;
});

test('countCodeLinesByFile 在没有条目时返回空 Map 且不执行 scc', () => {
  expect(countCodeLinesByFile(null, [], PREFIX).size).toBe(0);
  expect(countCodeLinesByFile('/fake/scc', [], PREFIX).size).toBe(0);
  expect(countCodeLinesByFile('/fake/scc', undefined as any, PREFIX).size).toBe(0);
  expect(childProcess.execFileSync).not.toHaveBeenCalled();
});

test('countCodeLinesByFile 在缺少 scc 可执行文件时抛出带前缀的错误', () => {
  expect(() => countCodeLinesByFile(null, [{ path: 'a.js', lines: ['x = 1;'] }], PREFIX))
    .toThrow(`${PREFIX}: 未找到可用的 scc 可执行文件`);
  expect(() => countCodeLinesByFile('', [{ path: 'a.js', lines: ['x = 1;'] }], PREFIX))
    .toThrow(`${PREFIX}: 未找到可用的 scc 可执行文件`);
  expect(childProcess.execFileSync).not.toHaveBeenCalled();
});

test('countCodeLinesByFile 拒绝越出镜像目录的切片路径', () => {
  expect(() => countCodeLinesByFile('/fake/scc', [{ path: '../escape.js', lines: ['x = 1;'] }], PREFIX))
    .toThrow(`${PREFIX}: 非法的切片路径（../escape.js）`);
  expect(childProcess.execFileSync).not.toHaveBeenCalled();
});

test('countCodeLinesByFile 把行片段按相对路径写入镜像目录并用 --no-gitignore 扫描', () => {
  let capturedArgs: string[] = [];
  const written: string[] = [];
  const realWrite = fs.writeFileSync;
  jestRef.spyOn(fs, 'writeFileSync').mockImplementation(((file: string, data: string) => {
    written.push(file);
    return realWrite(file, data);
  }) as any);
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((_cmd: unknown, args: string[]) => {
    capturedArgs = args;
    const tmpRoot = args[args.length - 1];
    return JSON.stringify([
      {
        Name: 'JavaScript',
        Files: [
          { Name: 'nested', Location: path.join(tmpRoot, 'nested', 'a.js'), Code: 2 },
          // 旧版 scc（3.x）只有 Name 且为相对路径
          { Name: 'b.js', Code: 0 }
        ]
      }
    ]);
  }) as never);

  const result = countCodeLinesByFile('/fake/scc', [
    { path: 'nested/a.js', lines: ['x = 1;', '// c'] },
    { path: 'b.js', lines: ['y = 1;'] },
    { path: 'empty.js', lines: [] }
  ], PREFIX);

  expect(result.get('nested/a.js')).toBe(2);
  expect(result.get('b.js')).toBe(0);
  expect(result.has('empty.js')).toBe(false);
  expect(capturedArgs).toContain('--no-gitignore');
  expect(capturedArgs).toContain('--by-file');
  expect(capturedArgs).toContain('--no-config');
  expect(capturedArgs).toContain('--no-ignore');
  expect(capturedArgs).toContain('--no-scc-ignore');
  // 空片段不落盘；镜像目录在返回前已清理
  expect(written.map((f) => path.basename(f)).sort()).toEqual(['a.js', 'b.js']);
  const tmpRoot = capturedArgs[capturedArgs.length - 1];
  expect(path.basename(tmpRoot)).toMatch(/^scc-segments-/);
  expect(fs.existsSync(tmpRoot)).toBe(false);
});

test('countCodeLinesByFile 为无扩展名切片保留 shebang 且不重复添加', () => {
  const contents: string[] = [];
  const realWrite = fs.writeFileSync;
  jestRef.spyOn(fs, 'writeFileSync').mockImplementation(((file: string, data: string) => {
    contents.push(String(data));
    return realWrite(file, data);
  }) as any);
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((_cmd: unknown, args: string[]) => {
    const tmpRoot = args[args.length - 1];
    return JSON.stringify([{
      Name: 'BASH',
      Files: [
        { Location: path.join(tmpRoot, 'script'), Code: 2 },
        { Location: path.join(tmpRoot, 'script2'), Code: 2 }
      ]
    }]);
  }) as never);

  const result = countCodeLinesByFile('/fake/scc', [
    { path: 'script', lines: ['echo hi'], shebang: '#!/bin/bash' },
    { path: 'script2', lines: ['#!/bin/bash', 'echo hi'], shebang: '#!/bin/bash' }
  ], PREFIX);

  expect(contents).toEqual([
    '#!/bin/bash\necho hi\n',
    '#!/bin/bash\necho hi\n'
  ]);
  // BASH 的 shebang 是注释行，scc Code 已不含该行，不再扣行
  expect(result.get('script')).toBe(2);
  expect(result.get('script2')).toBe(2);
});

test('countCodeLinesByFile 为无扩展名 JS 切片扣掉合成 shebang 的代码行', () => {
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((_cmd: unknown, args: string[]) => {
    const tmpRoot = args[args.length - 1];
    return JSON.stringify([{
      Name: 'JavaScript',
      Files: [{ Location: path.join(tmpRoot, 'script'), Code: 3 }]
    }]);
  }) as never);

  const result = countCodeLinesByFile('/fake/scc', [
    { path: 'script', lines: ['const a = 1;'], shebang: '#!/usr/bin/env node' }
  ], PREFIX);
  expect(result.get('script')).toBe(2);
});

test('countCodeLinesByFile 对已有扩展名的 JS 切片不合成 shebang 也不扣代码行', () => {
  const contents: string[] = [];
  const realWrite = fs.writeFileSync;
  jestRef.spyOn(fs, 'writeFileSync').mockImplementation(((file: string, data: string) => {
    contents.push(String(data));
    return realWrite(file, data);
  }) as any);
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((_cmd: unknown, args: string[]) => {
    const tmpRoot = args[args.length - 1];
    return JSON.stringify([{
      Name: 'JavaScript',
      Files: [{ Location: path.join(tmpRoot, 'a.js'), Code: 4 }]
    }]);
  }) as never);

  const result = countCodeLinesByFile('/fake/scc', [
    {
      path: 'a.js',
      lines: ['#!/usr/bin/env node', 'const a = 1;'],
      shebang: '#!/usr/bin/env node'
    }
  ], PREFIX);

  expect(contents).toEqual(['#!/usr/bin/env node\nconst a = 1;\n']);
  expect(result.get('a.js')).toBe(4);
});

test('countCodeLinesByFile 在 scc 执行失败时抛出带前缀的摘要错误并清理镜像目录', () => {
  let capturedArgs: string[] = [];
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((_cmd: unknown, args: string[]) => {
    capturedArgs = args;
    throw new Error('Command failed: /fake/scc\nERROR: scc internal failure');
  }) as never);
  expect(() => countCodeLinesByFile('/fake/scc', [{ path: 'a.js', lines: ['x = 1;'] }], PREFIX))
    .toThrow(`${PREFIX}: ERROR: scc internal failure`);
  expect(fs.existsSync(capturedArgs[capturedArgs.length - 1])).toBe(false);
});

test('countCodeLinesByFile 对已带本环节前缀的错误原样抛出，不重复加前缀', () => {
  jestRef.mocked(childProcess.execFileSync).mockImplementation(() => {
    throw new Error(`${PREFIX}: boom`);
  });
  let caught: any;
  try {
    countCodeLinesByFile('/fake/scc', [{ path: 'a.js', lines: ['x = 1;'] }], PREFIX);
  } catch (error: any) {
    caught = error;
  }
  expect(caught.message).toBe(`${PREFIX}: boom`);
});

test('countCodeLinesByFile 在 scc 输出不是合法 JSON 时按失败处理并清理镜像目录', () => {
  let capturedArgs: string[] = [];
  jestRef.mocked(childProcess.execFileSync).mockImplementation(((_cmd: unknown, args: string[]) => {
    capturedArgs = args;
    return 'not json';
  }) as never);
  let caught: any;
  try {
    countCodeLinesByFile('/fake/scc', [{ path: 'a.js', lines: ['x = 1;'] }], PREFIX);
  } catch (error: any) {
    caught = error;
  }
  expect(caught.message.startsWith(`${PREFIX}: `)).toBe(true);
  // 保留解析失败原因（不同 Node 版本 JSON 报错文案不同，只断言关键词）
  expect(caught.message).toContain('JSON');
  expect(fs.existsSync(capturedArgs[capturedArgs.length - 1])).toBe(false);
});

export {};
