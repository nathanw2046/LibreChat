import React from 'react';
import { createInstance } from 'i18next';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { dataService, employeeAppService, request } from 'librechat-data-provider';
import type { TOptions } from 'i18next';
import type { TranslationKeys } from '~/hooks/useLocalize';
import EmployeeDirectoryPanel from '~/components/Nav/EmployeeDirectoryPanel';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';
import EmployeeAppButton from '~/components/Nav/EmployeeAppButton';
import zhHans from '~/locales/zh-Hans/translation.json';
import en from '~/locales/en/translation.json';
import EmployeeApp from '../EmployeeApp';
import WorkInbox from '../WorkInbox';

jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return { ...original, dataService: { ...original.dataService, uploadImage: jest.fn() } };
});
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: { id: 'one' } }) }));
jest.mock('~/hooks/Nav/useDrawerViewport', () => () => false);
jest.mock('../Menus/OpenSidebar', () => () => null);
const labels = createInstance();
beforeAll(async () => {
  await labels.init({
    lng: 'zh-Hans',
    fallbackLng: 'en',
    resources: { 'zh-Hans': { translation: zhHans }, en: { translation: en } },
    interpolation: { escapeValue: false },
  });
});
// Keep the chat harness's existing key assertions while exercising the real
// workspace labels, including Chinese fallback and interpolated values.
const chatKeys = new Set([
  'com_ui_message_input',
  'com_endpoint_message_new',
  'com_nav_send_message',
  'com_ui_conversation_not_found',
  'com_ui_refresh',
]);
const mockLocalize = jest.fn((key: TranslationKeys, options?: TOptions) =>
  chatKeys.has(key) ? key : labels.t(key, options),
);
jest.mock('~/hooks', () => ({ useLocalize: () => mockLocalize }));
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
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
  OGDialog: ({ children }: any) => <>{children}</>,
  OGDialogContent: ({ children }: any) => <div role="dialog">{children}</div>,
  OGDialogHeader: ({ children }: any) => <>{children}</>,
  OGDialogTitle: ({ children }: any) => <h2>{children}</h2>,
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
  name: '总经理助理',
  username: 'ai-gm',
};
const turn = { id: 'request', question: '你好', answer: '收到', status: 'done' };
function setup(path = '/employees', mtPortalUrl?: string) {
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (mtPortalUrl) query.setQueryData(startupConfigKey(false), { mtPortalUrl });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={query}>
        <EmployeeAppButton row />
        {path === '/employees' && <EmployeeDirectoryPanel />}
        <Routes>
          <Route path="/employees/inbox" element={<WorkInbox />} />
          <Route path="/employees/:employeeId?" element={<EmployeeApp />} />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}
