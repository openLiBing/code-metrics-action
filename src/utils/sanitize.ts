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
 * 清洗入口的长度上限：超出部分最终会被截断，先整体切到上限可避免超长输入
 * （服务端响应、git stderr 可达数百 KB）在逐段剥离时出现平方级耗时。
 * 切点回退到最近的空白，避免把「user:pass@host」从中间切断后留下半截密码。
 */
const MAX_SANITIZE_INPUT = 64 * 1024;

/** 全部 Unicode 格式字符（\p{Cf}：零宽、双向覆写、ALM、Hangul Filler、标签字符等）：直接剔除。 */
const FORMAT_CHARS_RE = /[\p{Cf}]/gu;

/** 变体选择符（BMP U+FE00–FE0F + 补充平面 U+E0100–E01EF）：会与前一字符组合，同样剔除。 */
const VARIATION_SELECTOR_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;

/** 控制字符（\p{Cc}，含 C0/C1）与所有 Unicode 空白分隔符（\p{Z}）：折叠为单个空格。 */
const CONTROL_OR_SPACE_RE = /[\p{Cc}\p{Z}]+/gu;

/** Hangul 填充字符（U+115F/1160/3164/FFA0）：属字母类但视觉为空，直接剔除。 */
const FILLER_CHARS_RE = /[\u115f\u1160\u3164\uffa0]/gu;

/**
 * 无 scheme 的 `user:pass@host/path`（git 报错里常见的裸 remote 地址）。
 * 密码字符集含 `:`（令牌里可能出现），时间戳形态在替换回调里单独放行，
 * 避免把「`time:12:30` 紧跟 `@` 与域名」的普通日志当成凭证；
 * host 允许单标签与可选端口（如 localhost 加 `:8080`），尾部仍要求 `/<path>`。
 */
const SCHEMELESS_CREDENTIALS_RE =
  /(?<![\w/:@.-])([A-Za-z0-9._%+-]{1,64}):([^\s/@]{1,64})@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*(?::\d+)?\/)/g;

/** 形如 `time:12:30` / `09:30:00` / `date:2026-12-08T12:30` 的时间戳，不是凭证。 */
const TIMESTAMP_USERINFO_RE =
  /^(?:(?:[A-Za-z]{2,8}|\d{1,2})(?::\d{1,2}){1,3}|[A-Za-z]{2,8}:\d{4}-\d{2}-\d{2}[T ][\d:]{5,8})$/;

/** 每个 URL 段的终止符：空白、逗号、分号、右括号、引号。 */
const URL_TOKEN_END_RE = /[\s,;)\]}"']/;

/**
 * 合法「主机:端口」形态：主机必须是含点的域名、`localhost`、IPv4 或方括号 IPv6。
 * 单标签主机名（如 `user:1234`）默认按凭证处理，避免「数字开头的密码 + `/`」被放行。
 */
const HOST_PORT_RE =
  /^(?:(?:\[[0-9a-fA-F:.]+\]|localhost)|[^\s/:@]*(?:\.[^\s/:@]*)+):\d{1,5}$/;

/**
 * 单标签主机 + 端口的歧义形态（`registry:4873`、`user:1234`）：
 * 仅当 `@` 紧跟路径分隔符（`registry:4873/@babel/core`）时按端口处理——
 * 这是内网 scoped registry 的常见形状，`@` 前没有用户名/密码段，剥离会截断正常 URL；
 * 反之 `user:1234/xyz@host` 在 `/` 与 `@` 之间还有内容，按凭证剥离。
 */
const SINGLE_LABEL_HOST_PORT_RE = /^[^\s/:@]+:\d{1,5}$/;

/** `scheme://` 起始位置（用于从右向左逐段处理，内层 URL 优先）。 */
const SCHEME_URL_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\//g;

/** `git` 是 SSH 场景的标准登录名（无密码），不属于泄露面，不能误剥。 */
const URL_SAFE_USERINFO = new Set(['git']);

/**
 * 单个 URL 段内计算凭证剥离终点（相对 token 的下标，-1 表示不是凭证）。
 *
 * 剥离范围限定在 authority 段（首个 `/`、`?`、`#` 之前）：
 * 1. authority 里有 `@` → 取该段**最后一个** `@`，剥到它之后；路径里的 `@` 不受影响
 *    （`https://user:pass@host/o/r.git/a@b` → 只剥 `user:pass@`）；
 * 2. authority 无 `@`，但形如 `user:password/with/slash`（密码含 `/` 被截断）→
 *    剥到该 token 内后面第一个 `@`。`host:8080`、`[::1]:8080` 这类端口形态不算凭证；
 * 3. 其余情况保持原样（`https://host:8080/o/r.git/a@b` 不是凭证，不能被截成 `https://b`）。
 */
