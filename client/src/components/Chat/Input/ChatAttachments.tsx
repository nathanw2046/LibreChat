import { useLayoutEffect, useRef } from 'react';
import { useSetAtom, useAtomValue } from 'jotai';
import { useToastContext } from '@librechat/client';
import { Paperclip, RotateCcw, X } from 'lucide-react';
import { attachmentAccept } from 'librechat-data-provider';
import type { ReceiptScope } from '~/store/chatAttachments';
import AttachmentReceipts, { attachmentLabels, ConfirmRemoval } from './AttachmentReceipts';
import { chatAttachments, openIntake } from '~/store/chatAttachments';
import { useAuthContext } from '~/hooks/AuthContext';
import useLocalize from '~/hooks/useLocalize';

const formats = 'PDF / Excel / PNG / JPEG / WebP';

function errorLabel(code: number) {
  if (code === 413) return 'com_error_attachment_limit';
  if (code === 429) return 'com_error_limit_reached';
  if (code === 403) return 'com_ui_attach_error_disabled';
  if (code === 400 || code === 422) return 'com_ui_attach_error_type';
  return 'com_ui_upload_error';
}

function phase(id?: string, error?: number) {
  if (id) return 'mt-chat-file-ready';
  return error ? 'mt-chat-file-error' : 'mt-chat-file-pending';
}

export default function ChatAttachments({
  conversation,
  limit,
  scope,
}: {
  scope?: ReceiptScope;
  conversation: string;
  limit: number;
}) {
  const { user } = useAuthContext();
  const viewer = user?.id;
  const t = useLocalize();
  const { showToast } = useToastContext();
  const upload = useAtomValue(chatAttachments);
  const publish = useSetAtom(chatAttachments);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (viewer) return openIntake(viewer, conversation, limit, publish, scope);
  }, [viewer, conversation, limit, publish, scope]);
  if (!upload || upload.viewer !== viewer || upload.conversation !== conversation) return null;
  if (upload.receipts?.scope !== scope || (scope && !scope.current())) return null;
  const busy = upload.items.some((item) => !item.id && !item.error);
  return (
    <div
      data-private-projects=""
      className="text-text-secondary flex flex-wrap items-center gap-2 px-3 pt-2 text-xs"
    >
      <input
        type="file"
        data-testid="mt-chat-files"
        hidden
        multiple
        accept={attachmentAccept}
        ref={input}
        disabled={busy}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length && !upload.add(files))
            showToast({
              message: t(
                limit === 1
                  ? 'com_ui_attach_error_file_limit_one'
                  : 'com_ui_attach_error_file_limit',
                { count: limit, 0: 'MT Models' },
              ),
              status: 'error',
            });
        }}
      />
      <button
        type="button"
        className="hover:bg-surface-hover flex items-center gap-1 rounded-lg px-2 py-1"
        disabled={busy}
        onClick={() => input.current?.click()}
      >
        <Paperclip aria-hidden className="size-4" />
        {t('com_ui_upload_files')} <span aria-hidden>{formats}</span>
      </button>
      {upload.items.map(({ key, name, id, error, issue, sent }) => (
        <div
          className="border-border-light flex max-w-full flex-wrap items-center gap-2 rounded-lg border px-2 py-1"
          key={key}
          data-testid={phase(id, error)}
        >
          <span className="max-w-44 truncate">{name}</span>
          {error ? (
            <>
              <span role="alert" className="text-text-destructive">
                {issue && scope ? t(attachmentLabels[issue]) : t(errorLabel(error))}
              </span>
              {!scope && (
                <button
                  data-testid="mt-chat-file-retry"
                  type="button"
                  aria-label={t('com_ui_retry')}
                  onClick={() => upload.retry(key)}
                >
                  <RotateCcw className="size-4" aria-hidden />
                </button>
              )}
            </>
          ) : (
            !id && <span role="status">{t('com_ui_loading')}</span>
          )}
          {id && scope && <span role="status">{t('com_ui_chat_upload_accepted')}</span>}
          {sent && scope && upload.receipts ? (
            <ConfirmRemoval
              name={name}
              label={t('com_ui_chat_upload_confirm')}
              confirm={() => upload.receipts?.confirmRemoval(key)}
            />
          ) : (
            <button
              type="button"
              aria-label={t(issue ? 'com_ui_close' : 'com_ui_remove')}
              data-testid="mt-chat-file-remove"
              onClick={() => upload.remove(key)}
            >
              <X className="size-4" aria-hidden />
            </button>
          )}
        </div>
      ))}
      {scope && upload.receipts && <AttachmentReceipts receipts={upload.receipts} />}
    </div>
  );
}
