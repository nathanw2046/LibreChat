import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { Button } from '@librechat/client';
import { resolveComposerKeyDown } from '@librechat/chat';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Bot, Paperclip, RefreshCw, ShieldAlert, X } from 'lucide-react';
import {
  ChatPane,
  MessageRow,
  ComposerFrame,
  ComposerField,
  SendButton,
  composerClearance,
} from '@librechat/chat/components';
import {
  request,
  apiBaseUrl,
  dataService,
  decideEmployeeApproval,
  employeeAppService,
  QueryKeys,
  MutationKeys,
} from 'librechat-data-provider';
import type {
  AppEmployee,
  EmployeeAttachmentItem,
  EmployeeTurn,
  TEmployeePendingApproval,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  HarnessTrajectoryBlock,
  RunArtifactCards,
  SteerComposerBar,
  useHarnessRunStream,
} from './Trajectory';
import useEmployeeApp, { employeeDirectoryPath, lastEmployeeKey } from '~/hooks/useEmployeeApp';
import { EmployeePortal, employeePortalOrigin } from './Messages/Content/employeeCitations';
import useComposerBindings from '~/hooks/Input/useComposerBindings';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import MarkdownLite from './Messages/Content/MarkdownLite';
import { chatDirectionAtom } from '~/store/chatDirection';
import EmployeeMemoryDialog from './EmployeeMemoryDialog';
import { useGetStartupConfig } from '~/data-provider';
import OpenSidebar from './Menus/OpenSidebar';
import ChatHeaderBar from './ChatHeaderBar';
import { WatchCard } from './WorkInbox';
import { useLocalize } from '~/hooks';
import WorkPlans from './WorkPlans';
import store from '~/store';

type Proposal = {
  intent: 'schedule' | 'chat' | 'clarify' | 'cancel';
  turn?: DialogueTurn;
  message?: string;
  token: string;
  spec: {
    query: string;
    source: string;
    duration_minutes?: number;
    daily_at?: string;
    minutes: number;
  };
  frequency: string;
  count: number | null;
  until: string | null;
};
type EmployeeHistory = Awaited<ReturnType<typeof employeeAppService.history>>;
type DialogueTurn = EmployeeHistory['items'][number] & { proposal?: Proposal };
const label = (employee: AppEmployee) => employee.name + '(' + employee.username + ')';

function getPendingApproval(turn: DialogueTurn): TEmployeePendingApproval | null {
  const pending = turn.pending_approval;
  if (!pending || typeof pending.ticket_id !== 'string' || !pending.ticket_id.trim()) {
    return null;
  }
  if (pending.status && pending.status !== 'waiting_approval' && pending.status !== 'pending') {
    return null;
  }
  return pending;
}

function formatApprovalExpiry(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatPreviewValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function renderTurnCitations(citations?: unknown[]) {
  if (!Array.isArray(citations) || citations.length === 0) return null;
  return (
    <ul
      aria-label="引用来源"
      className="border-border-light text-text-secondary mt-2 flex flex-wrap gap-2 border-t pt-2 text-xs"
    >
      {citations.map((item, idx) => {
        if (typeof item === 'string') {
          return (
            <li key={idx} className="bg-surface-secondary rounded px-2 py-0.5">
              {item}
            </li>
          );
        }
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          const text =
            (typeof rec.title === 'string' && rec.title) ||
            (typeof rec.name === 'string' && rec.name) ||
            (typeof rec.label === 'string' && rec.label) ||
            (typeof rec.source === 'string' && rec.source) ||
            (typeof rec.url === 'string' && rec.url) ||
            formatPreviewValue(rec);
          const href =
            typeof rec.url === 'string' && /^https?:\/\//i.test(rec.url) ? rec.url : undefined;
          return (
            <li key={idx} className="bg-surface-secondary rounded px-2 py-0.5">
              {href ? (
                <a className="underline" href={href} target="_blank" rel="noreferrer">
                  {text}
                </a>
              ) : (
                text
              )}
            </li>
          );
        }
        return (
          <li key={idx} className="bg-surface-secondary rounded px-2 py-0.5">
            {String(item)}
          </li>
        );
      })}
    </ul>
  );
}

const APPROVAL_COPY = {
  title: '写操作待本人确认',
  badge: '待确认',
  targetServer: '目标服务：',
  toolName: '工具名称：',
  expiresAt: '过期时间：',
  argsPreview: '参数预览',
  noArgs: '无参数',
  dismissError: '关闭提示',
  approve: '确认执行',
  reject: '拒绝执行',
  dismissedNotice: '已收起写操作确认卡，请刷新对话查看最新状态。',
} as const;

