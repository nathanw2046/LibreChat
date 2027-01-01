import {
  addQueuedSteer,
  applyPublicEvent,
  applyRunSummary,
  createInitialTrajectoryState,
  sanitizePublicSummary,
} from '../trajectoryReducer';

describe('trajectoryReducer', () => {
  const runId = 'run-test-1';

  it('deduplicates replayed events by seq cursor (after_seq reconnect safety)', () => {
    let state = createInitialTrajectoryState(runId);
    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 1,
      step_index: 1,
      event_type: 'tool_call',
      payload: { call_id: 'c1', tool: 'erp_query' },
    });
    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 1,
      step_index: 1,
      event_type: 'tool_call',
      payload: { call_id: 'c1', tool: 'erp_query' },
    });
    expect(state.items).toHaveLength(1);
    expect(state.lastSeq).toBe(1);
    expect(state.toolCallsUsed).toBe(1);
  });

  it('pairs tool_call and tool_result with offloaded badge and strips sandbox paths', () => {
    let state = createInitialTrajectoryState(runId);
    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 1,
      step_index: 1,
      event_type: 'tool_call',
      payload: { call_id: 'c1', tool: 'erp_sales_query' },
    });
    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 2,
      step_index: 1,
      event_type: 'tool_result',
      payload: {
        call_id: 'c1',
        tool: 'erp_sales_query',
        ok: true,
        duration_ms: 420,
        offloaded: true,
        summary: '结果已写入 /mnt/data/run_1/output.json 共 1200 行',
      },
    });
    expect(state.items).toHaveLength(1);
    const item = state.items[0];
    expect(item.kind).toBe('tool');
    if (item.kind === 'tool') {
      expect(item.status).toBe('completed');
      expect(item.durationMs).toBe(420);
      expect(item.offloaded).toBe(true);
      expect(item.summary).not.toContain('/mnt/data/');
      expect(item.summary).toContain('[沙箱受保护路径]');
    }
  });

  it('enforces LC-019 static non-expandable redaction for managed company skills', () => {
    let state = createInitialTrajectoryState(runId);
    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 1,
      step_index: 1,
      event_type: 'skill_activated',
      payload: {
        display_name: '财务对账规范 /opt/metactic/skills/SKILL.md',
        body: 'SECRET PROMPT BODY',
      },
    });
    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 2,
      step_index: 1,
      event_type: 'tool_call',
      payload: { call_id: 'c-skill', tool: 'load_skill' },
    });
    expect(state.items).toHaveLength(2);
    for (const item of state.items) {
      expect(item.kind).toBe('skill');
      if (item.kind === 'skill') {
        expect(item.expandable).toBe(false);
        expect(item.label).not.toContain('SKILL.md');
        expect(item.label).not.toContain('/opt/metactic');
        expect(JSON.stringify(item)).not.toContain('SECRET PROMPT BODY');
      }
    }
    expect(sanitizePublicSummary('read SKILL.md from /mnt/data/x')).not.toContain('SKILL.md');
  });

  it('groups 1..N parallel subagents in the same step and updates them on subagent_reported', () => {
    let state = createInitialTrajectoryState(runId);
    for (let i = 1; i <= 5; i++) {
      state = applyPublicEvent(state, {
        run_id: runId,
        seq: i,
        step_index: 2,
        event_type: 'subagent_spawned',
        payload: {
          call_id: `sub-call-${i}`,
          subagent_run_id: `20000000-0000-4000-8000-00000000000${i}`,
          task_title: `区域 ${i} 销售调研`,
          max_steps: 6,
          max_tool_calls: 8,
          blocked_tools: ['erp_write_order'],
        },
      });
    }
    expect(state.items).toHaveLength(1);
    const group = state.items[0];
    expect(group.kind).toBe('subagent_group');
    if (group.kind === 'subagent_group') {
      expect(group.children).toHaveLength(5);
      expect(group.children.every((c) => c.status === 'running')).toBe(true);
    }

    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 6,
      step_index: 2,
      event_type: 'subagent_reported',
      payload: {
        call_id: 'sub-call-2',
        subagent_run_id: '20000000-0000-4000-8000-000000000002',
        status: 'completed',
        steps_used: 3,
        tool_calls_used: 4,
        blocked_tools: ['erp_write_order'],
      },
    });
    const updatedGroup = state.items[0];
    if (updatedGroup.kind === 'subagent_group') {
      const child2 = updatedGroup.children.find(
        (c) => c.subagentRunId === '20000000-0000-4000-8000-000000000002',
      );
      expect(child2?.status).toBe('completed');
      expect(child2?.stepsUsed).toBe(3);
      expect(child2?.toolCallsUsed).toBe(4);
    }
  });

  it('transitions queued steer to applied and tracks compaction & todos', () => {
    let state = createInitialTrajectoryState(runId);
    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 1,
      step_index: 1,
      event_type: 'todo_updated',
      payload: {
        todos: [
          { id: '1', title: '拉取销量', status: 'completed' },
          { id: '2', title: '生成图表', status: 'in_progress' },
        ],
      },
    });
    expect(state.todos).toHaveLength(2);

    state = addQueuedSteer(state, '加上去年同期对比', 77);
    expect(state.items.some((i) => i.kind === 'steer' && i.status === 'queued')).toBe(true);

    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 2,
      step_index: 2,
      event_type: 'steer_applied',
      payload: { steer_id: 77 },
    });
    const steerItem = state.items.find((i) => i.kind === 'steer');
    expect(steerItem?.kind === 'steer' && steerItem.status).toBe('applied');

    state = applyPublicEvent(state, {
      run_id: runId,
      seq: 3,
      step_index: 3,
      event_type: 'context_compacted',
      payload: {},
    });
    expect(state.compactionCount).toBe(1);
    expect(state.items.some((i) => i.kind === 'compaction')).toBe(true);

    state = applyRunSummary(state, {
      id: runId,
      kind: 'employee_chat',
      status: 'completed',
      todos: state.todos,
      output_artifacts: [{ file_id: 'f1', name: 'report.xlsx', bytes: 2048 }],
      last_seq: 3,
    });
    expect(state.status).toBe('completed');
    expect(state.artifacts).toHaveLength(1);
  });
});
