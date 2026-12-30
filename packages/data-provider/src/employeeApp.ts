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
export type HarnessTodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type HarnessTodoItem = {
  id: string;
  title: string;
  status: HarnessTodoStatus | string;
};
export type HarnessArtifactRef = {
  id?: string;
  file_id?: string;
  name: string;
  session_id?: string | null;
  mime_type?: string | null;
  bytes?: number | null;
};
export type HarnessRunSummary = {
  id: string;
  parent_run_id?: string | null;
  depth?: number;
  pending_approval_ticket_id?: string | null;
  pending_approval?: TEmployeePendingApproval | null;
  owner_id?: string;
  employee_id?: string | null;
  conversation_id?: string | null;
  request_id?: string | null;
  kind: string;
  status: string;
  model_id?: string;
  steps?: { used: number; max: number };
  tool_calls?: { used: number; max: number };
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    total_tokens: number;
  };
  compaction_count?: number;
  compacted_through_seq?: number | null;
  cancel_requested?: boolean;
  todos: HarnessTodoItem[];
  output_artifacts: HarnessArtifactRef[];
  final_output?: string | null;
  error?: { code: string; message: string } | null;
  last_seq: number;
  created_at?: string | null;
  updated_at?: string | null;
  completed_at?: string | null;
};
export type HarnessPublicEvent = {
  run_id: string;
  seq: number;
  step_index: number;
  event_type: string;
  payload: Record<string, unknown>;
  created_at?: string | null;
};
export type HarnessSteerReceipt = {
  id: number;
  run_id: string;
  status: string;
  consumed_at_seq: number | null;
  created_at?: string | null;
};
export type HarnessCancelReceipt = {
  id: string;
  status: string;
  cancel_requested: boolean;
  changed: boolean;
};

export type EmployeeTurn = {
  id: string;
  question: string;
  answer: string;
  status: string;
  run_id?: string | null;
  citations?: unknown[];
  pending_approval?: TEmployeePendingApproval | null;
  output_artifacts?: HarnessArtifactRef[] | null;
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
const harnessRun = (runId: string) => base() + '/harness/runs/' + encodeURIComponent(runId);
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
  history: (id: string, thread?: string, before?: string, deliveryRunId?: string) => {
    const params = new URLSearchParams();
    if (thread) params.set('conversation_id', thread);
    if (before) params.set('before', before);
    if (thread && !before && deliveryRunId) params.set('delivery_run_id', deliveryRunId);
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
      async_run?: boolean;
    },
  ): Promise<EmployeeTurn> => request.post(messages(id), body),
  decideApproval: decideEmployeeApproval,
};

export const harnessRunService = {
  getRun: (runId: string): Promise<HarnessRunSummary> => request.get(harnessRun(runId)),
  steer: (runId: string, instruction: string): Promise<HarnessSteerReceipt> =>
    request.post(harnessRun(runId) + '/steer', { instruction }),
  cancel: (runId: string): Promise<HarnessCancelReceipt> =>
    request.post(harnessRun(runId) + '/cancel', {}),
  eventsUrl: (runId: string, afterSeq = 0): string =>
    harnessRun(runId) + '/events?after_seq=' + Math.max(0, Math.floor(afterSeq)),
  artifactUrl: (runId: string, fileId: string, inline = false): string =>
    harnessRun(runId) + '/artifacts/' + encodeURIComponent(fileId) + (inline ? '?inline=true' : ''),
};
