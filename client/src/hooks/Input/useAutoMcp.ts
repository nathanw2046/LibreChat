import { useCallback, useEffect } from 'react';
import { useAtom } from 'jotai';
import { Constants } from 'librechat-data-provider';
import type { McpMode } from '~/store/autoMcp';
import { autoMcpConversation, autoMcpPreference, autoMcpEnabled } from '~/store/autoMcp';

export default function useAutoMcp(
  conversationId: string,
  userId: string | undefined,
  mode: McpMode,
  manual: boolean,
) {
  const id = userId ?? '';
  const [preference, setPreference] = useAtom(autoMcpPreference(id));
  const [choice, setChoice] = useAtom(autoMcpConversation(`${id}:${conversationId}`));
  const available = !!id && (mode === 'legacy' || mode === 'on-demand' || mode === 'opt-in');
  const enabled = available && autoMcpEnabled(mode, conversationId, choice, preference, manual);
  useEffect(() => {
    if (available && conversationId !== Constants.NEW_CONVO && choice === null) {
      setChoice(preference);
    }
  }, [available, conversationId, choice, preference, setChoice]);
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
