import { useQueries, replaceEqualDeep } from '@tanstack/react-query';
import { useRef } from 'react';
import { useRecoilValue } from 'recoil';
import { request } from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import store from '~/store';
import { useCatalogReady } from '~/hooks/useCatalogWarmup';

type ModelAccess = {
  models: { model_id: string; display_name: string }[];
  quota: { status: 'not_configured' | 'unknown' };
};

export function useModelMetadata(config: TEndpointsConfig) {
  const ready = useCatalogReady('models');
  const user = useRecoilValue(store.user);
  const enabled = useRecoilValue(store.queriesEnabled);
  const endpoints = Object.keys(config ?? {}).filter(
    (endpoint) => config?.[endpoint]?.hasModelAccess,
  );
  const queries = useQueries({
    queries: endpoints.map((endpoint) => ({
      queryKey: ['model-access', endpoint, user?.id ?? ''],
      queryFn: () =>
        request.get<ModelAccess>(`/api/models/access?endpoint=${encodeURIComponent(endpoint)}`),
      enabled: enabled && ready && !!user,
      staleTime: config?.[endpoint]?.catalogRefreshMs ?? 30_000,
      refetchInterval: config?.[endpoint]?.catalogRefreshMs ?? 30_000,
      refetchIntervalInBackground: false,
      retry: false,
    })),
  });
  const previous = useRef<Record<string, ModelAccess | undefined>>({});
  previous.current = replaceEqualDeep(
    previous.current,
    Object.fromEntries(endpoints.map((endpoint, index) => [endpoint, queries[index].data])),
  );
  return previous.current;
}
