import type { createMethods } from '@librechat/data-schemas';

export type ProjectionStore = Pick<
  ReturnType<typeof createMethods>,
  'searchConversation' | 'saveConvo' | 'saveMessage' | 'getMessage' | 'getMessages' | 'deleteConvos'
>;
