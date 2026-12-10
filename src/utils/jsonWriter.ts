const fs = require('fs');

// V8 单个字符串的最大长度（2^29 - 24 个字符 ≈ 512MB，Node 16 ~ 22 各版本一致）。
// 全量上报文件里的 snapshotData（双份 base64 源码快照）与 contentB64（重复片段内容）
// 让整包 JSON 很容易到数百 MB，一旦 JSON.stringify 的结果超过该上限，
// 就会抛 RangeError: Invalid string length（dist/index.js:2829 现场）。
// 这里按 JSON 节点逐段写盘、超长字符串分块转义，进程内任何时刻都不构造整包字符串。
const STRING_CHUNK_CHARS = 1024 * 1024;

function isUnserializable(value: any) {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/**
 * 写一个字符串字面量（含引号）。
 * 普通字符串一次序列化；超长字符串按块转义后逐块写出，
 * 块边界不切开 UTF-16 代理对，避免把一个字符拆成两个非法转义序列。
 */
async function writeString(write: any, value: string, chunkChars: number) {
  if (value.length <= chunkChars) {
    await write(JSON.stringify(value));
    return;
  }
  await write('"');
  for (let start = 0; start < value.length; ) {
    let end = Math.min(start + chunkChars, value.length);
    if (end < value.length) {
      const code = value.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff && end - start > 1) {
        end -= 1;
      }
    }
    await write(JSON.stringify(value.slice(start, end)).slice(1, -1));
    start = end;
  }
  await write('"');
}

/** 与 JSON.stringify 语义对齐的递归写出（属性顺序、转义、toJSON、undefined 省略规则一致） */
async function writeValue(write: any, value: any, chunkChars: number, seen: Set<any>) {
  if (value === null) {
    await write('null');
    return;
  }
  const type = typeof value;
  if (type === 'string') {
    await writeString(write, value, chunkChars);
    return;
  }
  if (type === 'number') {
    // JSON.stringify 把 NaN / ±Infinity 写成 null，其余走 Number::toString
    await write(Number.isFinite(value) ? String(value) : 'null');
    return;
  }
  if (type === 'boolean') {
    await write(value ? 'true' : 'false');
    return;
  }
  if (type === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  if (isUnserializable(value)) {
    await write('null');
    return;
  }
  if (seen.has(value)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  const toJSON = value.toJSON;
  if (typeof toJSON === 'function') {
    await writeValue(write, toJSON.call(value), chunkChars, seen);
    return;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      await write('[');
      for (let i = 0; i < value.length; i++) {
        if (i > 0) await write(',');
        const item = value[i];
        if (isUnserializable(item)) {
          await write('null');
        } else {
          await writeValue(write, item, chunkChars, seen);
        }
      }
      await write(']');
      return;
    }
    await write('{');
    // 对象里 undefined / function / symbol 的属性按 JSON.stringify 规则直接省略
    const keys = Object.keys(value).filter((key: string) => !isUnserializable(value[key]));
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) await write(',');
      await writeString(write, keys[i], chunkChars);
      await write(':');
      await writeValue(write, value[keys[i]], chunkChars, seen);
    }
    await write('}');
  } finally {
    seen.delete(value);
  }
}

/**
 * 流式写 JSON 文件：内容与 `JSON.stringify(value)` 逐字节一致，
 * 但以 UTF-8 分块写盘，返回写入的字节数。
 *
 * @param filePath 目标文件路径
 * @param value 任意可被 JSON.stringify 序列化的值
 * @param options.stringChunkChars 单个字符串的分块字符数（默认 1MB，仅测试会调小）
 * @param options.mode 文件权限（默认 0600，与上传上报文件的既有权限一致）
 */
async function writeJsonFile(filePath: string, value: any, options: any = {}) {
  const chunkChars = options.stringChunkChars || STRING_CHUNK_CHARS;
  const stream = fs.createWriteStream(filePath, { encoding: 'utf8', mode: options.mode || 0o600 });
  // 写失败（磁盘满 / 目录不存在）时由写入回调把错误抛给调用方；
  // 这里必须先挂 error 监听，否则未处理的 'error' 事件会让进程直接退出
  stream.on('error', () => {});
  let bytes = 0;
  const write = (text: string) =>
    new Promise<void>((resolve, reject) => {
      bytes += Buffer.byteLength(text, 'utf8');
      stream.write(text, (err: any) => (err ? reject(err) : resolve()));
    });

  try {
    await writeValue(write, value, chunkChars, new Set());
    await new Promise<void>((resolve, reject) => {
      stream.end((err: any) => (err ? reject(err) : resolve()));
    });
    return bytes;
  } catch (err) {
    stream.destroy();
    throw err;
  }
}

module.exports = { writeJsonFile };
