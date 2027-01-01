import { useCallback, useEffect } from 'react';
import { useAtom } from 'jotai';
import { Constants } from 'librechat-data-provider';
import type { McpMode } from '~/store/autoMcp';
import {
  autoMcpConversation,
  autoMcpPreference,
  autoMcpEnabled,
  isUnifiedMcp,
} from '~/store/autoMcp';

export default function useAutoMcp(
  conversationId: string,
  userId: string | undefined,
  mode: McpMode,
  manual: boolean,
) {
  const id = userId ?? '';
  const [preference, setPreference] = useAtom(autoMcpPreference(id));
  const [choice, setChoice] = useAtom(autoMcpConversation(`${id}:${conversationId}`));
  const available = !!id.trim() && (mode === 'legacy' || isUnifiedMcp(mode));
  const enabled = available && autoMcpEnabled(mode, conversationId, choice, preference, manual);
  useEffect(() => {
    if (available && conversationId !== Constants.NEW_CONVO && choice === null) {
      // Match the send-first snapshot: clearing a restored pick does not enable discovery.
      const initial = mode === 'on-demand' && manual ? (preference ?? false) : preference;
      setChoice((current) => (current === null ? initial : current));
    }
  }, [available, conversationId, choice, preference, mode, manual, setChoice]);
  const setEnabled = useCallback(
    (value: boolean) => {
      if (!available) return;
      setChoice(value);
      setPreference(value);
    },
    [available, setChoice, setPreference],
  );
  return { available, enabled, setEnabled };
}