function findCredentialEnd(token: string): number {
  const boundary = token.search(/[/?#]/);
  const authority = boundary < 0 ? token : token.slice(0, boundary);
  const atInAuthority = authority.lastIndexOf('@');
  if (atInAuthority >= 0) {
    return atInAuthority + 1;
  }
  if (boundary < 0) {
    return -1;
  }
  const colon = authority.lastIndexOf(':');
  if (colon < 0 || authority.startsWith('[')) {
    return -1;
  }
  const later = token.indexOf('@', boundary);
  if (later < 0) {
    return -1;
  }
  // `host:8080` / `[::1]:8080` 是端口形态，按正常 URL 处理：路径/查询里出现 `@`
  // （`/@scope/pkg`、`/a@b/c`、`?email=u@h2/y`）远比「纯数字开头的密码 + `/`」常见，
  // 剥离会截断正常 URL。该取舍已写进 README。
  if (HOST_PORT_RE.test(authority)) {
    return -1;
  }
  // 单标签主机 + 端口的歧义形态（`registry:4873/@babel/core` vs `user:1234/xyz@host`）：
  // `@` 紧贴路径分隔符时按端口处理（内网 scoped registry），否则按凭证剥离。
  if (SINGLE_LABEL_HOST_PORT_RE.test(authority) && later === boundary + 1) {
    return -1;
  }
  return later + 1;
}

/**
 * 剥离 `scheme://userinfo@host` 中的内嵌凭证。
 *
 * 按 URL 段从右向左处理：先剥内层（`https://host/x?url=https://u:p@h2/y` 的 query 里那段），
 * 再剥外层，避免旧实现「贪婪匹配到行内最后一个 `@`」把前面的 URL 整段吞掉。
 * 逗号/分号/括号/引号分隔的多个 URL 也能逐段覆盖。
 */
function stripSchemeCredentials(value: string): string {
  let out = value;
  SCHEME_URL_RE.lastIndex = 0;
  const starts: Array<{ at: number; schemeLen: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = SCHEME_URL_RE.exec(out)) !== null) {
    starts.push({ at: match.index, schemeLen: match[0].length });
  }
  // 从右向左：右侧改写不影响左侧已记录的起始下标
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    const { at, schemeLen } = starts[i];
    const rest = out.slice(at + schemeLen);
    const tokenEnd = rest.search(URL_TOKEN_END_RE);
    let segment = tokenEnd < 0 ? rest : rest.slice(0, tokenEnd);
    let stripTo = findCredentialEnd(segment);
    if (stripTo < 0 && tokenEnd >= 0) {
      // 终止符（`,` `;` `)` 等）可能落在 userinfo 内部（密码含 RFC 3986 sub-delims）：
      // 用「到空白为止」的整段再判一次；并排的第二个 URL（`://`）不并入同一段。
      const ws = rest.search(/\s/);
      let wide = ws < 0 ? rest : rest.slice(0, ws);
      const nested = wide.search(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\//);
      if (nested > 0) {
        wide = wide.slice(0, nested).replace(/[,;)\]}"']+$/, '');
      }
      const wideStrip = findCredentialEnd(wide);
      if (wideStrip >= 0) {
        stripTo = wideStrip;
        segment = wide;
      }
    }
    if (stripTo < 0) {
      continue;
    }
    if (URL_SAFE_USERINFO.has(segment.slice(0, stripTo - 1).toLowerCase())) {
      continue;
    }
    out =
      out.slice(0, at + schemeLen) +
      segment.slice(stripTo) +
      out.slice(at + schemeLen + segment.length);
  }
  return out;
}

function stripSchemelessCredentials(value: string): string {
  return value.replace(SCHEMELESS_CREDENTIALS_RE, (match: string, user: string, password: string) =>
    TIMESTAMP_USERINFO_RE.test(`${user}:${password}`) ? match : ''
  );
}

/** 超长输入先切到上限（回退到最近空白，避免把凭证切断后留下半截密码）。 */
function capInputLength(value: string): string {
  if (value.length <= MAX_SANITIZE_INPUT) {
    return value;
  }
  const cut = value.lastIndexOf(' ', MAX_SANITIZE_INPUT);
  return value.slice(0, cut > 0 ? cut : MAX_SANITIZE_INPUT);
}

function sanitize(value: any, maxLen: any = MAX_LOG_LINE_LEN) {
  if (typeof value !== 'string') {
    return value;
  }
  const capped = capInputLength(value);
  // 先剔除不可见/双向字符（可能插在 URL 内部打断凭证识别，也防日志行伪装），
  // 再剥 URL 内嵌凭证（git 报错回显 remote URL 时会带出令牌），最后折叠控制字符
  const visible = capped
    .replace(FORMAT_CHARS_RE, '')
    .replace(VARIATION_SELECTOR_RE, '')
    .replace(FILLER_CHARS_RE, '');
  const credentialFree = stripSchemelessCredentials(stripSchemeCredentials(visible));
  const cleaned = credentialFree
    .replace(CONTROL_OR_SPACE_RE, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (cleaned.length > maxLen) {
    return cleaned.slice(0, maxLen) + '...(truncated)';
  }
  return cleaned;
}

module.exports = { sanitize };

export {};
