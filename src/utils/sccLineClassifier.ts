/**
 * Port of scc v4.1.0 generic line counter (`processor/workers.go:countLoopGeneric`) so the
 * duplication detector can classify every source line with the exact same language rules
 * that scc uses to compute Code/Comment/Blank counts.  Keeping this in lockstep with scc is
 * what guarantees the duplicated-line numbers and the reported code scale come from the same
 * definition.
 */
import { SccLanguageRule, SccQuoteRule, resolveSccLanguage } from './sccLanguageRules';

const S_BLANK = 0;
const S_CODE = 1;
const S_STRING = 2;
const S_COMMENT = 3;
const S_COMMENT_CODE = 4;
const S_MULTICOMMENT = 5;
const S_MULTICOMMENT_CODE = 6;
const S_MULTICOMMENT_BLANK = 7;
const S_DOCSTRING = 8;

/** scc 二进制嗅探上限：只在前 10000 字节内检查 NUL 字节（与 scc countLoopGeneric 一致） */
const BINARY_SNIFF_LIMIT = 10000;

const T_NONE = 0;
const T_STRING = 1;
const T_SLCOMMENT = 2;
const T_MLCOMMENT = 3;

export type SccLineKind = 'code' | 'comment' | 'blank';

export interface SccLineClassification {
  kinds: SccLineKind[];
  code: number;
  comment: number;
  blank: number;
}

interface TrieNode {
  type: number;
  close: Uint8Array | null;
  table: Map<number, TrieNode> | null;
}

interface BuiltTrie {
  root: TrieNode;
  mlRoot: TrieNode;
  tokenFirst: Uint8Array;
  wordComments: boolean;
}

interface TrieMatch {
  type: number;
  offsetJump: number;
  close: Uint8Array | null;
}

const trieCache = new Map<string, BuiltTrie>();

function asciiLower(b: number): number {
  return b >= 65 && b <= 90 ? b + 32 : b;
}

function asciiUpper(b: number): number {
  return b >= 97 && b <= 122 ? b - 32 : b;
}

function caseSpellings(tokens: string[], caseInsensitive: boolean): string[] {
  if (!caseInsensitive) {
    return tokens;
  }
  const maxLetters = 8;
  const spellings: string[] = [];
  for (const token of tokens) {
    let letters = 0;
    for (let i = 0; i < token.length; i++) {
      const code = token.charCodeAt(i);
      if (code !== asciiLower(code) || code !== asciiUpper(code)) {
        letters++;
      }
    }
    if (letters === 0 || letters > maxLetters) {
      spellings.push(token);
      continue;
    }
    let variants: string[] = [''];
    for (let i = 0; i < token.length; i++) {
      const code = token.charCodeAt(i);
      const lower = String.fromCharCode(asciiLower(code));
      const upper = String.fromCharCode(asciiUpper(code));
      const next: string[] = [];
      for (const prefix of variants) {
        next.push(prefix + lower);
        if (upper !== lower) {
          next.push(prefix + upper);
        }
      }
      variants = next;
    }
    spellings.push(...variants);
  }
  return spellings;
}

function insertToken(root: TrieNode, token: string, type: number, close: string | null): void {
  const bytes = Buffer.from(token, 'utf8');
  let node = root;
  for (const b of bytes) {
    if (!node.table) {
      node.table = new Map();
    }
    let child = node.table.get(b);
    if (!child) {
      child = { type: T_NONE, close: null, table: null };
      node.table.set(b, child);
    }
    node = child;
  }
  node.type = type;
  if (close !== null) {
    node.close = Buffer.from(close, 'utf8');
  }
}

function buildTrie(rule: SccLanguageRule): BuiltTrie {
  const root: TrieNode = { type: T_NONE, close: null, table: null };
  const mlRoot: TrieNode = { type: T_NONE, close: null, table: null };
  for (const lc of caseSpellings(rule.lineComments, rule.caseInsensitive)) {
    insertToken(root, lc, T_SLCOMMENT, null);
  }
  for (const [start, end] of rule.multiLine) {
    insertToken(root, start, T_MLCOMMENT, end);
    insertToken(mlRoot, start, T_MLCOMMENT, end);
  }
  for (const quote of rule.quotes) {
    insertToken(root, quote.start, T_STRING, quote.end);
  }
  const tokenFirst = new Uint8Array(256);
  tokenFirst[10] = 1;
  tokenFirst[0] = 1;
  if (root.table) {
    for (const b of root.table.keys()) {
      tokenFirst[b] = 1;
    }
  }
  const wordComments = rule.lineComments.some(
    (token) => token.length > 1 && isIdentifierContinue(token.charCodeAt(token.length - 1))
  );
  return { root, mlRoot, tokenFirst, wordComments };
}

