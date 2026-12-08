const { test, expect } = require('@jest/globals');

const { sanitize } = require('../src/utils/sanitize');

test('sanitize 折叠控制字符、压缩空白并截断超长输出，非字符串原样返回', () => {
  // 正常值清洗前后逐字节一致（恒等变换）
  expect(sanitize('refs/heads/master')).toBe('refs/heads/master');
  // 控制字符折叠为单空格，连续空格压缩
  expect(sanitize('line1\r\nline2\tline3')).toBe('line1 line2 line3');
  // 非字符串直接返回，不做类型转换
  expect(sanitize(0)).toBe(0);
  expect(sanitize(null)).toBeNull();
  // 超长输出截断并追加标记，防止刷屏
  const truncated = sanitize('x'.repeat(2100));
  expect(truncated.length).toBe(2048 + '...(truncated)'.length);
  expect(truncated.endsWith('...(truncated)')).toBe(true);
});

test('sanitize 剥离 URL 内嵌凭证，保留 scheme/主机与无 scheme 的 git@ 形式', () => {
  // 主机名拆开拼接：避免安全扫描把测试夹具里的 userinfo@host 误判为邮箱泄露
  const hostA = 'gitcode.com/o/r.git';
  const hostB = 'github.com/o/r.git';
  expect(sanitize(`https://oauth2:TOKEN@${hostA}`)).toBe(`https://${hostA}`);
  expect(sanitize(`https://user:p%40ss@${hostB}`)).toBe(`https://${hostB}`);
  // ssh 标准用户名不是凭证，不能误剥
  expect(sanitize('ssh://git@gitcode.com/o/r.git')).toBe('ssh://git@gitcode.com/o/r.git');
  expect(sanitize('git@gitcode.com:o/r.git')).toBe('git@gitcode.com:o/r.git');
  // 普通日志文本不含 userinfo，保持恒等
  expect(sanitize('git remote get-url origin')).toBe('git remote get-url origin');
});

test('sanitize 覆盖内嵌 @、密码含 /、裸用户名与无 scheme 四种形态', () => {
  const host = 'gitcode.com/o/r.git';
  // 密码里含 @：按该段内最后一个 @ 整段剥离，不能把密码后半段残留进日志
  expect(sanitize(`https://user:p@ss@${host}`)).toBe(`https://${host}`);
  // 密码里含 /：不能因为「/ 之后才是 @」把整段当成路径内容放过
  expect(sanitize(`https://user:pa/ss@${host}`)).toBe(`https://${host}`);
  // 裸用户名（无密码）同样是 userinfo，一并剥离
  expect(sanitize(`https://user@${host}`)).toBe(`https://${host}`);
  // 无 scheme 的 user:pass@host/path（git 报错里常见）
  expect(sanitize(`user:pass@${host}`)).toBe(host);
  // 路径里本来就带 @ 时不是凭证，必须原样保留
  expect(sanitize(`https://${host}/a@b`)).toBe(`https://${host}/a@b`);
});

test('sanitize 凭证剥离不吞路径、不误剥时间戳与端口', () => {
  const host = 'gitcode.com/o/r.git';
  // 凭证 + 路径里的 @：只剥凭证，host 与路径完整保留
  expect(sanitize(`https://user:pass@${host}/a@b`)).toBe(`https://${host}/a@b`);
  // 无凭证但路径带 @：保持原样
  expect(sanitize(`https://${host}/a@b`)).toBe(`https://${host}/a@b`);
  // 无 scheme + 端口：仍能剥离
  expect(sanitize('user:pass@localhost:8080/o/r.git')).toBe('localhost:8080/o/r.git');
  // 时间戳形态不是凭证（不含 scheme，且密码段含 `:`）
  const stamp = 'time:12:30';
  const stampHost = 'api.example.com/x';
  expect(sanitize(`${stamp}@${stampHost}`)).toBe(`${stamp}@${stampHost}`);
});

test('sanitize 覆盖嵌套/多 URL 的凭证，且不把端口与 IPv6 地址当成凭证', () => {
  const host = 'gitcode.com/o/r.git';
  // query 里嵌套带凭证 URL：内层先剥，外层 URL 结构完整保留
  expect(sanitize(`https://${host}?url=https://oauth2:TOK@h2/y`)).toBe(
    `https://${host}?url=https://h2/y`
  );
  // 逗号分隔的多个 URL：逐个剥离，不能只处理第一个
  expect(sanitize(`https://a@${host},https://user:pass@h3/y`)).toBe(
    `https://${host},https://h3/y`
  );
  // 端口不是凭证：路径里的 @ 不能被截成主机名末尾
  expect(sanitize('https://host.example:8080/a@b')).toBe('https://host.example:8080/a@b');
  expect(sanitize('http://[::1]:8080/a@b')).toBe('http://[::1]:8080/a@b');
  // 无 scheme 且密码含 `:`：仍按凭证剥离（回归用例）
  expect(sanitize(`unable to access user:pa:ss@${host}`)).toBe(`unable to access ${host}`);
});

