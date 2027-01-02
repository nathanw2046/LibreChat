import React from 'react';
import { RecoilRoot } from 'recoil';
import { renderHook, act } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { pendingManualSkillsByConvoId } from '@librechat/chat/react';
import { ArtifactModes, PermissionTypes, EModelEndpoint } from 'librechat-data-provider';
import type { MCPConnectionView } from '~/hooks/MCP/connection';
import type { McpMode } from '~/store/autoMcp';
import { personalProjectChoice } from '~/store/personalProject';
import { getMCPConnectionView } from '~/hooks/MCP/connection';
import { chatAttachments } from '~/store/chatAttachments';
import usePaletteEntries from '../usePaletteEntries';
import { chatMcpMode } from '~/store/autoMcp';

/**
 * What the palette is offered, before it decides how to draw it. Every row here
 * is gated twice (by a permission and by an agent capability) and a row that
 * appears without both is a tool the user cannot actually use.
 */

let mockMode: McpMode;
let mockKnowledge: boolean;
let mockTemporary = false;
let mockComparing = false;
jest.mock('~/Providers/ChatSettingsContext', () => ({
  useChatSettings: () => ({
    mcpMode: mockMode,
    knowledgeChat: mockKnowledge,
    isTemporary: mockTemporary,
    addedConversation: mockComparing ? {} : null,
    config: {},
  }),
}));

let mockPermissions: Record<string, boolean>;
let mockMemoryAccess: boolean;
let mockCapabilities: Record<string, boolean>;
let mockContext: Record<string, unknown> | null;
let mockSkills: Array<Record<string, unknown>>;
let mockAgentsMap: Record<string, Record<string, unknown>>;
let mockSkillsActive: boolean;
let mockUser: { id?: string; personalization?: { memories?: boolean } } | undefined;
let mockSkillsQuery: Record<string, unknown>;
let mockSkillsQueryEnabled: boolean | undefined;

jest.mock('~/hooks', () => ({
  useHasAccess: ({ permissionType }: { permissionType: string }) =>
    mockPermissions[permissionType] ?? false,
  useHasMemoryAccess: () => mockMemoryAccess,
  useAuthContext: () => ({ user: mockUser }),
  useAgentCapabilities: () => mockCapabilities,
  /* The real popover filter is used here, and it drops anything the user
     cannot invoke or that is not active for them. */
  useSkillActiveState: () => ({ isActive: () => mockSkillsActive }),
}));

jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => (key: string) => key,
}));

jest.mock('~/Providers', () => ({
  useBadgeRowContext: () => mockContext,
  useAgentsMapContext: () => mockAgentsMap,
}));

jest.mock('~/data-provider', () => ({
  useSkillsInfiniteQuery: (_params: unknown, options?: { enabled?: boolean }) => {
    mockSkillsQueryEnabled = options?.enabled;
    return mockSkillsQuery;
  },
}));

const toggle = (state: unknown, isPinned = false): ToggleFixture => ({
  toggleState: state,
  isPinned,
  debouncedChange: jest.fn(),
  setIsPinned: jest.fn(),
});

interface ServerFixture {
  serverName: string;
  config?: { title?: string; description?: string; iconPath?: string };
}

interface ToggleFixture {
  toggleState: unknown;
  isPinned: boolean;
  debouncedChange: jest.Mock;
  setIsPinned: jest.Mock;
}

interface ContextFixture {
  webSearch: ToggleFixture;
  codeInterpreter: ToggleFixture;
  artifacts: ToggleFixture;
  mcpServerManager: {
    selectableServers?: ServerFixture[];
    mcpValues: string[];
    toggleServerSelection: jest.Mock;
    connectionStatus?: Record<
      string,
      {
        connectionState: string;
        connectionStateSource?: string;
        authorizationState?: string;
        requiresOAuth?: boolean;
      }
    >;
    connectionViews?: Record<string, MCPConnectionView>;
    initializeServer?: jest.Mock;
    getServerStatusIconProps?: jest.Mock;
  };
  [key: string]: unknown;
}