beforeEach(() => {
  jest.spyOn(employeeAppService, 'conversations').mockResolvedValue({ items: [], total: 0 });
  jest.spyOn(request, 'get').mockImplementation(async (url) => {
    if (url.startsWith('/api/models/lc-apps/inbox?')) return { items: [], more: false, unread: 0 };
    throw new Error('Unexpected employee GET: ' + url);
  });
});
afterEach(() => jest.restoreAllMocks());
test('hides launcher without app grant and never fetches directory', async () => {
  const discovery = jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: [] });
  const dir = jest.spyOn(employeeAppService, 'directory');
  setup();
  await waitFor(() => expect(discovery).toHaveBeenCalled());
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  expect(dir).not.toHaveBeenCalled();
});
test('opens an employee, sends a private turn, and reads back its answer', async () => {
  jest.spyOn(request, 'post').mockResolvedValue({ intent: 'chat' });
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'directory').mockResolvedValue({ items: [employee], total: 1 });
  jest
    .spyOn(employeeAppService, 'history')
    .mockResolvedValueOnce({ employee, items: [] })
    .mockResolvedValue({ employee, items: [turn] });
  const send = jest.spyOn(employeeAppService, 'send').mockResolvedValue(turn);
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    configurable: true,
    value: () => '00000000-0000-4000-8000-000000000002',
  });
  setup();
  fireEvent.click(await screen.findByRole('link', { name: '总经理助理(ai-gm)' }));
  await screen.findByRole('heading', { name: '总经理助理(ai-gm)' });
  expect(mockLocalize).toHaveBeenCalledWith('com_mt_employee_app');
  expect(screen.getByRole('link', { name: '找 AI 员工', current: 'page' })).toHaveAttribute(
    'href',
    '/employees/' + employee.id,
  );
  const composer = screen.getByRole('textbox', { name: 'com_ui_message_input' });
  const submit = screen.getByRole('button', { name: 'com_nav_send_message' });
  expect(composer).toBeEnabled();
  expect(composer).toHaveAttribute('placeholder', 'com_endpoint_message_new');
  expect(submit).toBeDisabled();
  fireEvent.change(composer, { target: { value: '你好' } });
  expect(submit).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
  expect(await screen.findByText('收到')).toBeTruthy();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe(employee.id);
});
test.each([
  ['https://console.example.test/api/v1/portal-auth/login?entry=portal_skills', true],
  ['http://console.example.test/api/v1/portal-auth/login?entry=portal_skills', false],
  [undefined, false],
] as const)(
  'applies the configured portal only to the delivered employee answer (%s)',
  async (url, enabled) => {
    const path = '/api/v1/knowledge/citations/doc-A/snapshot_1/2';
    const question = '[用户输入](' + path + ')';
    const answer = '受理条件 [E01](' + path + ')。';
    jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
    jest.spyOn(employeeAppService, 'history').mockResolvedValue({
      employee,
      items: [{ ...turn, question, answer }],
    });
    setup('/employees/' + employee.id, url);
    expect(await screen.findByText(question)).toBeVisible();
    expect(screen.queryByRole('link', { name: '用户输入' })).toBeNull();
    expect(screen.getByText('E01')).toBeVisible();
    const source = screen.queryByRole('link', { name: 'E01' });
    if (enabled) {
      expect(source).toHaveAttribute('href', 'https://console.example.test' + path);
    } else {
      expect(source).toBeNull();
    }
  },
);

test('revoked deep link hides employee name and disables sending', async () => {
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  const history = jest.spyOn(employeeAppService, 'history').mockRejectedValue(new Error('denied'));
  setup('/employees/' + employee.id);
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_conversation_not_found');
  expect(history).toHaveBeenCalledWith(employee.id);
  expect(screen.queryByText('总经理助理(ai-gm)')).toBeNull();
  expect(screen.getByRole('button', { name: 'com_nav_send_message' })).toBeDisabled();
});

test('sends decoded PNG dimensions with the LC upload and the saved file ID with the turn', async () => {
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'history').mockResolvedValue({ employee, items: [] });
  const send = jest.spyOn(employeeAppService, 'send').mockResolvedValue(turn);
  const uploaded = jest.spyOn(dataService, 'uploadImage').mockResolvedValue({
    file_id: employee.id,
  } as Awaited<ReturnType<typeof dataService.uploadImage>>);
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    configurable: true,
    value: () => employee.id,
  });
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  const close = jest.fn();
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    value: async () => ({ width: 240, height: 90, close }),
  });
  try {
    const { container } = setup('/employees/' + employee.id);
    await screen.findByRole('button', { name: '添加附件' });
    fireEvent.change(container.querySelector('input[type=file]')!, {
      target: { files: [new File(['image'], 'sample.png', { type: 'image/png' })] },
    });
    await screen.findByText('sample.png');
    const form = uploaded.mock.calls[0][0];
    expect([form.get('width'), form.get('height')]).toEqual(['240', '90']);
    expect(close).toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '读图' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        employee.id,
        expect.objectContaining({ file_id: employee.id, text: '读图' }),
      ),
    );
  } finally {
    if (prior) Object.defineProperty(globalThis, 'createImageBitmap', prior);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  }
});

