import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { resolveComposerKeyDown } from '@librechat/chat';
import {
  ChatPane,
  MessageRow,
  ComposerFrame,
  ComposerField,
  SendButton,
  composerClearance,
} from '@librechat/chat/components';
import { chatDirectionAtom } from '~/store/chatDirection';
import useComposerBindings from '~/hooks/Input/useComposerBindings';
import store from '~/store';
import EmployeeMemoryDialog from './EmployeeMemoryDialog';
import WorkPlans from './WorkPlans';
import { WatchCard } from './WorkInbox';
import ChatHeaderBar from './ChatHeaderBar';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  request,
  apiBaseUrl,
  dataService,
  employeeAppService,
  QueryKeys,
  MutationKeys,
} from 'librechat-data-provider';
import type { AppEmployee } from 'librechat-data-provider';
import { Button } from '@librechat/client';
import { ArrowLeft, Bot, Paperclip, RefreshCw, X } from 'lucide-react';
import { useLocalize } from '~/hooks';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import useEmployeeApp, { employeeDirectoryPath, lastEmployeeKey } from '~/hooks/useEmployeeApp';
import OpenSidebar from './Menus/OpenSidebar';
import MarkdownLite from './Messages/Content/MarkdownLite';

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

export default function EmployeeApp() {
  const t = useLocalize();
  const { employeeId } = useParams();
  const [params] = useSearchParams();
  const thread = params.get('chat') || undefined;
  const mobile = useDrawerViewport();
  const { viewer, available, discovery } = useEmployeeApp();
  const drafts = useMemo(() => new Map<string, string>(), [viewer, available]);
  const client = useQueryClient();
  useEffect(() => {
    if (viewer && available) client.setQueryData(lastEmployeeKey(viewer), employeeId ?? null);
  }, [client, employeeId, viewer, available]);
  if (available && employeeId) {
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
              <h1 className="text-xl font-semibold">定时任务</h1>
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
        <p className="text-text-secondary m-auto p-4">选择一位 AI 员工开始对话</p>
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
  const [params, setParams] = useSearchParams();
  const source = params.get('source');
  const reportId = params.get('report');
  const clearReport = () => {
    const next = new URLSearchParams(params);
    next.delete('report');
    setParams(next, { replace: true });
  };
  const [before, setBefore] = useState<string>();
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
      let page = before
        ? await employeeAppService.history(employeeId, thread, before)
        : thread
          ? await employeeAppService.history(employeeId, thread)
          : await employeeAppService.history(employeeId);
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
      refetchInterval: (data) => (data?.items.at(-1)?.status === 'pending' ? 2500 : false),
    },
  );
  const readOnly = Boolean(source || before || history.data?.conversation?.archived);
  const mutation = useMutation({
    mutationKey: [MutationKeys.sendEmployeeMessage, viewer, employeeId],
    mutationFn: (body: Parameters<typeof employeeAppService.send>[1]) =>
      employeeAppService.send(employeeId, thread ? { ...body, conversation_id: thread } : body),
    onSettled: () => client.invalidateQueries(historyKey),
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
  const draftKey = employeeId + '/' + (thread ?? 'history');
  const [draft, setDraftValue] = useState(() => drafts.get(draftKey) ?? '');
  function setDraft(text: string) {
    if (text) drafts.set(draftKey, text);
    else drafts.delete(draftKey);
    setDraftValue(text);
  }
  const [error, setError] = useState('');
  const [attachment, setAttachment] = useState<{ id: string; name: string } | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const uploadLock = useRef(false);
  async function attach(file?: File) {
    if (!file || inFlight.current || uploadLock.current) return;
    setError('');
    if (!/\.(pdf|docx|xlsx?|png|txt)$/i.test(file.name)) {
      setError('请选择 PDF、Word (.docx)、Excel (.xls、.xlsx)、PNG 或 TXT。');
      return;
    }
    uploadLock.current = true;
    setUploading(true);
    try {
      const image = /\.png$/i.test(file.name);
      const data = new FormData();
      data.append('endpoint', 'MT Models');
      data.append('endpointType', 'custom');
      data.append('file', file, encodeURIComponent(file.name));
      data.append('file_id', crypto.randomUUID());
      data.append('message_file', 'true');
      if (image) {
        const bitmap = await createImageBitmap(file);
        data.append('width', String(bitmap.width));
        data.append('height', String(bitmap.height));
        bitmap.close();
      } else {
        data.append('tool_resource', 'context');
      }
      const saved = await (image ? dataService.uploadImage : dataService.uploadFile)(data);
      setAttachment({ id: saved.file_id, name: file.name });
      token.current = '';
    } catch {
      setError('附件上传失败，请检查文件类型、大小及上传权限。');
    } finally {
      uploadLock.current = false;
      setUploading(false);
    }
  }
  const [busy, setBusy] = useState(false);
  const token = useRef('');
  const inFlight = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const last = history.data?.items.at(-1) as DialogueTurn | undefined;
  useEffect(() => {
    if (source) {
      document.getElementById('employee-source-' + source)?.scrollIntoView?.({ block: 'center' });
      return;
    }
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [source, last?.id, last?.status, last?.answer, outgoing, confirming]);
  async function send() {
    if (readOnly || inFlight.current || uploadLock.current || !draft.trim()) return;
    if (
      !reportId &&
      !attachment &&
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
      token.current ||= crypto.randomUUID();
      setOutgoing(draft.trim());
      setDraft('');
      if (!attachment && !reportId) {
        const parsed: Proposal = await request.post(scheduleUrl + 'draft', {
          ...(thread ? { conversation_id: thread } : {}),
          text: draft.trim(),
          request_id: token.current,
        });
        if (parsed.intent !== 'chat') {
          remember(parsed.turn);
          token.current = '';
          return;
        }
      }
      const historyFiles = (history.data?.items ?? [])
        .slice(-12)
        .reverse()
        .flatMap((turn) => (turn.status === 'done' && turn.attachment ? [turn.attachment.id] : []));
      const result = await mutation.mutateAsync({
        ...(reportId ? { report_id: reportId } : {}),
        text: draft.trim(),
        request_id: token.current,
        ...(attachment ? { file_id: attachment.id } : {}),
        ...(historyFiles.length ? { history_file_ids: historyFiles } : {}),
      });
      if (result.status === 'done') {
        setAttachment(null);
        token.current = '';
      } else {
        setError(t(result.status === 'pending' ? 'com_ui_loading' : 'com_mt_employee_send_failed'));
        if (!drafts.has(draftKey)) setDraft(draft);
        if (result.status !== 'pending') token.current = '';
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
      if (response && response.status !== 409) token.current = '';
    } finally {
      inFlight.current = false;
      setBusy(false);
      setOutgoing('');
      requestAnimationFrame(() => field.current?.focus());
    }
  }
  const title = history.isSuccess ? label(history.data.employee) : t('com_mt_employee_app');
  const empty = history.isSuccess && !source && !last && !busy && !confirming;
  return (
    <ChatPane
      heading={title}
      view={{
        isLanding: empty,
        column: history.isLoading ? 'loading' : empty ? 'landing' : 'messages',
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
                返回个人记忆
              </button>
              {history.isSuccess && !history.data.items.some((turn) => turn.id === source) && (
                <span role="status">原消息不可用</span>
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
                  更早消息
                </Button>
              )}
              {before && (
                <Button variant="nav" onClick={() => setBefore(undefined)}>
                  返回最新消息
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
                        <mark className="rounded bg-amber-200 px-1 text-neutral-900">
                          {turn.question}
                        </mark>
                      ) : (
                        turn.question
                      )}
                    </div>
                    {turn.attachment && (
                      <span className="text-text-secondary text-sm">{turn.attachment.name}</span>
                    )}
                  </MessageRow>
                  <MessageRow
                    isCreatedByUser={false}
                    label={title}
                    icon={<Bot className="h-5 w-5" />}
                    footer={null}
                    fullWidth={wide}
                  >
                    {turn.status === 'done' ? (
                      <div className="markdown prose dark:prose-invert max-w-full min-w-0 break-words">
                        <MarkdownLite content={turn.answer} codeExecution={false} />
                      </div>
                    ) : (
                      <p role="status">
                        {t(turn.status === 'pending' ? 'com_ui_loading' : 'com_ui_error')}
                      </p>
                    )}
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
                          确认开启
                        </Button>
                        <Button
                          type="button"
                          variant="nav"
                          disabled={busy}
                          onClick={() => void approve(last.proposal!, true)}
                        >
                          取消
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
              {reportId && (
                <div className="flex items-center gap-1 text-sm">
                  <span>针对所选工作报告追问</span>
                  <Button type="button" variant="nav" disabled={busy} onClick={clearReport}>
                    取消引用
                  </Button>
                </div>
              )}
              {history.data?.conversation?.archived && <p>会话已归档，恢复后可以继续对话。</p>}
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
              placeholder: history.isSuccess
                ? t('com_endpoint_message_new', { 0: history.data.employee.name })
                : t('com_ui_message_input'),
              onChange: (e) => {
                setDraft(e.target.value);
                token.current = '';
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
                  allowSubmitWhileGenerating: false,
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
                    token.current = '';
                  }
                }
              },
            }}
          />
          <div className="flex min-w-0 items-center gap-2 px-2 pb-2">
            <input
              ref={upload}
              hidden
              type="file"
              accept=".pdf,.docx,.xls,.xlsx,.png,.txt"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                void attach(file);
              }}
            />
            <Button
              type="button"
              size="icon"
              variant="nav"
              aria-label="添加附件"
              disabled={readOnly || busy || uploading || !history.isSuccess}
              onClick={() => upload.current?.click()}
            >
              <Paperclip className="size-4" />
            </Button>
            {uploading && <span role="status">{t('com_ui_loading')}</span>}
            {attachment && (
              <>
                <span className="truncate text-sm">{attachment.name}</span>
                <Button
                  type="button"
                  size="icon"
                  variant="nav"
                  aria-label="移除附件"
                  disabled={busy || uploading}
                  onClick={() => {
                    setAttachment(null);
                    token.current = '';
                  }}
                >
                  <X className="size-4" />
                </Button>
              </>
            )}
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