function getTrie(rule: SccLanguageRule): BuiltTrie {
  const cached = trieCache.get(rule.name);
  if (cached) {
    return cached;
  }
  const built = buildTrie(rule);
  trieCache.set(rule.name, built);
  return built;
}

function matchTrie(root: TrieNode, content: Uint8Array, start: number): TrieMatch {
  let node = root;
  let depth = 0;
  let prevClosedNode: TrieNode | null = null;
  let prevClosedDepth = 0;
  for (let i = start; i < content.length; i++) {
    depth = i - start;
    const c = content[i];
    const child = node.table ? node.table.get(c) : undefined;
    if (!child) {
      break;
    }
    node = child;
    if (node.close && node.close.length > 0) {
      prevClosedNode = node;
      prevClosedDepth = depth;
    }
  }
  if ((!node.close || node.close.length === 0) && prevClosedNode) {
    return { type: prevClosedNode.type, offsetJump: prevClosedDepth, close: prevClosedNode.close };
  }
  return { type: node.type, offsetJump: depth, close: node.close };
}

function isWhitespace(b: number): boolean {
  return b === 32 || b === 9 || b === 10 || b === 13;
}

function isIdentifierContinue(b: number): boolean {
  return (b >= 97 && b <= 122) || (b >= 65 && b <= 90) || (b >= 48 && b <= 57) || b === 95;
}

function isBlankRun(b: number): boolean {
  return b === 32 || b === 9 || b === 13;
}

