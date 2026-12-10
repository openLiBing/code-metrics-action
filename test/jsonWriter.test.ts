const { test, expect, jest: jestRef } = require('@jest/globals');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonFile } = require('../src/utils/jsonWriter');

function tmpFile() {
  return path.join(os.tmpdir(), `json-writer-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
}

async function writeAndRead(value: any, options: any = {}) {
  const file = tmpFile();
  try {
    const bytes = await writeJsonFile(file, value, options);
    const text = fs.readFileSync(file, 'utf8');
    expect(Buffer.byteLength(text, 'utf8')).toBe(bytes);
    return text;
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      // 忽略清理失败
    }
  }
}

test('输出与 JSON.stringify 逐字节等价（转义 / Date / 特殊数值 / 省略规则）', async () => {
  const cases: any[] = [
    { a: 1, b: [true, false, null], c: 'plain', mode: 1 },
    { quoted: 'say "hi"', backslash: 'a\\b', control: 'a\n\t\b\u0000\u001f', unicode: '中文 😀' },
    { nested: { list: [1, 2, { deep: null }], empty: {}, arr: [] } },
    [1, 'two', false, null, { x: 'y' }],
    {},
    [],
    { date: new Date('2026-12-09T17:08:38.195Z') },
    { nan: NaN, inf: Infinity, negInf: -Infinity, negZero: -0, big: 1e21 },
    { dropped: undefined, fn: () => 1, sym: Symbol('s'), keep: 1 },
    [undefined, () => 1, Symbol('s')],
    { 'key with quote " and backslash \\': 'v' }
  ];
  for (const value of cases) {
    expect(await writeAndRead(value)).toBe(JSON.stringify(value));
  }
  // 自定义 mode 分支（Windows 上权限位不生效，只验证可正常写出）
  expect(await writeAndRead({ a: 1 }, { mode: 0o644 })).toBe('{"a":1}');
});

test('超长字符串按块转义且不切坏 UTF-16 代理对', async () => {
  const value = { emoji: 'a😀b'.repeat(500), text: 'line\n'.repeat(1000) };
  for (const chunkChars of [2, 3, 7, 1024]) {
    const text = await writeAndRead(value, { stringChunkChars: chunkChars });
    expect(text).toBe(JSON.stringify(value));
    expect(JSON.parse(text)).toEqual(value);
  }
});

test('大 payload 流式写出（单字符串远超分块阈值）', async () => {
  const big = 'x'.repeat(4 * 1024 * 1024);
  const value = { snapshotData: big, fileDetails: [], totalLines: 10 };
  const text = await writeAndRead(value, { stringChunkChars: 64 * 1024 });
  expect(text).toBe(JSON.stringify(value));
});

test('不再对整包 payload 调用 JSON.stringify（Invalid string length 回归）', async () => {
  const payload = {
    fileDetails: Array.from({ length: 500 }, (_: any, i: number) => ({
      filePath: `f${i}.js`,
      snapshotData: 'A'.repeat(2000)
    })),
    buildContextSegments: [{ content: 'B'.repeat(5000) }]
  };
  const original = JSON.stringify;
  const stringifySpy = jestRef.spyOn(JSON, 'stringify').mockImplementation((value: any, ...rest: any[]) => {
    // 复现现场：整包序列化一旦超过 V8 单字符串上限即抛该异常
    if (value === payload) {
      throw new RangeError('Invalid string length');
    }
    return (original as any)(value, ...rest);
  });
  try {
    const text = await writeAndRead(payload, { stringChunkChars: 1024 });
    expect(JSON.parse(text).fileDetails).toHaveLength(500);
  } finally {
    stringifySpy.mockRestore();
  }
});

test('循环引用 / BigInt 与 JSON.stringify 同样报错', async () => {
  const file = tmpFile();
  try {
    const circular: any = { a: 1 };
    circular.self = circular;
    await expect(writeJsonFile(file, circular)).rejects.toThrow(/circular/i);
    await expect(writeJsonFile(file, { big: BigInt(1) })).rejects.toThrow(/BigInt/);
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      // 忽略清理失败
    }
  }
});

test('顶层非法根值（undefined / function）按 null 写出', async () => {
  expect(await writeAndRead(undefined)).toBe('null');
  expect(await writeAndRead(() => 1)).toBe('null');
});

test('目标目录不存在时写盘失败并抛出错误', async () => {
  const badPath = path.join(os.tmpdir(), `json-writer-missing-${Date.now()}`, 'x.json');
  await expect(writeJsonFile(badPath, { a: 1 })).rejects.toThrow();
});

export {};
