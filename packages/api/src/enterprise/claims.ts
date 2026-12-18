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
const amount = /^[+−-]?[0-9]+(?:\.[0-9]+)?(?: ?[a-zA-Z°℃%‰²³一-鿿]{1,8})?$/;

/** Multi-part answers need an explicit value, without qualifications or cross-references. */
export function isDirectValue(claim: string, value: string, request: string): boolean {
  if (dependency.test(claim) || amendment.test(claim) || /待|暂缺|空缺|空白|尚缺/.test(claim))
    return false;
  const text = quote(value);
  if (amount.test(text)) return request === '多少' || request === '什么';
  return request !== '多少' && /^[一-鿿]{2,48}$/.test(text) && !verb.test(text);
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
    const subject = sentence.slice(0, predicate.index);
    const value = sentence.slice(predicate.index + predicate[0].length, -1).trim();
    if (!/^[一-鿿]{2,24}$/.test(subject) || subjects.has(subject) || verb.test(value)) return false;
    if (!/^[一-鿿]{2,48}$/.test(value) && !(/[为是]/.test(predicate[0]) && amount.test(value)))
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

/** Recover a unique source sentence or natural line without joining whitespace. */
const amendment =
  /撤销|撤回|废止|废除|作废|废弃|取消|失效|无效|已撤|错误|修订|修正|更正|变更|改为|调整为|修改|取代|替代|不再|停止执行|停用|终止|为准|生效|到期|新规|旧规|新政策|(?:年|月|日|即日|现在)\s*起|自.{1,20}起/;
const context =
  /仅|只限|前提|条件|适用|例外|除|不|禁止|未|严禁|无须|无需|若|如果|必须|须先|否则|但|参照|参见|详见|下列|上述|如下|图号|表头|附录|[|｜\t]|(?:图|表)\s*[0-9一二三四五六七八九十]/;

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
      (/\p{Nd}$/u.test(previous) && /^\p{Nd}/u.test(target.trimStart())))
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