function checkForMatchSingle(
  content: Uint8Array,
  currentByte: number,
  index: number,
  endPoint: number,
  matches: Uint8Array
): boolean {
  if (matches.length > 0 && currentByte === matches[0]) {
    for (let j = 0; j < matches.length; j++) {
      if (index + j >= endPoint || matches[j] !== content[index + j]) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function commentWordStandsAlone(content: Uint8Array, index: number, offsetJump: number): boolean {
  if (index > 0 && !isWhitespace(content[index - 1])) {
    return false;
  }
  const after = index + offsetJump;
  return after >= content.length || isWhitespace(content[after]);
}

function commentOpensHere(content: Uint8Array, index: number, offsetJump: number): boolean {
  if (offsetJump < 2 || !isIdentifierContinue(content[index + offsetJump - 1])) {
    return true;
  }
  if (index > 0 && isIdentifierContinue(content[index - 1])) {
    return false;
  }
  const after = index + offsetJump;
  return after >= content.length || !isIdentifierContinue(content[after]);
}

function commentTokenOpens(trie: BuiltTrie, rule: SccLanguageRule, content: Uint8Array, index: number, offsetJump: number): boolean {
  if (trie.wordComments && !commentOpensHere(content, index, offsetJump)) {
    return false;
  }
  if (rule.commentIsWord && !commentWordStandsAlone(content, index, offsetJump)) {
    return false;
  }
  return true;
}

function endsWithLineSplice(content: Uint8Array, index: number): boolean {
  if (index >= content.length || content[index] !== 10) {
    return false;
  }
  let i = index - 1;
  if (i >= 0 && content[i] === 13) {
    i--;
  }
  return i >= 0 && content[i] === 92;
}

function resetState(state: number): number {
  if (state === S_MULTICOMMENT || state === S_MULTICOMMENT_CODE) {
    return S_MULTICOMMENT;
  }
  if (state === S_STRING) {
    return S_STRING;
  }
  return S_BLANK;
}

function resetLineState(state: number, spliced: boolean, ignoreEscape: boolean): number {
  if ((state === S_COMMENT || state === S_COMMENT_CODE) && spliced) {
    return S_COMMENT;
  }
  if (state === S_STRING && !spliced && !ignoreEscape) {
    return S_BLANK;
  }
  return resetState(state);
}

function rawStringEnd(content: Uint8Array, index: number, terminator: number): { end: Uint8Array | null; bracket: number } {
  const maxRawStringDelimiter = 16;
  let limit = index + maxRawStringDelimiter + 1;
  if (limit > content.length) {
    limit = content.length;
  }
  for (let i = index; i < limit; i++) {
    const c = content[i];
    if (c === 40) {
      const bytes: number[] = [41];
      for (let k = index; k < i; k++) {
        bytes.push(content[k]);
      }
      bytes.push(terminator);
      return { end: Uint8Array.from(bytes), bracket: i };
    }
    if (c === 41 || c === 92 || c === 32 || c === 9 || c === 10 || c === 13) {
      return { end: null, bracket: -1 };
    }
  }
  return { end: null, bracket: -1 };
}

interface CountState {
  content: Uint8Array;
  endPoint: number;
  state: number;
  endString: Uint8Array;
  endComments: Uint8Array[];
  ignoreEscape: boolean;
  binary: boolean;
}

function prepareString(
  rule: SccLanguageRule,
  s: CountState,
  index: number,
  tokenLength: number,
  endString: Uint8Array
): { index: number; ignoreEscape: boolean; endString: Uint8Array } {
  let ignoreEscape = false;
  const content = s.content;
  for (const quote of rule.quotes) {
    if (!quote.docString && !quote.ignoreEscape && !quote.delimited) {
      continue;
    }
    const startBytes = Buffer.from(quote.start, 'utf8');
    let isMatch = true;
    for (let j = 0; j < startBytes.length; j++) {
      if (content.length <= index + j || content[index + j] !== startBytes[j]) {
        isMatch = false;
        break;
      }
    }
    if (!isMatch) {
      continue;
    }
    ignoreEscape = true;
    const afterStart = index + startBytes.length;
    if (quote.delimited) {
      const endBytes = Buffer.from(quote.end, 'utf8');
      const terminator = endBytes[endBytes.length - 1];
      const raw = rawStringEnd(content, afterStart, terminator);
      if (raw.bracket !== -1 && raw.end) {
        return { index: raw.bracket, ignoreEscape, endString: raw.end };
      }
    }
    // startBytes 已逐字节比对通过（content.length > index + j），afterStart ≤ content.length，
    // 因此 afterStart - 1 不会越界（与 scc workers.go prepareString 一致）。
    return { index: afterStart - 1, ignoreEscape, endString };
  }
  return { index: index + Math.max(tokenLength, 1) - 1, ignoreEscape, endString };
}

function stringState(
  s: CountState,
  index: number,
  endString: Uint8Array,
  escape: number
): number {
  const content = s.content;
  const endPoint = s.endPoint;
  let currentIndex = index;
  for (let i = index; i < endPoint; i++) {
    currentIndex = i;
    if (content[i] === 10) {
      return i;
    }
    let isEscaped = false;
    if (content[i - 1] === escape) {
      let numEscapes = 0;
      for (let j = i - 1; j > 0; j--) {
        if (content[j] !== escape) {
          break;
        }
        numEscapes++;
      }
      if (numEscapes % 2 !== 0) {
        isEscaped = true;
      }
    }
    if (s.ignoreEscape || !isEscaped) {
      if (checkForMatchSingle(content, content[i], i, endPoint, endString)) {
        s.state = S_CODE;
        return i + endString.length - 1;
      }
    }
  }
  return currentIndex;
}

function docStringState(s: CountState, index: number, endString: Uint8Array): { index: number; state: number } {
  const content = s.content;
  const endPoint = s.endPoint;
  let currentIndex = index;
  for (let i = index; i < endPoint; i++) {
    currentIndex = i;
    if (content[i] === 10) {
      return { index: i, state: s.state };
    }
    if (content[i - 1] !== 92) {
      if (checkForMatchSingle(content, content[i], i, endPoint, endString)) {
        for (let j = i + endString.length; j <= endPoint; j++) {
          if (content[j] === 10) {
            return { index: i, state: S_COMMENT };
          }
          if (!isWhitespace(content[j])) {
            return { index: i, state: S_CODE };
          }
        }
        return { index: i, state: S_CODE };
      }
    }
  }
  return { index: currentIndex, state: s.state };
}

function commentState(
  s: CountState,
  index: number,
  trie: BuiltTrie,
  rule: SccLanguageRule
): number {
  const content = s.content;
  const endPoint = s.endPoint;
  let currentIndex = index;
  for (let i = index; i < endPoint; i++) {
    currentIndex = i;
    if (content[i] === 10) {
      return i;
    }
    const top = s.endComments[s.endComments.length - 1];
    if (checkForMatchSingle(content, content[i], i, endPoint, top)) {
      const offsetJump = top.length;
      s.endComments.pop();
      if (s.endComments.length === 0) {
        s.state = s.state === S_MULTICOMMENT_CODE ? S_CODE : S_MULTICOMMENT_BLANK;
      }
      return i + offsetJump - 1;
    }
    if (rule.nested || s.endComments.length === 0) {
      const m = matchTrie(trie.mlRoot, content, i);
      if (m.type !== T_NONE) {
        s.endComments.push(m.close || new Uint8Array());
        return i + m.offsetJump - 1;
      }
    }
  }
  return currentIndex;
}

function blankState(
  s: CountState,
  index: number,
  trie: BuiltTrie,
  rule: SccLanguageRule
): number {
  const content = s.content;
  if (!trie.tokenFirst[content[index]]) {
    s.state = S_CODE;
    return index;
  }
  const m = matchTrie(trie.root, content, index);
  switch (m.type) {
    case T_SLCOMMENT:
      if (commentTokenOpens(trie, rule, content, index, m.offsetJump)) {
        s.state = S_COMMENT;
      } else {
        s.state = S_CODE;
      }
      return index;
    case T_STRING: {
      const prepared = prepareString(rule, s, index, m.offsetJump, m.close || new Uint8Array());
      s.ignoreEscape = prepared.ignoreEscape;
      s.endString = prepared.endString;
      const endBytes = prepared.endString;
      const isDocString = rule.quotes.some(
        (q: SccQuoteRule) => Buffer.from(q.end, 'utf8').equals(Buffer.from(endBytes)) && q.docString
      );
      s.state = isDocString ? S_DOCSTRING : S_STRING;
      return prepared.index;
    }
    case T_MLCOMMENT:
      if (rule.nested || s.endComments.length === 0) {
        s.endComments.push(m.close || new Uint8Array());
        s.state = S_MULTICOMMENT;
        return index + m.offsetJump - 1;
      }
      // 空白态下 endComments 恒为空（commentState 只在栈空时置 S_MULTICOMMENT_BLANK），
      // 正常输入不会走到这里；与 scc blankState 的 TMlcomment 分支一致保持原状态返回
      /* istanbul ignore next */
      return index;
    default:
      s.state = S_CODE;
      return index;
  }
}

function codeState(
  s: CountState,
  index: number,
  trie: BuiltTrie,
  rule: SccLanguageRule
): number {
  const content = s.content;
  const endPoint = s.endPoint;
  let currentIndex = index;
  for (let i = index; i < endPoint; i++) {
    const curByte = content[i];
    currentIndex = i;
    if (curByte === 10) {
      return i;
    }
    if (i < BINARY_SNIFF_LIMIT && curByte === 0) {
      s.binary = true;
      return i;
    }
    // 首字节不在 token 起始字节集合内时无需走 trie（与 scc stop table 的首字节短路等价）
    if (!trie.tokenFirst[curByte]) {
      continue;
    }
    const m = matchTrie(trie.root, content, i);
    switch (m.type) {
      case T_STRING: {
        const prepared = prepareString(rule, s, i, m.offsetJump, m.close || new Uint8Array());
        s.ignoreEscape = prepared.ignoreEscape;
        s.endString = prepared.endString;
        if (content[prepared.index - 1] !== rule.escape.charCodeAt(0)) {
          s.state = S_STRING;
        }
        return prepared.index;
      }
      case T_SLCOMMENT:
        s.state = S_COMMENT_CODE;
        return i;
      case T_MLCOMMENT:
        if (rule.nested || s.endComments.length === 0) {
          s.endComments.push(m.close || new Uint8Array());
          s.state = S_MULTICOMMENT_CODE;
          i += m.offsetJump - 1;
          return i;
        }
        // 代码态下 endComments 恒为空（S_CODE 仅在注释栈清空后置位），
        // 未命中分支不会走到这里；与 scc codeState 的 TMlcomment 分支一致继续向后扫描。
        /* istanbul ignore next */
        break;
      default:
        break;
    }
  }
  return currentIndex;
}

export function classifySccLines(content: string, filePath: string, languageName?: string | null): SccLineClassification {
  const rule = resolveSccLanguage(filePath, languageName, content);
  if (!rule) {
    // scc 语言表与本地规则表不一致时不能静默产出空分类（否则该文件在重复行统计中全部漏检），
    // 按扫描失败处理并给出文件名与语言名，便于定位缺失的语言规则。
    throw new Error(
      `scc 行分类失败：未找到文件 ${filePath} 的语言规则（languageName=${languageName || '(未提供)'}），` +
      'scc 的语言表与本地规则表可能不一致'
    );
  }
  const bytes = Buffer.from(content, 'utf8');
  const kinds: SccLineKind[] = [];
  let code = 0;
  let comment = 0;
  let blank = 0;
  if (bytes.length === 0) {
    return { kinds, code, comment, blank };
  }
  const trie = getTrie(rule);
  const s: CountState = {
    content: bytes,
    endPoint: bytes.length - 1,
    state: S_BLANK,
    endString: new Uint8Array(),
    endComments: [],
    ignoreEscape: false,
    binary: false
  };
  let bomSkip = 0;
  if (bytes.length >= 3 && bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191) {
    bomSkip = 3;
  }
  const total = bytes.length;
  let index = bomSkip;
  while (index < total) {
    let curByte = bytes[index];
    if (index < s.endPoint && isBlankRun(curByte)) {
      let next = index + 1;
      while (next < s.endPoint && isBlankRun(bytes[next])) {
        next++;
      }
      index = next;
      curByte = bytes[index];
    }
    if (!isWhitespace(curByte)) {
      switch (s.state) {
        case S_CODE:
          index = codeState(s, index, trie, rule);
          break;
        case S_STRING:
          index = stringState(s, index, s.endString, rule.escape.charCodeAt(0));
          break;
        case S_DOCSTRING: {
          const r = docStringState(s, index, s.endString);
          index = r.index;
          s.state = r.state;
          break;
        }
        case S_MULTICOMMENT:
        case S_MULTICOMMENT_CODE:
          index = commentState(s, index, trie, rule);
          break;
        case S_BLANK:
        case S_MULTICOMMENT_BLANK:
          index = blankState(s, index, trie, rule);
          break;
        default:
          break;
      }
      // 与 scc countLoopGeneric 的同位防御性检查（workers.go:1450-1455）：状态处理函数返回值受
      // endPoint 约束，正常输入不会使 index 越过内容末尾。
      /* istanbul ignore next */
      if (index >= bytes.length) {
        break;
      }
      if (index < BINARY_SNIFF_LIMIT && s.binary) {
        break;
      }
      curByte = bytes[index];
    }
    if (curByte === 10 || index >= s.endPoint) {
      let spliced = false;
      if (rule.lineSplice) {
        spliced = endsWithLineSplice(bytes, index);
      }
      switch (s.state) {
        case S_CODE:
        case S_STRING:
        case S_COMMENT_CODE:
        case S_MULTICOMMENT_CODE:
          code++;
          kinds.push('code');
          s.state = rule.lineSplice ? resetLineState(s.state, spliced, s.ignoreEscape) : resetState(s.state);
          break;
        case S_COMMENT:
        case S_MULTICOMMENT:
        case S_MULTICOMMENT_BLANK:
          comment++;
          kinds.push('comment');
          s.state = rule.lineSplice ? resetLineState(s.state, spliced, s.ignoreEscape) : resetState(s.state);
          break;
        case S_BLANK:
          blank++;
          kinds.push('blank');
          break;
        case S_DOCSTRING:
          comment++;
          kinds.push('comment');
          break;
        default:
          // 状态取值已全部枚举，default 仅作防御
          /* istanbul ignore next */
          break;
      }
    }
    index++;
  }
  return { kinds, code, comment, blank };
}
