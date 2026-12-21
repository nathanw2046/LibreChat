/** Quotation fidelity only. A match says nothing about relevance or current access. */
const verb = /负责|应当|必须|可以|为|是|须|应/;
const dependency =
  /不|未|无|非|严禁|禁止|免|否|除|但|仅|限于|只|如|若|(?<!应)当|前提|条件|假如|凡|限定|限制|特定|期间|情况下|时|后|之前|方可|才能|才可|否则|例外|特殊|另|其|该|此|本条|上述|下述|以上|以下|前述|后续|上文|下文|前者|两者|同样|同上|同一|前项|下列|如下|上列|分别|适用|按照|依据|依照|根据|参照|详见|参见|见|为准|取决|原为|原定|旧版|新版|原先|曾|改|更正|修正|修订|调整|替代|作废|废止|取消|失效|优先|例示|假设|可能|建议|条款|第|表|图|附录|备注|注意|说明|补充|以及|或者|还是|并且/;

function plain(text: string): boolean {
  return (
    typeof text === 'string' &&
    text.length <= 8192 &&
    /[\p{L}\p{N}]/u.test(text) &&
    !/[\p{C}\p{Z}]/u.test(text.replace(/[ \t\r\n\u3000]/g, ''))
  );
}

function quote(text: string): string {
  return text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '').replace(/。$/, '');
}

export const maxEvidence = 16;
const singleNumber = '[+−±-]?[0-9]+(?:\\.[0-9]+)?';
const unitChars = '[a-zA-Z°℃%‰²³·/一-鿿]{1,12}';
const amount = new RegExp(
  `^(?:${singleNumber}(?:\\s*(?:至|到|~|—|–|-)\\s*${singleNumber})?(?: ?${unitChars})?|[零〇一二两三四五六七八九十百千万亿]+${unitChars})$`,
);

const latinUnits = new Set([
  'mm',
  'cm',
  'dm',
  'km',
  'm',
  'mg',
  'kg',
  'g',
  'ng',
  'ug',
  'ml',
  'cl',
  'dl',
  'l',
  'ms',
  'us',
  'ns',
  'min',
  'mins',
  'hr',
  'hrs',
  'h',
  's',
  'hz',
  'khz',
  'mhz',
  'ghz',
  'pa',
  'kpa',
  'mpa',
  'gpa',
  'bar',
  'mbar',
  'psi',
  'nm',
  'kn',
  'n',
  'mv',
  'kv',
  'v',
  'ma',
  'ka',
  'a',
  'mw',
  'kw',
  'gw',
  'w',
  'wh',
  'kwh',
  'mah',
  'ah',
  'db',
  'dba',
  'rpm',
  'fps',
  'bps',
  'kbps',
  'mbps',
  'gbps',
  'kb',
  'mb',
  'gb',
  'tb',
  'pb',
  'px',
  'pt',
  'em',
  'rem',
  'dpi',
  'deg',
  'rad',
  'mol',
  'mmol',
  'ppm',
  'ppb',
  'kcal',
  'cal',
  'j',
  'kj',
  'mj',
]);

const unitAfterNumber =
  /^\s*(?:年|月|日|号楼|世纪|版|元|万元|亿元|千元|百元|角|分|%|‰|°|℃|℉|度|倍|折|成|天|周|星期|个月|小时|时|分钟|秒|次|回|遍|台|件|个|套|只|支|张|份|项|条|款|章|节|页|块|段|行|列|人|名|位|米|厘米|毫米|微米|纳米|千米|公里|克|千克|公斤|吨|毫克|升|毫升|帕|千帕|兆帕|伏|毫伏|千伏|安|毫安|瓦|千瓦|赫兹|欧姆|牛|牛米)/;
const operatorBeforeNumber =
  /(?:¥|￥|\$|€|±|\+|−|<|>|≤|≥|=|约|满|达|达到|超过|低于|高于|大于|小于|不少于|不超过|至少|最多|共|合计|总计|每)\s*$/;
