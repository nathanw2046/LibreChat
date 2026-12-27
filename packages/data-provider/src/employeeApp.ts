import { apiBaseUrl } from './api-endpoints';
import request from './request';

export type AppEmployee = { id: string; name: string; username: string };
export type EmployeeAttachmentItem = {
  id: string;
  name: string;
  kind?: 'text' | 'image';
};
export type TEmployeePendingApproval = {
  ticket_id: string;
  run_id?: string | null;
  resource_id?: string;
  server_key: string;
  publication_revision?: number;
  tool_alias?: string;
  tool_name: string;
  canonical_args_sha256?: string;
  arguments_preview: Record<string, unknown>;
  expires_at: string;
  status?: 'waiting_approval' | 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';
};
export type TEmployeeApprovalDecisionPayload = {
  decision: 'approve' | 'reject';
  note?: string;
  conversation_id?: string;
  request_id?: string;
};
export type EmployeeTurn = {
  id: string;
  question: string;
  answer: string;
  status: string;
  run_id?: string | null;
  citations?: unknown[];
  pending_approval?: TEmployeePendingApproval | null;
  attachment?: (EmployeeAttachmentItem & { items?: EmployeeAttachmentItem[] }) | null;
  attachments?: EmployeeAttachmentItem[] | null;
};
export type EmployeeConversation = {
  id: string;
  title: string;
  archived: boolean;
  updated_at?: string;
};
export type EmployeeMemory = {
  content: string;
  revision: number;
  filename: string;
  agreements?: {
    id: string;
    name: string;
    lifecycle: 'running' | 'paused' | 'ended';
    next_due: string | null;
    conversation_id: string | null;
    origin_available?: boolean;
  }[];
  entries?: {
    text: string;
    saved_at: string;
    source: 'editor' | 'chat';
    conversation_id?: string | null;
    request_id?: string | null;
  }[];
};
export type EmployeeHistoryPage = {
  employee: AppEmployee;
  items: EmployeeTurn[];
  conversation?: EmployeeConversation | null;
  has_more?: boolean;
  next_before?: string | null;
};
const base = () => apiBaseUrl() + '/api/models/lc-apps';
const employee = (id: string) => base() + '/employees/' + encodeURIComponent(id);
const messages = (id: string) => employee(id) + '/messages';
const approvals = (id: string, ticketId: string) =>
  employee(id) + '/approvals/' + encodeURIComponent(ticketId);

export const decideEmployeeApproval = (
  employeeId: string,
  ticketId: string,
  payload: TEmployeeApprovalDecisionPayload,
): Promise<EmployeeTurn> => request.post(approvals(employeeId, ticketId), payload);

export const employeeAppService = {
  discover: () => request.get<{ apps: string[] }>(base() + '/me'),
  directory: (q: string, offset: number) =>
    request.get<{ items: AppEmployee[]; total: number }>(
      base() + '/employees?' + new URLSearchParams({ q, offset: String(offset), limit: '30' }),
    ),
  history: (id: string, thread?: string, before?: string) => {
    const params = new URLSearchParams();
    if (thread) params.set('conversation_id', thread);
    if (before) params.set('before', before);
    return request.get<EmployeeHistoryPage>(messages(id) + (params.size ? '?' + params : ''));
  },
  conversations: (id: string, archived: boolean, search: string, offset: number) => {
    const params = new URLSearchParams({
      archived: String(archived),
      q: search,
      offset: String(offset),
      limit: '20',
    });
    return request.get<{ items: EmployeeConversation[]; total: number }>(
      employee(id) + '/conversations?' + params,
    );
  },
  updateConversation: (
    id: string,
    change: Partial<EmployeeConversation> & { request_id?: string },
  ): Promise<EmployeeConversation> => request.post(employee(id) + '/conversations', change),
  memory: (id: string) => request.get<EmployeeMemory>(employee(id) + '/memory'),
  updateMemory: (
    id: string,
    revision: number,
    content: string,
    original_entry?: string,
  ): Promise<EmployeeMemory> =>
    request.post(employee(id) + '/memory', { revision, content, original_entry }),
  send: async (
    id: string,
    body: {
      conversation_id?: string;
      report_id?: string;
      text: string;
      request_id: string;
      file_id?: string;
      file_ids?: string[];
      history_file_ids?: string[];
    },
  ): Promise<EmployeeTurn> => request.post(messages(id), body),
  decideApproval: decideEmployeeApproval,
};
