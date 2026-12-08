import type { SSEEvent } from '../../server/src/model/sse-types';

export const SESSION_TOKEN = 'test-session-token';
export const IBM_KEY = 'ibm-secret-key-123';
export const MODEL_KEY = 'sk-ant-secret-456';
export const OR_KEY = 'sk-or-secret-789';
export const BOB_KEY = 'bob-secret-321';

export function sseText(events: SSEEvent[]): string {
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('');
}

export function sseResponse(events: SSEEvent[], chunkSize = 64): Response {
  const bytes = new TextEncoder().encode(`: keepalive\n\n${sseText(events)}`);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export const SESSION_BODY = {
  identity: { iamId: 'IBMid-1', accountId: 'acc-1', keyName: 'my-key' },
  accountName: 'Test Account',
  models: ['claude' as const],
  claude: {
    default: 'claude-sonnet-5-5',
    choices: [
      { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
      { id: 'claude-opus-5-5', label: 'Opus 5.5' },
      { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
    ],
  },
};

export const AUDIT_RESULT = {
  account_id: 'acc-1',
  generated_at: '2026-10-29T00:00:00Z',
  inventory: [],
  relationships: [],
  dangling: [],
  unchecked: [{ scope: 'region ca-mon', reason: '503' }],
};

export const AUDIT_SUMMARY = {
  headline: 'Test Account: 412 resources in 9 regions',
  tiles: [
    { label: 'Resources', value: 412, source: 'Global Search', status: 'checked' as const, notChecked: 0 },
    { label: 'Regions', value: 9, source: 'Global Search', status: 'checked' as const, notChecked: 0 },
    { label: 'VPCs', value: 35, source: 'VPC API', status: 'checked' as const, notChecked: 0 },
    { label: 'Clusters', value: 4, source: 'Containers API', status: 'checked' as const, notChecked: 0 },
    { label: 'No owner tag', value: '38%', source: 'Tags', status: 'checked' as const, notChecked: 0 },
  ],
  unchecked: [{ scope: 'region ca-mon', reason: '503' }],
};

export function auditEvents(): SSEEvent[] {
  return [
    { event: 'tool_start', data: { call_id: 'c1', tool_name: 'audit_account', tool_input: {} } },
    {
      event: 'tool_result',
      data: {
        call_id: 'c1',
        tool_name: 'audit_account',
        count: 412,
        unchecked: [{ scope: 'region ca-mon', reason: '503' }],
        calls: [{ method: 'GET', url: 'https://example.test/x', status: 200 }],
        is_error: false,
      },
    },
    { event: 'audit', data: { summary: AUDIT_SUMMARY, result: AUDIT_RESULT } },
    { event: 'text_delta', data: { delta: 'Done. **412** resources.' } },
    { event: 'usage', data: { input_tokens: 10, output_tokens: 5, cost_usd: 0.0123 } },
    {
      event: 'history_append',
      data: {
        messages: [
          { role: 'user', content: 'Audit this account' },
          { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
        ],
      },
    },
    { event: 'done', data: { turn_count: 1 } },
  ];
}
