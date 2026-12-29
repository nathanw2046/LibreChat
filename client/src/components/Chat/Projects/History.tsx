import { useCallback, useLayoutEffect } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { Button, Spinner } from '@librechat/client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { fetchConversationMessages } from '~/data-provider/Messages/queries';
import useDraft from '~/components/ProjectWorkspace/useDraft';
import useLocalize from '~/hooks/useLocalize';

/** Controlled history cannot use the ordinary warm-cache navigation shortcut.
 * Gate the entire view, including secondary readers and the composer. */
export default function ProjectHistory({
  conversationId,
  children,
}: {
  conversationId: string;
  children: ReactNode;
}) {
  const t = useLocalize();
  const client = useQueryClient();
  const [access, setAccess] = useDraft<'checking' | 'granted' | 'denied'>('checking');
  const forget = useCallback(() => {
    client.removeQueries({ queryKey: [QueryKeys.messages, conversationId], exact: true });
    client.removeQueries({ queryKey: ['streamStatus', conversationId], exact: true });
  }, [client, conversationId]);
  useLayoutEffect(() => forget, [forget]);
  const history = useQuery({
    queryKey: [QueryKeys.messages, conversationId],
    queryFn: () => fetchConversationMessages(conversationId),
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
    retry: false,
    enabled: access !== 'denied',
    onSuccess: () => setAccess('granted'),
    onError: () => {
      setAccess('denied');
      forget();
    },
    cacheTime: 0,
  });
  if (history.isError || access === 'denied') {
    return (
      <div role="alert" className="flex h-screen flex-col items-center justify-center gap-3">
        <p>{t('com_ui_conversation_load_error')}</p>
        <p className="text-text-secondary text-sm">
          {t('com_ui_delete_conversation_tooltip')} · {t('com_ui_queue_start_new_chat')}
        </p>
        <Button onClick={() => void history.refetch()}>{t('com_ui_retry')}</Button>
      </div>
    );
  }
  if (access !== 'granted' || !history.isSuccess) {
    return (
      <div role="status" className="flex h-screen items-center justify-center">
        <Spinner tone="primary" />
      </div>
    );
  }
  return children;
}
