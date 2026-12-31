/**
 * scc 行分类器单测：classifySccLines 对齐 scc v4.1.0 countLoopGeneric 状态机的行为
 * （代码行 / 注释行 / 空行，覆盖行拼接、嵌套注释、原始字符串、docstring、BOM、二进制检测等边界）。
 */
const { test, expect } = require('@jest/globals');
const { classifySccLines } = require('../src/utils/sccLineClassifier');

type Classification = { kinds: string[]; code: number; comment: number; blank: number };

function crlf(...lines: string[]): string {
  return lines.join('\r\n') + '\r\n';
}

function classify(content: string, filePath: string): Classification {
  return classifySccLines(content, filePath);
}

test('与 scc 4.1.0 实测结果一致：六类语言样本的逐行分类与汇总计数', () => {
  // a.js：行注释、块注释跨行、字符串内注释符
  const js = crlf(
    '// line comment',
    'const a = 1;',
    '/* block',
    '   comment */',
    'const s = "/* not comment */";',
    'const t = multi',
    'line;'
  );
  expect(classify(js, 'a.js')).toEqual({
    kinds: ['comment', 'code', 'comment', 'comment', 'code', 'code', 'code'],
    code: 4,
    comment: 3,
    blank: 0
  });

  // b.py：docstring 按注释计，行尾注释与空行
  const py = crlf('# comment', 'def f():', '    """doc', '    string"""', '    return 1  # tail', '');
  expect(classify(py, 'b.py')).toEqual({
    kinds: ['comment', 'code', 'comment', 'comment', 'code', 'blank'],
    code: 2,
    comment: 3,
    blank: 1
  });

  // c.c：行拼接让注释延续到下一行，字符串内注释符不算注释
  const c = crlf(
    '/* head */',
    'int main() {',
    '  // line',
    '  const char *s = "/* x */";',
    '  return 0;\\',
    '  /* spliced comment */',
    '}'
  );
  expect(classify(c, 'c.c')).toEqual({
    kinds: ['comment', 'code', 'comment', 'code', 'code', 'comment', 'code'],
    code: 4,
    comment: 3,
    blank: 0
  });

  // d.rs：嵌套块注释
  const rs = crlf('/* outer /* inner */ still comment */', 'fn main() {}');
  expect(classify(rs, 'd.rs')).toEqual({
    kinds: ['comment', 'code'],
    code: 1,
    comment: 1,
    blank: 0
  });

  // e.cpp：C++ 原始字符串跨行（R"tag(...)tag"）
  const cpp = crlf('auto s = R"tag(raw', 'string)tag";', 'int x; // tail');
  expect(classify(cpp, 'e.cpp')).toEqual({
    kinds: ['code', 'code', 'code'],
    code: 3,
    comment: 0,
    blank: 0
  });

  // f.js：字符串内转义引号不结束字符串
  const jsEsc = crlf('const s = "a\\"b";', 'const t = "end";');
  expect(classify(jsEsc, 'f.js')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
});

test('空内容、未知扩展名、无结尾换行、BOM、空白段与二进制检测', () => {
  expect(classify('', 'a.js')).toEqual({ kinds: [], code: 0, comment: 0, blank: 0 });
  // 未知扩展名解析不到语言规则：不能静默返回空分类（会让重复行统计漏检该文件），必须抛错
  expect(() => classify('x\n', 'a.unknown')).toThrow(/scc 行分类失败：未找到文件 a\.unknown 的语言规则/);
  expect(classify('x', 'a.js')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
  expect(classify('\n', 'a.js')).toEqual({ kinds: ['blank'], code: 0, comment: 0, blank: 1 });
  expect(classify('x\n', 'a.js')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
  expect(classify('  \t \n x\n', 'a.js')).toEqual({ kinds: ['blank', 'code'], code: 1, comment: 0, blank: 1 });
  expect(classify('\uFEFF// c\nx\n', 'a.js')).toEqual({ kinds: ['comment', 'code'], code: 1, comment: 1, blank: 0 });
  // 前 10000 字节内出现 NUL 视为二进制，停止计数且不产出任何行类型
  expect(classify('abc\u0000def\n', 'a.js')).toEqual({ kinds: [], code: 0, comment: 0, blank: 0 });
});

test('大小写不敏感与词边界注释：Batch / ASP / Autoconf / LOLCODE / Forth', () => {
  expect(classify('REM c\nrem c2\nREMx code\n:: hi\n', 'x.bat')).toEqual({
    kinds: ['comment', 'comment', 'code', 'comment'],
    code: 1,
    comment: 3,
    blank: 0
  });
  expect(classify('rem x\nRem x\nrEm x\nREM x\n', 'x.bat')).toEqual({
    kinds: ['comment', 'comment', 'comment', 'comment'],
    code: 0,
    comment: 4,
    blank: 0
  });
  expect(classify(':: x\n::x\n', 'x.bat')).toEqual({
    kinds: ['comment', 'comment'],
    code: 0,
    comment: 2,
    blank: 0
  });
  expect(classify("' asp\nREM asp\nREMx\nx = foo'\n", 'x.asp')).toEqual({
    kinds: ['comment', 'comment', 'code', 'code'],
    code: 2,
    comment: 2,
    blank: 0
  });
  expect(classify("x'REM\n' REM\n", 'x.asp')).toEqual({
    kinds: ['code', 'comment'],
    code: 1,
    comment: 1,
    blank: 0
  });
  expect(classify('dnl hi\ndnlx\n', 'x.in')).toEqual({
    kinds: ['comment', 'code'],
    code: 1,
    comment: 1,
    blank: 0
  });
  expect(classify('dnl hi\ndnl(x)\ndnl\n', 'x.in')).toEqual({
    kinds: ['comment', 'comment', 'comment'],
    code: 0,
    comment: 3,
    blank: 0
  });
  expect(classify('OBTW x TLDRBTW hi\nHAI 1.2\n', 'x.lol')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
  expect(classify('\\ comment\n\\comment\n\\\n', 'x.fth')).toEqual({
    kinds: ['comment', 'code', 'comment'],
    code: 1,
    comment: 2,
    blank: 0
  });
  expect(classify('( x )\\y\n', 'x.fth')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
});

test('行拼接（LF / CRLF）与未闭合字符串', () => {
  expect(classify('// comment \\\ncontinue comment\nint x = 1;\n', 'x.c')).toEqual({
    kinds: ['comment', 'comment', 'code'],
    code: 1,
    comment: 2,
    blank: 0
  });
  expect(classify('// comment \\\r\nnext\n', 'x.c')).toEqual({
    kinds: ['comment', 'comment'],
    code: 0,
    comment: 2,
    blank: 0
  });
  expect(classify('int x = 1;\\\r\nint y=2;\n', 'x.c')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
  expect(classify('"abc\nint x;\n', 'x.c')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
  expect(classify('"abc\\\ndef"\n', 'x.c')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
  expect(classify('const s = "a\\\\";\nconst t = "a\\";\n', 'x.c')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
  expect(classify('const char *s = "abc\\\ndef";\n', 'x.c')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
  expect(classify('"x"', 'x.c')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
});

test('C++ 原始字符串分隔符边界', () => {
  // 非法分隔符（含空格）不构成原始字符串，按普通代码行计
  expect(classify('auto s = R"bad x(hi)"; int y;\n', 'x.cpp')).toEqual({
    kinds: ['code'],
    code: 1,
    comment: 0,
    blank: 0
  });
  // 分隔符超过 16 字节上限按普通字符串处理，下一行仍为代码
  expect(classify('auto s = R"abcdefghijklmnopqrst(hi)";\nint y;\n', 'x.cpp')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
  expect(classify('auto s = R"abc', 'x.cpp')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
  // 16 字节最长合法分隔符
  expect(classify('auto s = R"abcdefghijklmnop(hi)abcdefghijklmnop";\n', 'x.cpp')).toEqual({
    kinds: ['code'],
    code: 1,
    comment: 0,
    blank: 0
  });
  expect(classify('auto s = R"tag(hi";\nint y;\n', 'x.cpp')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
});

test('docstring 行状态：注释行、同行代码、结尾空白与未闭合', () => {
  expect(classify('"""doc"""   \nx=1\n', 'x.py')).toEqual({
    kinds: ['comment', 'code'],
    code: 1,
    comment: 1,
    blank: 0
  });
  // docstring 结束后同一行有代码 → 该行按代码计
  expect(classify('"""doc""" x = 1\n', 'x.py')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
  // docstring 结尾在文件末尾（无换行）→ 注释行
  expect(classify('"""doc"""', 'x.py')).toEqual({ kinds: ['comment'], code: 0, comment: 1, blank: 0 });
  expect(classify('"""doc\n', 'x.py')).toEqual({ kinds: ['comment'], code: 0, comment: 1, blank: 0 });
  // docstring 闭合后仅剩尾随空白到文件末尾 → 代码行
  expect(classify('"""doc"""   ', 'x.py')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
  expect(classify('"""a\nb"""\nx=1\n', 'x.py')).toEqual({
    kinds: ['comment', 'comment', 'code'],
    code: 1,
    comment: 2,
    blank: 0
  });
  // Python 空字符串 "" 触发 trie 回退到已闭合的短 token
  expect(classify('x = ""\n', 'x.py')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
});

test('代码行内的行注释 / 块注释与未闭合 / 嵌套块注释', () => {
  expect(classify('x = 1 // c\n', 'x.js')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
  expect(classify('x = /* c */ 1\n', 'x.c')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
  // Rust 支持嵌套块注释
  expect(classify('/* outer /* inner */\nfn main() {}\n', 'x.rs')).toEqual({
    kinds: ['comment', 'comment'],
    code: 0,
    comment: 2,
    blank: 0
  });
  // C 不支持嵌套块注释，内层 /* 不解栈，注释在首个 */ 结束，剩余内容为代码
  expect(classify('/* a /* b */ c */\n', 'x.c')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
  expect(classify('/* a /* b */\n', 'x.c')).toEqual({ kinds: ['comment'], code: 0, comment: 1, blank: 0 });
  // 未闭合块注释延续到文件末尾
  expect(classify('/* outer\nint x;\n', 'x.c')).toEqual({
    kinds: ['comment', 'comment'],
    code: 0,
    comment: 2,
    blank: 0
  });
  expect(classify('/* abc', 'x.c')).toEqual({ kinds: ['comment'], code: 0, comment: 1, blank: 0 });
});

test('JavaScript 引号形式与字符串转义', () => {
  expect(classify('const a = "x";\nconst b = \'y\';\nconst c = `z`;\n', 'x.js')).toEqual({
    kinds: ['code', 'code', 'code'],
    code: 3,
    comment: 0,
    blank: 0
  });
  expect(classify('const a = "";\n', 'x.js')).toEqual({ kinds: ['code'], code: 1, comment: 0, blank: 0 });
  expect(classify('const a = `x\ny`;\n', 'x.js')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
  expect(classify('const a = "a\\\\";\nconst b = "c\\"d";\n', 'x.js')).toEqual({
    kinds: ['code', 'code'],
    code: 2,
    comment: 0,
    blank: 0
  });
});

export {};
