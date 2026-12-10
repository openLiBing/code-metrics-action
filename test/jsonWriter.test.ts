const { test, expect, jest: jestRef } = require('@jest/globals');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonStream } = require('../src/utils/jsonWriter');

function tmpFile() {
  return path.join(os.tmpdir(), `json-writer-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
}

async function writeAndRead(value: any, options: any = {}) {
  const file = tmpFile();
  try {
    const bytes = await writeJsonStream(file, value, options);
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
  for (const chunkChars of [1, 2, 3, 7, 1024]) {
    const text = await writeAndRead(value, { stringChunkChars: chunkChars });
    expect(text).toBe(JSON.stringify(value));
    expect(JSON.parse(text)).toEqual(value);
  }
});

test('代理对不跨块拆分：任意块长下与 JSON.stringify 逐字节一致', async () => {
  // 块长 1~5 时块边界会频繁落在代理对中间，逐项都必须与整串序列化一致
  const cases: string[] = [
    '𝄞',
    'a𝄞',
    '𝄞a',
    'x😀y'.repeat(3),
    'a\ud83d&b',
    'a\ude00&b',
    '\ud834\udd1e\ud834\udd1e\ud834',
    '中文😀\u0000\ud83d\u001f𝄞'
  ];
  for (const s of cases) {
    for (const chunkChars of [1, 2, 3, 5]) {
      expect(await writeAndRead(s, { stringChunkChars: chunkChars })).toBe(JSON.stringify(s));
    }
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

test('循环引用 / BigInt 与 JSON.stringify 同样报错，失败后不残留半截文件', async () => {
  const file = tmpFile();
  const circular: any = { a: 1 };
  circular.self = circular;
  await expect(writeJsonStream(file, circular)).rejects.toThrow(/circular/i);
  // 失败路径必须清掉已写出的半截 JSON，不能把残缺文件留给调用方
  expect(fs.existsSync(file)).toBe(false);
  await expect(writeJsonStream(file, { big: BigInt(1) })).rejects.toThrow(/BigInt/);
  expect(fs.existsSync(file)).toBe(false);
  // Object(BigInt) 与 JSON.stringify 同样抛错（不能静默写成 {}）
  await expect(writeJsonStream(file, { boxed: Object(BigInt(1)) })).rejects.toThrow(/BigInt/);
});

test('顶层非法根值（undefined / function）按 null 写出', async () => {
  expect(await writeAndRead(undefined)).toBe('null');
  expect(await writeAndRead(() => 1)).toBe('null');
});

test('目标目录不存在时写盘失败并抛出 ENOENT 级错误', async () => {
  const badPath = path.join(os.tmpdir(), `json-writer-missing-${Date.now()}`, 'x.json');
  await expect(writeJsonStream(badPath, { a: 1 })).rejects.toThrow(/ENOENT|no such file/i);
});

// 仅 Linux runner 有效：Windows 上 POSIX 权限位不生效，故本地/Windows 自查时这条是空跑
test('落盘文件权限为 0600（CI 在 Linux 断言，Windows 跳过）', async () => {
  if (process.platform === 'win32') {
    // Windows 上 POSIX 权限位不生效，无法验证；CI runner 为 Linux，断言在那里生效
    return;
  }
  const file = tmpFile();
  const customModeFile = tmpFile();
  try {
    await writeJsonStream(file, { a: 1 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // options.mode 必须是活参数：硬编码 0600 忽略入参时这条会失败
    await writeJsonStream(customModeFile, { a: 1 }, { mode: 0o644 });
    expect(fs.statSync(customModeFile).mode & 0o777).toBe(0o644);
  } finally {
    for (const f of [file, customModeFile]) {
      try {
        fs.unlinkSync(f);
      } catch {
        // 忽略清理失败
      }
    }
  }
});

test('非法 stringChunkChars 直接抛错（避免死循环 / 隐式回退）', async () => {
  await expect(writeJsonStream(tmpFile(), { a: 1 }, { stringChunkChars: -1 })).rejects.toThrow(/stringChunkChars/);
  await expect(writeJsonStream(tmpFile(), { a: 1 }, { stringChunkChars: 1.5 })).rejects.toThrow(/stringChunkChars/);
});

test('对象属性 getter 只读一次、toJSON 收到属性 key（与 JSON.stringify 对齐）', async () => {
  // 同一结构交给 JSON.stringify 与流式写各序列化一次，比较可直接观测到的行为差异
  function build(counter: any) {
    return {
      get nano() {
        counter.reads += 1;
        return { a: 1 };
      },
      inner: {
        toJSON(key: string) {
          counter.keys.push(key);
          return { k: key };
        }
      },
      list: [
        {
          toJSON(key: string) {
            counter.keys.push(`arr:${key}`);
            return key;
          }
        }
      ]
    };
  }
  const expectedCounter = { reads: 0, keys: [] as string[] };
  const actualCounter = { reads: 0, keys: [] as string[] };
  expect(await writeAndRead(build(actualCounter))).toBe(JSON.stringify(build(expectedCounter)));
  expect(actualCounter.reads).toBe(expectedCounter.reads);
  expect(actualCounter.keys).toEqual(expectedCounter.keys);
});

test('toJSON 返回 undefined 的属性省略、包装对象按原始值写出（与 JSON.stringify 对齐）', async () => {
  const omitted = { a: { toJSON() { return undefined; } }, b: 1 };
  expect(await writeAndRead(omitted)).toBe(JSON.stringify(omitted));

  const wrappers = { n: new Number(7), s: new String('x'), b: new Boolean(false), nan: new Number(NaN) };
  expect(await writeAndRead(wrappers)).toBe(JSON.stringify(wrappers));

  // toJSON 只调用一次：返回对象自身的 toJSON 不再被调用（与 JSON.stringify 一致）
  const once = { a: { toJSON() { return { toJSON() { return 'never'; } }; } } };
  expect(await writeAndRead(once)).toBe(JSON.stringify(once));
});
test('落盘阶段（writeSync）出错时 reject 并清理半截文件', async () => {
  const fsReal = require('fs');
  const spy = jestRef.spyOn(fsReal, 'writeSync').mockImplementation((() => {
    throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO', syscall: 'write' });
  }) as any);
  try {
    const file = tmpFile();
    await expect(writeJsonStream(file, { a: 1 })).rejects.toThrow(/EIO/);
    expect(fs.existsSync(file)).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

test('关闭失败（延迟暴露的 EIO）视为写盘失败并清理文件', async () => {
  const fsReal = require('fs');
  const spy = jestRef.spyOn(fsReal, 'closeSync').mockImplementationOnce((() => {
    throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  }) as any);
  try {
    const file = tmpFile();
    await expect(writeJsonStream(file, { a: 1 })).rejects.toThrow(/EIO/);
    // catch 内再次 closeSync 走真实实现（fd 不泄漏），并清理半截文件
    expect(fs.existsSync(file)).toBe(false);
    // 成功路径的 close 与 catch 补关各一次：删掉成功路径 close 时这里会红（fd 泄漏）
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
  }
});

test('连续小 token 按 64KB 批量落盘（write 调用次数受控）', async () => {
  const fsReal = require('fs');
  const realWriteSync = fsReal.writeSync;
  let calls = 0;
  const sizes: number[] = [];
  const spy = jestRef.spyOn(fsReal, 'writeSync').mockImplementation(((fd: number, buf: any) => {
    calls += 1;
    sizes.push(buf.length);
    return realWriteSync.call(fsReal, fd, buf);
  }) as any);
  try {
    const value = {
      fileDetails: Array.from({ length: 20000 }, (_: any, i: number) => ({ filePath: `f${i}.js`, lines: i }))
    };
    const file = tmpFile();
    try {
      const bytes = await writeJsonStream(file, value);
      expect(bytes).toBeGreaterThan(200 * 1024);
      // 无缓冲时每个 token 一次 write（20 万次量级）；64KB 缓冲后应为几十次
      expect(calls).toBeLessThan(200);
      // 单次落盘长度必须有界：删掉中途 flush 后整包会先堆进 pending 再一次写出，
      // 那正是 Issue #91 的失败形态（进程内构造整包字符串），故必须有下界断言
      expect(calls).toBeGreaterThan(1);
      expect(Math.max(...sizes)).toBeLessThan(128 * 1024);
    } finally {
      fs.rmSync(file, { force: true });
    }
  } finally {
    spy.mockRestore();
  }
});
test('writeSync 短写时循环写完（不把截断内容当成功）', async () => {
  const fsReal = require('fs');
  const realWriteSync = fsReal.writeSync;
  const spy = jestRef.spyOn(fsReal, 'writeSync').mockImplementation(((fd: number, buf: any, off: number, len: number) => {
    // 每次只写一半：write(2) 允许短写，实现必须自己循环补写
    return realWriteSync.call(fsReal, fd, buf, off, Math.max(1, Math.ceil(len / 2)));
  }) as any);
  const file = tmpFile();
  try {
    const value = { s: 'x'.repeat(5000) };
    await writeJsonStream(file, value);
    expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(value));
  } finally {
    spy.mockRestore();
    fs.rmSync(file, { force: true });
  }
});

test('目标文件已存在时拒绝写入且不删除原文件（O_EXCL 所有权语义）', async () => {
  const file = tmpFile();
  fs.writeFileSync(file, 'PRESERVED', 'utf8');
  await expect(writeJsonStream(file, { a: 1 })).rejects.toThrow(/EEXIST|exist/i);
  expect(fs.readFileSync(file, 'utf8')).toBe('PRESERVED');
  fs.rmSync(file, { force: true });
});

test('早期失败（首个值即抛错）不留 0 字节临时文件', async () => {
  const file = tmpFile();
  await expect(writeJsonStream(file, { big: BigInt(1) })).rejects.toThrow(/BigInt/);
  // 失败清理在 catch 内同步完成后才 reject，此处直接断言即稳定态
  expect(fs.existsSync(file)).toBe(false);
});

test('包装对象按内部槽判定：原型伪造与 toStringTag 伪造都不误判（与 JSON.stringify 对齐）', async () => {
  const fake = Object.create(Number.prototype);
  expect(await writeAndRead({ o: fake })).toBe(JSON.stringify({ o: fake }));
  const spoof = { [Symbol.toStringTag]: 'BigInt', n: 1 };
  expect(await writeAndRead(spoof)).toBe(JSON.stringify(spoof));
});

test('对象属性按 JSON.stringify 的时点语义逐个取值（副作用 getter 之间可见顺序一致）', async () => {
  const build = () => {
    let target: any = { v: 1 };
    return {
      get first() {
        target = { v: 1 };
        return target;
      },
      get second() {
        // 取值时改写 first 已返回的对象：stringify 里 first 已写完，故输出仍是 v:1
        target.v = 999;
        return 2;
      }
    };
  };
  expect(await writeAndRead(build())).toBe(JSON.stringify(build()));
});

test('共享引用（DAG）不误判为环；只有真正自环才报错', async () => {
  const shared = { x: 1 };
  const dag = { a: shared, b: shared };
  expect(await writeAndRead(dag)).toBe(JSON.stringify(dag));

  const arr: any[] = [];
  arr.push(arr);
  await expect(writeJsonStream(tmpFile(), arr)).rejects.toThrow(/circular/i);
});

test('包装对象按内部槽取值：实例覆盖 valueOf 时仍与 JSON.stringify 一致', async () => {
  const makeBoolBox = () => {
    const b: any = new Boolean(true);
    b.valueOf = () => false;
    return b;
  };
  expect(await writeAndRead({ v: makeBoolBox() })).toBe(JSON.stringify({ v: makeBoolBox() }));

  const makeNumBox = () => {
    const n: any = new Number(5);
    let calls = 0;
    n.valueOf = () => (calls++ === 0 ? 5 : NaN);
    return n;
  };
  // 只求值一次：否则第二次返回 NaN 会让 String(NaN) = "NaN" 写进文件，产出非法 JSON
  const out = await writeAndRead({ v: makeNumBox() });
  expect(out).toBe(JSON.stringify({ v: makeNumBox() }));
  expect(() => JSON.parse(out)).not.toThrow();
});

// 注意：本用例只在「零进展守卫」存在时才有意义。若守卫被删，
// while 配合恒返回 0 的 mock 会同步死循环，jest 无法中断，CI 表现为超时而非报红。
test('writeSync 返回 0（无进展）时抛错而不是死循环', async () => {
  const fsReal = require('fs');
  const spy = jestRef.spyOn(fsReal, 'writeSync').mockImplementation(((() => 0) as any));
  try {
    await expect(writeJsonStream(tmpFile(), { a: 1 })).rejects.toThrow(/未推进/);
  } finally {
    spy.mockRestore();
  }
});

test('根值也走 toJSON（new Date() 写出带引号时间串，与 JSON.stringify 一致）', async () => {
  const d = new Date('2026-01-02T03:04:05.000Z');
  expect(await writeAndRead(d)).toBe(JSON.stringify(d));
});

test('函数值带 toJSON 时按 JSON.stringify 规则取值', async () => {
  const fn: any = Object.assign(() => {}, { toJSON: () => 'x' });
  expect(await writeAndRead({ f: fn })).toBe(JSON.stringify({ f: fn }));
});

test('BigInt.prototype.toJSON 存在时按 JSON.stringify 规则取值', async () => {
  (BigInt.prototype as any).toJSON = function () {
    return `BIG:${String(this)}`;
  };
  try {
    const value = { b: BigInt(1), arr: [BigInt(2)] };
    expect(await writeAndRead(value)).toBe(JSON.stringify(value));
  } finally {
    delete (BigInt.prototype as any).toJSON;
  }
});

test('数组序列化前缓存 length（过程中改长度不影响输出，与 JSON.stringify 一致）', async () => {
  const build = () => {
    const arr: any[] = [
      {
        toJSON() {
          arr.length = 1;
          return 'x';
        }
      },
      2,
      3
    ];
    return arr;
  };
  expect(await writeAndRead(build())).toBe(JSON.stringify(build()));
});
export {};
