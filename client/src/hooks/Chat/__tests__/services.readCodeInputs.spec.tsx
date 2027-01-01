import { getDefaultStore, useAtomValue } from 'jotai';
import { act, renderHook } from '@testing-library/react';
import { launchedConversationFamily } from '@librechat/chat/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys, RetentionMode, EModelEndpoint, createPayload } from 'librechat-data-provider';
import type { CodeApprovalModeInputs, CodeWorkspaceInputs } from '@librechat/chat';
import type { TConversation, TEphemeralAgent } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  registerComposerDraft,
  adoptComposerConversation,
  captureComposerDraft,
  renewNewConversationDraftToken,
} from '~/utils/drafts';
import { autoMcpPreference, autoMcpConversation, chatMcpMode, manualMcp } from '~/store/autoMcp';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { personalProjectChoice } from '~/store/personalProject';
import { chatKnowledgeChoice } from '~/store/chatKnowledge';
import { chatAttachments } from '~/store/chatAttachments';
import useResumableCache from '~/hooks/SSE/cache';
import useAutoMcp from '~/hooks/Input/useAutoMcp';
import useTurnServices from '../services';

type ApprovalInputs = Omit<CodeApprovalModeInputs, 'codeEnvironmentMode'>;

const mockReadWorkspaceInputs = jest.fn<CodeWorkspaceInputs, []>();
const mockReadApprovalInputs = jest.fn<ApprovalInputs, []>();
const mockGetLatestConversation = jest.fn<TConversation | null, []>(() => null);
/** The comparison conversation each code hook was handed on the last render. */
const mockComparisons: { workspace?: unknown; approval?: unknown } = {};

let mockCanUseMcp = true;
jest.mock('~/hooks/Roles/useHasAccess', () => () => mockCanUseMcp);
jest.mock('react-router-dom', () => ({ useNavigate: () => jest.fn() }));
jest.mock('~/hooks/Files/useSetFilesToDelete', () => () => jest.fn());
jest.mock('~/hooks/Input/useUserKey', () => () => ({ getExpiry: jest.fn() }));
jest.mock('~/Providers/AgentsMapContext', () => ({ useAgentsMapContext: () => ({}) }));
jest.mock('~/hooks/Conversations/useGetConversation', () => () => mockGetLatestConversation);
/** Each render's reader closes over that render's values, as the real hooks' readers do, so an
 *  adapter holding a reader from an earlier render keeps returning the earlier values. */
jest.mock('~/hooks/Agents/useCodeWorkspace', () => (_conversation: unknown, added: unknown) => {
  mockComparisons.workspace = added;
  const rendered = mockReadWorkspaceInputs();
  return { mode: undefined, readInputs: () => rendered };
});
jest.mock('~/hooks/Agents/useCodeApprovalMode', () => (_conversation: unknown, added: unknown) => {
  mockComparisons.approval = added;
  const rendered = mockReadApprovalInputs();
  return { readInputs: () => rendered };
});

const queryClient = new QueryClient({
  defaultOptions: { queries: { cacheTime: 0, retry: false } },
});
let settings = defaultChatSettings;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <ChatSettingsContext.Provider value={settings}>{children}</ChatSettingsContext.Provider>
  </QueryClientProvider>
);

const conversation = (overrides: Partial<TConversation>): TConversation => ({
  conversationId: 'new',
  endpoint: null,
  title: 'Code',
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
  ...overrides,
});

const workspace = (conversationId: string): CodeWorkspaceInputs => ({
  conversation: conversation({ conversationId }),
  canRunCode: false,
  configurationLoaded: true,
  recoveryPending: false,
  replacingDecision: false,
  statuses: {},
  getPreferredWorkspace: () => undefined,
});

const approval = (conversationId: string): ApprovalInputs => ({
  conversation: conversation({ conversationId }),
  reachable: { agents: [], complete: true },
});

const firstWorkspace = workspace('first');
const firstApproval = approval('first');
const secondWorkspace = workspace('second');
const secondApproval = approval('second');

