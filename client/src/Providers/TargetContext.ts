import { createContext, useContext } from 'react';
import type useTarget from '~/hooks/Chat/target';

type TargetState = Pick<ReturnType<typeof useTarget>, 'ready' | 'pending' | 'failed' | 'retry'> &
  Partial<Pick<ReturnType<typeof useTarget>, 'empty' | 'unavailable'>>;

export const TargetContext = createContext<TargetState>({
  ready: false,
  pending: true,
  failed: false,
  empty: false,
  unavailable: false,
  retry: () => {},
});

export const useTargetContext = () => useContext(TargetContext);
