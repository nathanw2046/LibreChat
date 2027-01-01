import React from 'react';
import { Provider, createStore } from 'jotai';
import { act, renderHook } from '@testing-library/react';
import type { McpMode } from '~/store/autoMcp';
import useAutoMcp from '../useAutoMcp';

beforeEach(() => localStorage.clear());

type Props = { account?: string; chat?: string; mode?: McpMode; manual?: boolean };
function render(initialProps: Props = {}) {
  const store = createStore();
  return renderHook(
    ({ account, chat = 'new', mode = 'on-demand', manual = false }: Props) =>
      useAutoMcp(chat, account, mode, manual),
    {
      initialProps,
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <Provider store={store}>{children}</Provider>
      ),
    },
  );
}

it('defaults on only when supported, without creating a preference', () => {
  const { result, rerender } = render();
  expect(result.current.enabled).toBe(false);
  act(() => result.current.setEnabled(true));
  expect(localStorage.getItem('mt:auto-mcp:')).toBeNull();
  rerender({ account: 'first', mode: 'legacy' });
  expect(result.current.enabled).toBe(false);
  rerender({ account: 'first' });
  expect(result.current.enabled).toBe(true);
  expect(localStorage.getItem('mt:auto-mcp:first')).toBeNull();
  act(() => result.current.setEnabled(false));
  expect(localStorage.getItem('mt:auto-mcp:first')).toBe('false');
  rerender({ account: 'first', chat: 'assigned' });
  expect(result.current.enabled).toBe(false);
  rerender({ account: 'first' });
  expect(result.current.enabled).toBe(false);
});

it.each(['false', '"true"', 'null', '1', 'invalid'])('does not opt in for a stored %s', (raw) => {
  const account = 'test-' + raw;
  localStorage.setItem('mt:auto-mcp:' + account, raw);
  expect(render({ account }).result.current.enabled).toBe(false);
});

it('keeps a manual selection through late initialization and explicit mode switches', () => {
  const initial = { account: 'manual', chat: 'existing' };
  const { result, rerender } = render(initial);
  rerender({ ...initial, manual: true });
  expect(result.current.enabled).toBe(false);
  act(() => result.current.setEnabled(true));
  expect(result.current.enabled).toBe(true);
  rerender({ ...initial, mode: 'off' });
  expect(result.current.available).toBe(false);
  expect(result.current.enabled).toBe(false);
  act(() => result.current.setEnabled(false));
  rerender({ ...initial, manual: true });
  expect(result.current.enabled).toBe(true);
  act(() => result.current.setEnabled(false));
  expect(result.current.enabled).toBe(false);
});

it('isolates accounts, mounted conversations and saved choices on reload', () => {
  localStorage.setItem('mt:auto-mcp:alice', 'false');
  localStorage.setItem('mt:auto-mcp:bob', 'true');
  const first = { account: 'alice', chat: 'chat1' };
  const { result, rerender } = render(first);
  expect(result.current.enabled).toBe(false);
  rerender({ account: 'bob', chat: 'chat1', manual: true });
  expect(result.current.enabled).toBe(true);
  rerender({ account: 'alice', chat: 'chat2' });
  act(() => result.current.setEnabled(true));
  expect(localStorage.getItem('mt:auto-mcp:alice')).toBe('true');
  rerender(first);
  expect(result.current.enabled).toBe(false);
  rerender({ account: 'alice' });
  expect(result.current.enabled).toBe(true);
  expect(render({ account: 'alice' }).result.current.enabled).toBe(true);
});

it('requires an explicit choice on the staged discovery entry', () => {
  const { result, rerender } = render({ account: 'stage', mode: 'opt-in' });
  expect(result.current.available).toBe(true);
  expect(result.current.enabled).toBe(false);
  act(() => result.current.setEnabled(true));
  expect(result.current.enabled).toBe(true);
  rerender({ account: 'second', mode: 'opt-in' });
  expect(result.current.enabled).toBe(false);
  rerender({ account: 'stage', mode: 'off' });
  expect(result.current.available).toBe(false);
  expect(result.current.enabled).toBe(false);
});
