const fs = require('fs');

// V8 单个字符串的最大长度（2^29 - 24 个字符 ≈ 512MB，Node 16 ~ 22 各版本一致）。
// 全量上报文件里的 snapshotData（双份 base64 源码快照）与 contentB64（重复片段内容）
// 让整包 JSON 很容易到数百 MB，一旦 JSON.stringify 的结果超过该上限，
// 就会抛 RangeError: Invalid string length（Issue #91 现场日志）。
// 这里按 JSON 节点逐段写盘、超长字符串分块转义，进程内任何时刻都不构造整包字符串。
const STRING_CHUNK_CHARS = 1024 * 1024;
// 落盘前的内存缓冲阈值：低于该长度的连续 token 先在内存里拼接，避免一次 token 一次 write
const FLUSH_CHARS = 64 * 1024;

/** 缓冲写出函数：由 writeJsonStream 内部提供，攒够一批再真正落盘 */
export type WriteFn = (text: string) => void;

/** writeJsonStream 的选项 */
export interface WriteJsonOptions {
  /** 单个字符串的分块字符数（默认 1MB，仅测试会调小） */
  stringChunkChars?: number;
  /** 文件权限（默认 0600，与上传上报文件的既有权限一致） */
  mode?: number;
}

function isUnserializable(value: unknown) {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/**
 * 对齐 JSON.stringify 的 toJSON 调用：对象/函数/原始 BigInt 都走各自（或原型链上）的 toJSON，
 * 每次只调一次并传入属性 key（根值 key 为空串，数组元素 key 为下标字符串）。
 * 调用方拿到返回值后再决定写出还是省略。
 */
function applyToJSON(value: unknown, key: string): unknown {
  if (value === null) {
    return value;
  }
  const type = typeof value;
  if (type === 'object' || type === 'function' || type === 'bigint') {
    const toJSON = (value as { toJSON?: (k: string) => unknown }).toJSON;
    if (typeof toJSON === 'function') {
      return toJSON.call(value, key);
    }
  }
  return value;
}

// 内部槽探测：JSON.stringify 只按 [[NumberData]] / [[StringData]] / [[BooleanData]] / [[BigIntData]]
// 判定包装对象，不看 instanceof（跨 realm 会失效），也不看 Symbol.toStringTag（可被伪造）。
// util.types 的判定同样基于内部槽：手写 valueOf.call try/catch 在异常构造上约慢 1000 倍
// （20 万对象实测 12.6s vs 10.9ms），大 payload 会凭空多出分钟级 CPU。
const { types } = require('util');

/**
 * 写一个字符串字面量（含引号）。
 * 普通字符串一次序列化；超长字符串按块转义后逐块写出。
 * 块边界必须落在完整字符之间：块尾若是代理对的高位（且下一字符是低位），
 * 把这一对整体并入当前块——否则 JSON.stringify 会把同一个字符拆成两个 \uXXXX 转义，
 * 结果与整串序列化不再逐字节一致（块长较小时必然触发，已由单测与 fuzz 覆盖）。
 */
function writeString(write: WriteFn, value: string, chunkChars: number) {
  if (value.length <= chunkChars) {
    write(JSON.stringify(value));
    return;
  }
  write('"');
  for (let start = 0; start < value.length; ) {
    let end = Math.min(start + chunkChars, value.length);
    if (end < value.length) {
      const last = value.charCodeAt(end - 1);
      const next = value.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        end += 1;
      }
    }
    write(JSON.stringify(value.slice(start, end)).slice(1, -1));
    start = end;
  }
  write('"');
}

/**
 * 与 JSON.stringify 对齐的递归写出：属性顺序、转义、toJSON、undefined 省略规则一致。
 * 限定「纯 JSON 数据」（普通对象 / 数组 / 字符串 / 数字 / 布尔 / null）时输出逐字节一致；
 * 不承诺与 JSON.stringify 的以下差异点一致：副作用 getter 的求值次数（这里每属性只读一次）、
 * 顶层不可序列化值（这里写 null，JSON.stringify 返回 undefined）。
 * `value` 必须已由调用方过完 applyToJSON（数组元素/对象属性各自按自己的 key 处理）。
 */
