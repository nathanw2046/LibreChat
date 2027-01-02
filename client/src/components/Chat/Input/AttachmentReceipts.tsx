import { useState } from 'react';
import { X } from 'lucide-react';
import type { Intake } from '~/store/chatAttachments';
import useLocalize from '~/hooks/useLocalize';

type Receipts = NonNullable<Intake['receipts']>;

export const attachmentLabels = {
  accepted: 'com_ui_chat_upload_accepted',
  removed: 'com_ui_chat_upload_removed',
  checking: 'com_ui_chat_upload_checking',
  size: 'com_ui_chat_upload_size',
  type: 'com_ui_chat_upload_type',
  storage: 'com_ui_chat_upload_storage',
  denied: 'com_ui_chat_upload_denied',
  conflict: 'com_ui_chat_upload_conflict',
  limited: 'com_ui_chat_upload_limited',
  unavailable: 'com_ui_chat_upload_unavailable',
  unconfirmed: 'com_ui_chat_upload_unconfirmed',
} as const;

export function ConfirmRemoval({
  name,
  label,
  confirm,
  repeat = false,
}: {
  name: string;
  label: string;
  confirm: () => void;
  repeat?: boolean;
}) {
  const t = useLocalize();
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <button
        type="button"
        aria-label={repeat ? undefined : t('com_ui_remove_file_named', { 0: name })}
        data-testid={repeat ? 'mt-chat-file-recheck' : 'mt-chat-file-remove'}
        onClick={() => setOpen(true)}
      >
        {repeat ? t('com_ui_chat_upload_recheck') : <X className="size-4" aria-hidden />}
      </button>
    );
  }
  return (
    <span role="group" aria-label={label} className="flex flex-wrap items-center gap-2">
      <span>{label}</span>
      <button type="button" onClick={() => setOpen(false)}>
        {t('com_ui_cancel')}
      </button>
      <button
        type="button"
        className="text-text-destructive"
        data-testid="mt-chat-file-confirm"
        onClick={confirm}
      >
        {t('com_ui_confirm')}
      </button>
    </span>
  );
}

export default function AttachmentReceipts({ receipts }: { receipts: Receipts }) {
  const t = useLocalize();
  return (
    <>
      {receipts.reviews.map(({ key, name, removing, status }, index) => {
        const repeat = removing && receipts.scope.removalReceipts;
        const title = name ?? t('com_ui_chat_upload_previous') + ' ' + (index + 1);
        return (
          <div
            key={key}
            className="border-border-light flex max-w-full flex-wrap items-center gap-2 rounded-lg border px-2 py-1"
            data-testid="mt-chat-file-review"
          >
            <span className="max-w-44 truncate">{title}</span>
            <span role="status">
              {removing && t('com_ui_chat_upload_removing') + ' '}
              {t(attachmentLabels[status])}
            </span>
            {repeat && status !== 'denied' && status !== 'checking' && (
              <ConfirmRemoval
                repeat
                name={title}
                label={t('com_ui_chat_upload_reconfirm')}
                confirm={() => receipts.confirmRemoval(key)}
              />
            )}
            {status !== 'removed' && !repeat && (
              <button
                type="button"
                className="hover:bg-surface-hover rounded-lg px-2 py-1"
                disabled={status === 'checking' || status === 'denied'}
                data-testid="mt-chat-file-lookup"
                onClick={() => receipts.lookup(key)}
              >
                {t('com_ui_chat_upload_lookup')}
              </button>
            )}
            {status !== 'removed' && !removing && status !== 'denied' && (
              <ConfirmRemoval
                name={title}
                label={t('com_ui_chat_upload_confirm')}
                confirm={() => receipts.confirmRemoval(key)}
              />
            )}
          </div>
        );
      })}
    </>
  );
}
