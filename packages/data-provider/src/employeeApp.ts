import { apiBaseUrl } from './api-endpoints';
import request from './request';

export type AppEmployee = { id: string; name: string; username: string };
export type EmployeeTurn = {
  id: string;
  question: string;
  answer: string;
  status: string;
  attachment?: { id: string; name: string } | null;
};
const base = () => apiBaseUrl() + '/api/models/lc-apps';
const messages = (id: string) => base() + '/employees/' + encodeURIComponent(id) + '/messages';

export const employeeAppService = {
  discover: () => request.get<{ apps: string[] }>(base() + '/me'),
  directory: (q: string, offset: number) =>
    request.get<{ items: AppEmployee[]; total: number }>(
      base() + '/employees?' + new URLSearchParams({ q, offset: String(offset), limit: '30' }),
    ),
  history: (id: string) =>
    request.get<{ employee: AppEmployee; items: EmployeeTurn[] }>(messages(id)),
  send: async (
    id: string,
    body: { text: string; request_id: string; file_id?: string; history_file_ids?: string[] },
  ): Promise<EmployeeTurn> => request.post(messages(id), body),
};