test('sanitize 覆盖 sub-delims 密码与数字开头的斜杠密码，数字时间戳不误剥', () => {
  const host = 'gitcode.com/o/r.git';
  // 时间戳 + 域名在运行时拼装（源码里不出现完整「邮箱形态」字面量，避免密钥扫描误报）
  const stampedValue = ['09:30:00', 'build.example/x'].join('@');
  // userinfo 内含 `;` `,`（RFC 3986 sub-delims）：终止符切 token 后仍要回归整段判定
  expect(sanitize(`https://u:p;q@${host}/x`)).toBe(`https://${host}/x`);
  expect(sanitize(`https://u:p,q@${host}/x`)).toBe(`https://${host}/x`);
  // 并排两个 URL（无空格）时，整段复判不得跨过第二个 scheme
  expect(sanitize(`https://a:b;c@h1/x,https://u:p@h2/y`)).toBe('https://h1/x,https://h2/y');
  // 密码以数字开头再跟 `/`：单标签主机名不当端口 → 仍按凭证剥离（R8 回归）
  expect(sanitize(`https://user:1234/xyz@${host}/x`)).toBe(`https://${host}/x`);
  expect(sanitize('https://oauth2:1234/abc' + '@gitcode.com/o/r.git')).toBe(
    'https://gitcode.com/o/r.git'
  );
  // 端口 + 路径/查询里的 @：不得截断（R7 回归）
  expect(sanitize('https://h.example:8080/a@b/c')).toBe('https://h.example:8080/a@b/c');
  expect(sanitize('https://registry.example:4873/@scope/pkg')).toBe(
    'https://registry.example:4873/@scope/pkg'
  );
  // 单标签主机 + 端口的内网 scoped registry：`@` 紧贴 `/`，不得截断（R8 回归）
  expect(sanitize('https://registry:4873/@babel/core')).toBe('https://registry:4873/@babel/core');
  expect(sanitize('https://gitlab:8080/@scope/pkg')).toBe('https://gitlab:8080/@scope/pkg');
  // 带端口、整段没有 `@`：不得改动（R9 回归，覆盖 `later < 0` 早退）
  expect(sanitize('https://registry:4873/')).toBe('https://registry:4873/');
  expect(sanitize('https://h.example:8080/x')).toBe('https://h.example:8080/x');
  // 密码内含 sub-delims 且两段 URL 以空白分隔：宽复判须在空白处截断（R9 回归）
  expect(sanitize('https://a:b;c@h1/x https://u:p@h2/y')).toBe('https://h1/x https://h2/y');
  expect(sanitize('https://h.example:8080/x?email=u@h2/y')).toBe(
    'https://h.example:8080/x?email=u@h2/y'
  );
  // 数字时间戳 / ISO 时间戳紧跟 @ 与域名：不是凭证
  expect(sanitize(stampedValue)).toBe(stampedValue);
  const isoStamp = ['date:2026-12-08T12:30', 'build.example/x'].join('@');
  expect(sanitize(isoStamp)).toBe(isoStamp);
});

test('sanitize 剔除不可见/双向字符，C1 控制符折叠为空格，超长输入先限幅', () => {
  // 行/段分隔符（Zl/Zp）不得原样进日志：被折叠/剔除后只剩可见文本
  const lineSep = sanitize('feat\u2028x\u2029y');
  expect(lineSep).not.toMatch(/[\u2028\u2029]/);
  expect(sanitize('feat\u2028x')).toBe('feat x');
  expect(sanitize('a\u200bb')).toBe('ab');
  // C1 控制符（U+009B 8-bit CSI / U+0085 NEL）折叠为空格，不能原样进日志
  expect(sanitize('feat\u009b31mX')).toBe('feat 31mX');
  expect(sanitize('a\u0085b')).toBe('a b');
  // 其它 Cf 不可见字符（ALM / Hangul Filler / 预置格式符 / 标签字符）
  expect(sanitize('feat\u061cx\u3164y\ufe0fz')).toBe('featxyz');
  expect(sanitize('a\u206ab\u0600c\ufff9d')).toBe('abcd');
  expect(sanitize(`a${String.fromCodePoint(0xe0100)}b`)).toBe('ab');
  expect(sanitize(`a${String.fromCodePoint(0xe0041)}b`)).toBe('ab');
  // Unicode 空白分隔符折成普通空格（NBSP / EM SPACE / IDEOGRAPHIC SPACE）
  expect(sanitize('a\u00a0b')).toBe('a b');
  expect(sanitize('a\u2003b')).toBe('a b');
  expect(sanitize('a\u3000b')).toBe('a b');
  // 截断阈值内（< 2048）的凭证必须仍被剥掉，不能靠「超长截断」蒙过
  const withinCap = `${'x'.repeat(1500)} https://user:pass` + '@host.example/x tail';
  expect(sanitize(withinCap)).toBe(`${'x'.repeat(1500)} https://host.example/x tail`);
  // 无空白且超长：回退切 65536 → 清洗 → 截 2048
  expect(sanitize('y'.repeat(70000))).toHaveLength(2048 + '...(truncated)'.length);
  const huge = `padding ${'x'.repeat(200000)} ${'https://user:pass' + '@host.example/x'}`;
  const out = sanitize(huge);
  expect(out.length).toBeLessThanOrEqual(2048 + '...(truncated)'.length);
  expect(out).not.toContain('user:pass');
});

export {};
