import React from 'react';
import { render, screen } from '@testing-library/react';
import GraphEvidenceCard from '../GraphEvidenceCard';

describe('GraphEvidenceCard (LC-033)', () => {
  test('renders collapsible path card with negative/condition badges and controlled link', () => {
    const payload = JSON.stringify({
      kind: 'path',
      review: 'approved',
      hops: [
        {
          source: 'P001 标准版',
          predicate: '采用',
          target: '液压控制阀 A001',
          polarity: 'positive',
          conditions: ['常压运行时'],
          exceptions: [],
          page: 4,
          review: 'approved',
          citation_url: 'https://chat.metactic.ai/api/v1/knowledge/citations/doc1/snap1/2',
          doc_title: '装配手册',
        },
        {
          source: '操作员',
          predicate: '开启检修盖',
          target: '主控底座',
          polarity: 'negative',
          conditions: ['雨天时'],
          exceptions: ['应急抢修除外'],
          page: 6,
          review: 'unreviewed',
          citation_url: '/api/v1/knowledge/citations/doc2/snap2/5',
          doc_title: '安全规程',
        },
      ],
    });
    const { container } = render(<GraphEvidenceCard raw={payload} />);
    expect(screen.getByText('Graph reasoning path evidence (2 hops)')).toBeInTheDocument();
    expect(screen.getByText('P001 标准版')).toBeInTheDocument();
    expect(screen.getByText('Prohibited / Negative')).toBeInTheDocument();
    expect(screen.getByText('Condition: 雨天时')).toBeInTheDocument();
    expect(screen.getByText('Exception: 应急抢修除外')).toBeInTheDocument();
    const links = container.querySelectorAll('a');
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute('href')).toBe(
      'https://chat.metactic.ai/api/v1/knowledge/citations/doc1/snap1/2',
    );
  });

  test('renders attributes card with unit and review badge', () => {
    const payload = JSON.stringify({
      kind: 'attributes',
      entity_name: '液压控制阀 A001',
      entity_type: 'component',
      review: 'unreviewed',
      attributes: [
        {
          key: '最大工作压力',
          value: '25',
          unit: 'MPa',
          polarity: 'positive',
          conditions: [],
          exceptions: [],
          page: 4,
          review: 'unreviewed',
          citation_url: '/api/v1/knowledge/citations/doc1/snap1/2',
          doc_title: '装配手册',
        },
      ],
    });
    render(<GraphEvidenceCard raw={payload} />);
    expect(
      screen.getByText('Graph entity attribute evidence · 液压控制阀 A001 (1 items)'),
    ).toBeInTheDocument();
    expect(screen.getByText('最大工作压力')).toBeInTheDocument();
    expect(screen.getByText('25 MPa')).toBeInTheDocument();
  });

  test('fails closed and renders null on untrusted citation_url or malformed JSON', () => {
    const evil = JSON.stringify({
      kind: 'path',
      review: 'approved',
      hops: [
        {
          source: 'A',
          predicate: '连',
          target: 'B',
          page: 1,
          review: 'approved',
          citation_url: 'javascript:alert(1)',
        },
      ],
    });
    const { container: c1 } = render(<GraphEvidenceCard raw={evil} />);
    expect(c1.firstChild).toBeNull();
    const { container: c2 } = render(<GraphEvidenceCard raw="not-json" />);
    expect(c2.firstChild).toBeNull();
  });
});
