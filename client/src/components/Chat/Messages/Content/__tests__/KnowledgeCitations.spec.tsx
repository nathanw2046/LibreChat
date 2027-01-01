import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import { tMessageSchema } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TMessage } from 'librechat-data-provider';
import { wrapKnowledgeAnswer } from '../KnowledgeCitations';
import { loadRehypeModules } from '../rehype';
import Markdown from '../Markdown';

const mockConfig = jest.fn();
jest.mock('~/data-provider/Endpoints/queries', () => ({
  ...jest.requireActual('~/data-provider/Endpoints/queries'),
  useGetStartupConfig: () => mockConfig(),
}));

beforeAll(() => loadRehypeModules());
const origin = 'https://console.example.test:8443';
const login = origin + '/api/v1/portal-auth/login?entry=portal_skills';
const path = '/api/v1/knowledge/citations/all/snap-all/1';
const answer: TMessage = {
  endpoint: 'MT Models',
  messageId: 'reply',
  parentMessageId: 'question',
  conversationId: 'conversation',
  text: '答复 [来源 E01 · 合成规定](' + path + ')',
  isCreatedByUser: false,
  mtKnowledgeAnswer: true,
};
function show(message: TMessage, latest = true) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>
        {wrapKnowledgeAnswer(message, <Markdown content={message.text} isLatestMessage={latest} />)}
      </RecoilRoot>
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  mockConfig.mockReturnValue({
    isSuccess: true,
    data: { mtPortalUrl: login, mtWebChatHarness: true },
  });
});

it.each([true, false])(
  'uses the trusted origin without a conversation cache for latest=%s',
  (latest) => {
    show(answer, latest);
    const anchor = screen.getByRole('link', { name: '来源 E01 · 合成规定' });
    expect(anchor).toHaveAttribute('href', origin + path);
    expect(anchor).toHaveAttribute('target', '_blank');
    expect(anchor).toHaveAttribute('rel', 'noopener noreferrer');
  },
);

it.each([
  { isSuccess: false, data: { mtWebChatHarness: true, mtPortalUrl: login } },
  { isSuccess: true, data: { mtWebChatHarness: false, mtPortalUrl: login } },
  { isSuccess: true, data: { mtWebChatHarness: true } },
  { isSuccess: true, data: { mtWebChatHarness: true, mtPortalUrl: origin } },
])('disables the target when a trusted destination is unavailable %#', (config) => {
  mockConfig.mockReturnValue(config);
  show(answer);
  expect(screen.getByText('来源 E01 · 合成规定')).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
});
it('does not take a host or a malformed page from the response text', () => {
  show({
    ...answer,
    text: '[E01](https://untrusted.example.test' + path + ') [E02](' + path + '/pages/0)',
  });
  expect(screen.queryByRole('link')).toBeNull();
});

it('does not preserve the privileged display flag when parsing an imported message', () => {
  const imported = tMessageSchema.parse(answer);
  expect(imported.text).toBe(answer.text);
  expect(imported).not.toHaveProperty('mtKnowledgeAnswer');
});

it.each([
  { mtKnowledgeAnswer: undefined },
  { endpoint: 'Other' },
  { isCreatedByUser: true },
  { unfinished: true },
  { error: true },
  { isUserSubmitted: true },
  { userSubmittedPaths: ['/content/0/text'] },
  { userSubmittedMessageFieldPaths: [{ path: '/content/0/text', field: 'answer' as const }] },
])('does not promote an ordinary or caller-authored link %#', (extra) => {
  const body = <span>{answer.text}</span>;
  expect(wrapKnowledgeAnswer({ ...answer, ...extra }, body)).toBe(body);
});
