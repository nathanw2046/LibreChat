import React from 'react';
import { useAtomValue, getDefaultStore } from 'jotai';
import { RetentionMode } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { RecoilRoot, useRecoilValue, type MutableSnapshot } from 'recoil';
import type { TStartupConfig, TUser } from 'librechat-data-provider';
import { defaultChatSettings, useChatSettings } from '~/Providers/ChatSettingsContext';
import { duringRunActionAtom } from '~/store/duringRun';
import ChatSettingsProvider from '../ChatSettings';
import store from '~/store';

let mockStartupConfig: Partial<TStartupConfig> | undefined;
let mockUser: TUser | undefined;
let mockConfigError = false;
let mockFetched = true;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: mockStartupConfig,
    isFetched: mockFetched && mockStartupConfig != null,
    isError: mockConfigError,
  }),
}));

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({
    user: mockUser,
    token: mockUser ? 'token-1' : undefined,
    isAuthenticated: mockUser != null,
  }),
}));

const renderSettings = (initialize?: (snapshot: MutableSnapshot) => void) =>
  renderHook(
    () => ({
      settings: useChatSettings(),
      storedAction: useAtomValue(duringRunActionAtom),
      visibleArtifacts: useRecoilValue(store.visibleArtifacts),
    }),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <RecoilRoot initializeState={initialize}>
          <ChatSettingsProvider>{children}</ChatSettingsProvider>
        </RecoilRoot>
      ),
    },
  );

describe('ChatSettingsProvider', () => {
  beforeEach(() => {
    getDefaultStore().set(duringRunActionAtom, 'steer');
    mockStartupConfig = undefined;
    mockUser = undefined;
    mockFetched = true;
    mockConfigError = false;
  });
  it('supplies the stored preferences to the chat', () => {
    const { result } = renderSettings(() => {
      getDefaultStore().set(duringRunActionAtom, 'interrupt');
    });

    expect(result.current.settings).toMatchObject({
      duringRunDefaultAction: 'interrupt',
    });
  });

  it('writes the during-run default back to the app store', () => {
    const { result } = renderSettings();

    act(() => result.current.settings.setDuringRunDefaultAction('queue'));

    expect(result.current.storedAction).toBe('queue');
    expect(result.current.settings.duringRunDefaultAction).toBe('queue');
  });

  it('closes the artifacts panel through the host', () => {
    const { result } = renderSettings(({ set }) => {
      set(store.visibleArtifacts, { a1: undefined });
    });

    act(() => result.current.settings.resetVisibleArtifacts());

    expect(result.current.visibleArtifacts).toBeNull();
  });

  it('reports the conversation each mounted pane shows when asked', () => {
    const { result } = renderSettings(({ set }) => {
      set(store.conversationKeysAtom, [0, 1]);
      set(store.conversationByIndex(0), { conversationId: 'convo-a' } as never);
    });

    expect(result.current.settings.getPaneConversations()).toEqual([
      { index: 0, conversationId: 'convo-a' },
      { index: 1, conversationId: null },
    ]);
  });

  it('knows no panes when no host supplies settings', () => {
    expect(defaultChatSettings.getPaneConversations()).toEqual([]);
  });

  it('keeps feedback and running-chat rename off until the deployment answers', () => {
    const { result } = renderSettings();

    expect(result.current.settings.config).toEqual({
      feedbackEnabled: false,
      canRenameRunningChat: false,
      loaded: false,
      balanceEnabled: false,
      sideChat: false,
    });
  });

  it('supplies the deployment config the chat hooks act on', () => {
    const modelSpecs = [{ name: 'spec', label: 'Spec', preset: { endpoint: 'openAI' } }];
    mockStartupConfig = {
      conversationTitleOwnershipVersion: 1,
      modelSpecs: { list: modelSpecs },
      balance: { enabled: true },
      interface: {
        retentionMode: RetentionMode.EPHEMERAL,
        runningChatRename: true,
        queuedSendLockTimeoutMs: 1_000,
        queuedTurnReconciliationTimeoutMs: 2_000,
        steerArmConfirmationTimeoutMs: 3_000,
      },
    } as Partial<TStartupConfig>;

    const { result } = renderSettings();

    expect(result.current.settings.config).toEqual({
      retentionMode: RetentionMode.EPHEMERAL,
      feedbackEnabled: true,
      canRenameRunningChat: true,
      modelSpecs,
      queuedSendLockTimeoutMs: 1_000,
      queuedTurnReconciliationTimeoutMs: 2_000,
      steerArmConfirmationTimeoutMs: 3_000,
      loaded: true,
      balanceEnabled: true,
      sideChat: true,
    });
  });

  it('turns feedback off when the deployment does', () => {
    mockStartupConfig = { interface: { feedback: false } } as Partial<TStartupConfig>;

    const { result } = renderSettings();

    expect(result.current.settings.config.feedbackEnabled).toBe(false);
  });

  it('negotiates one explicit knowledge target without changing the general MCP mode', () => {
    const { result, rerender } = renderSettings();
    expect(result.current.settings.knowledgeChat).toBe(false);
    mockStartupConfig = { mtWebChatHarness: true };
    rerender();
    expect(result.current.settings.knowledgeChat).toBe(false);
    mockStartupConfig = { mtWebChatHarness: true, mtWebChatKnowledge: true };
    rerender();
    expect(result.current.settings.knowledgeChat).toBe(true);
    expect(result.current.settings.mcpMode).toBe('off');
    mockStartupConfig = { mtWebChatHarness: false, mtWebChatKnowledge: true };
    rerender();
    expect(result.current.settings.knowledgeChat).toBe(false);
    expect(result.current.settings.mcpMode).toBe('legacy');
  });

  it('requires both capabilities from a ready signed-in configuration for discovery', () => {
    const { result, rerender } = renderSettings();
    const mode = () => result.current.settings.mcpMode;
    expect(mode()).toBe('off');
    mockStartupConfig = { mtWebChatHarness: true, mtWebChatSources: true };
    rerender();
    expect(mode()).toBe('off');
    mockUser = { id: '  ' } as TUser;
    rerender();
    expect(mode()).toBe('off');
    mockUser = { id: 'viewer' } as TUser;
    mockFetched = false;
    rerender();
    expect(mode()).toBe('off');
    mockFetched = true;
    rerender();
    expect(mode()).toBe('on-demand');
    mockConfigError = true;
    rerender();
    expect(mode()).toBe('off');
    mockConfigError = false;
    mockStartupConfig = { mtWebChatSources: true };
    rerender();
    expect(mode()).toBe('off');
    mockStartupConfig = { mtWebChatHarness: true };
    rerender();
    expect(mode()).toBe('off');
    mockStartupConfig = { mtWebChatHarness: false };
    rerender();
    expect(mode()).toBe('legacy');
  });

  it('supplies the signed-in account', () => {
    mockUser = { id: 'user-1', name: 'Ada' } as TUser;

    const { result } = renderSettings();

    expect(result.current.settings.auth).toEqual({
      user: mockUser,
      token: 'token-1',
      isAuthenticated: true,
    });
  });

  it('falls back to the stock defaults without a host', () => {
    const { result } = renderHook(() => useChatSettings());

    expect(result.current).toBe(defaultChatSettings);
  });
});
