import { selectFileCitationSources } from '../citations';
import { executeFileSearchQuery } from './search';

const hit = [{ page_content: 'evidence', metadata: { source: 'docs/report.pdf', page: 0 } }, 0.2];

function setup(data: unknown) {
  const post = jest
    .fn()
    .mockResolvedValueOnce({ data })
    .mockResolvedValueOnce({ data: [hit] });
  const debug = jest.fn();
  const run = () =>
    executeFileSearchQuery({
      query: 'private query',
      userId: 'viewer',
      files: [{ file_id: 'first', fromAgent: true }, { file_id: 'second' }],
      entity_id: 'agent-id',
      fileCitations: true,
      httpClient: { post },
      generateShortLivedToken: () => 'test-token',
      logAxiosError: jest.fn(),
      selectFileCitationSources,
      logger: { debug },
    });
  return { post, debug, run };
}

it.each([null, {}, [null], [[{}, 0.2]], [[hit[0], 'wrong']]])(
  'keeps independent file citations with a malformed RAG response %j',
  async (bad) => {
    const [text, result] = await setup(bad).run();
    expect(text).toContain('turn0file0 (report.pdf)');
    expect(result?.file_search.sources).toEqual([
      expect.objectContaining({ fileId: 'second', pages: [1], content: 'evidence' }),
    ]);
  },
);

it('keeps valid hits from the same file and excludes query text from debug logs', async () => {
  const { run, post, debug } = setup([hit, [hit[0], Infinity]]);
  const [, result] = await run();
  expect(post.mock.calls[0][1]).toMatchObject({ query: 'private query', entity_id: 'agent-id' });
  expect(JSON.stringify(debug.mock.calls)).not.toContain('private query');
  expect(JSON.stringify(debug.mock.calls)).not.toContain('agent-id');
  expect(JSON.stringify(debug.mock.calls)).not.toContain('first');
  expect(result?.file_search.sources.map((s) => s.fileId)).toEqual(['first', 'second']);
});