function ApprovalConfirmationCard({
  approval,
  submitting,
  disabled,
  errorMessage,
  onDecide,
  onDismiss,
}: {
  approval: TEmployeePendingApproval;
  submitting: boolean;
  disabled: boolean;
  errorMessage?: string;
  onDecide: (decision: 'approve' | 'reject') => void;
  onDismiss: () => void;
}) {
  const entries =
    approval.arguments_preview && typeof approval.arguments_preview === 'object'
      ? Object.entries(approval.arguments_preview)
      : [];
  return (
    <section
      aria-label={APPROVAL_COPY.title}
      data-testid="employee-approval-card"
      className="border-border-light bg-surface-primary text-text-primary mt-2 w-full max-w-3xl space-y-3 rounded-xl border p-4 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldAlert aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
          <strong className="font-semibold">{APPROVAL_COPY.title}</strong>
        </div>
        <span className="bg-status-warning-subtle text-text-primary rounded px-2 py-0.5 text-xs">
          {APPROVAL_COPY.badge}
        </span>
      </div>
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-2">
        <div className="flex min-w-0 gap-1.5">
          <dt className="text-text-secondary shrink-0">{APPROVAL_COPY.targetServer}</dt>
          <dd className="min-w-0 truncate font-mono">{approval.server_key}</dd>
        </div>
        <div className="flex min-w-0 gap-1.5">
          <dt className="text-text-secondary shrink-0">{APPROVAL_COPY.toolName}</dt>
          <dd className="min-w-0 truncate font-mono">{approval.tool_name}</dd>
        </div>
        <div className="flex min-w-0 gap-1.5 sm:col-span-2">
          <dt className="text-text-secondary shrink-0">{APPROVAL_COPY.expiresAt}</dt>
          <dd className="min-w-0">{formatApprovalExpiry(approval.expires_at)}</dd>
        </div>
      </dl>
      <div className="space-y-1">
        <div className="text-text-secondary text-xs font-medium">{APPROVAL_COPY.argsPreview}</div>
        {entries.length === 0 ? (
          <p className="text-text-secondary text-xs">{APPROVAL_COPY.noArgs}</p>
        ) : (
          <dl className="bg-surface-secondary divide-border-light divide-y rounded-lg px-3 py-1 text-xs">
            {entries.map(([key, value]) => {
              const formatted = formatPreviewValue(value);
              const multiline = typeof value === 'object' && value !== null;
              return (
                <div key={key} className="grid grid-cols-1 gap-1 py-1.5 sm:grid-cols-3 sm:gap-2">
                  <dt className="text-text-secondary font-mono break-all">{key}</dt>
                  <dd className="sm:col-span-2">
                    {multiline ? (
                      <pre className="bg-surface-primary text-text-primary overflow-x-auto rounded p-2 font-mono text-xs break-all whitespace-pre-wrap">
                        {formatted}
                      </pre>
                    ) : (
                      <span className="break-words whitespace-pre-wrap">{formatted}</span>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
        )}
      </div>
      {errorMessage && (
        <div
          role="alert"
          className="bg-status-warning-subtle text-text-primary flex flex-wrap items-center justify-between gap-2 rounded-lg p-2.5 text-xs"
        >
          <span>{errorMessage}</span>
          <Button type="button" variant="nav" onClick={onDismiss}>
            {APPROVAL_COPY.dismissError}
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={submitting || disabled}
          onClick={() => onDecide('approve')}
        >
          {APPROVAL_COPY.approve}
        </Button>
        <Button
          type="button"
          variant="nav"
          disabled={submitting || disabled}
          onClick={() => onDecide('reject')}
        >
          {APPROVAL_COPY.reject}
        </Button>
      </div>
    </section>
  );
}

export const MAX_EMPLOYEE_ATTACHMENTS = 10;
export const EMPLOYEE_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
export const EMPLOYEE_ALLOWED_ATTACHMENT_RE =
  /\.(pdf|docx?|xlsx?|pptx?|odt|ods|rtf|csv|tsv|md|markdown|txt|json|png|jpe?g|webp|gif)$/i;
export const EMPLOYEE_FILE_INPUT_ACCEPT =
  '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.rtf,.csv,.tsv,.md,.markdown,.txt,.json,.png,.jpg,.jpeg,.webp,.gif,image/png,image/jpeg,image/webp,image/gif';

export function extractTurnAttachments(
  turn: Pick<EmployeeTurn, 'attachment' | 'attachments'>,
): Array<{ id: string; name: string }> {
  if (Array.isArray(turn.attachments) && turn.attachments.length > 0) {
    return turn.attachments.filter((item): item is EmployeeAttachmentItem =>
      Boolean(item && typeof item.id === 'string' && typeof item.name === 'string'),
    );
  }
  if (Array.isArray(turn.attachment?.items) && turn.attachment.items.length > 0) {
    return turn.attachment.items.filter((item): item is EmployeeAttachmentItem =>
      Boolean(item && typeof item.id === 'string' && typeof item.name === 'string'),
    );
  }
  if (turn.attachment?.id && turn.attachment?.name) {
    return [{ id: turn.attachment.id, name: turn.attachment.name }];
  }
  return [];
}

async function measureImageDimensions(file: File): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    const dims = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return dims;
  }
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({ width: img.naturalWidth || 1, height: img.naturalHeight || 1 });
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(objectUrl);
      reject(err);
    };
    img.src = objectUrl;
  });
}

export default function EmployeeApp() {
  const t = useLocalize();
  const { employeeId } = useParams();
  const [params] = useSearchParams();
  const thread = params.get('chat') || undefined;
  const mobile = useDrawerViewport();
  const { viewer, available, discovery } = useEmployeeApp();
  const drafts = useMemo(
    () => (viewer && available ? new Map<string, string>() : null),
    [viewer, available],
  );
  const client = useQueryClient();
  useEffect(() => {
    if (viewer && available) client.setQueryData(lastEmployeeKey(viewer), employeeId ?? null);
  }, [client, employeeId, viewer, available]);
  if (drafts && employeeId) {
    return (
      <div className="employee-chat-workspace bg-surface-canvas @container relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
        {params.has('memory') && (
          <EmployeeMemoryDialog
            key={'memory:' + viewer + employeeId}
            viewer={viewer}
            employeeId={employeeId}
          />
        )}
        {params.get('view') === 'plans' ? (
          <main className="min-h-0 overflow-y-auto p-5">
            <header className="mb-5 flex items-center gap-3">
              {mobile && <OpenSidebar />}
              <h1 className="text-xl font-semibold">{t('com_mt_employee_plans')}</h1>
            </header>
            <WorkPlans key={viewer + employeeId} viewer={viewer} employeeId={employeeId} />
          </main>
        ) : (
          <EmployeeMessages
            key={viewer + employeeId + (thread ?? '') + (params.get('source') ?? '')}
            thread={thread}
            drafts={drafts}
            viewer={viewer}
            employeeId={employeeId}
          />
        )}
      </div>
    );
  }
  return (
    <main className="bg-surface-primary text-text-primary flex h-full min-w-0 flex-col">
      <header className="border-border-light flex h-14 shrink-0 items-center gap-3 border-b px-4">
        {mobile && <OpenSidebar />}
        <Bot aria-hidden="true" className="text-text-secondary h-5 w-5" />
        <h1 className="font-semibold">{t('com_mt_employee_app')}</h1>
      </header>
      {!available ? (
        <div className="p-6" role="status">
          {t(discovery.isLoading ? 'com_ui_loading' : 'com_mt_employee_unavailable')}
          {discovery.isError && (
            <Button variant="outline" onClick={() => void discovery.refetch()}>
              {t('com_ui_retry')}
            </Button>
          )}
        </div>
      ) : (
        <p className="text-text-secondary m-auto p-4">{t('com_mt_employee_choose')}</p>
      )}
    </main>
  );
}

function EmployeeMessages({
  viewer,
  employeeId,
  thread,
  drafts,
}: {
  viewer: string;
  employeeId: string;
  thread?: string;
  drafts: Map<string, string>;
}) {
  const t = useLocalize();
  const client = useQueryClient();
  const { data: startup } = useGetStartupConfig();
  const portal = employeePortalOrigin(startup?.mtPortalUrl);
  const [params, setParams] = useSearchParams();
  const source = params.get('source');
  const reportId = params.get('report');
  const clearReport = () => {
    const next = new URLSearchParams(params);
    next.delete('report');
    setParams(next, { replace: true });
  };
  const [before, setBefore] = useState<string>();
  // Only this mounted sender may ask for the live result. Never derive the
  // request from a saved run id on reopen or from a history page.
  const delivery = useRef<{ runId: string; poll?: Promise<EmployeeHistory> } | null>(null);
  const historyKey = [
    QueryKeys.employeeMessages,
    viewer,
    employeeId,
    ...(thread ? [thread] : []),
    ...(source ? ['source', source] : []),
    ...(before ? ['before', before] : []),
  ];
  const history = useQuery(
    historyKey,
    async ({ signal }) => {
      let page: EmployeeHistory;
      const live = delivery.current;
      if (before) {
        page = await employeeAppService.history(employeeId, thread, before);
      } else if (live && thread && !source) {
        // A terminal event and a timer can invalidate the same query together.
        live.poll ??= employeeAppService.history(employeeId, thread, undefined, live.runId);
        try {
          page = await live.poll;
        } finally {
          live.poll = undefined;
        }
      } else if (thread) {
        page = await employeeAppService.history(employeeId, thread);
      } else {
        page = await employeeAppService.history(employeeId);
      }
      const visited = new Set<string>();
      while (
        source &&
        !signal?.aborted &&
        !page.items.some((turn) => turn.id === source) &&
        page.has_more &&
        page.next_before &&
        !visited.has(page.next_before)
      ) {
        visited.add(page.next_before);
        page = await employeeAppService.history(employeeId, thread, page.next_before);
      }
      return page;
    },
    {
      retry: false,
      cacheTime: 0,
      onSuccess: (data) => {
        const tail = data.items.at(-1);
        if (tail?.run_id === delivery.current?.runId && tail?.status !== 'pending') {
          delivery.current = null;
        }
      },
      refetchInterval: (data) => {
        const tail = data?.items.at(-1);
        if (tail?.status !== 'pending') return false;
        return tail.run_id ? 8000 : 2500;
      },
    },
  );
  const readOnly = Boolean(source || before || history.data?.conversation?.archived);
  const mutation = useMutation({
    mutationKey: [MutationKeys.sendEmployeeMessage, viewer, employeeId],
    mutationFn: (body: Parameters<typeof employeeAppService.send>[1]) =>
      employeeAppService.send(employeeId, thread ? { ...body, conversation_id: thread } : body),
    onSettled: (turn) => {
      // remember() below starts the first poll after installing the live id.
      if (turn?.status === 'pending' && turn.run_id) return;
      return client.invalidateQueries(historyKey);
    },
  });
  const mobile = useDrawerViewport();
  const field = useRef<HTMLTextAreaElement | null>(null);
  const composing = useRef(false);
  const [focused, setFocused] = useState(false);
  const wide = useRecoilValue(store.maximizeChatSpace);
  const enterToSend = useRecoilValue(store.enterToSend);
  const direction = useAtomValue(chatDirectionAtom);
  const bindings = useComposerBindings();
  const [outgoing, setOutgoing] = useState('');
  const scheduleUrl = apiBaseUrl() + '/api/models/lc-apps/employees/' + employeeId + '/schedule-';
  function remember(turn?: DialogueTurn) {
    if (turn)
      client.setQueryData<EmployeeHistory>(
        historyKey,
        (previous) =>
          previous && {
            ...previous,
            items: [...previous.items.filter((item) => item.id !== turn.id), turn],
          },
      );
    void client.invalidateQueries(historyKey);
  }
  async function approve(proposal: Proposal, cancel = false) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const saved: { turn: DialogueTurn } = await request.post(scheduleUrl + 'confirm', {
        ...(thread ? { conversation_id: thread } : {}),
        token: proposal.token,
        ...(cancel ? { cancel: true } : {}),
      });
      remember(saved.turn);
      void client.invalidateQueries(['employeeWorkPlans', viewer]);
    } catch {
      void client.invalidateQueries(historyKey);
      void client.invalidateQueries(['employeeWorkPlans', viewer]);
      setError('计划操作未完成。请查看确认卡的最新状态，再重试或取消。');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const [confirming, setConfirming] = useState(false);
  const [approvingTicketId, setApprovingTicketId] = useState<string | null>(null);
  const [approvalErrors, setApprovalErrors] = useState<Record<string, string>>({});
  const [dismissedTickets, setDismissedTickets] = useState<Record<string, boolean>>({});
  const approvalLock = useRef(false);
  async function handleApprovalDecision(
    turn: DialogueTurn,
    approval: TEmployeePendingApproval,
    decision: 'approve' | 'reject',
  ) {
    if (approvalLock.current || inFlight.current) return;
    approvalLock.current = true;
    setApprovingTicketId(approval.ticket_id);
    setApprovalErrors((prev) => {
      if (!prev[approval.ticket_id]) return prev;
      const next = { ...prev };
      delete next[approval.ticket_id];
      return next;
    });
    setError('');
    try {
      const result = await decideEmployeeApproval(employeeId, approval.ticket_id, {
        decision,
        ...(thread ? { conversation_id: thread } : {}),
      });
      const merged: DialogueTurn = {
        ...turn,
        ...result,
        id: result.id || turn.id,
        question: result.question ?? turn.question,
        answer: result.answer ?? '',
        status: result.status ?? (result.pending_approval?.ticket_id ? 'waiting_approval' : 'done'),
        pending_approval: result.pending_approval ?? null,
      };
      remember(merged);
      if (merged.pending_approval?.ticket_id) {
        const nextTicketId = merged.pending_approval.ticket_id;
        setDismissedTickets((prev) => {
          if (!prev[nextTicketId]) return prev;
          const next = { ...prev };
          delete next[nextTicketId];
          return next;
        });
      }
    } catch (cause) {
      const response = (cause as { response?: { status?: number; data?: { error?: string } } })
        ?.response;
      const status = response?.status;
      let message = response?.data?.error || '审批操作未完成，请稍后重试或刷新对话。';
      if (status === 403) {
        message = response?.data?.error || '无权处理此写操作审批，权限可能已变更。';
      } else if (status === 409) {
        message = response?.data?.error || '该审批单已被处理或状态已变化，请刷新对话查看最新结果。';
      } else if (status === 410) {
        message = response?.data?.error || '该审批单已过期，请重新发起操作。';
      }
      setApprovalErrors((prev) => ({ ...prev, [approval.ticket_id]: message }));
      void client.invalidateQueries(historyKey);
    } finally {
      approvalLock.current = false;
      setApprovingTicketId(null);
    }
  }
  const draftKey = employeeId + '/' + (thread ?? 'history');
  const [draft, setDraftValue] = useState(() => drafts.get(draftKey) ?? '');
  function setDraft(text: string) {
    if (text) drafts.set(draftKey, text);
    else drafts.delete(draftKey);
    setDraftValue(text);
  }
  const [error, setError] = useState('');
  const [attachments, setAttachments] = useState<Array<{ id: string; name: string }>>([]);
  const upload = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const uploadLock = useRef(false);
  async function attachFiles(selected?: FileList | File[] | null) {
    const files = selected ? Array.from(selected) : [];
    if (!files.length || inFlight.current || uploadLock.current) return;
    setError('');
    if (attachments.length + files.length > MAX_EMPLOYEE_ATTACHMENTS) {
      setError(`单次最多添加 ${MAX_EMPLOYEE_ATTACHMENTS} 个附件。`);
      return;
    }
    if (files.some((file) => !EMPLOYEE_ALLOWED_ATTACHMENT_RE.test(file.name))) {
      setError(
        '请选择支持的图片（PNG、JPG/JPEG、WebP、GIF）或办公文档（PDF、Word、Excel、PPT、CSV、Markdown、TXT）。',
      );
      return;
    }
    uploadLock.current = true;
    setUploading(true);
    try {
      const uploadedItems: Array<{ id: string; name: string }> = [];
      for (const file of files) {
        const isImage = EMPLOYEE_IMAGE_EXT_RE.test(file.name);
        const data = new FormData();
        data.append('endpoint', 'MT Models');
        data.append('endpointType', 'custom');
        data.append('file', file, encodeURIComponent(file.name));
        data.append('file_id', crypto.randomUUID());
        data.append('message_file', 'true');
        if (isImage) {
          const { width, height } = await measureImageDimensions(file);
          data.append('width', String(width));
          data.append('height', String(height));
        } else {
          data.append('tool_resource', 'context');
        }
        const saved = await (isImage ? dataService.uploadImage : dataService.uploadFile)(data);
        uploadedItems.push({ id: saved.file_id, name: file.name });
      }
      setAttachments((prev) => [...prev, ...uploadedItems]);
      token.current = null;
    } catch {
      setError('附件上传失败，请检查文件类型、大小及上传权限。');
    } finally {
      uploadLock.current = false;
      setUploading(false);
    }
  }
  const [busy, setBusy] = useState(false);
  const [streamingRunId, setStreamingRunId] = useState<string | null>(null);
  const token = useRef<{ id: string; reportId: string | null } | null>(null);
  const inFlight = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const last = history.data?.items.at(-1) as DialogueTurn | undefined;
  const pendingTurnRunId = last?.status === 'pending' && last.run_id ? last.run_id : null;
  const activeRunId = streamingRunId || pendingTurnRunId;
  const liveStream = useHarnessRunStream({
    runId: activeRunId,
    mode: 'live',
    enabled: Boolean(activeRunId) && !readOnly,
    onTerminal: (_status, runId) => {
      setStreamingRunId((active) => (active === runId ? null : active));
      // A poll can finish just before the stream signals completion. Do not
      // overwrite its first delivery with a second, history-only response.
      const tail = client.getQueryData<EmployeeHistory>(historyKey)?.items.at(-1);
      if (tail?.run_id === runId && tail.status === 'pending') {
        void client.invalidateQueries(historyKey);
      }
    },
  });
  useEffect(() => {
    if (streamingRunId && last?.run_id === streamingRunId && last.status !== 'pending') {
      setStreamingRunId(null);
    }
  }, [streamingRunId, last?.run_id, last?.status]);
  useEffect(() => {
    if (source) {
      document.getElementById('employee-source-' + source)?.scrollIntoView?.({ block: 'center' });
      return;
    }
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [
    source,
    last?.id,
    last?.status,
    last?.answer,
    last?.pending_approval?.ticket_id,
    liveStream.state.lastSeq,
    outgoing,
    confirming,
  ]);
  async function send() {
    if (readOnly || inFlight.current || uploadLock.current || !draft.trim()) return;
    if (activeRunId) {
      const instruction = draft.trim();
      setError('');
      const steered = await liveStream.enqueueSteer(instruction);
      if (steered.ok) {
        setDraft('');
      } else if (steered.status === 409) {
        setError('当前任务已进入收尾阶段，请稍后作为新消息发送。');
      } else {
        setError('补充要求发送失败，请稍后重试。');
      }
      requestAnimationFrame(() => field.current?.focus());
      return;
    }
    if (
      !reportId &&
      attachments.length === 0 &&
      /^(?:请)?(?:帮我)?每(?:个)?小时(?:跟进|查看|检查|跟踪)(?:一下)?生产(?:的)?进度[，,、。\s]*(?:有变化(?:再|就)?(?:汇报|通知)(?:我)?)?[。！!]?$/u.test(
        draft.trim(),
      ) &&
      !/不(?:要|用)|取消|暂停|停止/.test(draft)
    ) {
      setConfirming(true);
      setDraft('');
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      // MT binds each request ID to its report reference as well as the message text.
      if (token.current?.reportId !== reportId) {
        token.current = { id: crypto.randomUUID(), reportId };
      }
      const requestId = token.current.id;
      setOutgoing(draft.trim());
      setDraft('');
      if (attachments.length === 0 && !reportId) {
        const parsed: Proposal = await request.post(scheduleUrl + 'draft', {
          ...(thread ? { conversation_id: thread } : {}),
          text: draft.trim(),
          request_id: requestId,
        });
        if (parsed.intent !== 'chat') {
          remember(parsed.turn);
          token.current = null;
          return;
        }
      }
      const currentFileIds = attachments.map((item) => item.id);
      const historyFiles = [
        ...new Set(
          (history.data?.items ?? [])
            .slice(-12)
            .reverse()
            .flatMap((turn) =>
              turn.status === 'done' ? extractTurnAttachments(turn).map((item) => item.id) : [],
            ),
        ),
      ].slice(0, 12);
      const result = await mutation.mutateAsync({
        ...(reportId ? { report_id: reportId } : {}),
        text: draft.trim(),
        request_id: requestId,
        async_run: true,
        ...(currentFileIds.length === 1 ? { file_id: currentFileIds[0] } : {}),
        ...(currentFileIds.length > 0 ? { file_ids: currentFileIds } : {}),
        ...(historyFiles.length ? { history_file_ids: historyFiles } : {}),
      });
      if (result.status === 'done') {
        setAttachments([]);
        token.current = null;
      } else if (result.status === 'waiting_approval' || result.pending_approval?.ticket_id) {
        setAttachments([]);
        token.current = null;
        remember(result);
      } else if (result.status === 'pending' && result.run_id) {
        setAttachments([]);
        token.current = null;
        delivery.current = { runId: result.run_id };
        setStreamingRunId(result.run_id);
        remember(result);
      } else {
        setError(t(result.status === 'pending' ? 'com_ui_loading' : 'com_mt_employee_send_failed'));
        if (!drafts.has(draftKey)) setDraft(draft);
        if (result.status !== 'pending') token.current = null;
      }
    } catch (cause) {
      if (!drafts.has(draftKey)) setDraft(draft);
      const response = (cause as { response?: { status?: number; data?: { error?: string } } })
        ?.response;
      setError(
        reportId && response?.status === 404
          ? '这份工作报告暂时无法访问，请从收件箱重新打开或取消引用。'
          : response?.data?.error || t('com_mt_employee_send_failed'),
      );
      if (response && response.status !== 409) token.current = null;
    } finally {
      inFlight.current = false;
      setBusy(false);
      setOutgoing('');
      requestAnimationFrame(() => field.current?.focus());
    }
  }
  let composerPlaceholder = t('com_ui_message_input');
  if (activeRunId) {
    composerPlaceholder = '输入补充要求，AI 将在下一步安全采纳…';
  } else if (history.isSuccess) {
    composerPlaceholder = t('com_endpoint_message_new', { 0: history.data.employee.name });
  }
  const title = history.isSuccess ? label(history.data.employee) : t('com_mt_employee_app');
  const empty = history.isSuccess && !source && !last && !busy && !confirming;
  const loadedColumn = empty ? 'landing' : 'messages';
  return (
    <ChatPane
      heading={title}
      view={{
        isLanding: empty,
        column: history.isLoading ? 'loading' : loadedColumn,
      }}
      header={
        <ChatHeaderBar>
          {mobile && <OpenSidebar />}
          <Button asChild size="icon" variant="nav">
            <Link to={employeeDirectoryPath} aria-label={t('com_ui_back')}>
              <ArrowLeft className="h-5 w-5" />
            </Link>
          </Button>
          <span className="min-w-0 flex-1 truncate">
            {history.data?.conversation?.title ?? title}
          </span>
          <Button
            size="icon"
            variant="nav"
            aria-label={t('com_ui_refresh')}
            disabled={busy}
            onClick={() => void history.refetch()}
          >
            <RefreshCw className="h-4 w-4" />
          </Button>
        </ChatHeaderBar>
      }
      landing={<p className="text-text-primary p-6 text-center text-2xl font-semibold">{title}</p>}
      messages={
        <div
          ref={scroll}
          role="region"
          aria-label="对话消息"
          tabIndex={0}
          className="employee-message-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-16 pb-6"
        >
          {source && (
            <div className="mb-4 flex items-center justify-between">
              <button
                className="underline"
                onClick={() => {
                  const next = new URLSearchParams(params);
                  next.delete('source');
                  next.set('memory', '1');
                  setParams(next);
                }}
              >
                {t('com_mt_employee_back_memory')}
              </button>
              {history.isSuccess && !history.data.items.some((turn) => turn.id === source) && (
                <span role="status">{t('com_mt_employee_source_missing')}</span>
              )}
            </div>
          )}
          {history.isError ? (
            <p role="alert">{t('com_ui_conversation_not_found')}</p>
          ) : (
            <div className="flex flex-col gap-6">
              {!source && history.data?.has_more && history.data.next_before && (
                <Button
                  variant="nav"
                  onClick={() => setBefore(history.data?.next_before ?? undefined)}
                >
                  {t('com_mt_employee_older')}
                </Button>
              )}
              {before && (
                <Button variant="nav" onClick={() => setBefore(undefined)}>
                  {t('com_mt_employee_latest')}
                </Button>
              )}
              {history.data?.items.map((turn) => (
                <article key={turn.id} className="flex min-w-0 flex-col gap-4">
                  <MessageRow
                    isCreatedByUser
                    label={t('com_ui_you')}
                    icon={null}
                    footer={null}
                    fullWidth={wide}
                  >
                    <div
                      id={'employee-source-' + turn.id}
                      className="break-words whitespace-pre-wrap"
                    >
                      {source === turn.id ? (
                        <mark className="bg-status-warning-subtle text-text-primary rounded px-1">
                          {turn.question}
                        </mark>
                      ) : (
                        turn.question
                      )}
                    </div>
                    {(() => {
                      const turnAttachments = extractTurnAttachments(turn);
                      if (!turnAttachments.length) return null;
                      return (
                        <div className="flex flex-wrap gap-2">
                          {turnAttachments.map((item) => (
                            <span key={item.id} className="text-text-secondary text-sm">
                              {item.name}
                            </span>
                          ))}
                        </div>
                      );
                    })()}
                  </MessageRow>
                  <MessageRow
                    isCreatedByUser={false}
                    label={title}
                    icon={<Bot className="h-5 w-5" />}
                    footer={null}
                    fullWidth={wide}
                  >
                    {(() => {
                      const pendingApproval = getPendingApproval(turn);
                      const isDismissed = Boolean(
                        pendingApproval && dismissedTickets[pendingApproval.ticket_id],
                      );
                      const isLiveTurn = Boolean(
                        turn.status === 'pending' && turn.run_id && turn.run_id === activeRunId,
                      );
                      let statusNode: ReactNode = null;
                      if (turn.status === 'done') {
                        statusNode = (
                          <>
                            {turn.run_id && (
                              <HarnessTrajectoryBlock
                                runId={turn.run_id}
                                isLive={false}
                                initialArtifacts={turn.output_artifacts}
                                showArtifacts={false}
                              />
                            )}
                            <div className="markdown prose max-w-full min-w-0 break-words">
                              <EmployeePortal.Provider value={portal}>
                                <MarkdownLite content={turn.answer} codeExecution={false} />
                              </EmployeePortal.Provider>
                            </div>
                            {renderTurnCitations(turn.citations)}
                            {turn.run_id &&
                              Array.isArray(turn.output_artifacts) &&
                              turn.output_artifacts.length > 0 && (
                                <RunArtifactCards
                                  runId={turn.run_id}
                                  artifacts={turn.output_artifacts}
                                />
                              )}
                          </>
                        );
                      } else if (turn.status === 'waiting_approval' || pendingApproval) {
                        let waitingBody: ReactNode = null;
                        if (turn.answer) {
                          waitingBody = (
                            <div className="markdown prose max-w-full min-w-0 break-words">
                              <MarkdownLite content={turn.answer} codeExecution={false} />
                            </div>
                          );
                        } else if (readOnly || isDismissed) {
                          waitingBody = (
                            <p role="status" className="text-text-secondary text-sm">
                              {isDismissed ? APPROVAL_COPY.dismissedNotice : APPROVAL_COPY.title}
                            </p>
                          );
                        }
                        statusNode = (
                          <>
                            {turn.run_id && (
                              <HarnessTrajectoryBlock
                                runId={turn.run_id}
                                isLive={false}
                                initialArtifacts={turn.output_artifacts}
                              />
                            )}
                            {waitingBody}
                          </>
                        );
                      } else if (isLiveTurn && turn.run_id) {
                        statusNode = (
                          <HarnessTrajectoryBlock
                            runId={turn.run_id}
                            isLive
                            externalState={liveStream.state}
                            externalLoading={liveStream.loading}
                            externalError={liveStream.error}
                            initialArtifacts={turn.output_artifacts}
                          />
                        );
                      } else {
                        statusNode = (
                          <>
                            {turn.run_id && (
                              <HarnessTrajectoryBlock
                                runId={turn.run_id}
                                isLive={false}
                                initialArtifacts={turn.output_artifacts}
                              />
                            )}
                            <p role="status">
                              {t(turn.status === 'pending' ? 'com_ui_loading' : 'com_ui_error')}
                            </p>
                          </>
                        );
                      }
                      return (
                        <>
                          {statusNode}
                          {!readOnly && pendingApproval && !isDismissed && (
                            <ApprovalConfirmationCard
                              approval={pendingApproval}
                              submitting={approvingTicketId === pendingApproval.ticket_id}
                              disabled={busy}
                              errorMessage={approvalErrors[pendingApproval.ticket_id]}
                              onDecide={(decision) =>
                                void handleApprovalDecision(turn, pendingApproval, decision)
                              }
                              onDismiss={() =>
                                setDismissedTickets((prev) => ({
                                  ...prev,
                                  [pendingApproval.ticket_id]: true,
                                }))
                              }
                            />
                          )}
                        </>
                      );
                    })()}
                    {!readOnly && !reportId && last?.id === turn.id && last.proposal && (
                      <section
                        className="flex flex-wrap items-center gap-2"
                        aria-label="确认定时报表"
                      >
                        <Button
                          type="button"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void approve(last.proposal!)}
                        >
                          {t('com_mt_employee_confirm_plan')}
                        </Button>
                        <Button
                          type="button"
                          variant="nav"
                          disabled={busy}
                          onClick={() => void approve(last.proposal!, true)}
                        >
                          {t('com_ui_cancel')}
                        </Button>
                      </section>
                    )}
                  </MessageRow>
                </article>
              ))}
              {!readOnly && !reportId && (
                <WatchCard
                  viewer={viewer}
                  employeeId={employeeId}
                  thread={thread}
                  confirming={confirming}
                  onDismiss={() => setConfirming(false)}
                />
              )}
              {outgoing && (
                <MessageRow
                  isCreatedByUser
                  label={t('com_ui_you')}
                  icon={null}
                  footer={null}
                  fullWidth={wide}
                >
                  <div className="break-words whitespace-pre-wrap">{outgoing}</div>
                </MessageRow>
              )}
              {busy && last?.status !== 'pending' && (
                <div role="status" className="text-text-secondary mx-auto">
                  {t('com_ui_sending')}
                </div>
              )}
            </div>
          )}
        </div>
      }
      composer={
        <ComposerFrame
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
          direction={direction}
          maximizeChatSpace={wide}
          focused={focused}
          isTemporary={false}
          clearanceClassName={composerClearance({
            isLandingPage: empty,
            footerBelow: false,
            floating: empty,
          })}
          onFocusDraft={() => field.current?.focus()}
          hints={
            <>
              {activeRunId && !readOnly && (
                <SteerComposerBar
                  canceling={liveStream.canceling}
                  cancelRequested={liveStream.state.cancelRequested}
                  onCancel={() => void liveStream.cancelRun()}
                />
              )}
              {reportId && (
                <div className="flex items-center gap-1 text-sm">
                  <span>{t('com_mt_employee_follow_report')}</span>
                  <Button type="button" variant="nav" disabled={busy} onClick={clearReport}>
                    {t('com_mt_employee_detach_report')}
                  </Button>
                </div>
              )}
              {history.data?.conversation?.archived && <p>{t('com_mt_employee_archived')}</p>}
              {error && <p role="alert">{error}</p>}
            </>
          }
        >
          <ComposerField
            textAreaRef={field}
            ariaLabel={t('com_ui_message_input')}
            value={draft}
            listening={false}
            dictationActive={false}
            locked={false}
            textareaProps={{
              value: draft,
              disabled: readOnly || busy || !history.isSuccess,
              maxLength: 8000,
              placeholder: composerPlaceholder,
              onChange: (e) => {
                setDraft(e.target.value);
                token.current = null;
              },
              onFocus: () => setFocused(true),
              onBlur: () => setFocused(false),
              onCompositionStart: () => {
                composing.current = true;
              },
              onCompositionEnd: () => {
                composing.current = false;
              },
              onKeyDown: (event) => {
                const action = resolveComposerKeyDown(event.nativeEvent, {
                  ...bindings,
                  enterToSend,
                  isComposing:
                    composing.current || event.nativeEvent.isComposing || event.keyCode === 229,
                  isSubmitting: busy,
                  allowSubmitWhileGenerating: Boolean(activeRunId),
                  hasDuringRunModifier: false,
                });
                if (action === 'submit') {
                  event.preventDefault();
                  if (history.isSuccess) void send();
                } else if (action === 'block') {
                  event.preventDefault();
                } else if (action === 'newline' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  const el = event.currentTarget;
                  if (draft.length - (el.selectionEnd - el.selectionStart) < 8000) {
                    el.setRangeText('\n', el.selectionStart, el.selectionEnd, 'end');
                    setDraft(el.value);
                    token.current = null;
                  }
                }
              },
            }}
          />
          <div className="flex min-w-0 flex-wrap items-center gap-2 px-2 pb-2">
            <input
              ref={upload}
              hidden
              type="file"
              multiple
              accept={EMPLOYEE_FILE_INPUT_ACCEPT}
              onChange={(event) => {
                const selected = event.currentTarget.files;
                const copy = selected ? Array.from(selected) : [];
                event.currentTarget.value = '';
                void attachFiles(copy);
              }}
            />
            <Button
              type="button"
              size="icon"
              variant="nav"
              aria-label="添加附件"
              disabled={
                readOnly ||
                busy ||
                uploading ||
                !history.isSuccess ||
                attachments.length >= MAX_EMPLOYEE_ATTACHMENTS
              }
              onClick={() => upload.current?.click()}
            >
              <Paperclip className="size-4" />
            </Button>
            {uploading && <span role="status">{t('com_ui_loading')}</span>}
            {attachments.map((item) => (
              <span
                key={item.id}
                className="border-border-light bg-surface-secondary inline-flex max-w-56 items-center gap-1 rounded-md border px-2 py-0.5 text-sm"
              >
                <span className="truncate">{item.name}</span>
                <Button
                  type="button"
                  size="icon"
                  variant="nav"
                  className="size-5"
                  aria-label={attachments.length === 1 ? '移除附件' : `移除附件 ${item.name}`}
                  disabled={busy || uploading}
                  onClick={() => {
                    setAttachments((prev) => prev.filter((candidate) => candidate.id !== item.id));
                    token.current = null;
                  }}
                >
                  <X className="size-3.5" />
                </Button>
              </span>
            ))}
            <div className="flex-1" />
            <SendButton
              text={draft}
              disabled={readOnly || busy || uploading || !history.isSuccess}
            />
          </div>
        </ComposerFrame>
      }
    />
  );
}