const parenExclusion = /[（(]\s*(?:不含|不包括|不是|而非|非|排除|除去?)[^）)]*[）)]/g;
const phraseExclusion =
  /(?:不含|不包括|不是|而非|排除)\s*([A-Za-z]{2,}[ -]\d+(?:-[A-Za-z0-9]+)?|[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*)/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isUnitToken(token: string): boolean {
  const m = token.match(/^(\d+)([A-Za-z]+)$/);
  return !!m && latinUnits.has(m[2].toLowerCase());
}

function canonicalId(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Extract deterministic product/model/code tokens with strict alphanumeric boundaries. */
export function extractIdentifiers(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  const compoundSpans: [number, number][] = [];
  const add = (raw: string) => {
    const key = canonicalId(raw);
    if (key && !found.includes(key)) found.push(key);
  };

  const compoundRe =
    /(?<![0-9A-Za-z_-])([A-Za-z]{2,})[ -](\d{2,8}(?:-[A-Za-z0-9]+)?)(?![0-9A-Za-z_-])/g;
  for (const m of text.matchAll(compoundRe)) {
    const word = m[1].toLowerCase();
    if (['no', 'fig', 'page', 'step', 'ver', 'version'].includes(word)) continue;
    compoundSpans.push([m.index, m.index + m[0].length]);
    add(`${m[1]} ${m[2]}`);
  }
  const inCompound = (start: number, end: number) =>
    compoundSpans.some(([a, b]) => start >= a && end <= b);

  const alnumRe =
    /(?<![0-9A-Za-z_-])([A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+|[A-Za-z]+\d+[A-Za-z0-9]*|\d+[A-Za-z]+[A-Za-z0-9]*)(?![0-9A-Za-z_-])/g;
  for (const m of text.matchAll(alnumRe)) {
    if (inCompound(m.index, m.index + m[0].length)) continue;
    const token = m[1];
    if (isUnitToken(token) || !/\d/.test(token) || /^[vV]\d{1,2}$/.test(token)) continue;
    add(token);
  }

  const cuedRe =
    /(?:型号|编号|代码|代号|品号|料号|货号|产品|机型|车型|款型|系列|规格型号|No\.?|#)\s*[:：]?\s*(\d{1,8}(?:\s*(?:和|与|、|及|或)\s*\d{1,8})*)(?![0-9A-Za-z_-])/gi;
  for (const m of text.matchAll(cuedRe)) {
    for (const num of m[1].match(/\d{1,8}/g) ?? []) add(num);
  }

  const suffixedRe = /(?<![0-9A-Za-z_-])(\d{1,8})(号(?!楼)|型|款)/g;
  for (const m of text.matchAll(suffixedRe)) {
    const before = text.slice(0, m.index).trimEnd();
    if (m[2] === '号' && /\d+\s*月$/.test(before)) continue;
    add(m[1] + m[2]);
  }

  const standaloneRe = /(?<![0-9A-Za-z._-])(\d{3,8})(?![0-9A-Za-z._-])/g;
  for (const m of text.matchAll(standaloneRe)) {
    if (inCompound(m.index, m.index + m[0].length)) continue;
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    if (unitAfterNumber.test(after) || /^[A-Za-z]/.test(after)) continue;
    if (operatorBeforeNumber.test(before) || /(?:第|图|表|附录|页|条|章|节)\s*$/.test(before))
      continue;
    add(m[1]);
  }

  return found;
}

export function queryIdentifiers(query: string): { targets: string[]; excluded: string[] } {
  if (!query) return { targets: [], excluded: [] };
  const excluded: string[] = [];
  const addEx = (id: string) => {
    const key = canonicalId(id);
    if (key && !excluded.includes(key)) excluded.push(key);
  };
  for (const m of query.matchAll(parenExclusion)) {
    for (const id of extractIdentifiers(m[0])) addEx(id);
  }
  let masked = query.replace(parenExclusion, ' ');
  for (const m of masked.matchAll(phraseExclusion)) {
    for (const id of extractIdentifiers(m[0])) addEx(id);
  }
  masked = masked.replace(phraseExclusion, ' ');
  const targets = extractIdentifiers(masked).filter((id) => !excluded.includes(id));
  return { targets, excluded };
}

export function containsIdentifier(text: string, identifier: string): boolean {
  if (!text || !identifier) return false;
  const ident = canonicalId(identifier);
  const suf = ident.match(/^(\d+)(号|型|款)$/);
  if (suf) {
    const re = new RegExp(
      `(?<![0-9A-Za-z_-])${escapeRegExp(suf[1])}\\s*${escapeRegExp(suf[2])}`,
      'i',
    );
    return re.test(text);
  }
  if (ident.includes(' ')) {
    const [left, right] = ident.split(' ');
    const re = new RegExp(
      `(?<![0-9A-Za-z_-])${escapeRegExp(left)}[ -]${escapeRegExp(right)}(?![0-9A-Za-z_-])`,
      'i',
    );
    return re.test(text);
  }
  const re = new RegExp(`(?<![0-9A-Za-z_-])${escapeRegExp(ident)}(?![0-9A-Za-z_-])`, 'i');
  return re.test(text);
}

/** True when question specifies identifier(s) and text only mentions a conflicting one. */
export function hasIdentifierConflict(question: string, text: string): boolean {
  const { targets, excluded } = queryIdentifiers(question);
  if (!targets.length && !excluded.length) return false;
  if (targets.some((tid) => containsIdentifier(text, tid))) return false;
  if (excluded.some((eid) => containsIdentifier(text, eid))) return true;
  if (!targets.length) return false;
  const found = extractIdentifiers(text);
  if (found.some((cid) => !targets.includes(cid))) return true;
  for (const tid of targets) {
    if (tid.includes(' ')) {
      const [family, num] = tid.split(' ');
      const famRe = new RegExp(
        `(?<![0-9A-Za-z_-])${escapeRegExp(family)}[ -](\\d{2,8}(?:-[A-Za-z0-9]+)?)(?![0-9A-Za-z_-])`,
        'gi',
      );
      for (const m of text.matchAll(famRe)) {
        if (m[1].toLowerCase() !== num) return true;
      }
    }
  }
  return false;
}

export function hasNumericValue(text: string): boolean {
  const stripped = text.replace(/\d{4}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)?/g, ' ');
  const numRe = /\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿]+/g;
  for (const m of stripped.matchAll(numRe)) {
    const before = stripped.slice(0, m.index);
    const after = stripped.slice(m.index + m[0].length).trimStart();
    if (/(?:第|图|表|附录|编号|版本)\s*$/.test(before)) continue;
    if (m[0].length === 4 && /^[年版]/.test(after)) continue;
    if (/^[号条章节页]/.test(after) && !before.trim()) continue;
    if (m[0] === '一' && /^[致律般直定旦切起]/.test(after)) continue;
    return true;
  }
  return false;
}

export function isQuantityQuery(query: string): boolean {
  return /多少|(?<!第)几(?!乎|何)|多久|多长时间|多大|多高|多宽|多长|多重|多深|多远/.test(query);
}

/** Recover a unique source sentence or natural line without joining whitespace. */
const amendment =
  /撤销|撤回|废止|废除|作废|废弃|取消|失效|无效|已撤|错误|修订|修正|更正|变更|改为|调整为|修改|取代|替代|不再|停止执行|停用|终止|为准|生效|到期|新规|旧规|新政策|(?:年|月|日|即日|现在)\s*起|自.{1,20}起/;
const context =
  /仅|只限|前提|条件|适用|例外|除|不|禁止|未|严禁|无须|无需|若|如果|必须|须先|否则|但|参照|参见|详见|下列|上述|如下|图号|表头|附录|[|｜\t]|(?:图|表)\s*[0-9一二三四五六七八九十]/;
const placeholder = /待定|待安排|暂缺|空缺|空白|尚缺/;

export function isDirectAnswerable(claim: string, needQuantity: boolean): boolean {
  if (amendment.test(claim) || placeholder.test(claim)) return false;
  if (needQuantity && !hasNumericValue(claim)) return false;
  return true;
}

/** Multi-part answers need an explicit value, without qualifications or cross-references. */
export function isDirectValue(claim: string, value: string, request: string): boolean {
  if (dependency.test(claim) || amendment.test(claim) || /待|暂缺|空缺|空白|尚缺/.test(claim))
    return false;
  const text = quote(value);
  if (amount.test(text)) return request === '多少' || request === '什么';
  return (
    request !== '多少' &&
    /^[一-鿿a-zA-Z0-9][一-鿿a-zA-Z0-9 、/_-]{1,47}$/.test(text) &&
    !verb.test(text)
  );
}

/** Only a blank line can separate clauses. Check even the unselected paragraphs. */
function independent(line: string, block: string): boolean {
  const parts = block
    .trim()
    .replace(/\r\n?/g, '\n')
    .split(/\n(?:[ \t]*\n)+/);
  if (parts.length < 2 || amendment.test(block)) return false;
  const subjects = new Set<string>();
  let matched = false;
  for (const part of parts) {
    const sentence = part.trim();
    const predicate = verb.exec(sentence);
    if (!predicate || !sentence.endsWith('。') || dependency.test(sentence)) return false;
    const subject = sentence.slice(0, predicate.index).trim();
    const value = sentence.slice(predicate.index + predicate[0].length, -1).trim();
    if (
      !/^[一-鿿a-zA-Z0-9][一-鿿a-zA-Z0-9 _-]{1,30}$/.test(subject) ||
      subjects.has(subject) ||
      verb.test(value)
    )
      return false;
    if (
      !/^[一-鿿a-zA-Z0-9][一-鿿a-zA-Z0-9 、/_-]{1,47}$/.test(value) &&
      !(/[为是]/.test(predicate[0]) && amount.test(value))
    )
      return false;
    subjects.add(subject);
    matched ||= quote(sentence) === line;
  }
  return matched;
}

export function checkClaim(claim: string, evidence: string[]): boolean {
  if (
    !plain(claim) ||
    claim.length > 512 ||
    !Array.isArray(evidence) ||
    !evidence.length ||
    evidence.length > maxEvidence
  )
    return false;
  const line = quote(claim);
  if (/[\n\r\t]|(?:[?？…。 ，,：:；;]|\.\.\.)$/.test(line)) return false;
  return evidence.every(
    (block) => plain(block) && (quote(block) === line || independent(line, block)),
  );
}

const listShell = /^(?:[-*+•]|\d{1,2}[.)、]|[（(]\d{1,2}[)）]|[①-⑩])[ \t]*/;
const neutralLead =
  /^(?:(?:答|回答)[ \t]*[:：][ \t]*|(?:因此|此外|另外|同时|其中|具体而言|具体来说|根据资料|按照资料|依据资料)[，,][ \t]*)/;
const labelEcho = /^(?:\*\*[^*\r\n]{1,24}\*\*|[一-鿿a-zA-Z0-9 _-]{2,20})[ \t]*[:：][ \t]*(?=.{4,})/;

/** Strip harmless Markdown list bullets, neutral discourse connectives or echoed labels
 * ONLY when the remaining clause matches the bound source verbatim. */
export function normalizeDraftClaim(rawClaim: string, blocks: string[]): string {
  const trimmed = rawClaim.trim();
  if (!trimmed) return trimmed;
  const matchesSource = (cand: string) =>
    checkClaim(cand, blocks) || (blocks.length === 1 && locateExcerpt(cand, blocks) !== undefined);
  const defaultStripped = trimmed.replace(/^[-*] +/, '');
  if (matchesSource(trimmed)) return trimmed;
  if (defaultStripped !== trimmed && matchesSource(defaultStripped)) return defaultStripped;

  let cur = trimmed;
  for (let step = 0; step < 4; step++) {
    let next = cur.replace(listShell, '').replace(neutralLead, '').trim();
    if (
      (next.startsWith('“') && next.endsWith('”')) ||
      (next.startsWith('"') && next.endsWith('"'))
    ) {
      const inner = next.slice(1, -1).trim();
      if (inner.length >= 2) next = inner;
    }
    if (/[；;]$/.test(next)) {
      const withPeriod = next.slice(0, -1) + '。';
      if (matchesSource(withPeriod)) return withPeriod;
    }
    if (matchesSource(next)) return next;
    const withoutLabel = next.replace(labelEcho, '').trim();
    if (withoutLabel !== next) {
      if (/[；;]$/.test(withoutLabel)) {
        const withPeriod = withoutLabel.slice(0, -1) + '。';
        if (matchesSource(withPeriod)) return withPeriod;
      }
      if (matchesSource(withoutLabel)) return withoutLabel;
      next = withoutLabel;
    }
    if (next === cur) break;
    cur = next;
  }
  return defaultStripped;
}

/** Only an entire unqualified source can be displayed as separate quotations.
 * With surrounding material, index the selected paragraph in its intact context. */
export function excerptLayout(block: string, sentences: string[]) {
  if (
    sentences.length < 2 ||
    sentences.some((s) => !/^[^。！？\r\n]+。$/.test(s)) ||
    amendment.test(block)
  )
    return;
  const paragraph = sentences.join('');
  if (context.test(paragraph)) return;
  if (block.trim() === paragraph && !dependency.test(block)) return 'separate';
  if (block.split(/\r?\n[ \t]*\r?\n/).some((part) => part.trim() === paragraph)) return 'index';
}

export function locateExcerpt(anchor: string, evidence: string[], includeHeading = false) {
  if (!plain(anchor) || anchor.length > 512 || evidence.length !== 1 || !plain(evidence[0])) return;
  const block = evidence[0];
  const target = anchor.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  const start = block.indexOf(target);
  if (start < 0 || block.indexOf(target, start + 1) >= 0) return;
  const left = block.slice(0, start).replace(/[ \t\u3000]+$/g, '');
  if (left && !/[。！？!?\r\n]$/.test(left)) return;
  const previous = left.trimEnd();
  if (
    /[\r\n]$/.test(left) &&
    (/(?:不|未|不得|严禁|禁止|无|非|−|-|\+|±)$/.test(previous) ||
      (/\p{Nd}$/u.test(previous) && /^\p{Nd}/u.test(target.trimStart())) ||
      (/[A-Za-z0-9]$/u.test(previous) && /^[A-Za-z0-9]/u.test(target.trimStart())))
  )
    return;
  let end = start + target.length;
  if (!/[。！？!?]$/.test(target)) {
    const right = block.slice(end);
    if (right.startsWith('。')) end++;
    else if (
      !/^[ \t\u3000]*(?:$|[\r\n])/.test(right) ||
      (/\p{Nd}$/u.test(target) && /^\p{Nd}/u.test(right.trimStart()))
    )
      return;
  }
  const lines = Array.from(block.matchAll(/[^\r\n。！？!?]+[。！？!?]*|[。！？!?]+/g)).filter((m) =>
    m[0].trim(),
  );
  const revised = amendment.test(block);
  const first = lines.findIndex((line) => line.index + line[0].length > start);
  const last = lines.reduce((n, line, i) => (line.index < end ? i : n), first);
  let lo = first,
    hi = last;
  lines.forEach((line, i) => {
    if ((revised && block.length <= 1024) || context.test(line[0]) || amendment.test(line[0])) {
      lo = Math.min(lo, i);
      hi = Math.max(hi, i);
    }
  });
  if (
    lo === first &&
    lo > 0 &&
    lines[lo - 1][0].length <= 512 &&
    lines[hi].index + lines[hi][0].length - lines[lo - 1].index <= 1024
  )
    lo--;
  if (
    hi === last &&
    hi + 1 < lines.length &&
    lines[hi + 1][0].length <= 512 &&
    lines[hi + 1].index + lines[hi + 1][0].length - lines[lo].index <= 1024
  )
    hi++;
  // An explicitly requested title may include introductory field lines
  // without terminal punctuation. Keep the whole contiguous preamble or none.
  if (includeHeading && lo > 0 && start <= 256 && !/[。！？!?]/.test(block.slice(0, start))) lo = 0;
  const begin = lines[lo].index,
    finish = lines[hi].index + lines[hi][0].length;
  if (finish - begin > 1024) return;
  return {
    focus: block.slice(start, end),
    begin,
    finish,
    text: block.slice(begin, finish),
    before: block.slice(begin, start),
    after: block.slice(end, finish),
    revised,
    omittedBefore: lo > 0,
    omittedAfter: hi < lines.length - 1,
  };
}
