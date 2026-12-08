/**
 * 日志/输出行注入清洗（Ref #64）。
 *
 * 外部可控字符串（环境变量注入的 branchName、git remote 返回的 gitUrl、
 * 服务端响应字段 detailLink/tip/msg/adviceMsg）拼进日志或 ATOMGIT_OUTPUT
 * 输出行前必须过本函数：去掉换行与控制字符（防止 CRLF 伪造日志行/平台输出行）、
 * 剥离 URL 内嵌凭证（git 报错会回显带令牌的 remote 地址），折叠为单行并做长度截断（防刷屏）。
 *
 * 清洗仅作用于人类可读的日志/输出文本，不改上报 payload JSON 契约。
 * 正常值（无控制字符）清洗前后逐字节一致，属恒等变换。
 * 与 security-compilation-options-action #37 已验证实现同款。
 */

/** 日志/输出行最大长度（字符） */
const MAX_LOG_LINE_LEN = 2048;

/**
 * `scheme://userinfo@host` 中的内嵌凭证（如 `https://oauth2:<token>@host/repo.git`）。
 * 只剥带密码的 userinfo 与令牌式 userinfo，保留 SSH 标准用户名 `git@`（不是凭证）。
 */
const URL_CREDENTIALS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g;

/** `git` 是 SSH 场景的标准登录名，不属于泄露面，不能误剥。 */
const URL_SAFE_USERINFO = new Set(['git']);

function sanitize(value: any, maxLen: any = MAX_LOG_LINE_LEN) {
  if (typeof value !== 'string') {
    return value;
  }
  // 控制字符（含 \r \n \t）折叠为单空格，压缩连续空格
  // 先剥 URL 内嵌凭证（git 报错回显 remote URL 时会带出令牌），再折叠控制字符
  const credentialFree = value.replace(URL_CREDENTIALS_RE, (match, scheme, userinfo) =>
    URL_SAFE_USERINFO.has(String(userinfo).toLowerCase()) ? match : scheme
  );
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
