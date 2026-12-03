import React from 'react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { dataService, employeeAppService, request } from 'librechat-data-provider';
import EmployeeDirectoryPanel from '~/components/Nav/EmployeeDirectoryPanel';
import EmployeeApp from '../EmployeeApp';
import EmployeeAppButton from '~/components/Nav/EmployeeAppButton';

jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return { ...original, dataService: { ...original.dataService, uploadImage: jest.fn() } };
});
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: { id: 'one' } }) }));
jest.mock('~/hooks/Nav/useDrawerViewport', () => () => false);
jest.mock('../Menus/OpenSidebar', () => () => null);
jest.mock('../Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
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
  Button: ({ children, variant, asChild, size, ...props }: any) =>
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
  ComposerFrame: ({ onSubmit, children, hints }: any) => <form onSubmit={onSubmit}>{hints}{children}</form>,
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
function setup(path = '/employees') {
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={query}>
        <EmployeeAppButton row />
        {path === "/employees" && <EmployeeDirectoryPanel/>}
        <Routes>
          <Route path="/employees/:employeeId?" element={<EmployeeApp />} />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}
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
  expect(
    screen.getByRole('link', { name: 'com_mt_employee_app', current: 'page' }),
  ).toHaveAttribute('href', '/employees/' + employee.id);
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
  Object.defineProperty(globalThis.crypto, 'randomUUID', {configurable:true, value: () => employee.id});
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  const close = jest.fn();
  Object.defineProperty(globalThis, 'createImageBitmap', {configurable: true, value: async () => ({width: 240, height: 90, close})});
  try {
    const {container} = setup('/employees/' + employee.id);
    await screen.findByRole('button',{name:'添加附件'});
    fireEvent.change(container.querySelector('input[type=file]')!, {target:{files:[new File(['image'], 'sample.png', {type:'image/png'})]}});
    await screen.findByText('sample.png');
    const form = uploaded.mock.calls[0][0];
    expect([form.get('width'), form.get('height')]).toEqual(['240','90']);
    expect(close).toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox'), {target:{value:'读图'}});
    fireEvent.click(screen.getByRole('button',{name:'com_nav_send_message'}));
    await waitFor(()=>expect(send).toHaveBeenCalledWith(employee.id, expect.objectContaining({file_id:employee.id,text:'读图'})));
  } finally {
    if (prior) Object.defineProperty(globalThis, 'createImageBitmap', prior);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  }
});

test('opening another employee’s schedules preserves the selected chat and its draft', async () => {
  const second = { id: '00000000-0000-4000-8000-000000000009', name: '生产助理', username: 'ai-prod' };
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({apps:['find-ai-employees']});
  jest.spyOn(employeeAppService, 'directory').mockResolvedValue({items:[employee,second],total:2});
  const history=jest.spyOn(employeeAppService, 'history').mockImplementation(async (id) => ({employee:id===second.id?second:employee,items:[]}));
  const get=jest.spyOn(request, 'get').mockResolvedValue({items:[],more:false,unread:0});
  setup();
  fireEvent.click(await screen.findByRole('link',{name:'总经理助理(ai-gm)'}));
  const input=await screen.findByRole('textbox',{name:'com_ui_message_input'});
  fireEvent.change(input,{target:{value:'草稿'}});
  fireEvent.click(screen.getByRole('button',{name:'生产助理(ai-prod)的定时任务'}));
  await screen.findByText('暂无定时计划');
  expect(get.mock.calls.some(([url]) => String(url).includes('employee_id='+second.id))).toBe(true);
  expect(input).toHaveValue('草稿');
  expect(history).not.toHaveBeenCalledWith(second.id);
  fireEvent.click(screen.getByRole('link',{name:'生产助理(ai-prod)'}));
  await screen.findByRole('heading',{name:'生产助理(ai-prod)'});
  expect(history).toHaveBeenCalledWith(second.id);
});

test('shows a bounded report proposal and schedules only after explicit confirmation', async () => {
  jest.spyOn(employeeAppService, 'discover').mockResolvedValue({ apps: ['find-ai-employees'] });
  jest.spyOn(employeeAppService, 'directory').mockResolvedValue({ items: [employee], total: 1 });
  let items: typeof turn[] = [];
  jest.spyOn(employeeAppService, 'history').mockImplementation(async () => ({employee,items}));
  const send = jest.spyOn(employeeAppService, 'send');
  const proposal = { intent:'schedule',token:'signed',count:3,frequency:'每 10 分钟',
    spec:{query:'查询2025年全年销售额',source:'aw_sales',minutes:10,duration_minutes:30} };
  const post = jest.spyOn(request,'post').mockImplementationOnce(async () => {
    const entry = {...turn,answer:'共 3 次',proposal};
    items=[entry]; return {...proposal,turn:entry};
  }).mockImplementationOnce(async () => {
    const entry = {...turn,answer:'计划已开启'};
    items=[entry]; return {active:true,turn:entry};
  });
  setup();
  fireEvent.click(await screen.findByRole('link', {name:'总经理助理(ai-gm)'}));
  const field = await screen.findByRole('textbox');
  await waitFor(() => expect(field).toBeEnabled());
  fireEvent.change(field,{target:{value:'接下来30分钟，每10分钟给我发一次2025年全年销售额'}});
  fireEvent.click(screen.getByRole('button',{name:'com_nav_send_message'}));
  const approve = await screen.findByRole('button',{name:'确认开启'});
  expect(post).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/共 3 次/)).toBeInTheDocument();
  fireEvent.click(approve);
  await screen.findByText(/计划已开启/);
  expect(post).toHaveBeenLastCalledWith(expect.stringMatching(/schedule-confirm$/),{token:'signed'});
  expect(send).not.toHaveBeenCalled();
});
