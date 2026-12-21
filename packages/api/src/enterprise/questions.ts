import {
  checkClaim,
  extractIdentifiers,
  hasIdentifierConflict,
  isDirectValue,
  maxEvidence,
} from './claims';

interface Point {
  topics: string[];
  codes: string[];
  subject?: string;
  request?: string;
}

// A delivery instruction can be ignored only as a separate, wholly recognized
// sentence. Never discard an unrecognized qualifier because it asks for a link.
function formatting(sentence: string): boolean {
  if (
    !/引用|出处|原文|链接|页码|文档名|来源|图表|条款|缺证|未记载|无法确认|不能确认/.test(sentence)
  )
    return false;
  return !sentence.replace(
    /文档名称|文档名|引用|出处|原文|链接|页码|来源|图表|位置|定位|条款|对应|打开|可用|有效|资料|材料|证据|回答|答复|现有|当前|列出|给出|附上|提供|标注|注明|依据|说明|明确|部分|未记载|缺证|无法确认|不能确认|如果|如|若|时|请|仅|只|按|的|可|及|和|或|并|附|[、，,。；;\s]/g,
    '',
  );
}

export function businessQuestion(question: string): string {
  const parts = question.trim().split(/(?<=[？?。;；\n])/);
  while (parts.length > 1 && formatting(parts[parts.length - 1])) parts.pop();
  return parts.join('').trim();
}

/** A pair can select a quotation, never verify it or assign it to a field. */
export function relatedTerms(query: string) {
  const terms = new Map<string, number>();
  const ends = new Set<string>();
  if (query.length <= 300) {
    const text = query.replace(
      /请问|说明|可以|需要|怎么|什么|如何|哪些|哪个|各自|分别|是否|能否|确认|资料|要求|请|一下|这里|当前|一般/g,
      '  ',
    );
    for (const match of text.matchAll(/(?=([一-鿿]{2}))/g)) {
      const word = match[1];
      if (/[的了吗呢和与及或]/.test(word)) continue;
      terms.set(word, match.index);
      if (/^(?:[，,。；;？?吗呢]|$)/.test(text.slice(match.index + 2))) ends.add(word);
    }
  }
  // Require two distinct, non-overlapping spans in both the question and ONE
  // original sentence. Both end a clause, or form one reversed compound.
  return (passage: string) => {
    if (!ends.size) return false;
    return passage.split(/[。！？!?；;《》\r\n]/).some((line) => {
      for (const term of ends) {
        const at = line.indexOf(term);
        if (at < 0) continue;
        for (const [other, pos] of terms) {
          const distance = terms.get(term)! - pos;
          if (Math.abs(distance) < 2 || (!ends.has(other) && distance !== 2)) continue;
          const index = line.indexOf(other);
          if (index >= 0 && Math.abs(at - index) >= 2 && (ends.has(other) || index === at + 2))
            return true;
        }
      }
      return false;
    });
  };
}

export const documentSuffix = /\.(?:pdf|docx?|pptx?|xlsx?|txt|md)$/i;

function titleKey(name: string) {
  // Strip one ordinary extension from the comparison key only. The receipt
  // title is still required verbatim on the revalidated page and citation.
  const book = /^《([^《》]+)》$/;
  return name
    .trim()
    .replace(book, '$1')
    .replace(documentSuffix, '')
    .replace(book, '$1')
    .replace(/\s/g, '');
}

/** Explicit book names constrain the authenticated source title. For a shorter
 * unquoted subject only the introductory heading can establish document scope. */
export function headingScope(question: string, open: boolean) {
  const books = new Set(Array.from(question.matchAll(/《([^《》]+)》/g), (m) => titleKey(m[1])));
  if (books.size) return (source: { title: string }) => books.has(titleKey(source.title));
  if (!open) return;
  const subject = question.match(/^(?:请问[，, ]?)?([一-鿿]{4,24})(?=由(?:哪|谁|何))/)?.[1];
  if (!subject) return;
  return (source: { title: string; text: string; ordinal: number }) => {
    if (titleKey(source.title) === subject) return true;
    if (source.ordinal !== 1) return false;
    const title = titleKey(source.text.trimStart().split(/[\r\n]/, 1)[0]);
    if (title === subject) return true;
    const stem = subject.slice(0, -2);
    const start = title.indexOf(stem);
    return (
      stem.length >= 4 &&
      title.length <= 64 &&
      start >= 0 &&
      /[、与和及]/.test(title[start + stem.length]) &&
      title.endsWith(subject.slice(-2))
    );
  };
}