function writeValue(write: WriteFn, value: unknown, chunkChars: number, seen: Set<unknown>) {
  if (value === null) {
    write('null');
    return;
  }
  if (typeof value === 'object') {
    // 包装对象按 JSON.stringify 的内部槽语义取原始值写出
    if (types.isNumberObject(value)) {
      // 直接读 [[NumberData]] 内部槽（不经过可被实例覆盖的 valueOf），且只求值一次
      const num = Number.prototype.valueOf.call(value) as number;
      write(Number.isFinite(num) ? String(num) : 'null');
      return;
    }
    if (types.isStringObject(value)) {
      writeString(write, String.prototype.valueOf.call(value) as string, chunkChars);
      return;
    }
    if (types.isBooleanObject(value)) {
      // 规范对 [[BooleanData]] 直接读内部槽，不走可被实例覆盖的 valueOf
      write(Boolean.prototype.valueOf.call(value) ? 'true' : 'false');
      return;
    }
    // 装箱 BigInt（Object(1n)）必须抛错，否则会落进对象分支静默写成 {}
    if (types.isBigIntObject(value)) {
      throw new TypeError('Do not know how to serialize a BigInt');
    }
  }
  if (typeof value === 'string') {
    writeString(write, value, chunkChars);
    return;
  }
  if (typeof value === 'number') {
    // JSON.stringify 把 NaN / ±Infinity 写成 null，其余走 Number::toString
    write(Number.isFinite(value) ? String(value) : 'null');
    return;
  }
  if (typeof value === 'boolean') {
    write(value ? 'true' : 'false');
    return;
  }
  if (typeof value === 'bigint') {
    // BigInt.prototype.toJSON 存在时 JSON.stringify 会用它的返回值（applyToJSON 已处理），
    // 走到这里说明没有 toJSON，按规范抛 TypeError
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  if (isUnserializable(value)) {
    write('null');
    return;
  }
  // 至此只可能是普通对象 / 数组（非 null）
  const container = value as { [key: string]: any };
  if (seen.has(container)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  seen.add(container);
  try {
    if (Array.isArray(container)) {
      // 与 JSON.stringify 一致：进入数组前缓存 length，序列化过程中改长度不影响已确定的循环次数
      const len = container.length;
      write('[');
      for (let i = 0; i < len; i++) {
        if (i > 0) write(',');
        writeValue(write, applyToJSON(container[i], String(i)), chunkChars, seen);
      }
      write(']');
      return;
    }
    // 与 JSON.stringify 的时点语义一致：先快照键集，再逐 key 「取值 → 递归写完该值」，
    // 而不是先把所有值取完再统一写（后者会让副作用 getter 之间的可见顺序与 stringify 不同）。
    // 每个属性只读一次；undefined / function / symbol 以及 toJSON 返回 undefined 的属性直接省略
    const keys = Object.keys(container);
    write('{');
    let written = 0;
    for (const key of keys) {
      const resolved = applyToJSON(container[key], key);
      if (isUnserializable(resolved)) {
        continue;
      }
      if (written > 0) write(',');
      written += 1;
      writeString(write, key, chunkChars);
      write(':');
      writeValue(write, resolved, chunkChars, seen);
    }
    write('}');
  } finally {
    seen.delete(container);
  }
}

/**
 * 流式写 JSON 文件：不构造整包字符串，因此不受 V8 单字符串上限约束。
 * 对纯 JSON 数据输出与 `JSON.stringify(value)` 逐字节一致，已知一处差异：
 * 顶层为 undefined / function / symbol 时写出 `null`（JSON.stringify 返回 undefined、不产生内容），
 * 这里始终产出合法 JSON 文件，供上报链路按文件读取。
 *
 * 文件所有权：先用 O_EXCL（'wx'）打开拿到 fd 才算「本次调用创建了该文件」；
 * 打开失败（如已存在 EEXIST）不会创建也不删除任何东西；此后任何失败都关闭 fd 并删掉自己的半截文件。
 * 写入走同步 writeSync（64KB 批），不引入流的异步 close 生命周期：单一 fd 所有权让「失败清理」
 * 与「EEXIST 不误删」都是确定的（异步流曾出现新调用复用 fd 号被上一次的延迟 close 打断，报 EBADF）。
 *
 * @param filePath 目标文件路径
 * @param value 任意可被 JSON.stringify 序列化的值
 * @param options.stringChunkChars 单个字符串的分块字符数（默认 1MB，仅测试会调小）
 * @param options.mode 文件权限（默认 0600，与上传上报文件的既有权限一致）
 */
export async function writeJsonStream(filePath: string, value: unknown, options: WriteJsonOptions = {}) {
  // 入参校验：非正整数会让分块循环不前进（-1 死循环）或语义含糊，直接拒绝
  if (options.stringChunkChars !== undefined) {
    if (!Number.isInteger(options.stringChunkChars) || options.stringChunkChars <= 0) {
      throw new TypeError('stringChunkChars 必须为正整数');
    }
  }
  const chunkChars = options.stringChunkChars || STRING_CHUNK_CHARS;
  const mode = options.mode || 0o600;
  const fd = fs.openSync(filePath, 'wx', mode);
  try {
    let bytes = 0;
    let pending = '';
    // 同步批写：每个 token 都 write 会产生百万级写调用（36MB/2万文件实测 84 万次），
    // 攒到 64KB 再落盘把调用次数压到几十次；writeSync 出错会同步抛出，由外层 catch 清理
    const flush = () => {
      const text = pending;
      pending = '';
      const buf = Buffer.from(text, 'utf8');
      // writeSync 允许短写（返回字节数可能小于请求长度），必须循环到写完；
      // 否则会被当成成功，把截断的 JSON 交给 OBS 上传，而 bytes 记账也会与实际落盘大小不一致
      let written = 0;
      while (written < buf.length) {
        const n = fs.writeSync(fd, buf, written, buf.length - written);
        if (n <= 0) {
          throw new Error(`writeSync 未推进（返回 ${n}）`);
        }
        written += n;
      }
      bytes += written;
    };
    const write: WriteFn = (text: string) => {
      pending += text;
      if (pending.length >= FLUSH_CHARS) {
        flush();
      }
    };
    writeValue(write, applyToJSON(value, ''), chunkChars, new Set());
    flush();
    // 关闭失败（如延迟暴露的 EIO）同样视为写盘失败，不能把不完整文件当成功
    fs.closeSync(fd);
    return bytes;
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // 已关闭
    }
    // 只清理本次调用创建的文件（fd 由 O_EXCL 打开即已确权）
    try {
      fs.unlinkSync(filePath);
    } catch {
      // 清理失败不影响主错误上抛
    }
    throw err;
  }
}

module.exports = { writeJsonStream };
