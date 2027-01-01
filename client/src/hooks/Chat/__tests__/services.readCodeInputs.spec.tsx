import { getDefaultStore } from 'jotai';
import { act, renderHook } from '@testing-library/react';
import { launchedConversationFamily } from '@librechat/chat/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys, RetentionMode, EModelEndpoint, createPayload } from 'librechat-data-provider';
import type { CodeApprovalModeInputs, CodeWorkspaceInputs } from '@librechat/chat';
import type { TConversation, TEphemeralAgent } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import { autoMcpPreference, autoMcpConversation, chatMcpMode } from '~/store/autoMcp';
import { registerComposerDraft, adoptComposerConversation } from '~/utils/drafts';
import { personalProjectChoice } from '~/store/personalProject';
import { chatKnowledgeChoice } from '~/store/chatKnowledge';
import { chatAttachments } from '~/store/chatAttachments';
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
  const target = conversation({ endpoint: EModelEndpoint.openAI });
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
    settings = { ...defaultChatSettings, auth: { user }, mcpMode: 'on-demand' };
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
    const launch = { conversationId: null, endpoint: EModelEndpoint.openAI };
    const { result, rerender } = renderHook(
      (id: string) => ({
        menu: useAutoMcp(id, user.id, 'on-demand', false),
        turns: useTurnServices({ index: 0, conversation: { ...target, conversationId: id } }),
      }),
      { wrapper, initialProps: 'new' },
    );
    let ephemeralAgent: TEphemeralAgent | null = null;
    act(() => {
      ephemeralAgent = result.current.turns.getEphemeralAgent('new');
    });
    const submission = {
      conversation: launch,
      endpointOption: { endpoint: EModelEndpoint.openAI },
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
    settings = { ...settings, mcpMode: 'on-demand' };
    const convoA = { ...target, conversationId: 'convo-a' };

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

  it('snapshots manual-initial /c/new conversations as autoMcp=false without writing localStorage', () => {
    const freshId = 'fresh-manual-user';
    const storageKey = `mt:auto-mcp:${freshId}`;
    localStorage.removeItem(storageKey);
    store.set(autoMcpConversation(`${freshId}:new`), null);
    store.set(autoMcpConversation(`${freshId}:assigned-manual`), null);

    let agentState: TEphemeralAgent = { mcp: ['erp_mcp'] };
    settings = {
      ...settings,
      auth: { ...settings.auth, user: { ...user, id: freshId } },
      mcpMode: 'on-demand',
      getEphemeralAgent: () => agentState,
    };

    const { result } = renderHook(() => useTurnServices({ index: 0, conversation: target }), {
      wrapper,
    });
    const draft = registerComposerDraft(0, 'new', 'draft');
    const launch = { conversationId: null, endpoint: EModelEndpoint.openAI };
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
    agentState = {};
    expect(result.current.getEphemeralAgent('assigned-manual')?.autoMcp).toBe(false);
    expect(localStorage.getItem(storageKey)).toBeNull();
    draft();
  });
});