test('opening another employee’s schedules preserves the selected chat and its draft', async () => {
  const second = {
    id: '00000000-0000-4000-8000-000000000009',
    name: '生产助理',
    username: 'ai-prod',
  };
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest
    .spyOn(employeeAppService, 'directory')
    .mockResolvedValue({ items: [employee, second], total: 2 });
  const history = jest.spyOn(employeeAppService, 'history').mockImplementation(async (id) => ({
    employee: id === second.id ? second : employee,
    items: [],
  }));
  const get = jest.spyOn(request, 'get').mockResolvedValue({ items: [], more: false, unread: 0 });
  setup();
  fireEvent.click(await screen.findByRole('link', { name: '总经理助理(ai-gm)' }));
  const input = await screen.findByRole('textbox', { name: 'com_ui_message_input' });
  fireEvent.change(input, { target: { value: '草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '生产助理(ai-prod)的定时任务' }));
  await screen.findByText('暂无定时计划');
  expect(get.mock.calls.some(([url]) => String(url).includes('employee_id=' + second.id))).toBe(
    true,
  );
  expect(input).toHaveValue('草稿');
  expect(history).not.toHaveBeenCalledWith(second.id);
  fireEvent.click(screen.getByRole('link', { name: '生产助理(ai-prod)' }));
  await screen.findByRole('heading', { name: '生产助理(ai-prod)' });
  expect(history).toHaveBeenCalledWith(second.id);
});

test('shows a bounded report proposal and schedules only after explicit confirmation', async () => {
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'directory').mockResolvedValue({ items: [employee], total: 1 });
  let items: (typeof turn)[] = [];
  jest.spyOn(employeeAppService, 'history').mockImplementation(async () => ({ employee, items }));
  const send = jest.spyOn(employeeAppService, 'send');
  const proposal = {
    intent: 'schedule',
    token: 'signed',
    count: 3,
    frequency: '每 10 分钟',
    spec: { query: '查询2025年全年销售额', source: 'aw_sales', minutes: 10, duration_minutes: 30 },
  };
  const post = jest
    .spyOn(request, 'post')
    .mockImplementationOnce(async () => {
      const entry = { ...turn, answer: '共 3 次', proposal };
      items = [entry];
      return { ...proposal, turn: entry };
    })
    .mockImplementationOnce(async () => {
      const entry = { ...turn, answer: '计划已开启' };
      items = [entry];
      return { active: true, turn: entry };
    });
  setup();
  fireEvent.click(await screen.findByRole('link', { name: '总经理助理(ai-gm)' }));
  const field = await screen.findByRole('textbox');
  await waitFor(() => expect(field).toBeEnabled());
  fireEvent.change(field, {
    target: { value: '接下来30分钟，每10分钟给我发一次2025年全年销售额' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
  const approve = await screen.findByRole('button', { name: '确认开启' });
  expect(post).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/共 3 次/)).toBeInTheDocument();
  fireEvent.click(approve);
  await screen.findByText(/计划已开启/);
  expect(post).toHaveBeenLastCalledWith(expect.stringMatching(/schedule-confirm$/), {
    token: 'signed',
  });
  expect(send).not.toHaveBeenCalled();
});

test.each(['match', 'request', 'run', 'body', 'conversation'])(
  'keeps a verified inline card only for the matching first delivery (%s)',
  async (variant) => {
    const thread = 'aaaabbbb-0000-4000-8000-000000000001';
    const run = 'aaaabbbb-0000-4000-8000-000000000002';
    const path = '/employees/' + employee.id + '?chat=' + thread;
    const page = { employee, conversation: { id: thread, title: '交付检查', archived: false } };
    const link = '/api/v1/knowledge/citations/doc-A/receipt_1/2';
    const portal = 'https://console.example.test';
    const card = {
      kind: 'path',
      review: 'approved',
      hops: [
        {
          source: '组件',
          predicate: '采用',
          target: '底座',
          page: 2,
          review: 'approved',
          citation_url: link,
        },
      ],
    };
    const liveAnswer = ['首次交付', '', '```mt-graph-card', JSON.stringify(card), '```'].join('\n');
    jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
    jest.spyOn(request, 'post').mockResolvedValue({ intent: 'chat' });

    const id = '00000000-0000-4000-8000-000000000002';
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      value: () => id,
    });
    const row = { ...turn, id, run_id: run, answer: '首次交付' };
    const send = jest.spyOn(employeeAppService, 'send').mockResolvedValue({
      ...row,
      id: variant === 'request' ? thread : id,
      answer: liveAnswer,
    });
    const history = jest
      .spyOn(employeeAppService, 'history')
      .mockResolvedValueOnce({ ...page, items: [] })
      .mockImplementation(async () => ({
        ...page,
        conversation: { ...page.conversation, id: variant === 'conversation' ? id : thread },
        items: [
          {
            ...row,
            run_id: variant === 'run' ? id : run,
            answer: variant === 'body' ? '已更新' : row.answer,
          },
        ],
      }));
    const first = setup(path, portal + '/api/v1/portal-auth/login?entry=portal_skills');
    await screen.findByText('交付检查');
    fireEvent.change(screen.getByRole('textbox', { name: 'com_ui_message_input' }), {
      target: { value: '你好' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
    await screen.findByText(variant === 'body' ? '已更新' : row.answer);
    expect(send).toHaveBeenCalledWith(
      employee.id,
      expect.objectContaining({ async_run: true, conversation_id: thread, request_id: id }),
    );
    if (variant === 'match') {
      await waitFor(() =>
        expect(first.container.querySelector('details a')).toHaveAttribute('href', portal + link),
      );
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_refresh' }));
      await waitFor(() => expect(history).toHaveBeenCalledTimes(3));
    }
    await waitFor(() => expect(first.container.querySelector('details a')).toBeNull());
    first.unmount();
    const reopened = setup(path, portal + '/api/v1/portal-auth/login?entry=portal_skills');
    await screen.findByText(variant === 'body' ? '已更新' : row.answer);
    expect(reopened.container.querySelector('details a')).toBeNull();
  },
);

test('switching to a private thread scopes history, schedule parsing and message submission', async () => {
  const thread = 'aaaabbbb-0000-4000-8000-000000000001';
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  const history = jest.spyOn(employeeAppService, 'history').mockResolvedValue({
    employee,
    items: [],
    conversation: { id: thread, title: '审批检查', archived: false },
  });
  const post = jest.spyOn(request, 'post').mockResolvedValue({ intent: 'chat' });
  const send = jest.spyOn(employeeAppService, 'send').mockResolvedValue(turn);
  setup('/employees/' + employee.id + '?chat=' + thread);
  await screen.findByText('审批检查');
  expect(history).toHaveBeenCalledWith(employee.id, thread);
  fireEvent.change(screen.getByRole('textbox', { name: 'com_ui_message_input' }), {
    target: { value: '检查审批' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      employee.id,
      expect.objectContaining({ conversation_id: thread, text: '检查审批' }),
    ),
  );
  expect(post).toHaveBeenCalledWith(
    expect.stringContaining('/schedule-draft'),
    expect.objectContaining({ conversation_id: thread }),
  );
});
test('archived deep links preserve history and disable new work', async () => {
  const thread = 'aaaabbbb-0000-4000-8000-000000000009';
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'history').mockResolvedValue({
    employee,
    items: [turn],
    conversation: { id: thread, title: '历史审批', archived: true },
  });
  setup('/employees/' + employee.id + '?chat=' + thread);
  await screen.findByText('收到');
  expect(screen.getByRole('textbox', { name: 'com_ui_message_input' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '添加附件' })).toBeDisabled();
});

test('a conflict keeps the unsaved memory draft until the user explicitly reloads', async () => {
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'directory').mockResolvedValue({ items: [employee], total: 1 });
  jest.spyOn(employeeAppService, 'history').mockResolvedValue({ employee, items: [] });
  jest.spyOn(employeeAppService, 'conversations').mockResolvedValue({ items: [], total: 0 });
  jest
    .spyOn(employeeAppService, 'memory')
    .mockResolvedValueOnce({ content: '原文', revision: 2, filename: 'ai-gm-aw-0001.memory' })
    .mockResolvedValue({
      content: '其他窗口已更新',
      revision: 3,
      filename: 'ai-gm-aw-0001.memory',
    });
  const save = jest
    .spyOn(employeeAppService, 'updateMemory')
    .mockRejectedValue({ response: { status: 409 } });
  setup();
  fireEvent.click(await screen.findByRole('link', { name: '总经理助理(ai-gm)' }));
  fireEvent.click(await screen.findByRole('button', { name: '个人记忆' }));
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const entry = await screen.findByRole('textbox', { name: '个人记忆' });
  expect(entry).toHaveValue('原文');
  fireEvent.change(entry, { target: { value: '我的草稿' } });
  fireEvent.click(screen.getByRole('button', { name: /^保存记忆$/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('已被其他会话修改');
  expect(entry).toHaveValue('我的草稿');
  expect(save).toHaveBeenCalledWith(employee.id, 2, '我的草稿', '原文');
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  await screen.findByText('其他窗口已更新');
});

test('keyboard actions move focus to the requested search and rename fields', async () => {
  const user = userEvent.setup();
  const thread = {
    id: 'aaaabbbb-0000-4000-8000-000000000001',
    title: '预算 & 成本',
    archived: false,
  };
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'directory').mockResolvedValue({ items: [employee], total: 1 });
  jest.spyOn(employeeAppService, 'history').mockResolvedValue({ employee, items: [] });
  jest.spyOn(employeeAppService, 'conversations').mockResolvedValue({ items: [thread], total: 1 });
  setup();
  await user.click(await screen.findByRole('link', { name: '总经理助理(ai-gm)' }));
  const search = await screen.findByRole('button', { name: '搜索会话' });
  expect(screen.queryByRole('searchbox')).toBeNull();
  search.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('searchbox', { name: '搜索会话' })).toHaveFocus();
  await user.tab({ shift: true });
  expect(search).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.queryByRole('searchbox')).toBeNull();

  const actions = await screen.findByRole('button', { name: '预算 & 成本的操作' });
  actions.focus();
  await user.keyboard('{Enter}');
  const rename = await screen.findByRole('menuitem', { name: '重命名' });
  await waitFor(() => expect(rename).toHaveFocus());
  await user.keyboard('{Enter}');
  const editor = await screen.findByRole('textbox', { name: '会话名称' });
  await waitFor(() => expect(editor).toHaveFocus());
  expect(editor).toHaveValue(thread.title);
});

test('each conversation restores its own unsent draft when returning from another thread', async () => {
  const one = { id: 'aaaabbbb-0000-4000-8000-000000000001', title: '预算事项', archived: false };
  const two = { id: 'aaaabbbb-0000-4000-8000-000000000002', title: '项目进展', archived: false };
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'directory').mockResolvedValue({ items: [employee], total: 1 });
  jest
    .spyOn(employeeAppService, 'conversations')
    .mockResolvedValue({ items: [one, two], total: 2 });
  jest.spyOn(employeeAppService, 'history').mockImplementation(async (_id, thread) => ({
    employee,
    items: [],
    conversation: [one, two].find((item) => item.id === thread) ?? null,
  }));
  setup();
  fireEvent.click(await screen.findByRole('link', { name: '总经理助理(ai-gm)' }));
  fireEvent.click(await screen.findByRole('link', { name: one.title }));
  const input = () => screen.getByRole('textbox', { name: 'com_ui_message_input' });
  await waitFor(() => expect(input()).toBeEnabled());
  fireEvent.change(input(), { target: { value: '预算草稿' } });
  fireEvent.click(screen.getByRole('link', { name: two.title }));
  await waitFor(() => expect(input()).toBeEnabled());
  expect(input()).toHaveValue('');
  fireEvent.change(input(), { target: { value: '项目草稿' } });
  fireEvent.click(screen.getByRole('link', { name: one.title }));
  await waitFor(() => expect(input()).toHaveValue('预算草稿'));
});

test.each([true, false])(
  'keeps inbox tabs keyboard accessible with app grant %s',
  async (granted) => {
    const user = userEvent.setup();
    jest
      .spyOn(employeeAppService, 'discover')
      .mockResolvedValue({ apps: granted ? ['find-ai-employees'] : [] });
    const get = jest.spyOn(request, 'get').mockResolvedValue({ items: [], more: false, unread: 0 });
    setup('/employees/inbox');
    const reports = screen.getByRole('tab', { name: '报告', selected: true });
    const plans = screen.getByRole('tab', { name: '我的定时计划', selected: false });
    expect(screen.getByRole('tablist', { name: '工作收件箱视图' })).toContainElement(reports);
    await screen.findByText(granted ? '暂无工作报告' : '没有应用使用权');
    reports.focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(plans).toHaveFocus());
    expect(plans).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: '我的定时计划' })).toBeVisible();
    await screen.findByText(granted ? '暂无定时计划' : '没有应用使用权');
    await user.keyboard('{ArrowLeft}');
    await waitFor(() => expect(reports).toHaveFocus());
    expect(reports).toHaveAttribute('aria-selected', 'true');
    if (granted) {
      expect(get).toHaveBeenCalledWith('/api/models/lc-apps/inbox?offset=0');
      expect(get).toHaveBeenCalledWith('/api/models/lc-apps/plans?offset=0');
    } else {
      expect(get).not.toHaveBeenCalled();
    }
  },
);