describe('useTurnServices readCodeInputs', () => {
  beforeEach(() => {
    settings = defaultChatSettings;
    queryClient.clear();
    queryClient.setQueryData([QueryKeys.endpoints], {
      [EModelEndpoint.openAI]: {},
      [EModelEndpoint.agents]: {},
    });
    mockReadWorkspaceInputs.mockReturnValue(firstWorkspace);
    mockReadApprovalInputs.mockReturnValue(firstApproval);
    mockGetLatestConversation.mockReturnValue(null);
  });

  it('hands the request to the primary enterprise composer once and refuses a changed identity', () => {
    const user = {
      id: 'alice',
      username: 'a',
      email: 'a@example.test',
      name: 'a',
      avatar: '',
      role: 'USER',
      provider: 'openid',
      createdAt: '',
      updatedAt: '',
    };
    settings = { ...settings, auth: { user } };
    const store = getDefaultStore();
    const request = { id: 'private', files: [{ id: 'entry', version: 'v1' }] };
    const primary = renderHook(() => useTurnServices({ index: 0, conversation: null }), {
      wrapper,
    });
    const extra = renderHook(() => useTurnServices({ index: 1, conversation: null }), { wrapper });
    store.set(personalProjectChoice, { viewer: user.id, request });
    expect(primary.result.current.readPersonalSelection?.()).toBeNull();
    queryClient.setQueryData([QueryKeys.startupConfig, true, 'default'], {
      mtWebChatHarness: true,
    });
    expect(extra.result.current.readPersonalSelection?.()).toBeUndefined();
    expect(primary.result.current.readPersonalSelection?.()).toEqual(request);
    store.set(personalProjectChoice, { viewer: 'bob', request });
    expect(primary.result.current.readPersonalSelection?.()).toBeNull();
    primary.result.current.clearPersonalSelection?.();
    expect(store.get(personalProjectChoice)).toBeNull();
  });

  it.each([false, true, undefined])(
    'checks configuration readiness when loaded is %s',
    (loaded) => {
      settings = { ...settings, config: { ...settings.config, loaded } };
      const { result } = renderHook(() => useTurnServices({ index: 0, conversation: null }), {
        wrapper,
      });
      const submitted = conversation({ endpoint: EModelEndpoint.openAI, model: 'gpt-5' });

      expect(result.current.canSubmit?.(submitted)).toBe(loaded !== false);
      expect(result.current.readCodeInputs().workspace).toBe(firstWorkspace);
    },
  );

  it("keeps the model main chat is compared with out of any other pane's turns", () => {
    /** A comparison agent that has not loaded: main chat waits for it, a side pane does not. */
    const comparison = conversation({ endpoint: EModelEndpoint.agents, agent_id: 'agent_compare' });
    settings = { ...settings, addedConversation: comparison };
    const submitted = conversation({ endpoint: EModelEndpoint.openAI, model: 'gpt-5' });

    const main = renderHook(() => useTurnServices({ index: 0, conversation: submitted }), {
      wrapper,
    });
    expect(main.result.current.canSubmit?.(submitted)).toBe(false);
    expect(mockComparisons).toEqual({ workspace: comparison, approval: comparison });

    const side = renderHook(() => useTurnServices({ index: 3, conversation: submitted }), {
      wrapper,
    });
    expect(side.result.current.canSubmit?.(submitted)).toBe(true);
    expect(mockComparisons).toEqual({ workspace: null, approval: null });
  });

  it("sends another pane's turns as temporary when its conversation is, not when main chat is", () => {
    /** The page's setting follows the conversation main chat shows: here, a temporary one. */
    settings = { ...settings, isTemporary: true };
    const saved = conversation({ conversationId: 'saved', isTemporary: false });
    const turns = (index: number, held: TConversation) =>
      renderHook(() => useTurnServices({ index, conversation: held }), { wrapper }).result.current;

    expect(turns(0, saved).isTemporary).toBe(true);
    expect(turns(3, saved).isTemporary).toBe(false);

    /** And the other way round: a temporary conversation beside a saved one stays temporary. */
    settings = { ...settings, isTemporary: false };
    const temporary = conversation({ conversationId: 'temporary', isTemporary: true });
    expect(turns(0, saved).isTemporary).toBe(false);
    expect(turns(3, temporary).isTemporary).toBe(true);
    /** A record from before the flag was stored carries only its deadline. */
    const legacy = conversation({
      conversationId: 'legacy',
      expiredAt: '2026-12-01T00:00:00.000Z',
    });
    expect(turns(3, legacy).isTemporary).toBe(true);

    /** A deployment that keeps nothing makes every pane's turns temporary. */
    settings = {
      ...settings,
      config: { ...settings.config, retentionMode: RetentionMode.EPHEMERAL },
    };
    expect(turns(3, saved).isTemporary).toBe(true);
  });

  it('checks the submitted target against current query data, not the rendered conversation', () => {
    const rendered = conversation({ endpoint: EModelEndpoint.openAI, model: 'gpt-5' });
    const submitted = conversation({ endpoint: EModelEndpoint.agents, agent_id: 'agent_primary' });
    const { result } = renderHook(() => useTurnServices({ index: 0, conversation: rendered }), {
      wrapper,
    });
    const canSubmit = result.current.canSubmit;

    expect(canSubmit?.(null)).toBe(false);
    expect(canSubmit?.(rendered)).toBe(true);
    expect(canSubmit?.(submitted)).toBe(false);
    queryClient.setQueryData([QueryKeys.agent, 'agent_primary'], { id: 'agent_primary' });
    expect(canSubmit?.(submitted)).toBe(true);
    queryClient.removeQueries([QueryKeys.endpoints]);
    expect(canSubmit?.(submitted)).toBe(false);
  });

  it('reads current configuration and added targets through an earlier adapter', () => {
    const submitted = conversation({ endpoint: EModelEndpoint.openAI, model: 'gpt-5' });
    const added = conversation({ endpoint: EModelEndpoint.agents, agent_id: 'agent_added' });
    const { result, rerender } = renderHook(
      () => useTurnServices({ index: 0, conversation: submitted }),
      { wrapper },
    );
    const canSubmit = result.current.canSubmit;
    expect(canSubmit?.(submitted)).toBe(true);

    settings = { ...settings, config: { ...settings.config, loaded: false } };
    rerender();
    expect(canSubmit?.(submitted)).toBe(false);

    settings = {
      ...settings,
      config: { ...settings.config, loaded: true },
      addedConversation: added,
    };
    rerender();
    expect(canSubmit?.(submitted)).toBe(false);
    queryClient.setQueryData([QueryKeys.agent, 'agent_added'], { id: 'agent_added' });
    expect(canSubmit?.(submitted)).toBe(true);

    settings = { ...settings, addedConversation: { ...added, agent_id: 'agent_other' } };
    rerender();
    expect(canSubmit?.(submitted)).toBe(false);

    settings = { ...settings, addedConversation: null };
    rerender();
    expect(canSubmit?.(submitted)).toBe(true);
  });

  it('reads the newest render through an adapter captured from the first', () => {
    const { result, rerender } = renderHook(
      () => useTurnServices({ index: 0, conversation: null }),
      { wrapper },
    );
    const first = result.current;
    expect(first.readCodeInputs().workspace).toBe(firstWorkspace);
    expect(first.readCodeInputs().approval).toBe(firstApproval);

    mockReadWorkspaceInputs.mockReturnValue(secondWorkspace);
    mockReadApprovalInputs.mockReturnValue(secondApproval);
    rerender();

    const inputs = first.readCodeInputs();
    expect(inputs.workspace).toBe(secondWorkspace);
    expect(inputs.approval).toBe(secondApproval);
  });

  it('reads the pane conversation when called, without a rerender', () => {
    const { result } = renderHook(() => useTurnServices({ index: 0, conversation: null }), {
      wrapper,
    });
    expect(result.current.readCodeInputs().latest).toBeNull();

    const latest = conversation({ conversationId: 'later', codeApprovalMode: 'acceptEdits' });
    mockGetLatestConversation.mockReturnValue(latest);
    expect(result.current.readCodeInputs().latest).toBe(latest);
  });
});

