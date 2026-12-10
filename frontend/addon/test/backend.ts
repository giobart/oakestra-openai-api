import type { CatalogModel, Deployment, Key, Me, Model, Node, PullProgress, UsageReport } from '../src/types';

export interface RecordedCall {
  method: string;
  path: string;
  /** The query string, routes are matched without it. */
  query: URLSearchParams;
  body: unknown;
}

type Handler = (call: RecordedCall) => unknown;

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * A fake backend for `renderInHost({ addonFetch })`, routes keyed `METHOD /v1/path`. Unmocked
 * routes answer 404 in the backend's error envelope, so a page that calls more than a test
 * expects shows up as an error instead of hanging.
 */
export function createBackend(routes: Record<string, Handler>) {
  const calls: RecordedCall[] = [];
  const addonFetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/addon-assets\/[^/]+\/api/, '');
    const text = request.method === 'GET' ? '' : await request.clone().text();
    const call = {
      method: request.method,
      path,
      query: url.searchParams,
      body: text ? (JSON.parse(text) as unknown) : undefined,
    };
    calls.push(call);
    const handler = routes[`${request.method} ${path}`];
    if (!handler) {
      return json({ error: { code: 'not_found', message: `no mock for ${request.method} ${path}` } }, 404);
    }
    const result = handler(call);
    return result instanceof Response ? result : json(result);
  };
  return { addonFetch, calls };
}

export const created = (body: unknown) => json(body, 201);

const unlimited = { tokens: null, window: '30d', used: 0 } as const;

export const adminMe: Me = { name: 'admin', roles: ['Admin'], admin: true, can_use: true, quota: unlimited };
export const userMe: Me = { name: 'viewer', roles: [], admin: false, can_use: false, quota: unlimited };
/** A non-admin the admin has let in, with a 1000 token limit. */
export const memberMe: Me = {
  name: 'viewer',
  roles: [],
  admin: false,
  can_use: true,
  quota: { tokens: 1000, window: '30d', used: 250 },
};

export const model: Model = {
  id: 'm1',
  name: 'qwen-7b',
  reference: 'registry.example.com/models/qwen:7b',
  engine_image: '',
  engine_args: [],
  command: null,
  container_port: 8000,
  memory_mb: 16384,
  vgpus: 1,
  auto: true,
  capabilities: ['chat'],
  labels: {},
  created_at: 1,
  updated_at: 1,
};

export const node = (overrides: Partial<Node> = {}): Node => ({
  cluster: 'edge',
  name: 'worker-1',
  ip: '10.0.0.1',
  architecture: 'arm64',
  active: true,
  vcpus: 8,
  memory_mb: 32768,
  memory_total_mb: 65536,
  vgpus: 1,
  vram_mb: 0,
  csi_drivers: [],
  modelpack_csi: true,
  ...overrides,
});

export const deployment: Deployment = {
  id: 'd1',
  model_id: 'm1',
  model_name: 'qwen-7b',
  cluster: 'edge',
  node: 'worker-1',
  state: 'failed',
  phase: '',
  phase_since: 0,
  error: 'image pull failed',
  max_model_len: 0,
  created_at: 1,
  updated_at: 1,
};

export const pull = (overrides: Partial<PullProgress> = {}): PullProgress => ({
  state: 'pulling',
  downloaded_bytes: 4.2 * 1024 ** 3,
  total_bytes: 10 * 1024 ** 3,
  layers_done: 3,
  layers_total: 7,
  ...overrides,
});

export const key: Key = { id: 'k1', name: 'editor', prefix: 'sk-abc', owner: '', created_at: 1, last_used_at: null };

const HOUR = 3_600_000;

/** A 24h report grouped by API key: the "editor" key, the playground and nothing else. */
export const usageReport = (overrides: Partial<UsageReport> = {}): UsageReport => {
  const buckets = Array.from({ length: 24 }, (_, i) => 1_700_000_000_000 + i * HOUR);
  const series = (n: number) => buckets.map((_, i) => (i % 3 === 0 ? n : 0));
  return {
    range: '24h',
    group_by: 'api_key',
    bucket_sec: 3600,
    buckets,
    series: [
      { key: 'k1', label: 'editor', tokens: series(1200), requests: series(4) },
      { key: '', label: 'Playground', tokens: series(300), requests: series(1) },
    ],
    groups: [
      { key: 'k1', label: 'editor', requests: 32, prompt_tokens: 7000, completion_tokens: 2600, errors: 2, avg_ttft_ms: 420, output_tps: 38.4 },
      { key: '', label: 'Playground', requests: 8, prompt_tokens: 1600, completion_tokens: 800, errors: 0, avg_ttft_ms: 1250, output_tps: 21.7 },
    ],
    total: { requests: 40, prompt_tokens: 8600, completion_tokens: 3400, errors: 2, avg_ttft_ms: 600, output_tps: 32.5 },
    ...overrides,
  };
};

export const catalogEntry = (overrides: Partial<CatalogModel> = {}): CatalogModel => ({
  name: 'qwen3.8-27b',
  title: 'Qwen 3.8 27B (FP8)',
  summary: 'A general purpose model with thinking.',
  reference: 'ghcr.io/robertjndw/models/qwen3.8-27b-fp8:v1',
  use_cases: ['chat', 'reasoning', 'tool_calls'],
  capabilities: ['chat'],
  params: '27b',
  precision: 'fp8',
  download_bytes: 30866866928,
  max_context: 262144,
  memory_mb: 38912,
  vgpus: 1,
  engine_args: ['--reasoning-parser=qwen3'],
  license: 'apache-2.0',
  source_url: 'https://huggingface.co/Qwen/Qwen3.8-27B-FP8',
  ...overrides,
});
