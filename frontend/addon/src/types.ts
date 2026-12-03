/** Wire types of the backend's admin API (`/v1/...` below the addon API root). Times are unix ms. */

export interface Me {
  name: string;
  roles: string[];
  admin: boolean;
  /** Whether the caller may use the playground and own API keys. */
  can_use: boolean;
  quota: Quota;
}

export type QuotaWindow = '1d' | '7d' | '30d';

/** `tokens` is null when unlimited; `used` is reported either way. */
export interface Quota {
  tokens: number | null;
  window: QuotaWindow;
  used: number;
}

export type AccessPolicy = 'admins' | 'granted' | 'everyone';

export interface DefaultQuota {
  tokens: number | null;
  window: QuotaWindow;
}

export interface AccessUser {
  username: string;
  granted: boolean;
  quota_override: boolean;
  token_quota: number | null;
  used_tokens: number;
  keys: number;
  /** 0 for a user who only owns keys and has no row yet. */
  created_at: number;
  updated_at: number;
}

export interface AccessSettings {
  policy: AccessPolicy;
  default_quota: DefaultQuota;
  policies: AccessPolicy[];
  windows: QuotaWindow[];
  users: AccessUser[];
}

/** PUT /access: policy is required, a missing default_quota keeps the current one. */
export interface AccessSettingsInput {
  policy?: AccessPolicy;
  default_quota?: DefaultQuota;
}

export interface AccessUserInput {
  granted: boolean;
  quota_override: boolean;
  token_quota: number | null;
}

export interface Directory {
  available: boolean;
  users: { name: string; roles: string[] }[];
}

export interface Overview {
  public_url: string;
  version: string;
  oakestra: { reachable: boolean; error?: string };
  models: number;
  deployments: { total: number; ready: number };
  keys: number;
  scheduler: string;
}

export interface Model {
  id: string;
  name: string;
  reference: string;
  engine_image: string;
  engine_args: string[];
  command: string[] | null;
  container_port: number;
  memory_mb: number;
  vgpus: number;
  auto: boolean;
  labels: Record<string, string>;
  created_at: number;
  updated_at: number;
}

/** What a ModelPack artifact says about its model (POST /models/inspect). */
export interface ModelInfo {
  /** Last path element of the reference. */
  repository: string;
  name?: string;
  family?: string;
  param_size?: string;
  precision?: string;
  model_type?: string;
  weights_bytes: number;
  /** The model's own context length in tokens. */
  max_context?: number;
  kv_bytes_per_token?: number;
  reasoning: boolean;
  /** Tool call format of the chat template, if it has tool calls. */
  tool_calls?: 'json' | 'xml';
}

export interface ModelRecommendation {
  memory_mb: number;
  vgpus: number;
  /** The context memory_mb was sized for; more memory gives the engine a longer one. */
  context_length: number;
  engine_args: string[];
}

export interface ModelInspection {
  model: ModelInfo;
  recommended: ModelRecommendation;
}

export interface ModelInput {
  name: string;
  reference: string;
  /** Empty selects the backend's default vLLM image. */
  engine_image?: string;
  engine_args?: string[];
  command?: string[] | null;
  container_port?: number;
  memory_mb?: number;
  vgpus?: number;
  auto?: boolean;
  labels?: Record<string, string>;
}

export interface Node {
  cluster: string;
  name: string;
  ip: string;
  architecture: string;
  active: boolean;
  vcpus: number;
  /** Available, not total. */
  memory_mb: number;
  /** Estimated from available memory and the used share; reads slightly low. */
  memory_total_mb: number;
  vgpus: number;
  vram_mb: number;
  csi_drivers: string[];
  modelpack_csi: boolean;
}

export interface NodesResponse {
  nodes: Node[];
  warnings: string[];
}

export type DeploymentState =
  | 'pending'
  | 'scheduling'
  | 'starting'
  | 'ready'
  | 'unhealthy'
  | 'failed'
  | 'deleting';

export interface Deployment {
  id: string;
  model_id: string;
  model_name: string;
  cluster: string;
  node: string;
  state: DeploymentState;
  error: string;
  created_at: number;
  updated_at: number;
}

export interface Key {
  id: string;
  name: string;
  prefix: string;
  /** Empty for keys that predate ownership; those are managed by admins. */
  owner: string;
  created_at: number;
  last_used_at: number | null;
}

export interface CreatedKey {
  key: Key;
  /** Only returned once, by the create call. */
  secret: string;
}

export interface Settings {
  scheduler: { strategy: string; config: unknown };
  strategies: string[];
}

export interface ErrorBody {
  error?: { code?: string; message?: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** The subset of an OpenAI chat completion request the playground sends. */
export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  stream: boolean;
  temperature?: number;
  max_tokens?: number;
  stream_options?: { include_usage: boolean };
  /** Passed to the model's chat template; `enable_thinking: false` turns thinking off. */
  chat_template_kwargs?: { enable_thinking: boolean };
}

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export type UsageRange = '24h' | '7d' | '30d';
export type UsageGroupBy = 'source' | 'api_key' | 'model' | 'node' | 'user';

export interface UsageTotals {
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  errors: number;
  avg_ttft_ms: number;
  /** Completion tokens per second of request time, successful requests only; 0 when there are none. */
  output_tps: number;
}

export interface UsageGroup extends UsageTotals {
  /** API key id, model name, "cluster/node" or source; empty for "no key" or "no engine". */
  key: string;
  label: string;
  /** The folded remainder beyond the largest groups. */
  other?: boolean;
}

export interface UsageSeries {
  key: string;
  label: string;
  other?: boolean;
  /** Prompt plus completion tokens, one entry per bucket. */
  tokens: number[];
  requests: number[];
}

/** GET /v1/usage. Groups and series list the same groups in the same order, largest first. */
export interface UsageReport {
  range: UsageRange;
  group_by: UsageGroupBy;
  bucket_sec: number;
  /** Bucket starts in unix ms, oldest first. */
  buckets: number[];
  series: UsageSeries[];
  groups: UsageGroup[];
  total: UsageTotals;
}

export interface UsageFilter {
  range: UsageRange;
  groupBy: UsageGroupBy;
  /** Empty for every key. */
  apiKeyId: string;
}
