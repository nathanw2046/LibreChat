import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation } from '@tanstack/react-query';
import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
} from '@librechat/client';
import { employeeAppService } from 'librechat-data-provider';
import { employeeChatPath } from '~/hooks/useEmployeeApp';

export default function EmployeeMemoryDialog({
  viewer,
  employeeId,
}: {
  viewer: string;
  employeeId: string;
}) {
  const [params, setParams] = useSearchParams();
  const memory = useQuery(
    ['employeeMemory', viewer, employeeId],
    () => employeeAppService.memory(employeeId),
    { cacheTime: 0, retry: false, refetchOnWindowFocus: false },
  );
  const [edit, setEdit] = useState<{ original: string; text: string; revision: number } | null>(
    null,
  );
  const [feedback, setFeedback] = useState('');
  const data = memory.data;
  const entries = data?.entries?.length
    ? data.entries
    : (data?.content || '')
        .split('\n')
        .map((text) => ({
          text: text.trim(),
          source: 'editor',
          request_id: null,
          conversation_id: null,
        }))
        .filter((entry) => entry.text);
  const save = useMutation(
    async () => {
      if (!edit || !data) return;
      const text = edit.text.trim();
      if (!edit.original || !text) {
        const content = edit.original
          ? data.content
              .split('\n')
              .filter((line) => line.trim() !== edit.original)
              .join('\n')
          : [data.content, text].filter(Boolean).join('\n');
        await employeeAppService.updateMemory(employeeId, edit.revision, content);
      } else {
        await employeeAppService.updateMemory(employeeId, edit.revision, text, edit.original);
      }
    },
    {
      onSuccess: async () => {
        setEdit(null);
        setFeedback('记忆已保存');
        await memory.refetch();
      },
      onError: (error: { response?: { status?: number } }) =>
        setFeedback(
          error.response?.status === 409
            ? '已被其他会话修改。请复制草稿，再重新读取。'
            : '保存失败，请重试。',
        ),
    },
  );
  function close() {
    const next = new URLSearchParams(params);
    next.delete('memory');
    setParams(next, { replace: true });
  }
  function download() {
    if (!data) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([data.content], { type: 'text/plain;charset=utf-8' }));
    link.download = data.filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return (
    <OGDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <OGDialogContent className="flex max-h-[80vh] w-11/12 max-w-xl flex-col">
        <OGDialogHeader>
          <OGDialogTitle>个人记忆</OGDialogTitle>
        </OGDialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto">
          {memory.isLoading && <p>正在读取记忆…</p>}
          {memory.isError && <p role="alert">无法读取个人记忆</p>}
          {memory.isSuccess && !entries.length && <p>暂无个人记忆</p>}
          {(edit?.original === ''
            ? [...entries, { text: '', source: 'editor', request_id: null, conversation_id: null }]
            : entries
          ).map((entry) => {
            const target = new URLSearchParams();
            if (entry.conversation_id) target.set('chat', entry.conversation_id);
            if (entry.request_id) target.set('source', entry.request_id);
            return (
              <section key={entry.text} className="border-border-light rounded-xl border p-4">
                {edit?.original === entry.text && edit ? (
                  <>
                    <input
                      maxLength={6000}
                      aria-label="个人记忆"
                      className="border-border-medium bg-surface-primary w-full rounded-lg border p-2"
                      value={edit.text}
                      onChange={(e) => setEdit({ ...edit, text: e.target.value })}
                    />
                    <Button
                      disabled={
                        save.isLoading ||
                        edit.text.trim() === edit.original ||
                        entries.some(
                          (other) =>
                            other.text === edit.text.trim() && other.text !== edit.original,
                        )
                      }
                      onClick={() => save.mutate()}
                    >
                      {edit.original && !edit.text.trim() ? '确认删除记忆' : '保存记忆'}
                    </Button>
                    <Button variant="nav" onClick={() => setEdit(null)}>
                      取消
                    </Button>
                  </>
                ) : (
                  <>
                    <p className="break-words whitespace-pre-wrap">{entry.text}</p>
                    <div className="mt-2 flex items-center justify-between text-sm">
                      {entry.source === 'chat' && entry.request_id ? (
                        <Link
                          className="underline"
                          to={employeeChatPath(employeeId) + '?' + target}
                        >
                          查看原对话
                        </Link>
                      ) : (
                        <span className="text-text-secondary">
                          {entry.source === 'editor' ? '手动录入或无来源记录' : '原对话不可用'}
                        </span>
                      )}
                      <Button
                        variant="nav"
                        disabled={!!edit}
                        onClick={() => {
                          if (data)
                            setEdit({
                              original: entry.text,
                              text: entry.text,
                              revision: data.revision,
                            });
                        }}
                      >
                        编辑
                      </Button>
                    </div>
                  </>
                )}
              </section>
            );
          })}
        </div>
        {feedback && <p role={save.isError ? 'alert' : 'status'}>{feedback}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="nav"
            disabled={!data || !!edit}
            onClick={() => data && setEdit({ original: '', text: '', revision: data.revision })}
          >
            添加记忆
          </Button>
          <Button
            variant="nav"
            disabled={save.isLoading}
            onClick={() => {
              setEdit(null);
              setFeedback('');
              void memory.refetch();
            }}
          >
            重新读取
          </Button>
          <Button variant="outline" disabled={!data} onClick={download}>
            导出已保存记忆
          </Button>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
