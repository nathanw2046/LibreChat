import { TextDecoder } from 'util';
import { harnessRunService, request } from 'librechat-data-provider';
import { fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { HarnessPublicEvent } from 'librechat-data-provider';
import { applyPublicEvent, createInitialTrajectoryState } from '../trajectoryReducer';
import HarnessTrajectoryBlock from '../HarnessTrajectoryBlock';
import { useHarnessRunStream } from '../useHarnessRunStream';

jest.mock('../RunArtifactCards', () => () => null);
jest.mock('librechat-data-provider', () => ({
  harnessRunService: {
    getRun: jest.fn(),
    eventsUrl: jest.fn((id, seq) => `/runs/${id}/events?after_seq=${seq}`),
  },
  request: { authenticatedFetch: jest.fn() },
}));

const parent = '10000000-0000-4000-8000-000000000001';
const first = '20000000-0000-4000-8000-000000000002';
const second = '30000000-0000-4000-8000-000000000003';
const event = (
  seq: number,
  event_type: string,
  payload: Record<string, unknown> = {},
  run_id = parent,
): HarnessPublicEvent => ({ seq, run_id, event_type, step_index: 1, payload });
const spawn = (seq: number, id: string) => event(seq, 'subagent_spawned', { subagent_run_id: id });
const report = (seq: number, id: string, status: string) =>
  event(seq, 'subagent_reported', { subagent_run_id: id, status });
const todos = [
  { id: 'todo-1', title: '步骤 1', status: 'done' },
  { id: 'todo-2', title: '步骤 2', status: 'blocked' },
];

const events = [
  event(1, 'run_started'),
  event(2, 'todo_updated', { todos }),
  spawn(3, first),
  spawn(4, second),
  report(5, second, 'completed'),
  report(6, first, 'completed'),
  event(7, 'run_completed'),
];

function replay(frames: HarnessPublicEvent[]) {
  const bytes = Buffer.from(
    frames
      .map((e) => `id: ${e.seq}\r\nevent: ${e.event_type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`)
      .join(''),
  );
  let cursor = 0;
  return {
    ok: true,
    body: {
      getReader: () => ({
        read: async () => {
          if (cursor >= bytes.length) return { done: true };
          const value = bytes.subarray(cursor, cursor + 13);
          cursor += 13;
          return { done: false, value };
        },
      }),
    },
  };
}

const fetchStream = request.authenticatedFetch as jest.Mock;
const summary = harnessRunService.getRun as jest.Mock;
const apply = (frames: HarnessPublicEvent[]) =>
  frames.reduce(applyPublicEvent, createInitialTrajectoryState(parent));

beforeAll(() => {
  if (!globalThis.TextDecoder) Object.assign(globalThis, { TextDecoder });
});

beforeEach(() => {
  jest.clearAllMocks();
  fetchStream.mockReset();
  summary.mockReset();
  summary.mockImplementation(async (id: string) => ({
    id,
    status: 'completed',
    kind: id === parent ? 'employee_chat' : 'subagent',
    last_seq: id === parent ? 7 : 1,
  }));
});

it('consumes restricted empty frames without manufacturing children or completions', () => {
  const state = apply([
    event(1, 'subagent_spawned'),
    event(2, 'subagent_reported'),
    spawn(3, 'sub-3'),
    spawn(4, parent),
    report(5, '../other', 'completed'),
    spawn(6, first),
    event(7, 'subagent_reported', { subagent_run_id: first }),
    report(8, first, 'unknown'),
    event(9, 'subagent_reported', { subagent_run_id: first, status: 'completed' }, second),
  ]);
  expect(state.lastSeq).toBe(8);
  expect(state.items).toMatchObject([{ children: [{ subagentRunId: first, status: 'running' }] }]);
});

it('matches unrestricted call-only reports within a step and never lets a call ID override a run ID', () => {
  const state = apply([
    event(1, 'subagent_spawned', { subagent_run_id: first, call_id: 'c' }),
    spawn(2, second),
    event(3, 'subagent_reported', { subagent_run_id: second, call_id: 'c', status: 'cancelled' }),
    event(4, 'subagent_reported', { call_id: 'c', status: 'done' }),
    spawn(5, first),
    report(6, second, 'cancelled'),
  ]);
  expect(state.items).toMatchObject([
    {
      children: [
        { subagentRunId: first, status: 'completed', seq: 1 },
        { subagentRunId: second, status: 'cancelled', seq: 2 },
      ],
    },
  ]);
});

it('retains the full ordered plan across redacted frames and clears only on an explicit empty plan', () => {
  const plan = Array.from({ length: 50 }, (_, i) => ({
    id: `todo-${i + 1}`,
    title: `步骤 ${i + 1}`,
    status: 'pending',
  }));
  const state = apply([event(1, 'todo_updated', { todos: plan }), event(2, 'todo_updated')]);
  expect(state.todos).toEqual(plan);
  expect(applyPublicEvent(state, event(3, 'todo_updated', { todos: [] })).todos).toEqual([]);
});

it('restores ordered child progress and todo counts on reload, reading only expanded children', async () => {
  fetchStream
    .mockResolvedValueOnce(replay(events))
    .mockResolvedValueOnce(replay([events[0], ...events]))
    .mockResolvedValueOnce(replay([event(1, 'run_completed', {}, first)]));
  const live = render(<HarnessTrajectoryBlock runId={parent} isLive={true} />);
  await screen.findByText(/2\/2 已完成/);
  expect(screen.getByText('任务进度 1/2')).toBeInTheDocument();
  live.unmount();
  render(<HarnessTrajectoryBlock runId={parent} isLive={false} />);
  expect(fetchStream).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button'));
  const tree = within(await screen.findByTestId('harness-subagent-tree'));
  expect(tree.getByText(/2\/2 已完成/)).toBeInTheDocument();
  expect(tree.queryByText(/0 次工具/)).not.toBeInTheDocument();
  const buttons = tree.getAllByRole('button');
  expect(buttons).toHaveLength(3);
  expect(buttons[1]).toHaveTextContent('#200000');
  expect(buttons[2]).toHaveTextContent('#300000');
  fireEvent.click(screen.getByText('任务进度 1/2'));
  expect(screen.getByText('受阻')).toBeInTheDocument();
  expect(screen.getByText('步骤 1')).toHaveClass('line-through');
  expect(fetchStream).toHaveBeenCalledTimes(2);
  fireEvent.click(buttons[1]);
  await tree.findByText('子代理暂无公开工具调用记录。');
  await waitFor(() => expect(summary).toHaveBeenCalledWith(first));
  expect(harnessRunService.eventsUrl).toHaveBeenCalledWith(first, 0);
  expect(harnessRunService.eventsUrl).not.toHaveBeenCalledWith(second, 0);
  expect(fetchStream).toHaveBeenCalledTimes(3);
});

it('does not count failed or cancelled children as successful or preload denied details', async () => {
  fetchStream
    .mockResolvedValueOnce(
      replay([
        ...events.slice(0, 4),
        report(5, first, 'failed'),
        report(6, second, 'cancelled'),
        events[6],
      ]),
    )
    .mockResolvedValueOnce({ ok: false, status: 404 });
  render(<HarnessTrajectoryBlock runId={parent} isLive={true} />);
  await screen.findByText(/0\/2 · 1 失败 · 1 已停止/);
  const tree = within(screen.getByTestId('harness-subagent-tree'));
  expect(tree.queryByText(/已完成/)).not.toBeInTheDocument();
  expect(fetchStream).toHaveBeenCalledTimes(1);
  fireEvent.click(tree.getAllByRole('button')[2]);
  await tree.findByText('当前无法读取任务轨迹，请刷新页面后重试。');
  expect(fetchStream).toHaveBeenCalledTimes(2);
});

it('resumes a truncated replay from the last contiguous event, ignoring other runs and duplicates', async () => {
  fetchStream
    .mockResolvedValueOnce(replay([events[0], event(2, 'run_completed', {}, second), events[2]]))
    .mockResolvedValueOnce(replay(events));
  render(<HarnessTrajectoryBlock runId={parent} isLive={false} />);
  fireEvent.click(screen.getByRole('button'));
  await screen.findByText(/2\/2 已完成/, {}, { timeout: 3000 });
  expect(screen.getByText('任务进度 1/2')).toBeInTheDocument();
  expect(fetchStream).toHaveBeenLastCalledWith(
    `/runs/${parent}/events?after_seq=1`,
    expect.objectContaining({
      headers: expect.objectContaining({ 'Last-Event-ID': '1' }),
    }),
  );
});

it.each(['cancelled', 'failed', 'completed'])(
  'shows missing reports when the parent is %s without guessing the outcome',
  async (status) => {
    summary.mockResolvedValue({ id: parent, last_seq: 6, status });
    fetchStream.mockResolvedValueOnce(replay([...events.slice(0, 5), event(6, `run_${status}`)]));
    render(<HarnessTrajectoryBlock runId={parent} isLive={true} />);
    await screen.findByText(/1\/2 · 1 未收到回报/);
    const tree = within(screen.getByTestId('harness-subagent-tree'));
    expect(tree.getByText('未收到回报')).toBeInTheDocument();
    expect(tree.queryByText('执行中')).not.toBeInTheDocument();
    expect(tree.getByText('已完成')).toBeInTheDocument();
  },
);

it('does not invent tools from hidden events, and preserves only the public skill summary', () => {
  const state = apply([
    spawn(1, first),
    event(2, 'tool_call'),
    report(3, first, 'failed'),
    event(4, 'tool_result'),
    event(5, 'tool_result', { summary: '已读取企业参考资料' }),
  ]);
  expect(state.lastSeq).toBe(5);
  expect(state.toolCallsUsed).toBe(0);
  expect(state.items).toMatchObject([
    { kind: 'subagent_group', children: [{ status: 'failed' }] },
    { kind: 'skill', label: '已读取企业参考资料', expandable: false },
  ]);
});

const denied = '当前无法读取任务轨迹，请刷新页面后重试。';

it.each([401, 403, 404])('does not subscribe after a denied summary (%i)', async (status) => {
  summary.mockRejectedValue({ response: { status } });
  const { result, rerender } = renderHook(
    (enabled: boolean) => useHarnessRunStream({ runId: parent, mode: 'live', enabled }),
    { initialProps: true },
  );
  await waitFor(() => expect(result.current.error).toBe(denied));
  rerender(false);
  rerender(true);
  expect(summary).toHaveBeenCalledTimes(1);
  expect(fetchStream).not.toHaveBeenCalled();
});

it.each([401, 403, 404])(
  'clears the replay cursor and all prior material when the final summary denies (%i)',
  async (status) => {
    summary
      .mockResolvedValueOnce({
        id: parent,
        status: 'completed',
        last_seq: 7,
        todos,
        output_artifacts: [{ file_id: 'f1' }],
      })
      .mockRejectedValueOnce({ response: { status } });
    fetchStream.mockResolvedValueOnce(replay(events));
    const onTerminal = jest.fn();
    const { result } = renderHook(() =>
      useHarnessRunStream({ runId: parent, mode: 'live', onTerminal }),
    );
    await waitFor(() => expect(result.current.error).toBe(denied));
    expect(result.current.state).toMatchObject({
      items: [],
      todos: [],
      artifacts: [],
      lastSeq: 0,
      seenSeqs: [],
      isReconnecting: false,
    });
    expect(fetchStream).toHaveBeenCalledTimes(1);
    expect(onTerminal).not.toHaveBeenCalled();
  },
);

it('discards earlier progress when a resumed stream is denied', async () => {
  summary.mockResolvedValue({ id: parent, status: 'running', last_seq: 2 });
  fetchStream
    .mockResolvedValueOnce(replay(events.slice(0, 2)))
    .mockResolvedValueOnce({ ok: false, status: 403 });
  const { result } = renderHook(() => useHarnessRunStream({ runId: parent, mode: 'live' }));
  await waitFor(() => expect(result.current.state.todos).toHaveLength(2));
  await waitFor(() => expect(result.current.error).toBe(denied), { timeout: 3000 });
  expect(result.current.state).toMatchObject({
    items: [],
    todos: [],
    lastSeq: 0,
    seenSeqs: [],
    isReconnecting: false,
  });
  expect(fetchStream).toHaveBeenCalledTimes(2);
});

it('forgets earlier tool rows if a lazy detail is refused at EOF', async () => {
  const child = { id: first, status: 'completed', last_seq: 1 };
  let denyChild: () => void = () => {};
  summary
    .mockImplementationOnce(async () => ({ id: parent, status: 'completed', last_seq: 7 }))
    .mockImplementationOnce(async () => ({ id: parent, status: 'completed', last_seq: 7 }))
    .mockResolvedValueOnce(child)
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          denyChild = () => reject({ status: 404 });
        }),
    );
  fetchStream
    .mockResolvedValueOnce(replay(events))
    .mockResolvedValueOnce(replay([event(1, 'tool_call', { tool: 'sample_read' }, first)]));
  render(<HarnessTrajectoryBlock runId={parent} isLive={true} />);
  await screen.findByText(/2\/2 已完成/);
  fireEvent.click(within(screen.getByTestId('harness-subagent-tree')).getAllByRole('button')[1]);
  await screen.findByText('sample_read');
  denyChild();
  await screen.findByText(denied);
  expect(screen.queryByText('sample_read')).not.toBeInTheDocument();
  expect(fetchStream).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  'recovers after EOF on a frame boundary and a failed final summary (initial unavailable: %s)',
  async (unavailable) => {
    if (unavailable) summary.mockRejectedValueOnce({ response: { status: 503 } });
    else summary.mockResolvedValueOnce({ id: parent, status: 'running', last_seq: 2 });
    summary.mockRejectedValueOnce({ response: { status: 503 } });
    fetchStream
      .mockResolvedValueOnce(replay(events.slice(0, 2)))
      .mockResolvedValueOnce(replay(events.slice(2)));
    const { result } = renderHook(() => useHarnessRunStream({ runId: parent, mode: 'replay' }));
    await waitFor(() => expect(result.current.state.isReconnecting).toBe(true));
    expect(result.current.state.todos).toHaveLength(2);
    await waitFor(() => expect(result.current.state.lastSeq).toBe(7), { timeout: 3000 });
    expect(fetchStream).toHaveBeenLastCalledWith(
      `/runs/${parent}/events?after_seq=2`,
      expect.anything(),
    );
    expect(result.current.state.status).toBe('completed');
    expect(result.current.error).toBeNull();
  },
);

