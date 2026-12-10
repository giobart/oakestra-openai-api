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

/** What a model serves: the OpenAI chat routes, embeddings, or vLLM's decision routes. */
export type Capability = 'chat' | 'decisions' | 'embeddings';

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
  /** Never empty; locked while the model has deployments, like the engine settings. */
  capabilities: Capability[];
  labels: Record<string, string>;
  created_at: number;
  updated_at: number;
}

export type UseCase = 'chat' | 'reasoning' | 'tool_calls' | 'decisions';

/** A supported model from GET /catalog, ready to prefill the model dialog. */
export interface CatalogModel {
  name: string;
  title: string;
  summary: string;
  reference: string;
  use_cases: UseCase[];
  /** What the model serves once added; decision models are ['decisions']. */
  capabilities: Capability[];
  params: string;
  precision: string;
  download_bytes: number;
  /** 0 when unknown. */
  max_context: number;
  memory_mb: number;
  vgpus: number;
  engine_args: string[];
  license: string;
  source_url: string;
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
  /** Empty or missing means chat only. */
  capabilities?: Capability[];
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

/**
 * A model of this reference was removed from the node while it was downloading. Oakestra cannot
 * stop that download, so the backend refuses to place the reference there again until `until`.
 */
export interface Drain {
  cluster: string;
  node: string;
  reference: string;
  model_name: string;
  /** Unix milliseconds. */
  until: number;
}

export interface NodesResponse {
  nodes: Node[];
  warnings: string[];
  drains: Drain[];
}

export type DeploymentState =
  | 'pending'
  | 'scheduling'
  | 'starting'
  | 'ready'
  | 'unhealthy'
  | 'failed'
  | 'deleting';

/** What a transient deployment is doing right now; empty once it is settled. */
export type DeploymentPhase =
  | ''
  | 'creating'
  | 'placing'
  | 'sending'
  | 'downloading'
  | 'loading'
  | 'stopping';

/** Node-side model download progress; the backend leaves it out when it cannot tell. */
export interface PullProgress {
  state: 'pulling' | 'done';
  downloaded_bytes: number;
  /** 0 until the size is known. */
  total_bytes: number;
  layers_done: number;
  /** 0 until the layer count is known. */
  layers_total: number;
}

export interface Deployment {
  id: string;
  model_id: string;
  model_name: string;
  cluster: string;
  node: string;
  state: DeploymentState;
  phase: DeploymentPhase;
  /** Unix milliseconds the phase began; 0 when there is none. */
  phase_since: number;
  error: string;
  /** Context length the engine reports in /v1/models; 0 while unknown. */
  max_model_len: number;
  /**
   * While scheduling, the download that is running. On a failed deployment, a download the node
   * keeps doing after the engine's mount time limit hit.
   */
  pull?: PullProgress;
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
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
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

/**
 * vLLM's question kinds: `choice` picks one of the named options, `noul` is a yes/no question,
 * and `score` places the state on an ordered list of levels.
 */
export type DecisionQuestionType = 'choice' | 'noul' | 'score';

/** A question has exactly these fields; vLLM answers 400 to any other. */
export type DecisionQuestion =
  | {
      type: 'choice';
      instructions: string;
      /** Option name (the label the model answers with) to an optional description. */
      criteria: Record<string, string | null>;
    }
  | {
      type: 'noul';
      instructions: string;
      /** When the answer is yes (`true`) and when it is no (`false`); null leaves both open. */
      criteria: { true?: string; false?: string } | null;
    }
  | {
      type: 'score';
      instructions: string;
      /** Level names, lowest first; answers refer to them by 0-based index. */
      criteria: string[];
    };

/** POST /v1/systemone. */
export interface DecisionRequest {
  model: string;
  /** Plain text, or a JSON value the model reads as structured state. */
  state: string | object;
  instructions?: string;
  /** Keyed by an id the caller picks; the answers come back under the same ids. */
  questions: Record<string, DecisionQuestion>;
}

/**
 * One answer of /v1/systemone. `choice` is the chosen option, `noul` the probability of yes and
 * `score` the expected 0-based level. Read defensively (see pages/playground/decision), so an
 * engine that sends something else does not break the page.
 */
export interface DecisionAnswer {
  type?: DecisionQuestionType;
  choice?: unknown;
  noul?: unknown;
  score?: unknown;
  probabilities?: unknown;
  confidence?: unknown;
  /** Score questions: level index (as a string) to level name. */
  legend?: unknown;
}

export interface DecisionResponse {
  id?: string;
  object?: string;
  created?: number;
  model?: string;
  answers?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
  /** `label_mass` and `argmax_is_label`. */
  diagnostics?: unknown;
}

export type UsageRange = '24h' | '7d' | '30d';
/** type groups by what the request needed: chat, embeddings or decisions. */
export type UsageGroupBy = 'source' | 'api_key' | 'model' | 'node' | 'user' | 'type';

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
