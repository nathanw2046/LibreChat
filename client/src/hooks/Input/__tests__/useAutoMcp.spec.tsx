import React from 'react';
import { Provider, createStore } from 'jotai';
import { act, renderHook } from '@testing-library/react';
import useAutoMcp from '../useAutoMcp';

let mockUser = { id: 'alice' };
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: mockUser }) }));
beforeEach(() => {
  localStorage.clear();
  mockUser = { id: 'alice' };
});
function harness() {
  const store = createStore();
  return ({ children }: { children: React.ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
}
it('defaults off and new chats inherit the last browser choice', () => {
  const { result, rerender } = renderHook(({ id }) => useAutoMcp(id, mockUser.id), {
    initialProps: { id: 'new' },
    wrapper: harness(),
  });
  expect(result.current.enabled).toBe(false);
  act(() => result.current.setEnabled(true));
  expect(localStorage.getItem('mt:auto-mcp:alice')).toBe('true');
  rerender({ id: 'chat1' });
  expect(result.current.enabled).toBe(true);
  act(() => result.current.setEnabled(false));
  rerender({ id: 'new' });
  expect(result.current.enabled).toBe(false);
});
it('isolates users and mounted conversations; invalid stored values do not enable tools', () => {
  localStorage.setItem('mt:auto-mcp:alice', '"true"');
  const { result, rerender } = renderHook(({ id }) => useAutoMcp(id, mockUser.id), {
    initialProps: { id: 'chat1' },
    wrapper: harness(),
  });
  expect(result.current.enabled).toBe(false);
  act(() => result.current.setEnabled(true));
  mockUser = { id: 'bob' };
  rerender({ id: 'chat1' });
  expect(result.current.enabled).toBe(false);
  mockUser = { id: 'alice' };
  rerender({ id: 'chat2' });
  expect(result.current.enabled).toBe(true);
  act(() => result.current.setEnabled(false));
  rerender({ id: 'chat1' });
  expect(result.current.enabled).toBe(true);
});
