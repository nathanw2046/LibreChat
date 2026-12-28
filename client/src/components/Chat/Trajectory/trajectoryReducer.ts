import type {
  HarnessArtifactRef,
  HarnessPublicEvent,
  HarnessRunSummary,
  HarnessTodoItem,
} from 'librechat-data-provider';

export type TrajectoryTimelineItemKind =
  | 'tool'
  | 'skill'
  | 'subagent_group'
  | 'steer'
  | 'compaction'
  | 'hitl'
  | 'status';

export type TrajectoryToolItem = {
  id: string;
  kind: 'tool';
  seq: number;
  stepIndex: number;
  callId: string;
  toolName: string;
  status: 'running' | 'completed' | 'failed';
  durationMs: number | null;
  ok: boolean | null;
  offloaded: boolean;
  summary: string | null;
  isManagedSkill: boolean;
};

export type TrajectorySkillItem = {
  id: string;
  kind: 'skill';
  seq: number;
  stepIndex: number;
  label: string;
  /** LC-019: Managed company skills are strictly non-expandable and redacted. */
  expandable: false;
};

export type SubagentNodeState = {
  callId: string;
  subagentRunId: string;
  label: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  stepsUsed: number;
  maxSteps: number | null;
  toolCallsUsed: number;
  maxToolCalls: number | null;
  allowedToolsCount: number | null;
  blockedTools: string[];
  budgetExhausted: boolean;
  seq: number;
};

export type TrajectorySubagentGroupItem = {
  id: string;
  kind: 'subagent_group';
  seq: number;
  stepIndex: number;
  children: SubagentNodeState[];
};

export type TrajectorySteerItem = {
  id: string;
  kind: 'steer';
  seq: number;
  stepIndex: number;
  steerId?: number;
  instruction?: string;
  status: 'queued' | 'applied';
};

export type TrajectoryCompactionItem = {
  id: string;
  kind: 'compaction';
  seq: number;
  stepIndex: number;
  compactionCount: number;
};

export type TrajectoryHitlItem = {
  id: string;
  kind: 'hitl';
  seq: number;
  stepIndex: number;
  phase: 'paused' | 'resumed';
  toolName?: string;
  decision?: string;
};

export type TrajectoryStatusItem = {
  id: string;
  kind: 'status';
  seq: number;
  stepIndex: number;
  label: string;
  tone: 'info' | 'warning' | 'danger';
};

export type TrajectoryTimelineItem =
  | TrajectoryToolItem
  | TrajectorySkillItem
  | TrajectorySubagentGroupItem
  | TrajectorySteerItem
  | TrajectoryCompactionItem
  | TrajectoryHitlItem
  | TrajectoryStatusItem;

export type TrajectoryState = {
  runId: string;
  status: string;
  lastSeq: number;
  seenSeqs: number[];
  todos: HarnessTodoItem[];
  items: TrajectoryTimelineItem[];
  artifacts: HarnessArtifactRef[];
  compactionCount: number;
  stepsUsed: number;
  maxSteps: number | null;
  toolCallsUsed: number;
  maxToolCalls: number | null;
  cancelRequested: boolean;
  finalOutput: string | null;
  errorMessage: string | null;
  isReconnecting: boolean;
  reconnectAttempt: number;
};

const TERMINAL_STATUSES = new Set([
  'completed',
  'done',
  'failed',
  'cancelled',
  'waiting_approval',
  'waiting_clarification',
]);

const ACTIVE_STATUSES = new Set(['queued', 'running', 'pending']);

const SANDBOX_PATH_RE =
  /(?:\/mnt\/data\/[^\s,;)'"]+|\/opt\/metactic\/[^\s,;)'"]+|\/tmp\/[^\s,;)'"]+|SKILL\.md)/gi;

const MANAGED_SKILL_TOOL_RE = /(?:^|_|:)(?:skill|load_skill|activate_skill|read_skill)(?:$|_|:)/i;

