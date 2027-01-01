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
  projection?: { phase: 'tool_call' | 'skill_activated' | 'tool_result'; seq: number };
};

export type SubagentNodeState = {
  callId: string | null;
  subagentRunId: string;
  label: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'unreported';
  stepsUsed: number | null;
  maxSteps: number | null;
  toolCallsUsed: number | null;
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

const ENDED_STATUSES = new Set(['completed', 'done', 'failed', 'cancelled']);
const TERMINAL_STATUSES = new Set([...ENDED_STATUSES, 'waiting_approval', 'waiting_clarification']);

const ACTIVE_STATUSES = new Set(['queued', 'running', 'pending']);

const SANDBOX_PATH_RE =
  /(?:\/mnt\/data\/[^\s,;)'"]+|\/opt\/metactic\/[^\s,;)'"]+|\/tmp\/[^\s,;)'"]+|SKILL\.md)/gi;

const MANAGED_SKILL_TOOL_RE = /(?:^|_|:)(?:skill|load_skill|activate_skill|read_skill)(?:$|_|:)/i;

export function hasRunEnded(status: string | null | undefined): boolean {
  return Boolean(status && ENDED_STATUSES.has(status));
}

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

// A stopped parent may never receive its child's report. Only a report establishes the outcome.
function markMissingReports(items: TrajectoryTimelineItem[]): TrajectoryTimelineItem[] {
  return items.map((item) =>
    item.kind !== 'subagent_group'
      ? item
      : {
          ...item,
          children: item.children.map((child) =>
            child.status === 'running' ? { ...child, status: 'unreported' as const } : child,
          ),
        },
  );
}