const fullContext = (): ContextFixture => ({
  webSearch: toggle(false),
  codeInterpreter: toggle(false),
  fileSearch: toggle(false),
  skills: toggle(false),
  memory: toggle(false),
  artifacts: toggle(''),
  mcpServerManager: {
    selectableServers: [
      { serverName: 'github', config: { title: 'Github', description: 'Repos' } },
      { serverName: 'spotify', config: {} },
    ],
    mcpValues: [],
    toggleServerSelection: jest.fn(),
  },
  agentsConfig: { capabilities: [] },
});

const allPermissions = {
  [PermissionTypes.WEB_SEARCH]: true,
  [PermissionTypes.RUN_CODE]: true,
  [PermissionTypes.FILE_SEARCH]: true,
  [PermissionTypes.MCP_SERVERS]: true,
  [PermissionTypes.SKILLS]: true,
};

const allCapabilities = {
  codeEnabled: true,
  memoryEnabled: true,
  webSearchEnabled: true,
  artifactsEnabled: true,
  fileSearchEnabled: true,
  skillsEnabled: true,
};

/** A fresh Jotai store per render, so a skill staged by one test never reaches the next. */
const stagedWrapper = (skills: string[] = []) => {
  const jotaiStore = createStore();
  jotaiStore.set(pendingManualSkillsByConvoId('convo-1'), skills);
  return function StagedWrapper({ children }: { children: React.ReactNode }) {
    return (
      <JotaiProvider store={jotaiStore}>
        <RecoilRoot>{children}</RecoilRoot>
      </JotaiProvider>
    );
  };
};

const entries = (agentId?: string | null) =>
  renderHook(
    () =>
      usePaletteEntries({
        conversationId: 'convo-1',
        agentId,
        conversation: {
          conversationId: 'convo-1',
          mtKnowledgeChat: true,
          endpoint: 'MT Models' as EModelEndpoint,
          model: 'model',
          agent_id: agentId ?? undefined,
        },
      }),
    {
      wrapper: stagedWrapper(),
    },
  );

const keysOf = (result: { current: Array<{ key: string }> }) =>
  result.current.map((item) => item.key);