it.each(['waiting_approval', 'waiting_clarification'])(
  'does not reuse a %s snapshot after a resume and EOF',
  async (status) => {
    const onTerminal = jest.fn();
    const final = { id: parent, status: 'completed', last_seq: 4 };
    summary
      .mockResolvedValueOnce({ id: parent, status, last_seq: 2 })
      .mockRejectedValueOnce({ response: { status: 503 } })
      .mockResolvedValue(final);
    fetchStream
      .mockResolvedValueOnce(
        replay([
          event(1, 'run_started'),
          event(2, 'run_waiting', { status }),
          event(3, 'hitl_resumed'),
        ]),
      )
      .mockResolvedValueOnce(replay([event(4, 'run_completed')]));
    const { result } = renderHook(() =>
      useHarnessRunStream({ runId: parent, mode: 'live', onTerminal }),
    );
    await waitFor(() => expect(result.current.state.lastSeq).toBe(3));
    expect(onTerminal).not.toHaveBeenCalled();
    expect(result.current.state.status).toBe('running');
    await waitFor(() => expect(result.current.state.lastSeq).toBe(4), { timeout: 3000 });
    expect(onTerminal).toHaveBeenCalledTimes(1);
    expect(onTerminal).toHaveBeenCalledWith('completed', parent);
    expect(fetchStream).toHaveBeenLastCalledWith(
      `/runs/${parent}/events?after_seq=3`,
      expect.objectContaining({ headers: expect.objectContaining({ 'Last-Event-ID': '3' }) }),
    );
  },
);

