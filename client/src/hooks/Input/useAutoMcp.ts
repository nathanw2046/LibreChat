import { useCallback, useEffect } from 'react';
import { useAtom } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { autoMcpConversation, autoMcpPreference } from '~/store/autoMcp';

export default function useAutoMcp(conversationId: string, userId?: string) {
  const id = userId ?? '';
  const [preference, setPreference] = useAtom(autoMcpPreference(id));
  const [choice, setChoice] = useAtom(autoMcpConversation(`${id}:${conversationId}`));
  const fresh = conversationId === Constants.NEW_CONVO;
  const enabled = id !== '' && (fresh ? preference : (choice ?? preference)) === true;
  useEffect(() => {
    if (id && !fresh && choice === null) setChoice(enabled);
  }, [id, fresh, choice, enabled, setChoice]);
  const setEnabled = useCallback(
    (value: boolean) => {
      if (!id) return;
      setChoice(value);
      setPreference(value);
    },
    [id, setChoice, setPreference],
  );
  return { enabled, setEnabled };
}