/** No inference across detached tables. The verified anchor must be a row
 * or introduce it. A following note also requires the named section. */
export function tableAnchor(query: string, block: string, claim: string, objects: string[]) {
  if (objects.length < 2 || !/[|｜\t]/.test(block)) return;
  const rows = Array.from(block.matchAll(/[^\r\n]+/g)).filter(
    (row) => row[0].split(/[|｜\t]/, 3).length === 3,
  );
  if (!rows.length) return;
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    if (!/^\r?\n$/.test(block.slice(prev.index + prev[0].length, rows[i].index)))
      return 'ambiguous';
  }
  const start = block.indexOf(claim);
  if (start < 0) return;
  const adjacent = (gap: string) => /^[ \t]*(?:\r?\n[ \t]*){1,2}$/.test(gap);
  const first = rows[0].index;
  const last = rows[rows.length - 1];
  const finish = last.index + last[0].length;
  if (start >= first && start < finish) return 'row';
  if (objects.filter((name) => rows.some((row) => mentions(row[0], name))).length < 2) return;
  if (
    start < first &&
    adjacent(block.slice(start + claim.length, first)) &&
    /如下|下表|见表|表中|以下/.test(claim)
  )
    return 'lead';
  if (start >= finish && adjacent(block.slice(finish, start))) {
    const section =
      block
        .slice(0, first)
        .trim()
        .split(/[\r\n]/)
        .pop() ?? '';
    if (
      section.length <= 64 &&
      Array.from(section.matchAll(/(?=([一-鿿]{4}))/g)).some((m) => query.includes(m[1]))
    )
      return 'note';
  }
}

function normalizeRequest(raw?: string): string | undefined {
  if (!raw) return undefined;
  if (/^(?:多少|几|多久|多长时间)/.test(raw)) return '多少';
  return raw;
}

const askTail = '(多少[一-鿿]{0,4}|(?<!第)几[一-鿿]{1,3}|多久|多长时间|什么|谁|在哪里|负责什么)';

function point(rawQuery: string): Point {
  const query = rawQuery.replace(/^请问[，, ]?/, '').trim();
  const fieldRe = new RegExp(
    `^(?!可以|请|说明(?!书)|需要|如何|能否|是否|能)(?!.*(?:应注意|要注意|需注意|需要注意|应当|必须|应该|怎么做|做什么))([\\p{L}\\p{N}][ \\p{L}\\p{N}_-]{1,30}?)(?:为|是|应为|通常为)?${askTail}$`,
    'u',
  );
  const field = query.match(fieldRe);
  // A short noun is useful at an explicit subject boundary, never as an arbitrary bigram.
  const topics = Array.from(
    query.matchAll(
      /([一-鿿]{2})(?=有哪些|有何|过程中|如何|怎么)|(?:^|[，,。])\s*([一-鿿]{2})(?=应|须|需|必须|由|该|可否|能否|是否)/g,
    ),
    (match) => match[1] ?? match[2],
  ).filter((topic) => !/说明|可以|需要|要求|资料|确认|问题|部分|请问/.test(topic));
  return {
    topics,
    codes: extractIdentifiers(query),
    subject: field?.[1]?.trim(),
    request: normalizeRequest(field?.[2]),
  };
}

/** Literal objects only. The displayed labels must also occur in the verified passage. */
export function comparison(question: string): string[] {
  const pair = question.match(
    /((?:图中|表中|图示|编号|序号|步骤|条目|图|表)[ \t]*)(\d{1,6})\s*(?:和|与|、|及)\s*(\d{1,6})(?![\d.、-])/,
  );
  if (pair && pair[2] !== pair[3]) return [pair[1] + pair[2], pair[1] + pair[3]];
  for (const clause of question.split(/[，,。？?；;\n]/)) {
    const list = clause
      .trim()
      .replace(/^(?:请)?(?:对比|比较)/, '')
      .split(/分别|各自|各|能否|能|是否|如何|怎么|有哪些|有什么|有何/)[0];
    if (list === clause.trim()) continue;
    const names = list.split(/[、与和]/, maxEvidence + 1);
    if (names.length < 2 || names.length > maxEvidence) continue;
    // A location before a list qualifies all its members, not just the first one.
    names[0] = names[0].replace(/^.*(?:表|资料|文档|清单|流程|制度|文件|记录|手册)[里中]/, '');
    if (
      names.every(
        (name) => /^[一-鿿]{2,12}$/.test(name) && !/说明|可以|要求|需要|依据|出处|引用/.test(name),
      )
    )
      return [...new Set(names)];
  }
  return [];
}

