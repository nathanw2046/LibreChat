import React from 'react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { decideEmployeeApproval, employeeAppService, request } from 'librechat-data-provider';
import type { EmployeeTurn, TEmployeePendingApproval } from 'librechat-data-provider';
import EmployeeApp from '../EmployeeApp';

jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return {
    ...original,
    decideEmployeeApproval: jest.fn(),
  };
});
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: { id: 'one' } }) }));
jest.mock('~/hooks/Nav/useDrawerViewport', () => () => false);
jest.mock('../Menus/OpenSidebar', () => () => null);
jest.mock('../Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));
jest.mock('~/hooks', () => {
  const labels = jest.requireActual('~/locales/zh-Hans/translation.json');
  return {
    useLocalize: () => (key: string) =>
      key.startsWith('com_mt_employee_') ? (labels[key] ?? key) : key,
  };
});
jest.mock('~/store', () => ({
  __esModule: true,
  default: { maximizeChatSpace: 'wide', enterToSend: 'enter' },
}));
jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: (key: string) => key === 'enter',
}));
jest.mock('~/hooks/Input/useComposerBindings', () => () => ({
  shortcutsEnabled: true,
  yieldedChords: new Set(),
}));
jest.mock('@librechat/client', () => ({
  OGDialog: ({ children }: any) => <>{children}</>,
  OGDialogContent: ({ children }: any) => <div role="dialog">{children}</div>,
  OGDialogHeader: ({ children }: any) => <>{children}</>,
  OGDialogTitle: ({ children }: any) => <h2>{children}</h2>,
  Button: ({ children, variant: _variant, asChild, size: _size, ...props }: any) =>
    asChild ? children : <button {...props}>{children}</button>,
}));
jest.mock('@librechat/chat/components', () => ({
  ChatPane: ({ heading, header, messages, composer }: any) => (
    <>
      <h1>{heading}</h1>
      {header}
      {messages}
      {composer}
    </>
  ),
  MessageRow: ({ children }: any) => <div>{children}</div>,
  ComposerFrame: ({ onSubmit, children, hints }: any) => (
    <form onSubmit={onSubmit}>
      {hints}
      {children}
    </form>
  ),
  ComposerField: ({ ariaLabel, textareaProps }: any) => (
    <textarea aria-label={ariaLabel} {...textareaProps} />
  ),
  SendButton: ({ disabled, text }: any) => (
    <button aria-label="com_nav_send_message" type="submit" disabled={disabled || !text.trim()} />
  ),
  composerClearance: () => '',
}));

const employee = {
  id: '00000000-0000-4000-8000-000000000001',
  name: '生产助理',
  username: 'ai-prod',
};
const thread = 'aaaabbbb-0000-4000-8000-000000000001';
const ticketId = 'bbbbcccc-0000-4000-8000-000000000099';
const nextTicketId = 'ccccdddd-0000-4000-8000-000000000100';

const pendingApproval: TEmployeePendingApproval = {
  ticket_id: ticketId,
  run_id: 'run-001',
  resource_id: 'res-001',
  server_key: 'erp_orders',
  publication_revision: 3,
  tool_alias: 'create_work_order',
  tool_name: 'work_order.create',
  arguments_preview: {
    sku: 'MT-900',
    quantity: 25,
    metadata: { priority: 'high' },
  },
  expires_at: '2026-12-26T16:00:00Z',
  status: 'waiting_approval',
};

const waitingTurn: EmployeeTurn = {
  id: 'turn-1',
  question: '帮我新建一张 25 台 MT-900 工单',
  answer: '',
  status: 'waiting_approval',
  run_id: 'run-001',
  pending_approval: pendingApproval,
};

function setup(path = `/employees/${employee.id}?chat=${thread}`) {
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={query}>
        <Routes>
          <Route path="/employees/:employeeId?" element={<EmployeeApp />} />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const mockedDecide = jest.mocked(decideEmployeeApproval);

beforeEach(() => {
  mockedDecide.mockReset();
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'conversations').mockResolvedValue({ items: [], total: 0 });
  jest.spyOn(request, 'get').mockResolvedValue({ items: [], more: false, unread: 0 });
});

afterEach(() => jest.restoreAllMocks());

