import type { createMethods, createChatProjectionStorage } from '@librechat/data-schemas';

export type ProjectionStore = Pick<
  ReturnType<typeof createMethods>,
  'searchConversation' | 'saveConvo' | 'saveMessage' | 'getMessage' | 'getMessages' | 'deleteConvos'
> & {
  /** Supplied only by a paired host, using the same site database as the portal. */
  attachmentProjection?: ReturnType<typeof createChatProjectionStorage>;
};