export function applyRunSummary(
  state: TrajectoryState,
  summary: HarnessRunSummary,
): TrajectoryState {
  if (summary.id !== state.runId || summary.last_seq < state.lastSeq) return state;
  return {
    ...state,
    status: summary.status || state.status,
    items: hasRunEnded(summary.status) ? markMissingReports(state.items) : state.items,
    todos: normalizeTodos(summary.todos) ?? state.todos,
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

const PUBLIC_SKILL_STATES = new Set([
  '已应用企业业务规范',
  '已读取企业参考资料',
  '已执行企业技能脚本',
]);
export function skillBadgeText(label: string): string {
  const caption = PUBLIC_SKILL_STATES.has(label) ? label : `已应用公司规范：${label}`;
  return `${caption}（内容受保护）`;
}

const RUN_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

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
  if (!event || event.run_id !== state.runId || !Number.isSafeInteger(event.seq)) return state;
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

  const phase = event.event_type;
  if (phase === 'tool_call' || phase === 'tool_result' || phase === 'skill_activated') {
    // Restricted events can consist solely of an approved static skill label, or nothing.
    const summary = asString(payload.summary);
    if (summary && PUBLIC_SKILL_STATES.has(summary)) {
      // Only the restricted projection omits identifiers. Fold its adjacent lifecycle frames,
      // never a new call, a different label/step or an unrestricted payload with its own ID.
      const projection: TrajectorySkillItem['projection'] =
        Object.keys(payload).length === 1 ? { phase, seq: event.seq } : undefined;
      const previous = state.items.at(-1);
      if (
        projection &&
        previous?.kind === 'skill' &&
        previous.projection &&
        previous.stepIndex === event.step_index &&
        previous.label === summary &&
        previous.projection.seq + 1 === event.seq &&
        ((previous.projection.phase === 'tool_call' &&
          (phase === 'skill_activated' || phase === 'tool_result')) ||
          (previous.projection.phase === 'skill_activated' && phase === 'tool_result'))
      ) {
        next.items = [...state.items.slice(0, -1), { ...previous, projection }];
        return next;
      }
      next.items = [
        ...state.items,
        {
          id: `skill-${event.seq}`,
          kind: 'skill',
          seq: event.seq,
          stepIndex: event.step_index,
          label: summary,
          expandable: false,
          projection,
        },
      ];
      return next;
    }
    if (
      phase !== 'skill_activated' &&
      !asString(payload.tool) &&
      !asString(payload.tool_name) &&
      !asString(payload.call_id) &&
      !isCompanyManagedSkillTool('', payload)
    )
      return next;
  }

  switch (event.event_type) {
    case 'run_started': {
      if (!isTerminalRunStatus(state.status)) next.status = 'running';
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

    case 'subagent_spawned':
    case 'subagent_reported': {
      // Only a server-issued child run ID may become a lazy detail URL.
      const reported = event.event_type === 'subagent_reported';
      const callId = asString(payload.call_id);
      const id = payload.subagent_run_id;
      let subagentRunId: string;
      if (
        typeof id === 'string' &&
        RUN_ID_RE.test(id) &&
        id.toLowerCase() !== state.runId.toLowerCase()
      ) {
        subagentRunId = id.toLowerCase();
      } else if (reported && id == null && callId) {
        // Unrestricted runs can correlate a report to a prior spawn by call ID.
        const candidates = state.items.flatMap((item) =>
          item.kind === 'subagent_group' && item.stepIndex === event.step_index
            ? item.children.filter((child) => child.callId === callId)
            : [],
        );
        if (candidates.length !== 1) return next;
        subagentRunId = candidates[0].subagentRunId;
      } else {
        return next;
      }

      let status: SubagentNodeState['status'] = hasRunEnded(state.status)
        ? 'unreported'
        : 'running';
      if (reported) {
        const result = payload.status === 'done' ? 'completed' : payload.status;
        if (result !== 'completed' && result !== 'failed' && result !== 'cancelled') return next;
        status = result;
      }
      const blockedTools = asStringArray(payload.blocked_tools);
      const existing = state.items.find(
        (item): item is TrajectorySubagentGroupItem =>
          item.kind === 'subagent_group' &&
          item.children.some((child) => child.subagentRunId === subagentRunId),
      );
      if (existing && !reported) return next;
      const group =
        existing ??
        state.items.find(
          (item): item is TrajectorySubagentGroupItem =>
            item.kind === 'subagent_group' && item.stepIndex === event.step_index,
        );
      const child = group?.children.find((c) => c.subagentRunId === subagentRunId);
      const label =
        asString(payload.task_title) ?? asString(payload.label) ?? asString(payload.role);
      const updated: SubagentNodeState = {
        callId: child ? child.callId : callId,
        subagentRunId,
        label:
          child?.label ??
          sanitizePublicSummary(label) ??
          `子代理调研 #${subagentRunId.slice(0, 6)}`,
        status,
        stepsUsed: asNumber(payload.steps_used) ?? child?.stepsUsed ?? null,
        maxSteps: child?.maxSteps ?? asNumber(payload.max_steps),
        toolCallsUsed: asNumber(payload.tool_calls_used) ?? child?.toolCallsUsed ?? null,
        maxToolCalls: child?.maxToolCalls ?? asNumber(payload.max_tool_calls),
        allowedToolsCount: child?.allowedToolsCount ?? asNumber(payload.allowed_tools_count),
        blockedTools: blockedTools.length ? blockedTools : (child?.blockedTools ?? []),
        budgetExhausted: Boolean(payload.budget_exhausted),
        seq: child?.seq ?? event.seq,
      };

      if (group) {
        const children = child
          ? group.children.map((c) => (c === child ? updated : c))
          : [...group.children, updated];
        next.items = state.items.map((item) => (item === group ? { ...group, children } : item));
      } else {
        next.items = [
          ...state.items,
          {
            id: `subagent-group-${event.step_index}-${event.seq}`,
            kind: 'subagent_group',
            seq: event.seq,
            stepIndex: event.step_index,
            children: [updated],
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
      next.items = markMissingReports(state.items);
      next.status = 'completed';
      return next;
    }

    case 'run_cancelled': {
      next.status = 'cancelled';
      next.cancelRequested = true;
      next.items = [
        ...markMissingReports(state.items),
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
        ...markMissingReports(state.items),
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