test.each([
  ['production', null],
  ['scheduled_query', 'aaaabbbb-0000-4000-8000-000000000001'],
])('opens a %s report and follows it in its source conversation', async (kind, thread) => {
  const reportId = '00000000-0000-4000-8000-000000000055';
  const evidence =
    kind === 'production'
      ? { before: { start: 'a', end: 'b' }, after: { start: 'a', end: 'b' }, trace: 'sample' }
      : { kind, title: '恢复报告', text: '已恢复', sequence: 1, source: 'test' };
  const report = {
    id: reportId,
    employee: employee.name,
    employee_id: employee.id,
    conversation_id: thread,
    evidence,
  };
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'history').mockResolvedValue({ employee, items: [] });
  jest.spyOn(request, 'get').mockResolvedValue({ items: [report], unread: 0, more: false });
  const post = jest.spyOn(request, 'post').mockResolvedValue({});
  const send = jest.spyOn(employeeAppService, 'send').mockResolvedValue(turn);
  setup('/employees/inbox');
  fireEvent.click(await screen.findByRole('button', { name: /生产进度有变化|恢复报告/ }));
  const link = await screen.findByRole('link', { name: '打开委派会话' });
  if (kind === 'scheduled_query') {
    expect(screen.getByText('恢复报告 · 第 1 份报告')).toBeVisible();
    expect(screen.getByText('数据源 test')).toBeVisible();
  } else {
    expect(screen.getByText('查询凭据 sample')).toBeVisible();
  }
  const url = new URL(link.getAttribute('href')!, 'https://fixture.invalid');
  expect(url.pathname).toBe('/employees/' + employee.id);
  expect(url.searchParams.get('chat')).toBe(thread);
  expect(url.searchParams.get('report')).toBe(reportId);
  fireEvent.click(link);
  await screen.findByText('针对所选工作报告追问');
  const input = screen.getByRole('textbox', { name: 'com_ui_message_input' });
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(input, { target: { value: '每小时跟进生产进度，有变化再汇报' } });
  fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const body = send.mock.calls[0][1];
  expect(body.report_id).toBe(reportId);
  expect(body.conversation_id).toBe(thread ?? undefined);
  expect(post.mock.calls.every(([url]) => url.endsWith('/read'))).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '取消引用' }));
  await waitFor(() => expect(screen.queryByText('针对所选工作报告追问')).toBeNull());
});