describe('EmployeeApp write-tool HITL approval card (LC #34)', () => {
  it('renders pending_approval card with service, tool, parameter preview, expiry and approves to render resumed answer', async () => {
    const resolvedTurn: EmployeeTurn = {
      id: waitingTurn.id,
      question: waitingTurn.question,
      answer: '工单 WO-2026-001 已创建完成。',
      status: 'done',
      citations: [{ title: 'ERP 工单记录 WO-2026-001' }],
      pending_approval: null,
    };
    jest
      .spyOn(employeeAppService, 'history')
      .mockResolvedValueOnce({ employee, items: [waitingTurn] })
      .mockResolvedValue({ employee, items: [resolvedTurn] });

    let resolveDecision!: (value: EmployeeTurn) => void;
    mockedDecide.mockImplementationOnce(
      () =>
        new Promise<EmployeeTurn>((resolve) => {
          resolveDecision = resolve;
        }),
    );

    setup();

    expect(await screen.findByText('写操作待本人确认')).toBeInTheDocument();
    expect(screen.getByText('erp_orders')).toBeInTheDocument();
    expect(screen.getByText('work_order.create')).toBeInTheDocument();
    expect(screen.getByText('sku')).toBeInTheDocument();
    expect(screen.getByText('MT-900')).toBeInTheDocument();
    expect(screen.getByText('25')).toBeInTheDocument();
    expect(screen.getByText(/"priority": "high"/)).toBeInTheDocument();
    expect(screen.getByTestId('employee-approval-card')).toBeInTheDocument();

    const approveBtn = screen.getByRole('button', { name: '确认执行' });
    const rejectBtn = screen.getByRole('button', { name: '拒绝执行' });
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(approveBtn).toBeDisabled();
      expect(rejectBtn).toBeDisabled();
    });
    expect(mockedDecide).toHaveBeenCalledTimes(1);
    expect(mockedDecide).toHaveBeenCalledWith(employee.id, ticketId, {
      decision: 'approve',
      conversation_id: thread,
    });

    resolveDecision(resolvedTurn);

    expect(await screen.findByText('工单 WO-2026-001 已创建完成。')).toBeInTheDocument();
    expect(screen.getByText('ERP 工单记录 WO-2026-001')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByTestId('employee-approval-card')).toBeNull();
    });
  });

  it('rejects a pending approval via decideEmployeeApproval and clears the card', async () => {
    const rejectedTurn: EmployeeTurn = {
      id: waitingTurn.id,
      question: waitingTurn.question,
      answer: '已取消创建工单。',
      status: 'done',
      pending_approval: null,
    };
    jest
      .spyOn(employeeAppService, 'history')
      .mockResolvedValueOnce({ employee, items: [waitingTurn] })
      .mockResolvedValue({ employee, items: [rejectedTurn] });
    mockedDecide.mockResolvedValueOnce(rejectedTurn);

    setup();

    fireEvent.click(await screen.findByRole('button', { name: '拒绝执行' }));

    await waitFor(() => {
      expect(mockedDecide).toHaveBeenCalledWith(employee.id, ticketId, {
        decision: 'reject',
        conversation_id: thread,
      });
    });
    expect(await screen.findByText('已取消创建工单。')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByTestId('employee-approval-card')).toBeNull();
    });
  });

  it('shows approval card returned directly by sendEmployeeMessage and handles chained approval steps', async () => {
    const chainedTurn: EmployeeTurn = {
      id: waitingTurn.id,
      question: waitingTurn.question,
      answer: '',
      status: 'waiting_approval',
      pending_approval: {
        ...pendingApproval,
        ticket_id: nextTicketId,
        tool_name: 'work_order.dispatch',
        arguments_preview: { order_id: 'WO-2026-001' },
      },
    };
    let currentItems: EmployeeTurn[] = [];
    jest
      .spyOn(employeeAppService, 'history')
      .mockImplementation(async () => ({ employee, items: currentItems }));
    jest.spyOn(request, 'post').mockResolvedValue({ intent: 'chat' });
    jest.spyOn(employeeAppService, 'send').mockImplementationOnce(async () => {
      currentItems = [waitingTurn];
      return waitingTurn;
    });
    mockedDecide.mockImplementationOnce(async () => {
      currentItems = [chainedTurn];
      return chainedTurn;
    });

    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: () => '00000000-0000-4000-8000-000000000002',
    });

    setup();

    const composer = await screen.findByRole('textbox', { name: 'com_ui_message_input' });
    await waitFor(() => expect(composer).toBeEnabled());
    fireEvent.change(composer, { target: { value: waitingTurn.question } });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));

    expect(await screen.findByText('work_order.create')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));

    expect(await screen.findByText('work_order.dispatch')).toBeInTheDocument();
    expect(screen.getByText('WO-2026-001')).toBeInTheDocument();
  });

  it('shows inline error notice on 410 expired ticket and allows dismissing the card', async () => {
    jest.spyOn(employeeAppService, 'history').mockResolvedValue({ employee, items: [waitingTurn] });
    mockedDecide.mockRejectedValueOnce({
      response: { status: 410, data: { error: '该审批单已过期，请重新发起操作。' } },
    });

    setup();

    fireEvent.click(await screen.findByRole('button', { name: '确认执行' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('该审批单已过期，请重新发起操作。');
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    await waitFor(() => {
      expect(screen.queryByTestId('employee-approval-card')).toBeNull();
    });
  });
});
