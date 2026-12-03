import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import { createStorageAtom } from './jotai-utils';

/** Browser-only last choice, isolated by verified LC account ID. */
export const autoMcpPreference = atomFamily((userId: string) =>
  createStorageAtom(`mt:auto-mcp:${userId}`, false),
);

/** Each mounted conversation takes a snapshot; changing another chat cannot change it. */
export const autoMcpConversation = atomFamily((_key: string) => atom<boolean | null>(null));