test('a report without a known source stays readable without linking to a different chat', async () => {
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(request, 'get').mockResolvedValue({
    items: [
      {
        id: 'one',
        employee: '员工',
        origin_available: false,
        evidence: {
          kind: 'scheduled_query',
          title: '旧报告',
          text: '历史内容',
          sequence: 1,
          source: 'test',
        },
      },
    ],
    more: false,
  });
  jest.spyOn(request, 'post').mockResolvedValue({});
  setup('/employees/inbox');
  fireEvent.click(await screen.findByRole('button', { name: /旧报告/ }));
  await screen.findByText('历史内容');
  expect(screen.getByText('此报告的来源会话暂时无法打开。')).toBeTruthy();
  expect(screen.queryByRole('link', { name: '打开委派会话' })).toBeNull();
});

test('hourly production confirmation loads and saves only the current conversation watch', async () => {
  const thread = 'aaaabbbb-0000-4000-8000-000000000001';
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'history').mockResolvedValue({ employee, items: [] });
  const get = jest
    .spyOn(request, 'get')
    .mockResolvedValue({ active: false, id: null, revision: null });
  const post = jest.spyOn(request, 'post').mockResolvedValue({ active: true });
  setup('/employees/' + employee.id + '?chat=' + thread);
  const input = await screen.findByRole('textbox', { name: 'com_ui_message_input' });
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(input, { target: { value: '每小时跟进生产进度，有变化再汇报' } });
  fireEvent.click(screen.getByRole('button', { name: 'com_nav_send_message' }));
  const confirm = await screen.findByRole('button', { name: '确认开启' });
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(get).toHaveBeenCalledWith(expect.stringContaining('/watch?conversation_id=' + thread));
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(expect.stringMatching(/\/watch$/), {
      active: true,
      expected_id: null,
      revision: null,
      conversation_id: thread,
    }),
  );
});

