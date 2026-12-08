import { useContext, useId, useState } from 'react';
import { Button, TooltipAnchor, useLocalize } from '@librechat/client';
import { FastForward, Scissors, X } from 'lucide-react';
import type { TMessage } from 'librechat-data-provider';
import { ChatContext } from '../../react/chat/context';

/**
 * Shown when a turn ended because the upstream model hit its max output token
 * limit (`finish_reason === Constants.OUTPUT_LENGTH_FINISH_REASON`).
 *
 * Mirrors `ToolCallLimitNotice`: posts an ordinary follow-up user turn so it
 * works across all OpenAI-compatible providers without relying on assistant
 * prefill, and gets a fresh output token budget through the gateway.
 */
export default function OutputLengthNotice({
  message,
}: {
  message: TMessage;
}): React.ReactElement | null {
  const localize = useLocalize();
  const titleId = useId();
  const [dismissed, setDismissed] = useState(false);
  const [noticeMessageId, setNoticeMessageId] = useState(message.messageId);

  if (noticeMessageId !== message.messageId) {
    setNoticeMessageId(message.messageId);
    setDismissed(false);
  }

  const chat = useContext(ChatContext);

  if (dismissed && noticeMessageId === message.messageId) {
    return null;
  }

  const canAct =
    chat?.ask != null &&
    chat.readOnly !== true &&
    chat.isSubmitting !== true &&
    chat.latestMessageId === message.messageId;

  const recover = (text: string) =>
    chat?.ask(
      { text },
      {
        overrideFiles: [],
        overrideManualSkills: [],
        overrideQuotes: [],
        overrideReasoning: null,
      },
    );

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      className="border-border-light bg-surface-secondary relative my-2 flex w-full flex-col rounded-xl border p-3"
    >
      <TooltipAnchor
        description={localize('com_ui_output_length_dismiss')}
        side="left"
        render={
          <Button
            type="button"
            variant="quiet"
            size="icon-xs"
            aria-label={localize('com_ui_output_length_dismiss')}
            className="absolute inset-e-1.5 top-1.5"
            onClick={() => setDismissed(true)}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        }
      />
      <p
        id={titleId}
        className="text-text-primary flex min-w-0 items-center gap-2 pe-8 text-sm font-medium"
      >
        <Scissors className="text-text-secondary h-4 w-4 shrink-0" aria-hidden="true" />
        {localize('com_ui_output_length_title')}
      </p>
      <p className="text-text-secondary mt-1 mb-3 text-sm">
        {localize('com_ui_output_length_body')}
      </p>
      {canAct && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="submit"
            onClick={() => recover(localize('com_ui_output_length_continue_prompt'))}
          >
            <FastForward className="icon-md shrink-0" aria-hidden="true" />
            {localize('com_ui_output_length_continue')}
          </Button>
        </div>
      )}
    </div>
  );
}