function parallel(rawQuery: string): string[] {
  const query = rawQuery.replace(/^请问[，, ]?/, '').trim();
  const parRe = new RegExp(`^(.+?)分别((?:为|是|应为)?${askTail})$`, 'u');
  const match = query.match(parRe);
  if (!match) return [rawQuery];
  const fields = match[1].split(/[、与和]/, maxEvidence + 1).map((f) => f.trim());
  if (fields.length > maxEvidence) return fields;
  if (fields.length < 2 || fields.some((field) => field.length < 2)) return [rawQuery];
  // "甲区与乙区的上限分别是多少" shares the field after 的.
  const common = fields[fields.length - 1].match(/^(.*?)的([^的]+)$/);
  if (common && fields.slice(0, -1).every((field) => !field.includes('的'))) {
    for (let i = 0; i < fields.length - 1; i++) fields[i] += '的' + common[2];
  }
  return fields.map((field) => field + match[2]);
}

/** Parse only explicit questions and parallel fields. Never copy user text into an answer. */
export function questions(question: string): Point[] {
  // Do not truncate the list and present a prefix as a complete answer.
  const parts = question
    .trim()
    .replace(/^请问[，, ]?/, '')
    .replace(/[。?？;；\r\n]+$/, '')
    .replace(/((?:哪个|哪种|哪位|何时|如何|怎么)[^，,。！？?\r\n]{1,24})[，,]/g, '$1？')
    .split(/[?？;；\r\n]+|(?<=多少|什么|哪些|哪里|谁|多久|多长时间)[，,]/, maxEvidence + 1)
    .map((query) => query.trim());
  if (parts.length > maxEvidence) return [];
  const fields = parts.filter(Boolean).flatMap(parallel);
  if (fields.length > maxEvidence) return [];
  return fields.map(point);
}

// Compare only for caution and subject alignment. Never use this text as a quotation or value.
function riskText(text: string): string {
  return text.replace(/[的\s]/gu, '');
}

function subjectKey(text: string): string {
  return text
    .replace(/([A-Za-z]{2,})[ -](\d+)/g, '$1$2')
    .replace(/[的\s]/gu, '')
    .toLowerCase();
}

/** This filter can only downgrade a verified quotation, never establish support. */
function direct(point: Point, claim: string): boolean {
  const { subject, request } = point;
  if (!subject || !request) return false;
  if (claim.startsWith(subject)) {
    const tail = claim.slice(subject.length);
    let verb = /^(?:应为|通常为|一般为|为|是)/;
    if (request === '负责什么') verb = /^负责/;
    if (request === '在哪里') verb = /^(?:位于|在)/;
    if (verb.test(tail) && isDirectValue(claim, tail.replace(verb, ''), request)) return true;
  }
  let verbRe = /^([一-鿿a-zA-Z0-9 _-]+?)(应为|通常为|一般为|为|是)(.+)$/;
  if (request === '负责什么') verbRe = /^([一-鿿a-zA-Z0-9 _-]+?)(负责)(.+)$/;
  if (request === '在哪里') verbRe = /^([一-鿿a-zA-Z0-9 _-]+?)(位于|在)(.+)$/;
  const parsed = claim.match(verbRe);
  if (!parsed) return false;
  if (subjectKey(parsed[1]) !== subjectKey(subject)) return false;
  return isDirectValue(claim, parsed[3], request);
}

const identifier = /[\p{N}a-zA-Z-]/u;

export function mentions(text: string, field: string): number {
  if (!field) return 0;
  let count = 0;
  for (let i = text.indexOf(field); i >= 0; i = text.indexOf(field, i + 1)) {
    if (identifier.test(field[0]) && i && identifier.test(text[i - 1])) continue;
    if (identifier.test(field[field.length - 1]) && identifier.test(text[i + field.length] ?? ''))
      continue;
    if (++count === 2) break;
  }
  return count;
}

/** A shorter reference to the same object can carry a restriction on a field. */
function objectKey(field: string): string {
  const id = field.match(/^(?:[a-zA-Z0-9-]+|[一-鿿]{2})/);
  return field.length > 3 && id ? id[0] : field;
}

