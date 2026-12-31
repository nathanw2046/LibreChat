/** Honest terminal state when a provider finishes with reasoning/tool records only. */
interface ResponsePart {
  type?: string;
  text?: unknown;
  [key: string]: unknown;
}
interface FinalResponse {
  content?: (ResponsePart | null)[];
  text?: string;
  unfinished?: boolean;
  finish_reason?: string;
}

function attachmentFailure(content: (ResponsePart | null)[], chinese: boolean): string | undefined {
  for (const part of content) {
    if (part?.type !== 'error' || typeof part.error !== 'string') continue;
    const start = part.error.indexOf('{');
    if (start < 0) continue;
    try {
      const detail = JSON.parse(part.error.slice(start));
      if (detail?.type !== 'upstream_model_error' || typeof detail.message !== 'string') continue;
      if (detail.status === 429 && /员工额度不足|模型额度不足/.test(detail.message)) {
        return chinese
          ? '员工模型额度不足，请等待下个额度周期或申请增加额度。'
          : 'Employee model quota is insufficient. Wait for the next quota period or request more quota.';
      }
      if (
        detail.status === 422 &&
        /图片附件|当前模型额度规则不支持此附件类型|已配置额度的调用当前仅支持文本与工具消息/.test(
          detail.message,
        )
      ) {
        return chinese
          ? '当前模型无法处理这个附件，请检查文件格式和大小。'
          : 'This model cannot process the attachment. Check its format and size.';
      }
    } catch {
      continue;
    }
  }
}

/** Mutates the same response that BaseClient is about to persist. No I/O or retries. */
export function applyFinalAnswerGuard(
  response: FinalResponse | null | undefined,
  options: {
    interrupted: boolean;
    question?: string;
    automaticLimit?: 'calls' | 'deadline';
    manualCompaction?: boolean;
  },
): boolean {
  if (!response || options.interrupted || response.unfinished === true) return false;
  // A manual compaction persists its own summary or error. An automatic summary
  // within a normal turn still needs a final answer.
  if (options.manualCompaction) return false;
  const chinese = /[\u3400-\u9fff]/.test(options.question ?? '');
  const content = response.content ?? [];
  const lastTool = content.reduce(
    (last, part, index) => (part?.type === 'tool_call' ? index : last),
    -1,
  );
  const hasVisible = content.some((part, index) => {
    if (!part || index <= lastTool) return false;
    if (part.type === 'text') return typeof part.text === 'string' && part.text.trim().length > 0;
    // Non-text deliverables are valid outcomes; do not fabricate a failure for them.
    return ['image_url', 'image_file', 'file', 'artifact', 'audio', 'video'].includes(
      part.type ?? '',
    );
  });
  // Deliver the limit even if the model ignores the instruction. Never turn
  // a missing answer into success by counting the notice itself as content.
  let notice = '';
  if (options.automaticLimit && lastTool >= 0) {
    const timedOut = options.automaticLimit === 'deadline';
    if (chinese) {
      notice = timedOut
        ? '本轮自动查询时间已到，未继续查询。'
        : '本轮自动查询次数已达上限，未继续查询。';
    } else {
      notice = timedOut
        ? 'The time limit for automatic queries was reached. No further queries were made.'
        : 'The automatic query limit was reached. No further queries were made.';
    }
    const text = '\n\n' + notice;
    if (hasVisible && !content.some((part) => part?.type === 'text' && part.text === text)) {
      response.content = [...content, { type: 'text', text }];
    }
  }
  if (
    hasVisible ||
    (lastTool < 0 && response.text?.trim() && !content.some((p) => p?.type === 'think'))
  ) {
    return false;
  }
  const failure = attachmentFailure(content, chinese);
  const message =
    failure ??
    (chinese
      ? '本次回答未完成：模型未生成最终答复。已有查询记录已保留，但不能据此确认完整统计结果。请重试并明确日期和统计口径；系统不会估算或编造缺失数据。'
      : 'This response is incomplete: the model did not produce a final answer. Existing query records were preserved, but they do not establish a complete result. Please retry with explicit dates and metric definitions. Missing data has not been estimated.');
  response.content = [
    ...content,
    { type: 'text', text: notice ? notice + ' ' + message : message },
  ];
  response.unfinished = true;
  // This describes observed missing content, not an invented upstream finish reason.
  response.finish_reason ??= failure ? 'request_rejected' : 'missing_final_answer';
  return true;
}