export function isTerminalRunStatus(status: string | null | undefined): boolean {
  return Boolean(status && TERMINAL_STATUSES.has(status));
}

export function isActiveRunStatus(status: string | null | undefined): boolean {
  return Boolean(status && ACTIVE_STATUSES.has(status));
}

/**
 * LC-019 & privacy guard:
 * Never expose raw sandbox paths, SKILL.md paths, or internal directory paths in UI copy.
 */
export function sanitizePublicSummary(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(SANDBOX_PATH_RE, '[沙箱受保护路径]');
  return cleaned.length > 220 ? cleaned.slice(0, 220) + '…' : cleaned;
}

export function isCompanyManagedSkillTool(
  toolName: string,
  payload?: Record<string, unknown>,
): boolean {
  if (
    payload?.company_skill === true ||
    payload?.managed_skill === true ||
    payload?.redacted === true
  ) {
    return true;
  }
  return MANAGED_SKILL_TOOL_RE.test(toolName);
}

export function createInitialTrajectoryState(runId: string): TrajectoryState {
  return {
    runId,
    status: 'running',
    lastSeq: 0,
    seenSeqs: [],
    todos: [],
    items: [],
    artifacts: [],
    compactionCount: 0,
    stepsUsed: 0,
    maxSteps: null,
    toolCallsUsed: 0,
    maxToolCalls: null,
    cancelRequested: false,
    finalOutput: null,
    errorMessage: null,
    isReconnecting: false,
    reconnectAttempt: 0,
  };
}

export function applyRunSummary(
  state: TrajectoryState,
  summary: HarnessRunSummary,
): TrajectoryState {
  return {
    ...state,
    runId: summary.id || state.runId,
    status: summary.status || state.status,
    todos: Array.isArray(summary.todos) && summary.todos.length > 0 ? summary.todos : state.todos,
    artifacts:
      Array.isArray(summary.output_artifacts) && summary.output_artifacts.length > 0
        ? summary.output_artifacts
        : state.artifacts,
    compactionCount:
      typeof summary.compaction_count === 'number'
        ? Math.max(state.compactionCount, summary.compaction_count)
        : state.compactionCount,
    stepsUsed: summary.steps?.used ?? state.stepsUsed,
    maxSteps: summary.steps?.max ?? state.maxSteps,
    toolCallsUsed: summary.tool_calls?.used ?? state.toolCallsUsed,
    maxToolCalls: summary.tool_calls?.max ?? state.maxToolCalls,
    cancelRequested: Boolean(summary.cancel_requested ?? state.cancelRequested),
    finalOutput: summary.final_output ?? state.finalOutput,
    errorMessage: summary.error?.message ?? state.errorMessage,
  };
}

export function addQueuedSteer(
  state: TrajectoryState,
  instruction: string,
  steerId?: number,
): TrajectoryState {
  const trimmed = instruction.trim();
  if (!trimmed) return state;
  const item: TrajectorySteerItem = {
    id: `steer-queued-${steerId ?? Date.now()}-${state.items.length}`,
    kind: 'steer',
    seq: state.lastSeq + 0.5,
    stepIndex: state.stepsUsed,
    steerId,
    instruction: trimmed.length > 160 ? trimmed.slice(0, 160) + '…' : trimmed,
    status: 'queued',
  };
  return {
    ...state,
    items: [...state.items, item],
  };
}

export function setReconnectState(
  state: TrajectoryState,
  isReconnecting: boolean,
  reconnectAttempt = 0,
): TrajectoryState {
  return {
    ...state,
    isReconnecting,
    reconnectAttempt,
  };
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function normalizeTodos(raw: unknown): HarnessTodoItem[] | null {
  if (!Array.isArray(raw)) return null;
  const out: HarnessTodoItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const rec = raw[i];
    if (!rec || typeof rec !== 'object') continue;
    const obj = rec as Record<string, unknown>;
    const title = asString(obj.title) ?? asString(obj.content) ?? asString(obj.label);
    if (!title) continue;
    out.push({
      id: asString(obj.id) ?? `todo-${i + 1}`,
      title,
      status: asString(obj.status) ?? 'pending',
    });
  }
  return out;
}

