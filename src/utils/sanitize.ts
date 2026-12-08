/**
 * 日志/输出行注入清洗（Ref #64）。
 *
 * 外部可控字符串（环境变量注入的 branchName、git remote 返回的 gitUrl、
 * 服务端响应字段 detailLink/tip/msg/adviceMsg）拼进日志、ATOMGIT_OUTPUT 输出行
 * 或上报 payload 前必须过本函数：去掉换行与控制字符（防止 CRLF 伪造日志行/平台输出行）、
 * 剥离 URL 内嵌凭证（git 报错会回显带令牌的 remote 地址），折叠为单行并做长度截断（防刷屏）。
 *
 * 用途有两类：① 人类可读的日志/输出文本；② 极少数「解析失败仍要上报」的兜底值
 * （如非法 ref 的 branchName）。两处都只做脱敏，不改变正常值的语义：
 * 正常值（无控制字符、无内嵌凭证）清洗前后逐字节一致，属恒等变换。
 * 与 security-compilation-options-action #37 已验证实现同款。
 */

/** 日志/输出行最大长度（字符） */
const MAX_LOG_LINE_LEN = 2048;

/**
 * `scheme://userinfo@host` 中的内嵌凭证（如 `https://oauth2:<token>@host/repo.git`）。
 *
 * 取「scheme 之后、该段内最后一个 `@` 之前」整段剥离，而不是按首个 `@` 截断：
 * 密码里含 `@`（`https://user:p@ss@host`）或含 `/`（`https://user:pa/ss@host`）时，
 * 按首个 `@` 截断会把密码后半段残留在日志里；整段剥离只留 `scheme://host`。
 * 路径里本来就带 `@`（`https://host/a@b`）时不是凭证，保持原样。
 */
const URL_CREDENTIALS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s]*@)/g;

/** 无 scheme 的 `user:pass@host/path`（git 报错里常见的裸 remote 地址）。 */
const SCHEMELESS_CREDENTIALS_RE =
  /(?<![\w/:@.-])([A-Za-z0-9._%+-]{1,64}):([^\s/@]{1,64})@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\/)/g;

/** `git` 是 SSH 场景的标准登录名（无密码），不属于泄露面，不能误剥。 */
const URL_SAFE_USERINFO = new Set(['git']);

/** 剥离 scheme URL 的 userinfo；`git@` 保留，路径中的 `@` 不受影响。 */
function stripSchemeCredentials(value: string): string {
  return value.replace(URL_CREDENTIALS_RE, (match: string, scheme: string, span: string) => {
    const userinfo = span.slice(0, -1);
    if (URL_SAFE_USERINFO.has(userinfo.toLowerCase())) {
      return match;
    }
    const hasPassword = userinfo.indexOf(':') >= 0;
    const insideAuthority = span.indexOf('/') < 0;
    // `host/a@b` 这种「`/` 之后才是 `@`」的形态不是 userinfo，不能误剥路径
    return hasPassword || insideAuthority ? scheme : match;
  });
}

function sanitize(value: any, maxLen: any = MAX_LOG_LINE_LEN) {
  if (typeof value !== 'string') {
    return value;
  }
  // 先剥 URL 内嵌凭证（git 报错回显 remote URL 时会带出令牌），再折叠控制字符
  const credentialFree = stripSchemeCredentials(value).replace(SCHEMELESS_CREDENTIALS_RE, '');
  // 匹配控制字符正是本函数的功能本体，豁免 no-control-regex（与 sec-comp #37 同款实现）
  // eslint-disable-next-line no-control-regex
  const cleaned = credentialFree.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  if (cleaned.length > maxLen) {
    return cleaned.slice(0, maxLen) + '...(truncated)';
  }
  return cleaned;
}

module.exports = { sanitize };

export {};
