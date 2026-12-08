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
 * 无 scheme 的 `user:pass@host/path`（git 报错里常见的裸 remote 地址）。
 * 密码字符集排除 `:`，避免把「`time:12:30` 紧跟 `@` 与域名」的普通日志当成凭证；
 * host 允许单标签与可选端口（如 localhost 加 `:8080`），尾部仍要求 `/<path>`。
 */
const SCHEMELESS_CREDENTIALS_RE =
  /(?<![\w/:@.-])([A-Za-z0-9._%+-]{1,64}):([^\s/:@]{1,64})@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*(?::\d+)?\/)/g;

/** `git` 是 SSH 场景的标准登录名（无密码），不属于泄露面，不能误剥。 */
const URL_SAFE_USERINFO = new Set(['git']);

/**
 * `scheme://userinfo@host` 中的内嵌凭证（如 `https://oauth2:<token>@host/repo.git`）。
 *
 * 剥离范围限定在 authority 段（首个 `/`、`?`、`#` 之前）：
 * 1. authority 里有 `@` → 取该段**最后一个** `@`，剥到它之后；路径里的 `@` 不受影响
 *    （`https://user:pass@host/o/r.git/a@b` → 只剥 `user:pass@`）；
 * 2. authority 里没有 `@` 但含 `:`（密码里有 `/`，`https://user:pa/ss@host`）→ 剥到后面
 *    第一个 `@`；
 * 3. 其余情况保持原样（`https://host/o/r.git/a@b` 不是凭证）。
 */
function stripSchemeCredentials(value: string): string {
  return value.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s]*)/g,
    (match: string, scheme: string, seg: string) => {
      const boundary = seg.search(/[/?#]/);
      const authority = boundary < 0 ? seg : seg.slice(0, boundary);
      // 剥离终点：authority 内最后一个 `@`；否则视为密码含 `/`，取首个 `/` 之后第一个 `@`
      let stripTo = -1;
      const at = authority.lastIndexOf('@');
      if (at >= 0) {
        stripTo = at + 1;
      } else {
        const later = seg.indexOf('@');
        if (later >= 0 && authority.indexOf(':') >= 0) {
          stripTo = later + 1;
        }
      }
      if (stripTo < 0) {
        return match;
      }
      if (URL_SAFE_USERINFO.has(seg.slice(0, stripTo - 1).toLowerCase())) {
        return match;
      }
      return scheme + seg.slice(stripTo);
    }
  );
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