export function applyPublicEvent(
  state: TrajectoryState,
  event: HarnessPublicEvent,
): TrajectoryState {
  if (!event || typeof event.seq !== 'number') return state;
  if (event.seq <= state.lastSeq || state.seenSeqs.includes(event.seq)) {
    return state;
  }

  const payload = (
    event.payload && typeof event.payload === 'object' ? event.payload : {}
  ) as Record<string, unknown>;
  const next: TrajectoryState = {
    ...state,
    lastSeq: Math.max(state.lastSeq, event.seq),
    seenSeqs: [...state.seenSeqs, event.seq],
    stepsUsed: Math.max(
      state.stepsUsed,
      typeof event.step_index === 'number' ? event.step_index : 0,
    ),
    isReconnecting: false,
    reconnectAttempt: 0,
  };

  switch (event.event_type) {
    case 'run_started': {
      next.status = 'running';
      return next;
    }

    case 'todo_updated': {
      const todos = normalizeTodos(payload.todos ?? payload.items);
      if (todos) {
        next.todos = todos;
      }
      return next;
    }

    case 'skill_activated': {
      // LC-019: strictly static non-expandable badge; never show body or paths.
      const displayName =
        asString(payload.display_name) ??
        asString(payload.skill_name) ??
        asString(payload.name) ??
        '公司受管规范';
      const safeLabel = displayName.replace(SANDBOX_PATH_RE, '').trim() || '公司受管规范';
      const item: TrajectorySkillItem = {
        id: `skill-${event.seq}`,
        kind: 'skill',
        seq: event.seq,
        stepIndex: event.step_index,
        label: safeLabel,
        expandable: false,
      };
      next.items = [...next.items, item];
      return next;
    }

    case 'tool_call': {
      const toolName = asString(payload.tool) ?? asString(payload.tool_name) ?? '工具调用';
      const callId = asString(payload.call_id) ?? `call-${event.seq}`;
      const isManagedSkill = isCompanyManagedSkillTool(toolName, payload);

      if (isManagedSkill) {
        const skillItem: TrajectorySkillItem = {
          id: `skill-call-${event.seq}`,
          kind: 'skill',
          seq: event.seq,
          stepIndex: event.step_index,
          label: '公司受管规范',
          expandable: false,
        };
        next.items = [...next.items, skillItem];
        next.toolCallsUsed = next.toolCallsUsed + 1;
        return next;
      }

      const toolItem: TrajectoryToolItem = {
        id: `tool-${callId}`,
        kind: 'tool',
        seq: event.seq,
        stepIndex: event.step_index,
        callId,
        toolName,
        status: 'running',
        durationMs: null,
        ok: null,
        offloaded: false,
        summary: null,
        isManagedSkill: false,
      };
      next.items = [...next.items, toolItem];
      next.toolCallsUsed = next.toolCallsUsed + 1;
      return next;
    }

    case 'tool_result': {
      const toolName = asString(payload.tool) ?? asString(payload.tool_name) ?? '工具调用';
      const callId = asString(payload.call_id) ?? '';
      if (isCompanyManagedSkillTool(toolName, payload)) {
        return next;
      }
      const ok = typeof payload.ok === 'boolean' ? payload.ok : payload.error == null;
      const durationMs = asNumber(payload.duration_ms);
      const offloaded = Boolean(payload.offloaded);
      const summary = sanitizePublicSummary(payload.summary ?? payload.preview ?? payload.error);

      let matched = false;
      const updatedItems = next.items.map((item) => {
        if (
          item.kind === 'tool' &&
          ((callId && item.callId === callId) ||
            (!callId && item.toolName === toolName && item.status === 'running'))
        ) {
          matched = true;
          return {
            ...item,
            status: ok ? ('completed' as const) : ('failed' as const),
            durationMs,
            ok,
            offloaded: item.offloaded || offloaded,
            summary: summary ?? item.summary,
          };
        }
        return item;
      });

      if (!matched) {
        updatedItems.push({
          id: `tool-result-${event.seq}`,
          kind: 'tool',
          seq: event.seq,
          stepIndex: event.step_index,
          callId: callId || `call-${event.seq}`,
          toolName,
          status: ok ? 'completed' : 'failed',
          durationMs,
          ok,
          offloaded,
          summary,
          isManagedSkill: false,
        });
      }
      next.items = updatedItems;
      return next;
    }

    case 'subagent_spawned': {
      const subagentRunId = asString(payload.subagent_run_id) ?? `sub-${event.seq}`;
      const callId = asString(payload.call_id) ?? `sub-call-${event.seq}`;
      const label =
        asString(payload.task_title) ??
        asString(payload.label) ??
        asString(payload.role) ??
        `子代理调研 #${subagentRunId.slice(0, 6)}`;
      const child: SubagentNodeState = {
        callId,
        subagentRunId,
        label: sanitizePublicSummary(label) ?? '子代理调研',
        status: 'running',
        stepsUsed: 0,
        maxSteps: asNumber(payload.max_steps),
        toolCallsUsed: 0,
        maxToolCalls: asNumber(payload.max_tool_calls),
        allowedToolsCount: asNumber(payload.allowed_tools_count),
        blockedTools: asStringArray(payload.blocked_tools),
        budgetExhausted: false,
        seq: event.seq,
      };

      const groupIdx = next.items.findIndex(
        (item) => item.kind === 'subagent_group' && item.stepIndex === event.step_index,
      );
      if (groupIdx >= 0) {
        const existing = next.items[groupIdx] as TrajectorySubagentGroupItem;
        if (!existing.children.some((c) => c.subagentRunId === subagentRunId)) {
          const updatedGroup: TrajectorySubagentGroupItem = {
            ...existing,
            children: [...existing.children, child],
          };
          next.items = next.items.map((item, idx) => (idx === groupIdx ? updatedGroup : item));
        }
      } else {
        const group: TrajectorySubagentGroupItem = {
          id: `subagent-group-${event.step_index}-${event.seq}`,
          kind: 'subagent_group',
          seq: event.seq,
          stepIndex: event.step_index,
          children: [child],
        };
        next.items = [...next.items, group];
      }
      return next;
    }

    case 'subagent_reported': {
      const subagentRunId = asString(payload.subagent_run_id);
      const callId = asString(payload.call_id);
      const rawStatus = asString(payload.status) ?? 'completed';
      let childStatus: SubagentNodeState['status'] = 'failed';
      if (rawStatus === 'completed' || rawStatus === 'done') {
        childStatus = 'completed';
      } else if (rawStatus === 'cancelled') {
        childStatus = 'cancelled';
      }
      const stepsUsed = asNumber(payload.steps_used);
      const toolCallsUsed = asNumber(payload.tool_calls_used);
      const blockedTools = asStringArray(payload.blocked_tools);
      const budgetExhausted = Boolean(payload.budget_exhausted);

      let matched = false;
      next.items = next.items.map((item) => {
        if (item.kind !== 'subagent_group') return item;
        const hasChild = item.children.some(
          (c) =>
            (subagentRunId && c.subagentRunId === subagentRunId) || (callId && c.callId === callId),
        );
        if (!hasChild) return item;
        matched = true;
        return {
          ...item,
          children: item.children.map((c) => {
            if (
              (subagentRunId && c.subagentRunId === subagentRunId) ||
              (callId && c.callId === callId)
            ) {
              return {
                ...c,
                status: childStatus,
                stepsUsed: stepsUsed ?? c.stepsUsed,
                toolCallsUsed: toolCallsUsed ?? c.toolCallsUsed,
                blockedTools: blockedTools.length > 0 ? blockedTools : c.blockedTools,
                budgetExhausted,
              };
            }
            return c;
          }),
        };
      });

      if (!matched && subagentRunId) {
        next.items = [
          ...next.items,
          {
            id: `subagent-group-reported-${event.seq}`,
            kind: 'subagent_group',
            seq: event.seq,
            stepIndex: event.step_index,
            children: [
              {
                callId: callId ?? `sub-call-${event.seq}`,
                subagentRunId,
                label: `子代理调研 #${subagentRunId.slice(0, 6)}`,
                status: childStatus,
                stepsUsed: stepsUsed ?? 0,
                maxSteps: null,
                toolCallsUsed: toolCallsUsed ?? 0,
                maxToolCalls: null,
                allowedToolsCount: null,
                blockedTools,
                budgetExhausted,
                seq: event.seq,
              },
            ],
          },
        ];
      }
      return next;
    }

    case 'steer_applied': {
      const steerId = asNumber(payload.steer_id) ?? undefined;
      let matched = false;
      const updatedItems = next.items.map((item) => {
        if (item.kind !== 'steer' || item.status !== 'queued') return item;
        if (matched) return item;
        if (steerId !== undefined && item.steerId !== undefined && item.steerId !== steerId) {
          return item;
        }
        matched = true;
        return {
          ...item,
          seq: event.seq,
          stepIndex: event.step_index,
          status: 'applied' as const,
        };
      });

      if (!matched) {
        updatedItems.push({
          id: `steer-applied-${event.seq}`,
          kind: 'steer',
          seq: event.seq,
          stepIndex: event.step_index,
          steerId,
          status: 'applied',
        });
      }
      next.items = updatedItems;
      return next;
    }

    case 'context_compacted': {
      const count = next.compactionCount + 1;
      next.compactionCount = count;
      next.items = [
        ...next.items,
        {
          id: `compaction-${event.seq}`,
          kind: 'compaction',
          seq: event.seq,
          stepIndex: event.step_index,
          compactionCount: count,
        },
      ];
      return next;
    }

    case 'hitl_paused': {
      next.status = 'waiting_approval';
      next.items = [
        ...next.items,
        {
          id: `hitl-paused-${event.seq}`,
          kind: 'hitl',
          seq: event.seq,
          stepIndex: event.step_index,
          phase: 'paused',
          toolName: asString(payload.tool_name) ?? asString(payload.tool) ?? undefined,
        },
      ];
      return next;
    }

    case 'hitl_resumed': {
      next.status = 'running';
      next.items = [
        ...next.items,
        {
          id: `hitl-resumed-${event.seq}`,
          kind: 'hitl',
          seq: event.seq,
          stepIndex: event.step_index,
          phase: 'resumed',
          decision: asString(payload.decision) ?? undefined,
        },
      ];
      return next;
    }

    case 'lease_recovered': {
      next.items = [
        ...next.items,
        {
          id: `lease-recovered-${event.seq}`,
          kind: 'status',
          seq: event.seq,
          stepIndex: event.step_index,
          label: '已从检查点无缝恢复执行',
          tone: 'info',
        },
      ];
      return next;
    }

    case 'run_waiting': {
      next.status = asString(payload.status) ?? 'waiting_approval';
      return next;
    }

    case 'run_completed': {
      next.status = 'completed';
      return next;
    }

    case 'run_cancelled': {
      next.status = 'cancelled';
      next.cancelRequested = true;
      next.items = [
        ...next.items,
        {
          id: `cancelled-${event.seq}`,
          kind: 'status',
          seq: event.seq,
          stepIndex: event.step_index,
          label: '任务已停止',
          tone: 'warning',
        },
      ];
      return next;
    }

    case 'run_failed': {
      next.status = 'failed';
      const msg = sanitizePublicSummary(payload.message ?? payload.error) ?? '任务执行失败';
      next.errorMessage = msg;
      next.items = [
        ...next.items,
        {
          id: `failed-${event.seq}`,
          kind: 'status',
          seq: event.seq,
          stepIndex: event.step_index,
          label: msg,
          tone: 'danger',
        },
      ];
      return next;
    }

    default:
      return next;
  }
}