describe('MCP selections on a submitted turn', () => {
  const endpoint = 'MT Models' as EModelEndpoint;
  const target = conversation({ endpoint, model: 'model' });
  const user = {
    id: 'selection',
    username: 'test',
    email: 'test@example.test',
    name: 'Test',
    avatar: '',
    role: 'USER',
    provider: 'openid',
    createdAt: '',
    updatedAt: '',
  };
  const store = getDefaultStore();
  beforeEach(() => {
    mockCanUseMcp = true;
    store.set(personalProjectChoice, null);
    settings = { ...defaultChatSettings, auth: { user }, mcpMode: chatMcpMode(true, true) };
  });

  it.each(['new', 'bound'])('consumes only a deliberate one-turn knowledge pick for %s', (key) => {
    const chat = conversation({
      conversationId: key,
      endpoint: 'MT Models' as EModelEndpoint,
      ...(key === 'bound' && { mtKnowledgeChat: true }),
    });
    settings = {
      ...settings,
      knowledgeChat: true,
      mcpMode: 'off',
      getEphemeralAgent: () => ({ mcp: ['mt_knowledge', 'other'], autoMcp: true }),
    };
    const { result } = renderHook(() => useTurnServices({ index: 0, conversation: chat }), {
      wrapper,
    });
    const read = () => result.current.getEphemeralAgent(key);
    expect(read()).toEqual({ autoMcp: false });
    store.set(chatKnowledgeChoice, JSON.stringify(['another', key]));
    expect(read()).toEqual({ autoMcp: false });
    store.set(chatKnowledgeChoice, JSON.stringify([user.id, key]));
    const batch = { viewer: user.id, conversation: key, items: [{ id: 'one' }] };
    store.set(chatAttachments, batch as never);
    expect(read()).toEqual({ autoMcp: false });
    store.set(chatAttachments, { ...batch, conversation: 'elsewhere' } as never);
    expect(read()?.mcp).toEqual(['mt_knowledge']);
    store.set(chatAttachments, { ...batch, viewer: 'another' } as never);
    const picked = read();
    store.set(chatAttachments, null);
    expect(picked).toEqual({ autoMcp: false, mcp: ['mt_knowledge'] });
    act(() => store.set(launchedConversationFamily(0), chat));
    expect(read()).toEqual({ autoMcp: false });
    expect(picked).toEqual({ autoMcp: false, mcp: ['mt_knowledge'] });
  });

  it('carries the mode into the outgoing request and preserves the in-flight snapshot', () => {
    const unregister = registerComposerDraft(0, 'new', 'draft');
    const launch = { conversationId: null, endpoint };
    const { result, rerender } = renderHook(
      (id: string) => ({
        menu: useAutoMcp(id, user.id, settings.mcpMode!, false),
        turns: useTurnServices({
          index: 0,
          conversation: {
            ...target,
            conversationId: id,
            mtKnowledgeChat: id === 'new' ? undefined : true,
          },
        }),
      }),
      { wrapper, initialProps: 'new' },
    );
    let ephemeralAgent: TEphemeralAgent | null = null;
    act(() => {
      ephemeralAgent = result.current.turns.getEphemeralAgent('new');
    });
    const submission = {
      conversation: launch,
      endpointOption: { endpoint, model: 'model' },
      isTemporary: false,
      messages: [],
      userMessage: {
        text: 'hello',
        isCreatedByUser: true,
        messageId: 'hello',
        conversationId: null,
        parentMessageId: null,
      },
      ephemeralAgent,
    };
    expect(result.current.menu.enabled).toBe(true);
    expect(createPayload(submission).payload.ephemeralAgent).toEqual({ autoMcp: true });
    act(() => store.set(launchedConversationFamily(0), launch));
    act(() => result.current.menu.setEnabled(false));
    act(() => {
      expect(adoptComposerConversation(launch, 'assigned', 0)).toBe(true);
    });
    unregister();
    act(() => store.set(autoMcpPreference(user.id), true));
    rerender('assigned');
    expect(result.current.menu.enabled).toBe(false);
    expect(result.current.turns.getEphemeralAgent('assigned')?.autoMcp).toBe(false);
    expect(createPayload(submission).payload.ephemeralAgent).toEqual({ autoMcp: true });
  });

  it('matches the fresh, manual, explicit and disabled menu without mutating the template', () => {
    const template: TEphemeralAgent = { skills: false };
    const first = { ...user, id: 'fresh' };
    settings = { ...settings, auth: { user: first }, getEphemeralAgent: () => template };
    const { result, rerender } = renderHook(
      () => ({
        menu: useAutoMcp(
          'new',
          settings.auth.user?.id,
          settings.mcpMode!,
          !!useAtomValue(manualMcp(settings.auth.user!.id, 'new', false))?.length,
        ),
        turns: useTurnServices({ index: 0, conversation: target }),
      }),
      { wrapper },
    );
    const read = (): TEphemeralAgent | null => {
      let sent: TEphemeralAgent | null = null;
      act(() => {
        sent = result.current.turns.getEphemeralAgent('new');
      });
      return sent;
    };
    expect(result.current.menu.enabled).toBe(true);
    expect(read()).toEqual({ skills: false, autoMcp: true });
    expect(localStorage.getItem('mt:auto-mcp:fresh')).toBeNull();
    template.mcp = ['foreign'];
    act(() => store.set(manualMcp(first.id, 'new', false), ['manual']));
    expect(result.current.menu.enabled).toBe(false);
    expect(read()).toEqual({ skills: false, mcp: ['manual'], autoMcp: false });
    act(() => result.current.menu.setEnabled(true));
    const sent = read();
    expect(sent).toEqual({ skills: false, autoMcp: true });
    expect(template.mcp).toEqual(['foreign']);
    act(() => result.current.menu.setEnabled(false));
    expect(read()).toEqual({ skills: false, mcp: ['manual'], autoMcp: false });
    expect(sent).toEqual({ skills: false, autoMcp: true });
    template.mcp = ['foreign'];
    settings = { ...settings, auth: { user: { ...user, id: 'next' } } };
    rerender();
    expect(read()).toEqual({ skills: false, autoMcp: true });
    expect(localStorage.getItem('mt:auto-mcp:next')).toBeNull();
    settings = { ...settings, auth: { user: first } };
    rerender();
    expect(read()).toEqual({ skills: false, autoMcp: false, mcp: ['manual'] });
  });

  it.each(['on-demand', 'opt-in'] as const)('enforces the same target boundary for %s', (mode) => {
    settings = {
      ...settings,
      mcpMode: mode,
      getEphemeralAgent: () => ({ mcp: ['remembered'], autoMcp: true }),
    };
    store.set(autoMcpPreference(user.id), true);
    const { result, rerender } = renderHook(
      (chat: TConversation) => useTurnServices({ index: 0, conversation: chat }),
      { wrapper, initialProps: target },
    );
    const read = (id = 'new') => result.current.getEphemeralAgent(id);
    expect(read()).toEqual({ autoMcp: true });
    expect(read('different')).toEqual({ autoMcp: false });
    for (const fields of [
      { endpoint: EModelEndpoint.openAI },
      { model: '' },
      { isTemporary: true },
      { spec: 'locked' },
      { agent_id: 'agent_saved' },
      { assistant_id: 'saved' },
      { chatProjectId: 'project' },
      { mtAttachmentChat: true },
      { mtProjectChat: true },
      { conversationId: 'unmarked' },
    ] as const) {
      const chat = { ...target, ...fields };
      rerender(chat);
      expect(read(chat.conversationId!)).toEqual({ autoMcp: false });
    }
    rerender({ ...target, conversationId: 'marked', mtKnowledgeChat: true });
    expect(read('marked')).toEqual({ autoMcp: true });
    settings = { ...settings, addedConversation: target };
    rerender(target);
    expect(read()).toEqual({ autoMcp: false });
    settings = { ...settings, addedConversation: null, isTemporary: true };
    rerender(target);
    expect(read()).toEqual({ autoMcp: false });
    settings = { ...settings, isTemporary: false };
    rerender(target);
    window.history.pushState({}, '', '/c/new?projectId=123456789012345678901234');
    try {
      expect(read()).toEqual({ autoMcp: false });
    } finally {
      window.history.replaceState({}, '', '/');
    }
    expect(read()).toEqual({ autoMcp: true });
    settings = { ...settings, auth: {} };
    rerender(target);
    expect(read()).toEqual({ autoMcp: false });
  });

  it('retains an explicit opt-in without sending it to the off-only entry, then restores it', () => {
    store.set(autoMcpPreference(user.id), true);
    settings = {
      ...settings,
      mcpMode: chatMcpMode(true),
      getEphemeralAgent: () => ({ mcp: ['manual'], skills: false }),
    };
    const { result, rerender } = renderHook(
      () => useTurnServices({ index: 0, conversation: target }),
      { wrapper },
    );
    expect(result.current.getEphemeralAgent('new')).toEqual({ skills: false, autoMcp: false });
    expect(store.get(autoMcpConversation(user.id + ':new'))).toBeNull();
    settings = { ...settings, mcpMode: chatMcpMode(false) };
    rerender();
    expect(result.current.getEphemeralAgent('new')?.autoMcp).toBe(true);
    store.set(autoMcpPreference(user.id), false);
    expect(result.current.getEphemeralAgent('new')).toEqual({
      mcp: ['manual'],
      skills: false,
      autoMcp: false,
    });
  });

  it('keeps independent manual choices usable outside the comparison pane', () => {
    settings = { ...settings, mcpMode: 'legacy', getEphemeralAgent: () => ({ mcp: ['manual'] }) };
    const { result } = renderHook(() => useTurnServices({ index: 3, conversation: target }), {
      wrapper,
    });
    expect(result.current.getEphemeralAgent('new')).toEqual({ mcp: ['manual'], autoMcp: false });
  });

  it('excludes unready, denied, private, fixed and non-primary targets', () => {
    store.set(autoMcpPreference(user.id), true);
    settings = {
      ...settings,
      config: {
        ...settings.config,
        modelSpecs: [
          {
            name: 'hidden',
            label: 'Hidden',
            hideBadgeRow: true,
            preset: { endpoint: EModelEndpoint.openAI },
          },
          {
            name: 'fixed',
            label: 'Locked',
            showInMenu: false,
            preset: { endpoint: EModelEndpoint.openAI },
          },
        ],
      },
    };
    const { result, rerender } = renderHook(
      ({ index, convo }) => useTurnServices({ index, conversation: convo }),
      { wrapper, initialProps: { index: 0, convo: target } },
    );
    for (const override of [
      { spec: 'missing' },
      { spec: 'hidden' },
      { spec: 'fixed' },
      { agent_id: 'agent_saved' },
      { assistant_id: 'assistant' },
      { mtAttachmentChat: true },
      { mtProjectChat: true },
    ] as const) {
      rerender({ index: 0, convo: { ...target, ...override } });
      expect(result.current.getEphemeralAgent('new')?.autoMcp).not.toBe(true);
    }
    rerender({ index: 1, convo: target });
    expect(result.current.getEphemeralAgent('new')?.autoMcp).not.toBe(true);
    mockCanUseMcp = false;
    rerender({ index: 0, convo: target });
    expect(result.current.getEphemeralAgent('new')?.autoMcp).not.toBe(true);
    mockCanUseMcp = true;
    rerender({ index: 0, convo: target });
    expect(result.current.getEphemeralAgent('new')?.autoMcp).toBe(true);
  });

  it('scopes private-input MCP suppression to the matching viewer and conversation', () => {
    store.set(autoMcpPreference(user.id), true);
    settings = { ...settings, mcpMode: chatMcpMode(true, true) };
    const convoA = { ...target, conversationId: 'convo-a', mtKnowledgeChat: true } as const;

    // Stale personalProjectChoice from another viewer or another conversation must NOT suppress convo-a
    store.set(personalProjectChoice, {
      viewer: 'other-user',
      conversation: 'convo-a',
      request: { project: 'p1', revision: 'r1', selection: [] },
    } as never);
    const { result, rerender } = renderHook(
      ({ convo }) => useTurnServices({ index: 0, conversation: convo }),
      { wrapper, initialProps: { convo: convoA } },
    );
    expect(result.current.getEphemeralAgent('convo-a')?.autoMcp).toBe(true);

    store.set(personalProjectChoice, {
      viewer: user.id,
      conversation: 'other-convo',
      request: { project: 'p1', revision: 'r1', selection: [] },
    } as never);
    rerender({ convo: convoA });
    expect(result.current.getEphemeralAgent('convo-a')?.autoMcp).toBe(true);

    // Matching viewer + conversation DOES suppress MCP
    store.set(personalProjectChoice, {
      viewer: user.id,
      conversation: 'convo-a',
      request: { project: 'p1', revision: 'r1', selection: [] },
    } as never);
    rerender({ convo: convoA });
    expect(result.current.getEphemeralAgent('convo-a')?.autoMcp).not.toBe(true);
    store.set(personalProjectChoice, null);

    // Stale chatAttachments from another conversation must NOT suppress convo-a
    store.set(chatAttachments, {
      viewer: user.id,
      conversation: 'other-convo',
      items: [{ id: 'f1' }],
      clear: jest.fn(),
    } as never);
    rerender({ convo: convoA });
    expect(result.current.getEphemeralAgent('convo-a')?.autoMcp).toBe(true);

    // Matching viewer + conversation chatAttachments DOES suppress MCP
    store.set(chatAttachments, {
      viewer: user.id,
      conversation: 'convo-a',
      items: [{ id: 'f1' }],
      clear: jest.fn(),
    } as never);
    rerender({ convo: convoA });
    expect(result.current.getEphemeralAgent('convo-a')?.autoMcp).not.toBe(true);
    store.set(chatAttachments, null);
  });

  it('never sends unowned picks or silently substitutes discovery', () => {
    const id = 'upgrading';
    localStorage.setItem('LAST_MCP_new', '["legacy"]');
    try {
      settings = {
        ...settings,
        auth: { user: { ...user, id } },
        getEphemeralAgent: () => ({ mcp: ['legacy'], autoMcp: true }),
      };
      const { result } = renderHook(() => useTurnServices({ index: 0, conversation: target }), {
        wrapper,
      });
      const read = () => result.current.getEphemeralAgent('new');
      expect(read()).toEqual({ autoMcp: false });
      expect(localStorage.getItem('mt:auto-mcp:upgrading')).toBeNull();
      store.set(manualMcp(id, 'new', false), ['mine']);
      expect(read()).toEqual({ autoMcp: false, mcp: ['mine'] });
      expect(localStorage.getItem('LAST_MCP_new')).toBe('["legacy"]');
    } finally {
      localStorage.removeItem('LAST_MCP_new');
    }
  });

  const launches = [
    'assigned',
    'superseded',
    'account',
    'route',
    'reset',
    'existing',
    'saved',
    'cleared',
    'restricted',
  ];
  it.each([
    ...launches.map((scenario) => ['stream', scenario]),
    ...[...launches, 'foreign', 'unmarked', 'attachment'].map((scenario) => ['settled', scenario]),
  ])('binds a private first turn to its own %s acknowledgement only (%s)', (pathway, scenario) => {
    const id = 'private-' + pathway + '-' + scenario;
    const key = 'answer-' + scenario;
    settings = { ...settings, auth: { user: { ...user, id } } };
    const launch = { conversationId: null, endpoint };
    const next = autoMcpConversation(id + ':' + key);
    const manual = manualMcp(id, key, false);
    const source = manualMcp(id, 'new', false);
    store.set(source, ['mt_knowledge']);
    if (scenario === 'restricted') settings = { ...settings, isTemporary: true };
    const { result, rerender } = renderHook(
      () => ({
        turns: useTurnServices({ index: 0, conversation: target }),
        cache: useResumableCache(() => []),
      }),
      { wrapper },
    );
    expect(captureComposerDraft(0, 'new').registered).toBe(false);
    const submission = {
      conversation: launch,
      endpointOption: { endpoint, model: 'model' },
      messages: [],
      isTemporary: !!settings.isTemporary,
      userMessage: {
        text: 'hello',
        isCreatedByUser: true,
        messageId: 'first',
        conversationId: null,
        parentMessageId: null,
      },
      ephemeralAgent: result.current.turns.getEphemeralAgent('new'),
    };
    act(() => store.set(launchedConversationFamily(0), launch));
    const cache = result.current.cache;
    const ack = (conversationId: string, turn: typeof submission) => {
      if (pathway === 'stream') {
        cache.addOptimisticConversation(conversationId, turn);
      } else {
        cache.adoptSettledConversation?.(turn.conversation, {
          ...target,
          conversationId,
          user: scenario === 'foreign' ? 'other' : id,
          mtKnowledgeChat: scenario === 'unmarked' ? undefined : true,
          mtAttachmentChat: scenario === 'attachment' ? true : undefined,
        });
      }
    };
    const path = window.location.pathname + window.location.search;
    if (scenario === 'superseded') {
      act(() => store.set(launchedConversationFamily(0), { ...launch }));
    } else if (scenario === 'account') {
      settings = { ...settings, auth: { user: { ...user, id: 'other' } } };
      rerender();
    } else if (scenario === 'reset') {
      renewNewConversationDraftToken(0);
    } else if (scenario === 'route') {
      window.history.replaceState({}, '', '/c/another');
    } else if (scenario === 'existing') {
      store.set(next, true);
      store.set(manual, ['previous']);
    } else if (scenario === 'saved' || scenario === 'cleared') {
      // A retried start may resolve to a saved chat before its menu has mounted.
      store.set(manual, scenario === 'saved' ? ['previous'] : []);
    }
    try {
      act(() => {
        ack('unrelated', { ...submission, conversation: { ...launch } });
        ack(key, submission);
      });
    } finally {
      if (scenario === 'route') window.history.replaceState({}, '', path);
    }
    expect(store.get(autoMcpConversation(id + ':unrelated'))).toBeNull();
    expect(store.get(autoMcpConversation('other:' + key))).toBeNull();
    if (scenario === 'assigned') {
      expect(store.get(next)).toBe(false);
      expect(store.get(manual)).toEqual(['mt_knowledge']);
      store.set(manual, []);
      act(() => {
        ack(key, submission);
        ack('retry', submission);
      });
      expect(store.get(manual)).toEqual([]);
      expect(store.get(autoMcpConversation(id + ':retry'))).toBeNull();
    } else if (scenario === 'existing') {
      expect(store.get(next)).toBe(true);
      expect(store.get(manual)).toEqual(['previous']);
    } else {
      expect(store.get(next)).toBeNull();
      expect(store.get(manual)).toEqual(scenario === 'saved' ? ['previous'] : []);
    }
    expect(store.get(source)).toEqual(['mt_knowledge']);
    expect(localStorage.getItem('mt:auto-mcp:' + id)).toBeNull();
    expect(captureComposerDraft(0, 'new').registered).toBe(false);
  });

  it.each(['menu', 'send'] as const)(
    'keeps restored manual chat off after clearing its last pick (%s first)',
    (first) => {
      const id = 'restored-' + first;
      const key = 'assigned-' + first;
      const chat: TConversation = { ...target, conversationId: key, mtKnowledgeChat: true };
      settings = { ...settings, auth: { user: { ...user, id } } };
      const picks = manualMcp(id, key, false);
      store.set(picks, ['mt_knowledge']);
      const { result } = renderHook(() => useTurnServices({ index: 0, conversation: chat }), {
        wrapper,
      });
      const read = () => result.current.getEphemeralAgent(key);
      if (first === 'send') {
        expect(read()).toEqual({ autoMcp: false, mcp: ['mt_knowledge'] });
      }
      const menu = renderHook(
        () => useAutoMcp(key, id, settings.mcpMode!, !!useAtomValue(picks)?.length),
        { wrapper },
      );
      expect(menu.result.current.enabled).toBe(false);
      act(() => store.set(picks, []));
      const ephemeralAgent = read();
      const { payload } = createPayload({
        conversation: chat,
        endpointOption: { endpoint, model: 'model' },
        isTemporary: false,
        messages: [],
        userMessage: {
          text: 'follow up',
          isCreatedByUser: true,
          messageId: 'next',
          conversationId: key,
          parentMessageId: 'answer',
        },
        ephemeralAgent,
      });
      expect([menu.result.current.enabled, ephemeralAgent, payload.ephemeralAgent]).toEqual([
        false,
        { autoMcp: false },
        { autoMcp: false },
      ]);
      expect(store.get(autoMcpConversation(id + ':' + key))).toBe(false);
      expect(localStorage.getItem('mt:auto-mcp:' + id)).toBeNull();
    },
  );

  it('snapshots manual-initial /c/new conversations as autoMcp=false without writing localStorage', () => {
    const freshId = 'fresh-manual-user';
    const storageKey = `mt:auto-mcp:${freshId}`;
    localStorage.removeItem(storageKey);
    store.set(autoMcpConversation(`${freshId}:new`), null);
    store.set(autoMcpConversation(`${freshId}:assigned-manual`), null);

    let agentState: TEphemeralAgent = { mcp: ['erp_mcp'] };
    store.set(manualMcp(freshId, 'new', false), ['erp_mcp']);
    settings = {
      ...settings,
      auth: { ...settings.auth, user: { ...user, id: freshId } },
      mcpMode: chatMcpMode(true, true),
      getEphemeralAgent: () => agentState,
    };

    const { result, rerender } = renderHook(
      (chat: TConversation) => useTurnServices({ index: 0, conversation: chat }),
      { wrapper, initialProps: target },
    );
    const draft = registerComposerDraft(0, 'new', 'draft');
    const launch = { conversationId: null, endpoint };
    // Launch /c/new with manual MCP selected
    expect(result.current.getEphemeralAgent('new')).toEqual({
      mcp: ['erp_mcp'],
      autoMcp: false,
    });
    // Snapshot stored false (not undefined) and localStorage remains untouched
    expect(store.get(autoMcpConversation(`${freshId}:new`))).toBe(false);
    expect(localStorage.getItem(storageKey)).toBeNull();

    // Assign conversation id and then clear manual mcp -> must stay false mid-conversation
    act(() => {
      store.set(launchedConversationFamily(0), launch);
    });
    act(() => {
      expect(adoptComposerConversation(launch, 'assigned-manual', 0)).toBe(true);
    });
    expect(store.get(autoMcpConversation(`${freshId}:assigned-manual`))).toBe(false);
    const assigned = manualMcp(freshId, 'assigned-manual', false);
    expect(store.get(assigned)).toEqual(['erp_mcp']);
    store.set(assigned, []);
    expect(store.get(manualMcp(freshId, 'new', false))).toEqual(['erp_mcp']);
    agentState = {};
    rerender({ ...target, conversationId: 'assigned-manual', mtKnowledgeChat: true });
    expect(result.current.getEphemeralAgent('assigned-manual')?.autoMcp).toBe(false);
    expect(localStorage.getItem(storageKey)).toBeNull();
    draft();
  });
});
