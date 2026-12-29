import { atom } from 'jotai';
import type { PersonalSelection } from 'librechat-data-provider';

/** Only the current composer owns this choice. It never enters saved drafts or conversation state. */
export const personalProjectChoice = atom<{
  viewer: string;
  conversation?: string;
  request: PersonalSelection;
} | null>(null);
