/**
 * 错误摘要单测：噪音行过滤、关键行提取、单行化与截断。
 */
const { test, expect } = require('@jest/globals');

import {
  ERROR_MESSAGE_MAX_LENGTH,
  errorText,
  meaningfulErrorLines,
  redactAbsolutePaths,
  summarizeError,
  truncateText
} from '../src/utils/errorSummary';

test('truncateText 超长时以 ... 结尾且总长不超过上限', () => {
  expect(truncateText('abc', 5)).toBe('abc');
  expect(truncateText('abcdef', 5)).toBe('ab...');
  expect(truncateText('abcdef', 2)).toBe('ab');
  expect(ERROR_MESSAGE_MAX_LENGTH).toBe(500);
});

test('errorText 兼容字符串、带 code 的 Error、普通对象与非对象值', () => {
  expect(errorText('plain')).toBe('plain');
  const err = new Error('boom');
  (err as { code?: string }).code = 'ENOENT';
  expect(errorText(err)).toBe('ENOENT boom');
  expect(errorText({ code: 'ETIMEDOUT', message: 'x' })).toBe('ETIMEDOUT x');
  expect(errorText(undefined)).toBe('');
  expect(errorText(42)).toBe('42');
});

test('meaningfulErrorLines 丢弃命令回显、pip 重试告警与空行', () => {
  const text = [
    'Command failed: python3 -m pip install lizard==1.24.0 --timeout 60',
    '',
    'WARNING: Retrying (Retry(total=4)) after connection broken by ReadTimeoutError',
    "pip._vendor.urllib3.exceptions.ReadTimeoutError: HTTPSConnectionPool(host='files.pythonhosted.org', port=443): Read timed out.",
    ''
  ].join('\n');
  expect(meaningfulErrorLines(text)).toEqual([
    "pip._vendor.urllib3.exceptions.ReadTimeoutError: HTTPSConnectionPool(host='files.pythonhosted.org', port=443): Read timed out."
  ]);
});

test('summarizeError 优先保留关键行并以 " | " 连接成单行', () => {
  const text = [
    'NLOC header line',
    'ERROR: Could not find a version that satisfies the requirement lizard==9',
    'some unrelated line',
    ''
  ].join('\n');
  expect(summarizeError(text)).toBe(
    'ERROR: Could not find a version that satisfies the requirement lizard==9'
  );
});

test('summarizeError 没有关键行时保留全部非空行', () => {
  expect(summarizeError('first\nsecond\n')).toBe('first | second');
});

test('summarizeError 输出单行且截断到 500 字符以内', () => {
  const summary = summarizeError(`ERROR: ${'x'.repeat(600)}`);
  expect(summary.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX_LENGTH);
  expect(summary.endsWith('...')).toBe(true);
  expect(summary).not.toContain('\n');
});

test('summarizeError 将绝对路径脱敏为基名，避免 runner 工作区路径外泄', () => {
  expect(redactAbsolutePaths("open 'C:\\runner\\work\\src\\a.ts' and /home/runner/work/repo/b.py")).toBe(
    "open 'a.ts' and b.py"
  );
  expect(summarizeError("ERROR: ENOENT: open 'D:\\runner\\work\\a.ts'")).toBe(
    "ERROR: ENOENT: open 'a.ts'"
  );
});

test('summarizeError 对含空格的 Windows / POSIX 路径与正斜杠 Windows 路径同样脱敏', () => {
  expect(redactAbsolutePaths("ERROR: open 'C:\\Users\\John Doe\\repo\\src\\a.ts': failed")).toBe(
    "ERROR: open 'a.ts': failed"
  );
  expect(redactAbsolutePaths("ERROR: open '/home/runner/work/my repo/a.ts': failed")).toBe(
    "ERROR: open 'a.ts': failed"
  );
  expect(redactAbsolutePaths("open 'C:/Users/John Doe/repo/a.ts'")).toBe("open 'a.ts'");
  expect(redactAbsolutePaths('open \\\\server\\share\\dir\\a.ts failed')).toBe('open a.ts failed');
});

test('redactAbsolutePaths 同一行多个未加引号路径均被替换且保留上下文', () => {
  expect(redactAbsolutePaths('Failed to copy C:/Users/runner/a.txt and C:/Users/runner/b.txt')).toBe(
    'Failed to copy a.txt and b.txt'
  );
  expect(redactAbsolutePaths('ERROR: open /home/runner/a.txt or /tmp/b.txt failed')).toBe(
    'ERROR: open a.txt or b.txt failed'
  );
});

test('redactAbsolutePaths 脱敏任意 POSIX 绝对路径（包括 /mnt、/opt、/usr 与堆栈帧）', () => {
  expect(redactAbsolutePaths('ERROR: open /mnt/c/Users/dev/work/repo/src/a.ts failed')).toBe(
    'ERROR: open a.ts failed'
  );
  expect(redactAbsolutePaths("open '/opt/build/my repo/a.ts' and /data/custom/x.py")).toBe("open 'a.ts' and x.py");
  expect(redactAbsolutePaths('at MetricsScanner.scan (/mnt/c/Users/dev/dist/index.js:59299:27)')).toBe(
    'at MetricsScanner.scan (index.js:59299:27)'
  );
  expect(redactAbsolutePaths('/usr/bin/python3: No module named lizard')).toBe('python3: No module named lizard');
});

test('redactAbsolutePaths 不误伤 URL 与行号', () => {
  expect(
    redactAbsolutePaths('see https://gitcode.com/openlibing/code-metrics-action and /opt/ci/src/a.js:12:3')
  ).toBe('see https://gitcode.com/openlibing/code-metrics-action and a.js:12:3');
  expect(redactAbsolutePaths('download file:///mnt/data/a.tar.gz')).toBe('download file:///mnt/data/a.tar.gz');
});

test('summarizeError 过滤后为空时回退原始非空行；完全为空时返回占位文本', () => {
  expect(summarizeError('Command failed: python3 -m pip install lizard==1.24.0\nWARNING: Retrying ...')).toBe(
    'Command failed: python3 -m pip install lizard==1.24.0 | WARNING: Retrying ...'
  );
  expect(summarizeError('   \n\n')).toBe('未知错误');
});

export {};