describe('usePaletteEntries', () => {
  beforeEach(() => {
    mockMode = 'legacy';
    mockKnowledge = false;
    mockTemporary = false;
    mockComparing = false;
    mockPermissions = { ...allPermissions };
    mockMemoryAccess = true;
    mockUser = { id: 'menu', personalization: { memories: true } };
    mockCapabilities = { ...allCapabilities };
    mockContext = fullContext();
    mockSkills = [];
    mockAgentsMap = {};
    mockSkillsActive = true;
    mockSkillsQuery = {
      get data() {
        return { pages: [{ skills: mockSkills }] };
      },
      isError: false,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: jest.fn(),
      refetch: jest.fn(),
    };
  });

  it('offers only currently usable knowledge, never preselecting a remembered or previous scope', () => {
    mockMode = 'off';
    const context = fullContext();
    mockContext = context;
    const manager = context.mcpServerManager;
    manager.mcpValues = ['mt_knowledge', 'github'];
    const { result, rerender } = renderHook(
      (id: string) =>
        usePaletteEntries({
          conversationId: id,
          conversation: {
            conversationId: id,
            endpoint: 'MT Models' as EModelEndpoint,
            ...(id === 'bound' && { mtKnowledgeChat: true }),
          },
        }),
      { wrapper: stagedWrapper(), initialProps: 'new' },
    );
    const rows = () => result.current.filter((row) => row.section === 'mcp');
    expect(rows()).toEqual([]);
    mockKnowledge = true;
    rerender('new');
    expect(rows()).toEqual([]);
    manager.selectableServers?.push({ serverName: 'mt_knowledge', config: { title: '知识库' } });
    manager.connectionViews = { mt_knowledge: { canUse: true, state: 'on_demand' } };
    mockContext = { ...context };
    rerender('new');
    expect(rows()).toMatchObject([{ label: '知识库', active: false, favoritable: false }]);
    act(() => rows()[0].onSelect());
    expect(rows()[0].active).toBe(true);
    expect(manager.toggleServerSelection).not.toHaveBeenCalled();
    rerender('plain');
    expect(rows()).toEqual([]);
    rerender('bound');
    expect(rows()[0].active).toBe(false);
    act(() => rows()[0].onSelect());
    expect(rows()[0].active).toBe(true);
    mockPermissions[PermissionTypes.MCP_SERVERS] = false;
    rerender('bound');
    expect(rows()).toEqual([]);
    mockPermissions[PermissionTypes.MCP_SERVERS] = true;
    rerender('bound');
    expect(rows()[0].active).toBe(false);
    manager.connectionViews.mt_knowledge.canUse = false;
    rerender('bound');
    expect(rows()).toEqual([]);
    const idle = {
      connectionState: 'disconnected',
      connectionStateSource: 'unobserved',
      authorizationState: 'not_required',
      requiresOAuth: false,
    } as const;
    manager.connectionStatus = { mt_knowledge: idle, github: idle };
    manager.connectionViews.mt_knowledge = getMCPConnectionView(idle);
    expect(manager.connectionViews.mt_knowledge).toMatchObject({ state: 'unknown', canUse: false });
    rerender('bound');
    expect(rows()).toMatchObject([{ key: 'mcp:mt_knowledge', active: false }]);
    manager.connectionStatus.mt_knowledge.authorizationState = 'needs_authorization';
    rerender('bound');
    expect(rows()).toEqual([]);
  });

  it('retries a failed catalog walk when the palette opens again', () => {
    const refetch = jest.fn();
    mockSkillsQuery = {
      data: undefined,
      isError: true,
      hasNextPage: true,
      isFetchingNextPage: false,
      fetchNextPage: jest.fn(),
      refetch,
    };
    const { rerender } = renderHook(
      ({ revision }) =>
        usePaletteEntries({
          conversationId: 'convo-1',
          catalogEnabled: true,
          catalogOpenRevision: revision,
        }),
      { wrapper: stagedWrapper(), initialProps: { revision: 1 } },
    );

    expect(refetch).not.toHaveBeenCalled();
    rerender({ revision: 2 });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('offers nothing before the badge row has a context to read', () => {
    mockContext = null;
    expect(keysOf(entries().result)).toEqual([]);
  });

  it('lists the built-in tools in a fixed order, servers last', () => {
    expect(keysOf(entries().result)).toEqual([
      'builtin:auto-mcp',
      'builtin:web_search',
      'builtin:execute_code',
      'builtin:file_search',
      'builtin:skills',
      'builtin:memory',
      'builtin:artifacts',
      'mcp:github',
      'mcp:spotify',
    ]);
  });

  it('shows initial automatic selection only for an eligible main chat', () => {
    mockMode = chatMcpMode(true, true);
    const { result, rerender } = entries();
    expect(result.current.find((item) => item.key === 'builtin:auto-mcp')?.active).toBe(true);
    expect(keysOf(result)).not.toContain('mcp:github');
    expect(keysOf(entries('agent_saved').result)).not.toContain('builtin:auto-mcp');
    mockMode = 'off';
    rerender();
    expect(keysOf(result)).not.toContain('builtin:auto-mcp');
    expect(keysOf(result)).not.toContain('mcp:github');
    mockMode = chatMcpMode(true, true);
    mockPermissions[PermissionTypes.MCP_SERVERS] = false;
    rerender();
    expect(keysOf(result)).not.toContain('builtin:auto-mcp');
  });

  it('does not offer discovery outside the current ordinary target', () => {
    mockMode = chatMcpMode(true, true);
    mockUser = { id: 'first' };
    const base = { endpoint: 'MT Models' as EModelEndpoint, model: 'model', conversationId: 'new' };
    const { result, rerender } = renderHook(
      (props: Parameters<typeof usePaletteEntries>[0]) => usePaletteEntries(props),
      {
        wrapper: stagedWrapper(),
        initialProps: { index: 0, conversationId: 'new', conversation: base },
      },
    );
    const automatic = () => result.current.find((item) => item.key === 'builtin:auto-mcp');
    expect(automatic()?.active).toBe(true);
    expect(localStorage.getItem('mt:auto-mcp:first')).toBeNull();
    for (const overrides of [
      { endpoint: EModelEndpoint.openAI },
      { model: '' },
      { spec: 'fixed' },
      { chatProjectId: 'project' },
      { conversationId: 'old' },
      { isTemporary: true },
      { assistant_id: 'saved' },
      { agent_id: 'agent_saved' },
      { mtProjectChat: true },
      { mtAttachmentChat: true },
    ] as const) {
      const conversation = { ...base, ...overrides };
      rerender({ index: 0, conversationId: conversation.conversationId, conversation });
      expect(automatic()).toBeUndefined();
      expect(keysOf(result)).not.toContain('mcp:github');
    }
    const props = { index: 0, conversationId: 'new', conversation: base };
    rerender({ ...props, index: 1 });
    expect(automatic()).toBeUndefined();
    mockTemporary = true;
    rerender(props);
    expect(automatic()).toBeUndefined();
    mockTemporary = false;
    mockComparing = true;
    rerender(props);
    expect(automatic()).toBeUndefined();
    mockComparing = false;
    rerender(props);
    expect(automatic()?.active).toBe(true);
    act(() => automatic()!.onSelect());
    expect(automatic()?.active).toBe(false);
    expect(keysOf(result)).toContain('mcp:github');
    mockUser = { id: 'second' };
    rerender(props);
    expect(automatic()?.active).toBe(true);
    expect(keysOf(result)).not.toContain('mcp:github');
    mockUser = { id: 'first' };
    rerender(props);
    expect(automatic()?.active).toBe(false);
  });

  it('auto mode hides manual MCP choices and switching off restores them', () => {
    mockUser = { id: 'auto-menu-test' };
    const { result } = entries();
    expect(result.current.find((item) => item.key === 'builtin:auto-mcp')?.active).toBe(false);
    act(() => result.current.find((item) => item.key === 'builtin:auto-mcp')!.onSelect());
    expect(result.current.filter((item) => item.section === 'mcp')).toHaveLength(0);
    act(() => result.current.find((item) => item.key === 'builtin:auto-mcp')!.onSelect());
    expect(result.current.filter((item) => item.section === 'mcp')).toHaveLength(2);
  });

  it('exposes an inactive built-in tool that is pinned to the prompt bar', () => {
    const codeInterpreter = toggle(false, true);
    mockContext = { ...fullContext(), codeInterpreter };

    const row = entries().result.current.find((item) => item.key === 'builtin:execute_code');
    expect(row).toEqual(expect.objectContaining({ active: false, pinned: true }));
    act(() => row?.onUnpin?.());
    expect(codeInterpreter.setIsPinned).toHaveBeenCalledWith(false);
  });

  it.each([false, true])(
    'withholds restored pinned search (active=%s) from both the palette and prompt bar when its capability is disabled',
    (active) => {
      const webSearch = toggle(active, true);
      mockContext = { ...fullContext(), webSearch };
      const { result, rerender } = entries();
      expect(result.current.find((item) => item.key === 'builtin:web_search')).toEqual(
        expect.objectContaining({ pinned: true, active }),
      );

      mockCapabilities = { ...allCapabilities, webSearchEnabled: false };
      rerender();
      expect(keysOf(result)).not.toContain('builtin:web_search');
      expect(webSearch.setIsPinned).not.toHaveBeenCalled();
      expect(webSearch.debouncedChange).not.toHaveBeenCalled();

      mockCapabilities = { ...allCapabilities };
      rerender();
      expect(result.current.find((item) => item.key === 'builtin:web_search')).toEqual(
        expect.objectContaining({ pinned: true, active }),
      );
    },
  );

  describe('the two gates on every tool', () => {
    it.each([
      [PermissionTypes.WEB_SEARCH, 'builtin:web_search'],
      [PermissionTypes.RUN_CODE, 'builtin:execute_code'],
      [PermissionTypes.FILE_SEARCH, 'builtin:file_search'],
      [PermissionTypes.SKILLS, 'builtin:skills'],
      [PermissionTypes.MCP_SERVERS, 'mcp:github'],
    ])('withholds %s without the permission', (permission, key) => {
      mockPermissions = { ...allPermissions, [permission]: false };
      expect(keysOf(entries().result)).not.toContain(key);
    });

    it.each([
      ['webSearchEnabled', 'builtin:web_search'],
      ['codeEnabled', 'builtin:execute_code'],
      ['fileSearchEnabled', 'builtin:file_search'],
      ['skillsEnabled', 'builtin:skills'],
      ['memoryEnabled', 'builtin:memory'],
      ['artifactsEnabled', 'builtin:artifacts'],
    ])('withholds %s without the capability', (capability, key) => {
      mockCapabilities = { ...allCapabilities, [capability]: false };
      expect(keysOf(entries().result)).not.toContain(key);
    });

    it('withholds memory without access, whatever the capability says', () => {
      mockMemoryAccess = false;
      expect(keysOf(entries().result)).not.toContain('builtin:memory');
    });

    it('withholds memory from a user who opted out in personalization', () => {
      mockUser = { personalization: { memories: false } };
      expect(keysOf(entries().result)).not.toContain('builtin:memory');
    });
  });

  describe('on state', () => {
    it('reads each tool from its own toggle', () => {
      mockContext = { ...fullContext(), webSearch: toggle(true) };
      const listed = entries().result.current;
      expect(listed.find((item) => item.key === 'builtin:web_search')?.active).toBe(true);
      expect(listed.find((item) => item.key === 'builtin:execute_code')?.active).toBe(false);
    });

    it('marks a server on when it is among the selected values', () => {
      const context = fullContext();
      context.mcpServerManager.mcpValues = ['spotify'];
      mockContext = context;
      const listed = entries().result.current;
      expect(listed.find((item) => item.key === 'mcp:spotify')?.active).toBe(true);
      expect(listed.find((item) => item.key === 'mcp:github')?.active).toBe(false);
    });
  });

  describe('choosing a row', () => {
    it('flips each tool through its own toggle', () => {
      const context = fullContext();
      mockContext = context;
      const listed = entries().result.current;
      act(() => listed.find((item) => item.key === 'builtin:web_search')?.onSelect());
      expect(context.webSearch.debouncedChange).toHaveBeenCalledWith({ value: true });
      expect(context.codeInterpreter.debouncedChange).not.toHaveBeenCalled();
    });

    it('turns a tool back off from its on state', () => {
      const context = { ...fullContext(), webSearch: toggle(true) };
      mockContext = context;
      const listed = entries().result.current;
      act(() => listed.find((item) => item.key === 'builtin:web_search')?.onSelect());
      expect(context.webSearch.debouncedChange).toHaveBeenCalledWith({ value: false });
    });

    it('returns a mode pill to the default when it is already the stored mode', () => {
      const context = { ...fullContext(), artifacts: toggle(ArtifactModes.SHADCNUI) };
      mockContext = context;
      const modes = entries().result.current.find(
        (item) => item.key === 'builtin:artifacts',
      )?.modes;
      act(() => modes?.find((mode) => mode.id === 'shadcn')?.onSelect());
      expect(context.artifacts.debouncedChange).toHaveBeenCalledWith({
        value: ArtifactModes.DEFAULT,
      });
    });
  });

  describe('artifacts, which carries its modes on the row', () => {
    const artifactsRow = () =>
      entries().result.current.find((item) => item.key === 'builtin:artifacts');

    it('offers no modes while it is off', () => {
      mockContext = { ...fullContext(), artifacts: toggle('') };
      const row = artifactsRow();
      expect(row?.active).toBe(false);
      expect(row?.modes).toBeUndefined();
    });

    it('offers three modes once it is on', () => {
      mockContext = { ...fullContext(), artifacts: toggle(ArtifactModes.DEFAULT) };
      const row = artifactsRow();
      expect(row?.active).toBe(true);
      expect(row?.modes?.map((mode) => mode.id)).toEqual(['default', 'shadcn', 'custom']);
      expect(row?.modes?.find((mode) => mode.id === 'default')?.active).toBe(true);
    });

    it('marks the stored mode, and only it', () => {
      mockContext = { ...fullContext(), artifacts: toggle(ArtifactModes.SHADCNUI) };
      const modes = artifactsRow()?.modes;
      expect(modes?.find((mode) => mode.id === 'shadcn')?.active).toBe(true);
      expect(modes?.find((mode) => mode.id === 'default')?.active).toBe(false);
    });

    /* The toggle has historically also held a bare `true`, which names no mode
       and would otherwise leave every one of them unchecked. */
    it('reads a bare true as the default mode', () => {
      mockContext = { ...fullContext(), artifacts: toggle(true) };
      const row = artifactsRow();
      expect(row?.active).toBe(true);
      expect(row?.modes?.find((mode) => mode.id === 'default')?.active).toBe(true);
    });
  });

  describe('skills', () => {
    beforeEach(() => {
      mockSkills = [
        { _id: 's1', name: 'writer', displayTitle: 'Writing Helper', description: 'Drafts' },
        { _id: 's2', name: 'writer', displayTitle: 'Writing Helper (copy)' },
        { _id: 's3', name: 'researcher' },
      ];
    });

    /* Manual skills are primed by name server-side, so records sharing a name
       are one selectable thing however many the catalog holds. */
    it('lists one row per name, not per record', () => {
      expect(keysOf(entries().result).filter((key) => key.startsWith('skill:'))).toEqual([
        'skill:s1',
        'skill:s3',
      ]);
    });

    it('represents a shared name by the copy the user favorited', () => {
      const { result } = renderHook(
        () =>
          usePaletteEntries({
            conversationId: 'convo-1',
            favoriteKeys: new Set(['skill:s2']),
          }),
        { wrapper: stagedWrapper() },
      );
      expect(keysOf(result).filter((key) => key.startsWith('skill:'))).toEqual([
        'skill:s2',
        'skill:s3',
      ]);
    });

    it('falls back to the name when a skill has no title', () => {
      const listed = entries().result.current;
      expect(listed.find((item) => item.key === 'skill:s3')?.label).toBe('researcher');
      expect(listed.find((item) => item.key === 'skill:s1')?.label).toBe('Writing Helper');
    });

    it('marks a skill on once it is staged', () => {
      const { result } = renderHook(
        () => usePaletteEntries({ conversationId: 'convo-1', agentId: null }),
        {
          wrapper: stagedWrapper(['writer']),
        },
      );
      expect(result.current.find((item) => item.key === 'skill:s1')?.active).toBe(true);
      expect(result.current.find((item) => item.key === 'skill:s3')?.active).toBe(false);
    });

    it('stages and unstages a skill through the same row', () => {
      const { result } = entries(null);
      const row = () => result.current.find((item) => item.key === 'skill:s1');

      act(() => row()?.onSelect());
      expect(row()?.active).toBe(true);

      act(() => row()?.onSelect());
      expect(row()?.active).toBe(false);
    });

    it('lists none of them when skills are not listable', () => {
      mockCapabilities = { ...allCapabilities, skillsEnabled: false };
      expect(keysOf(entries().result).filter((key) => key.startsWith('skill:'))).toEqual([]);
    });

    it('marks a staged placeholder as non-favoritable before its record loads', () => {
      mockSkills = [];
      const { result } = renderHook(
        () => usePaletteEntries({ conversationId: 'convo-1', agentId: null }),
        {
          wrapper: stagedWrapper(['writer']),
        },
      );

      expect(result.current.find((item) => item.key === 'skill:staged:writer')).toEqual(
        expect.objectContaining({ favoritable: false }),
      );
    });
  });

  /* A third gate, and the one that fails closed: a persisted agent sees only
     the skills it was built with, and none at all until the map has loaded. */
  describe('which skills an agent may see', () => {
    beforeEach(() => {
      mockSkills = [
        { _id: 's1', name: 'writer', displayTitle: 'Writing Helper' },
        { _id: 's2', name: 'researcher', displayTitle: 'Researcher' },
      ];
    });

    const skillKeys = (agentId?: string | null) =>
      keysOf(entries(agentId).result).filter((key) => key.startsWith('skill:'));

    it('pages in the catalog only for an agent whose scope can show a skill', () => {
      skillKeys('openAI__gpt-5___GPT-5');
      expect(mockSkillsQueryEnabled).toBe(true);

      mockAgentsMap = { agent_1: { skills_enabled: false } };
      skillKeys('agent_1');
      expect(mockSkillsQueryEnabled).toBe(false);

      mockAgentsMap = { agent_1: { skills_enabled: true, skills_scope: 'none', skills: ['s1'] } };
      skillKeys('agent_1');
      expect(mockSkillsQueryEnabled).toBe(false);

      mockAgentsMap = { agent_1: { skills_enabled: true, skills: ['s2'] } };
      skillKeys('agent_1');
      expect(mockSkillsQueryEnabled).toBe(true);
    });

    it('lists the whole catalog for an ephemeral agent', () => {
      expect(skillKeys('openAI__gpt-5___GPT-5')).toEqual(['skill:s1', 'skill:s2']);
    });

    it('lists nothing for a persisted agent that has skills switched off', () => {
      mockAgentsMap = { agent_1: { skills_enabled: false } };
      expect(skillKeys('agent_1')).toEqual([]);
    });

    it('lists nothing while the agents map is still loading', () => {
      mockAgentsMap = {};
      expect(skillKeys('agent_1')).toEqual([]);
    });

    it('lists only the skills a persisted agent was built with', () => {
      mockAgentsMap = { agent_1: { skills_enabled: true, skills: ['s2'] } };
      expect(skillKeys('agent_1')).toEqual(['skill:s2']);
    });

    it('lists nothing when a persisted agent explicitly disables its skill catalog', () => {
      mockAgentsMap = {
        agent_1: { skills_enabled: true, skills_scope: 'none', skills: ['s1', 's2'] },
      };
      expect(skillKeys('agent_1')).toEqual([]);
    });

    it('lists nothing for a selected catalog with no selected skills', () => {
      mockAgentsMap = { agent_1: { skills_enabled: true, skills_scope: 'selected', skills: [] } };
      expect(skillKeys('agent_1')).toEqual([]);
    });

    it('lists the whole catalog for an all-scoped agent despite stale stored skills', () => {
      mockAgentsMap = {
        agent_1: { skills_enabled: true, skills_scope: 'all', skills: ['stale-skill'] },
      };
      expect(skillKeys('agent_1')).toEqual(['skill:s1', 'skill:s2']);
    });

    it('lists agent skills even when endpoint tools are hidden', () => {
      mockAgentsMap = { agent_1: { skills_enabled: true, skills: ['s2'] } };
      const { result } = renderHook(
        () =>
          usePaletteEntries({
            conversationId: 'convo-1',
            agentId: 'agent_1',
            enabled: true,
            toolsEnabled: false,
          }),
        { wrapper: stagedWrapper() },
      );

      expect(keysOf(result)).toEqual(['skill:s2']);
    });
  });

  describe('servers', () => {
    it('titles a server by its config, falling back to its name', () => {
      const listed = entries().result.current;
      expect(listed.find((item) => item.key === 'mcp:github')?.label).toBe('Github');
      expect(listed.find((item) => item.key === 'mcp:spotify')?.label).toBe('spotify');
    });

    it('toggles a server by its own name, not by its title', () => {
      const context = fullContext();
      /* Already connected, so the row goes straight to the toggle rather than
         through the initialize/configure branch an unknown status now takes. */
      context.mcpServerManager.connectionStatus = { github: { connectionState: 'connected' } };
      mockContext = context;
      const row = entries().result.current.find((item) => item.key === 'mcp:github');
      act(() => row?.onSelect());
      expect(context.mcpServerManager.toggleServerSelection).toHaveBeenCalledWith('github');
    });

    it.each(['succeeded', 'on_demand'] as const)(
      'selects a ready %s server without another Connect and keeps Configure',
      (state) => {
        const context = fullContext();
        const onConfigClick = jest.fn();
        context.mcpServerManager.initializeServer = jest.fn();
        context.mcpServerManager.connectionStatus = { github: { connectionState: 'disconnected' } };
        context.mcpServerManager.connectionViews = { github: { state, canUse: true } };
        context.mcpServerManager.getServerStatusIconProps = jest.fn(() => ({
          hasCustomUserVars: true,
          onConfigClick,
        }));
        mockContext = context;
        const row = entries().result.current.find((item) => item.key === 'mcp:github');
        if (state === 'succeeded') {
          expect(row?.status).toEqual({ label: undefined, tone: 'bg-status-neutral' });
        }
        act(() => row?.onSelect());
        expect(context.mcpServerManager.toggleServerSelection).toHaveBeenCalledWith('github');
        expect(context.mcpServerManager.initializeServer).not.toHaveBeenCalled();
        act(() => row?.modes?.find((mode) => mode.id === 'configure')?.onSelect());
        expect(onConfigClick).toHaveBeenCalledTimes(1);
        expect(context.mcpServerManager.connectionStatus.github.connectionState).toBe(
          'disconnected',
        );
      },
    );

    it('initializes rather than toggles a server whose connection status is still unknown', () => {
      const context = fullContext();
      context.mcpServerManager.initializeServer = jest.fn();
      mockContext = context;
      const row = entries().result.current.find((item) => item.key === 'mcp:github');
      act(() => row?.onSelect());
      expect(context.mcpServerManager.initializeServer).toHaveBeenCalledWith('github');
      expect(context.mcpServerManager.toggleServerSelection).not.toHaveBeenCalled();
    });

    it('offers cancellation while an OAuth initialization is cancellable', () => {
      const context = fullContext();
      const onCancel = jest.fn();
      context.mcpServerManager.getServerStatusIconProps = jest.fn(() => ({
        isInitializing: true,
        canCancel: true,
        onCancel,
      }));
      mockContext = context;
      const cancel = entries()
        .result.current.find((item) => item.key === 'mcp:github')
        ?.modes?.find((mode) => mode.id === 'cancel');

      act(() => cancel?.onSelect());

      expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it('keeps a connected server with custom variables configurable', () => {
      const context = fullContext();
      const onConfigClick = jest.fn();
      context.mcpServerManager.connectionStatus = { github: { connectionState: 'connected' } };
      context.mcpServerManager.getServerStatusIconProps = jest.fn(() => ({
        hasCustomUserVars: true,
        onConfigClick,
      }));
      mockContext = context;
      const row = entries().result.current.find((item) => item.key === 'mcp:github');

      act(() => row?.modes?.find((mode) => mode.id === 'configure')?.onSelect());
      expect(onConfigClick).toHaveBeenCalledTimes(1);

      act(() => row?.onSelect());
      expect(context.mcpServerManager.toggleServerSelection).toHaveBeenCalledWith('github');
    });

    it('offers no configure action for a connected server without custom variables', () => {
      const context = fullContext();
      context.mcpServerManager.connectionStatus = { github: { connectionState: 'connected' } };
      context.mcpServerManager.getServerStatusIconProps = jest.fn(() => ({
        hasCustomUserVars: false,
        onConfigClick: jest.fn(),
      }));
      mockContext = context;
      const row = entries().result.current.find((item) => item.key === 'mcp:github');
      expect(row?.modes).toBeUndefined();
    });

    it('lists none while the manager has no selectable servers', () => {
      const context = fullContext();
      context.mcpServerManager = { ...context.mcpServerManager, selectableServers: undefined };
      mockContext = context;
      expect(keysOf(entries().result).filter((key) => key.startsWith('mcp:'))).toEqual([]);
    });

    it('scopes private-input suppression of auto-mcp to matching viewer and conversation', () => {
      mockMode = chatMcpMode(true, true);
      const jotaiStore = createStore();
      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <JotaiProvider store={jotaiStore}>
          <RecoilRoot>{children}</RecoilRoot>
        </JotaiProvider>
      );
      const renderPalette = () =>
        renderHook(
          () =>
            usePaletteEntries({
              conversationId: 'convo-1',
              conversation: {
                conversationId: 'convo-1',
                mtKnowledgeChat: true,
                endpoint: 'MT Models' as EModelEndpoint,
                model: 'model',
              },
            }),
          { wrapper },
        );

      // Stale project choice for another conversation does not suppress auto-mcp
      jotaiStore.set(personalProjectChoice, {
        viewer: 'menu',
        conversation: 'other-convo',
        request: { project: 'p1', revision: 'r1', selection: [] },
      } as never);
      const { result, rerender } = renderPalette();
      expect(keysOf(result)).toContain('builtin:auto-mcp');

      // Matching viewer + conversation suppresses auto-mcp
      act(() => {
        jotaiStore.set(personalProjectChoice, {
          viewer: 'menu',
          conversation: 'convo-1',
          request: { project: 'p1', revision: 'r1', selection: [] },
        } as never);
      });
      rerender();
      expect(keysOf(result)).not.toContain('builtin:auto-mcp');

      // Clearing project choice restores auto-mcp; stale attachments from another viewer do not suppress it
      act(() => {
        jotaiStore.set(personalProjectChoice, null);
        jotaiStore.set(chatAttachments, {
          viewer: 'other-user',
          conversation: 'convo-1',
          items: [{ id: 'a1' }],
          clear: jest.fn(),
        } as never);
      });
      rerender();
      expect(keysOf(result)).toContain('builtin:auto-mcp');

      // Matching viewer + conversation attachments suppress auto-mcp
      act(() => {
        jotaiStore.set(chatAttachments, {
          viewer: 'menu',
          conversation: 'convo-1',
          items: [{ id: 'a1' }],
          clear: jest.fn(),
        } as never);
      });
      rerender();
      expect(keysOf(result)).not.toContain('builtin:auto-mcp');
    });
  });
});
