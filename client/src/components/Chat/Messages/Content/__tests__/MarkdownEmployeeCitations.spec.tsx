import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EmployeePortal } from '../employeeCitations';
import { loadRehypeModules } from '../rehype';
import MarkdownLite from '../MarkdownLite';

beforeAll(() => loadRehypeModules());

const portal = 'https://console.example.test:8443';
const path = '/api/v1/knowledge/citations/doc-1/snap_1/8';
const content = [
  '交付条件 [E01](' + path + ')。',
  '[来源 E01 · 装配手册](' + path + '/source)',
  '[第 200 页原图](' + path + '/pages/200)',
  '[第 200 页局部图 2](' + path + '/pages/200?figure=2)',
  '[帮助](https://docs.example.test/guide)',
].join('\n\n');

function markdown(text: string, origin?: string | null) {
  const body = <MarkdownLite content={text} codeExecution={false} />;
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>
        {origin === undefined ? (
          body
        ) : (
          <EmployeePortal.Provider value={origin}>{body}</EmployeePortal.Provider>
        )}
      </RecoilRoot>
    </QueryClientProvider>,
  );
}

describe('MarkdownAnchor for employee answers', () => {
  it('renders source, original page and detail links without changing the prose or other links', () => {
    markdown(content, portal);
    const answers = [
      ['E01', ''],
      ['来源 E01 · 装配手册', '/source'],
      ['第 200 页原图', '/pages/200'],
      ['第 200 页局部图 2', '/pages/200?figure=2'],
    ];
    for (const [name, suffix] of answers) {
      const anchor = screen.getByRole('link', { name });
      expect(anchor).toHaveAttribute('href', portal + path + suffix);
      expect(anchor).toHaveAttribute('target', '_blank');
      expect(anchor).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(screen.getByRole('link', { name: '帮助' })).toHaveAttribute(
      'href',
      'https://docs.example.test/guide',
    );
  });

  it('leaves no clickable source without portal configuration', () => {
    markdown(content, null);
    expect(screen.getByText('E01')).toBeVisible();
    expect(screen.getByText('第 200 页局部图 2')).toBeVisible();
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByRole('link', { name: '帮助' })).toHaveAttribute(
      'href',
      'https://docs.example.test/guide',
    );
  });

  it('keeps the label without a target for foreign or malformed citation URLs', () => {
    markdown(
      '[E01](https://chat.example.test' + path + ') [E02](' + path + '/pages/1?figure=0)',
      portal,
    );
    expect(screen.getByText('E01')).toBeVisible();
    expect(screen.getByText('E02')).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('applies the same portal to a citation and a fenced graph card in a single reply', () => {
    const card = {
      kind: 'path',
      review: 'approved',
      hops: [
        {
          source: '组件',
          predicate: '采用',
          target: '底座',
          page: 8,
          review: 'approved',
          citation_url: path,
        },
      ],
    };
    const { container } = markdown(
      ['[E01](' + path + ')', '', '```mt-graph-card', JSON.stringify(card), '```'].join('\n'),
      portal,
    );
    expect(screen.getByRole('link', { name: 'E01' })).toHaveAttribute('href', portal + path);
    expect(container.querySelector('details a')).toHaveAttribute('href', portal + path);
  });

  it('keeps the original relative and absolute URLs for ordinary chat', () => {
    const absolute = 'https://chat.example.test' + path;
    markdown('[E01](' + path + ') [E02](' + absolute + ')');
    const relative = screen.getByRole('link', { name: 'E01' });
    expect(relative).toHaveAttribute('href', path);
    expect(relative).not.toHaveAttribute('rel');
    expect(screen.getByRole('link', { name: 'E02' })).toHaveAttribute('href', absolute);
  });
});