it('renders one static protected badge per projected skill action without double prefixes', () => {
  const activation = { summary: '已应用企业业务规范' };
  const reference = { summary: '已读取企业参考资料' };
  const state = apply([
    event(1, 'tool_call', activation),
    event(2, 'skill_activated', activation),
    event(3, 'tool_result', activation),
    event(4, 'tool_call', activation),
    event(5, 'skill_activated', activation),
    event(6, 'tool_result', activation),
    event(7, 'tool_call', reference),
    event(8, 'tool_result', reference),
    event(9, 'tool_call', { summary: '已执行企业技能脚本' }),
    event(10, 'tool_result', { summary: '已执行企业技能脚本' }),
  ]);
  render(<HarnessTrajectoryBlock runId={parent} isLive={true} externalState={state} />);
  const badges = screen.getAllByTestId('harness-skill-redacted');
  expect(badges.map((badge) => badge.textContent)).toEqual([
    '已应用企业业务规范（内容受保护）',
    '已应用企业业务规范（内容受保护）',
    '已读取企业参考资料（内容受保护）',
    '已执行企业技能脚本（内容受保护）',
  ]);
  expect(badges.every((badge) => within(badge).queryByRole('button') === null)).toBe(true);
});

it('does not collapse distinct, interrupted or cross-step projected skill actions', () => {
  const activation = { summary: '已应用企业业务规范' };
  const state = apply([
    event(1, 'tool_call', activation),
    event(2, 'tool_call', activation),
    event(3, 'tool_result', { summary: '已读取企业参考资料' }),
    event(4, 'tool_call', activation),
    event(5, 'run_progress'),
    event(6, 'tool_result', activation),
    event(7, 'tool_call', activation),
    { ...event(8, 'tool_result', activation), step_index: 2 },
    event(9, 'tool_call', { ...activation, call_id: 'a' }),
    event(10, 'tool_result', { ...activation, call_id: 'b' }),
  ]);
  expect(state.items.map((item) => item.seq)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10]);
});
