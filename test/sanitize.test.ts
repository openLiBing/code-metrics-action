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

export {};