test('memory source finds the exact older message and omits background plans from the dialog', async () => {
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  const target = { ...turn, id: 'origin', question: '记住：汇报要简短。' };
  const history = jest
    .spyOn(employeeAppService, 'history')
    .mockImplementation(async (_id, _thread, before) =>
      before
        ? { employee, items: [target] }
        : { employee, items: [turn], has_more: true, next_before: 'older' },
    );
  jest.spyOn(employeeAppService, 'memory').mockResolvedValue({
    content: '汇报要简短。',
    revision: 1,
    filename: 'demo.memory',
    entries: [
      {
        text: '汇报要简短。',
        saved_at: '',
        source: 'chat',
        conversation_id: 'source-chat',
        request_id: 'origin',
      },
    ],
    agreements: [
      { id: 'p', name: '后台约定', lifecycle: 'running', next_due: null, conversation_id: null },
    ],
  });
  setup('/employees/' + employee.id + '?memory=1');
  fireEvent.click(await screen.findByRole('link', { name: '查看原对话' }));
  const quote = await screen.findByText(target.question);
  expect(quote.tagName).toBe('MARK');
  expect(history).toHaveBeenCalledWith(employee.id, 'source-chat', 'older');
  fireEvent.click(screen.getByRole('button', { name: '返回个人记忆' }));
  await screen.findByRole('link', { name: '查看原对话' });
  expect(screen.queryByText('后台约定')).toBeNull();
});

test('retains the request ID across retries but rotates it when a report is detached', async () => {
  let sequence = 0;
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    configurable: true,
    value: () => 'request-' + ++sequence,
  });
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'history').mockResolvedValue({ employee, items: [] });
  jest.spyOn(request, 'post').mockResolvedValue({ intent: 'chat' });
  const send = jest.spyOn(employeeAppService, 'send').mockRejectedValue(new Error('offline'));
  setup('/employees/' + employee.id + '?report=report-1');
  const input = await screen.findByRole('textbox', { name: 'com_ui_message_input' });
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(input, { target: { value: '再解释一下' } });
  const submit = screen.getByRole('button', { name: 'com_nav_send_message' });
  for (let i = 1; i <= 3; i++) {
    if (i === 3) fireEvent.click(screen.getByRole('button', { name: '取消引用' }));
    fireEvent.click(submit);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(i));
    await waitFor(() => expect(submit).toBeEnabled());
  }
  const [first, retry, detached] = send.mock.calls.map(([, body]) => body);
  expect(first.report_id).toBe('report-1');
  expect(retry.request_id).toBe(first.request_id);
  expect(detached.report_id).toBeUndefined();
  expect(detached.request_id).not.toBe(first.request_id);
});