export function matchPoints(points: Point[], claim: string, related: boolean, question = '') {
  const indices = new Set<number>();
  if (question && hasIdentifierConflict(question, claim)) {
    return { indices, kind: undefined };
  }
  const text = riskText(claim);
  const textModel = subjectKey(claim);
  const codes = extractIdentifiers(claim);
  const requested = points.flatMap((item) => item.codes);
  // An unqualified follow-up cannot authorize a nearby identifier.
  if (requested.length && codes.some((code) => /\d/.test(code) && !requested.includes(code))) {
    return { indices, kind: undefined };
  }
  for (const [i, item] of points.entries()) {
    if (direct(item, claim)) return { indices: new Set([i]), kind: 'answer' as const };
    if (item.subject) {
      const field = riskText(item.subject);
      const fieldModel = subjectKey(item.subject);
      if (mentions(text, field) || mentions(textModel, fieldModel)) indices.add(i);
      else if (field.length > 3 && mentions(text, field.slice(0, 3))) related = true;
    } else if (item.topics.some((topic) => claim.includes(topic))) {
      related = true;
    }
  }
  return { indices, kind: indices.size || related ? ('excerpt' as const) : undefined };
}

export interface Row {
  body: string;
  points: Set<number>;
  claim?: string;
  objects?: string[];
  indexed?: boolean;
}

/** A second, non-equivalent mention is a reason to withhold a conclusion, not a new citation. */
export function groupAnswers(
  points: Point[],
  rows: Row[],
  blocks: string[],
  partial: boolean,
): string[] {
  // A fragment without its own explicit field can constrain any of the others.
  // Neither a semicolon nor a line break establishes an independent scope.
  if (points.some((item) => !item.subject)) {
    const output = ['**仅能提供原文摘引**（无法逐项确认完整结论和适用范围）'];
    const represented = new Set(rows.flatMap((row) => row.objects ?? []));
    if (represented.size < 2) return [...output, ...rows.map((row) => row.body)];
    const groups = new Map<string, string[]>();
    for (const row of rows) {
      const label = row.objects?.join('、') || '其他相关材料';
      const group = groups.get(label) ?? [];
      group.push(row.body);
      groups.set(label, group);
    }
    for (const [label, bodies] of groups) output.push('**' + label + ' · 原文摘引**', ...bodies);
    return output;
  }
  const output: string[] = [];
  const emitted = new Set<Row>();
  const normalized = blocks.map(riskText);
  let answers = 0;
  for (const [i, { subject }] of points.entries()) {
    if (!subject) continue;
    const field = riskText(subject);
    const key = objectKey(field);
    const matches = rows.filter((row) => row.points.has(i));
    const claim = matches[0]?.claim;
    const differs = new Set(matches.map((row) => row.claim).filter(Boolean)).size > 1;
    if (
      claim &&
      matches.every((row) => row.claim === claim) &&
      normalized.every((text, index) => {
        const count = mentions(text, key);
        return !count || (count === 1 && checkClaim(claim, [blocks[index]]));
      })
    ) {
      answers++;
      output.push('**第 ' + (i + 1) + ' 项**\n\n' + matches.map((row) => row.body).join('\n\n'));
      continue;
    }
    if (!matches.length) {
      output.push('**第 ' + (i + 1) + ' 项**　当前资料无法确认。');
      continue;
    }
    for (const row of matches) {
      if (emitted.has(row)) continue;
      emitted.add(row);
      if (row.indexed) {
        output.push(row.body);
        continue;
      }
      const numbers = Array.from(row.points)
        .sort((a, b) => a - b)
        .map((n) => n + 1);
      const reason = differs ? '各来源记载不同，无法确认' : '无法确认完整结论';
      output.push(
        '**第 ' + numbers.join('、') + ' 项 · 原文摘引**（' + reason + '）\n\n' + row.body,
      );
    }
  }
  const ungrouped = rows.filter((row) => !row.points.size);
  if (ungrouped.length) {
    output.push('**原文摘引**（无法逐项确认完整结论）', ...ungrouped.map((row) => row.body));
  }
  if (answers === points.length && !partial && !ungrouped.length) output.unshift('**逐项回答**');
  else if (answers) output.unshift('**可核实的回答**');
  else output.unshift('**仅能提供原文摘引**');
  return output;
}
