import { addonQueryKey, useAddonApi, useNotify, type AddonApi } from '@oakestra/dashboard-sdk';
import {
  keepPreviousData,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useMemo } from 'react';
import { ADDON_ID } from 'virtual:oakestra-addon';

import { isBackgroundPulling, isTransient } from './lib';

import type {
  CatalogModel,
  AccessSettings,
  AccessSettingsInput,
  AccessUser,
  AccessUserInput,
  ChatRequest,
  CreatedKey,
  DecisionRequest,
  DecisionResponse,
  Deployment,
  Directory,
  ErrorBody,
  Key,
  Me,
  Model,
  ModelInput,
  ModelInspection,
  NodesResponse,
  Overview,
  Settings,
  UsageFilter,
  UsageReport,
} from './types';

/** A failed backend call. `message` is the backend's own text and safe to show as it is. */
export class BackendError extends Error {
  readonly status: number;
  readonly code: string;
  /** Structured context, such as `reason` from an inspection or `reference` from validation. */
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.details = details;
    this.name = 'BackendError';
    this.status = status;
    this.code = code;
  }
}

async function errorFrom(response: Response): Promise<BackendError> {
  let body: ErrorBody = {};
  try {
    body = (await response.json()) as ErrorBody;
  } catch {
    // nginx answers 502 and 504 with HTML while the backend is down; the status says enough.
  }
  return new BackendError(
    response.status,
    body.error?.code ?? 'unknown',
    body.error?.message || `The backend answered with HTTP ${response.status}.`,
    body.error?.details,
  );
}

/**
 * Sends a call and turns every failure into a BackendError, except an abort, which the caller
 * started and expects back as it is. Gateway errors have `error.message` like the admin envelope,
 * so errorFrom handles both.
 */
async function send(api: AddonApi, path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await api.fetch(path, { ...init, headers });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new BackendError(0, 'network', 'The OpenAI API backend is not reachable.');
  }
  if (!response.ok) throw await errorFrom(response);
  return response;
}

async function request<T>(api: AddonApi, path: string, init: RequestInit = {}): Promise<T> {
  const text = await (await send(api, path, init)).text();
  return (text ? JSON.parse(text) : undefined) as T;
}

const jsonBody = (method: string, body: unknown): RequestInit => ({
  method,
  body: JSON.stringify(body),
});

/** The typed backend calls, bound to one addon API client. */
export function createClient(api: AddonApi) {
  return {
    me: (signal?: AbortSignal) => request<Me>(api, '/v1/me', { signal }),
    overview: (signal?: AbortSignal) => request<Overview>(api, '/v1/overview', { signal }),
    models: (signal?: AbortSignal) =>
      request<{ models: Model[] }>(api, '/v1/models', { signal }).then((r) => r.models),
    catalog: (signal?: AbortSignal) =>
      request<{ models: CatalogModel[] }>(api, '/v1/catalog', { signal }).then((r) => r.models),
    createModel: (input: ModelInput) =>
      request<Model>(api, '/v1/models', jsonBody('POST', input)),
    inspectModel: (reference: string, signal?: AbortSignal) =>
      request<ModelInspection>(api, '/v1/models/inspect', {
        ...jsonBody('POST', { reference }),
        signal,
      }),
    updateModel: (id: string, input: Partial<ModelInput>) =>
      request<Model>(api, `/v1/models/${encodeURIComponent(id)}`, jsonBody('PATCH', input)),
    deleteModel: (id: string) =>
      request<void>(api, `/v1/models/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    nodes: (signal?: AbortSignal) => request<NodesResponse>(api, '/v1/nodes', { signal }),
    deployments: (signal?: AbortSignal) =>
      request<{ deployments: Deployment[] }>(api, '/v1/deployments', { signal }).then(
        (r) => r.deployments,
      ),
    createDeployment: (input: { model_id: string; cluster: string; node: string }) =>
      request<Deployment>(api, '/v1/deployments', jsonBody('POST', input)),
    deleteDeployment: (id: string) =>
      request<void>(api, `/v1/deployments/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    retryDeployment: (id: string) =>
      request<void>(api, `/v1/deployments/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
    keys: (signal?: AbortSignal) =>
      request<{ keys: Key[] }>(api, '/v1/keys', { signal }).then((r) => r.keys),
    createKey: (name: string) => request<CreatedKey>(api, '/v1/keys', jsonBody('POST', { name })),
    deleteKey: (id: string) =>
      request<void>(api, `/v1/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    settings: (signal?: AbortSignal) => request<Settings>(api, '/v1/settings', { signal }),
    saveSettings: (scheduler: Settings['scheduler']) =>
      request<Settings>(api, '/v1/settings', jsonBody('PUT', { scheduler })),
    access: (signal?: AbortSignal) => request<AccessSettings>(api, '/v1/access', { signal }),
    saveAccess: (input: AccessSettingsInput) =>
      request<AccessSettings>(api, '/v1/access', jsonBody('PUT', input)),
    saveAccessUser: (username: string, input: AccessUserInput) =>
      request<AccessUser>(
        api,
        `/v1/access/users/${encodeURIComponent(username)}`,
        jsonBody('PUT', input),
      ),
    deleteAccessUser: (username: string) =>
      request<void>(api, `/v1/access/users/${encodeURIComponent(username)}`, { method: 'DELETE' }),
    directory: (signal?: AbortSignal) =>
      request<Directory>(api, '/v1/access/directory', { signal }),
    // The raw response, so the playground can read a streamed answer as it arrives.
    chat: (body: ChatRequest, signal?: AbortSignal) =>
      send(api, '/v1/playground/chat/completions', { ...jsonBody('POST', body), signal }),
    // vLLM's decision endpoint does not stream, so it is read as plain JSON.
    decide: (body: DecisionRequest, signal?: AbortSignal) =>
      request<DecisionResponse>(api, '/v1/playground/systemone', {
        ...jsonBody('POST', body),
        signal,
      }),
    usage: (filter: UsageFilter, signal?: AbortSignal) => {
      const params = new URLSearchParams({ range: filter.range, group_by: filter.groupBy });
      if (filter.apiKeyId) params.set('api_key_id', filter.apiKeyId);
      return request<UsageReport>(api, `/v1/usage?${params}`, { signal });
    },
  };
}

export type Client = ReturnType<typeof createClient>;

export function useClient(): Client {
  const api = useAddonApi();
  return useMemo(() => createClient(api), [api]);
}

// The shell and all addons share one QueryClient, so the addon id keeps the keys apart.
const key = (...parts: string[]) => addonQueryKey(ADDON_ID, ...parts);

const POLL_FAST_MS = 3_000;
const POLL_SLOW_MS = 15_000;

export const useMe = () => {
  const client = useClient();
  return useQuery({
    queryKey: key('me'),
    queryFn: ({ signal }) => client.me(signal),
    staleTime: 60_000,
  });
};

/**
 * Whether the backend grants the caller admin rights. The backend enforces mutations, so until
 * /me has answered (or when it fails) the controls stay hidden rather than showing and failing
 * with a 403.
 */
export const useIsAdmin = (): boolean => useMe().data?.admin ?? false;

/**
 * Whether the caller may use the playground and own keys. False until /me has answered, so
 * controls stay hidden rather than showing and failing with a 403.
 */
export const useCanUse = (): boolean => useMe().data?.can_use ?? false;

/** The quota used figure moves with every request, so callers refresh it after one finishes. */
export function useRefreshMe() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: key('me') });
}

export const useOverview = () => {
  const client = useClient();
  return useQuery({
    queryKey: key('overview'),
    queryFn: ({ signal }) => client.overview(signal),
    refetchInterval: POLL_SLOW_MS,
  });
};

/**
 * Only the overview's public_url, which does not change while the server runs, so this shares the
 * overview cache without polling it (the overview check calls Oakestra on every fetch).
 */
export const usePublicUrl = () => {
  const client = useClient();
  return useQuery({
    queryKey: key('overview'),
    queryFn: ({ signal }) => client.overview(signal),
    staleTime: Infinity,
    select: (overview) => overview.public_url,
  });
};

export const useModels = () => {
  const client = useClient();
  return useQuery({ queryKey: key('models'), queryFn: ({ signal }) => client.models(signal) });
};

// The server caches the catalog for an hour, so refetching within one visit would gain nothing.
export const useCatalog = () => {
  const client = useClient();
  return useQuery({
    queryKey: key('catalog'),
    queryFn: ({ signal }) => client.catalog(signal),
    staleTime: Infinity,
  });
};

export const useNodes = () => {
  const client = useClient();
  return useQuery({
    queryKey: key('nodes'),
    queryFn: ({ signal }) => client.nodes(signal),
    refetchInterval: POLL_SLOW_MS,
  });
};

/**
 * Reads a model artifact from its registry. A reference only changes when the user edits it, and
 * a failure (a private or mistyped model) is an answer to show, not something to retry.
 */
export const useModelInspection = (reference: string) => {
  const client = useClient();
  return useQuery({
    queryKey: key('inspect', reference),
    queryFn: ({ signal }) => client.inspectModel(reference, signal),
    enabled: reference !== '',
    staleTime: Infinity,
    retry: false,
  });
};

export const useDeployments = () => {
  const client = useClient();
  return useQuery({
    queryKey: key('deployments'),
    queryFn: ({ signal }) => client.deployments(signal),
    // Poll quickly only while something is changing, so an idle page stays quiet. A failed
    // deployment whose node still downloads is changing too, and its percentage should move.
    refetchInterval: (query) =>
      query.state.data?.some((d) => isTransient(d.state) || isBackgroundPulling(d))
        ? POLL_FAST_MS
        : POLL_SLOW_MS,
  });
};

export const useKeys = () => {
  const client = useClient();
  return useQuery({ queryKey: key('keys'), queryFn: ({ signal }) => client.keys(signal) });
};

export const useSettings = () => {
  const client = useClient();
  return useQuery({ queryKey: key('settings'), queryFn: ({ signal }) => client.settings(signal) });
};

export const useAccess = () => {
  const client = useClient();
  return useQuery({ queryKey: key('access'), queryFn: ({ signal }) => client.access(signal) });
};

export const useDirectory = () => {
  const client = useClient();
  return useQuery({
    queryKey: key('access', 'directory'),
    queryFn: ({ signal }) => client.directory(signal),
    staleTime: 60_000,
  });
};

export const useUsage = (filter: UsageFilter) => {
  const client = useClient();
  return useQuery({
    queryKey: key('usage', filter.range, filter.groupBy, filter.apiKeyId),
    queryFn: ({ signal }) => client.usage(filter, signal),
    // Switching range or grouping keeps the old chart up until the new one arrives, instead of
    // collapsing the page into a skeleton and back.
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });
};

const invalidate = (queryClient: QueryClient, parts: string[]) =>
  Promise.all(parts.map((part) => queryClient.invalidateQueries({ queryKey: key(part) })));

// A failed mutation is toasted by the shell's MutationCache with meta.errorMessage as the title.
// Leave errorMessage out when the caller renders the failure itself, so it is not shown twice.
function useApiMutation<V, R>(
  run: (client: Client, variables: V) => Promise<R>,
  options: {
    errorMessage?: string;
    invalidate: string[];
    success?: (result: R, variables: V) => string;
  },
) {
  const client = useClient();
  const queryClient = useQueryClient();
  const notify = useNotify();
  return useMutation({
    mutationFn: (variables: V) => run(client, variables),
    meta: options.errorMessage ? { errorMessage: options.errorMessage } : { silent: true },
    onSuccess: async (result, variables) => {
      await invalidate(queryClient, options.invalidate);
      if (options.success) notify.success(options.success(result, variables));
    },
  });
}

export const useSaveModel = () =>
  useApiMutation(
    (c, v: { id?: string; input: ModelInput }) =>
      v.id ? c.updateModel(v.id, v.input) : c.createModel(v.input),
    {
      // The model dialog shows the failure next to the form it belongs to.
      invalidate: ['models', 'overview'],
      success: (model) => `Model ${model.name} saved`,
    },
  );

export const useDeleteModel = () =>
  useApiMutation((c, model: Model) => c.deleteModel(model.id), {
    errorMessage: 'Could not delete the model',
    invalidate: ['models', 'overview'],
    success: (_, model) => `Model ${model.name} deleted`,
  });

export const useCreateDeployment = () =>
  useApiMutation(
    (c, input: { model_id: string; cluster: string; node: string }) => c.createDeployment(input),
    {
      errorMessage: 'Could not deploy the model',
      invalidate: ['deployments', 'overview'],
      success: (d) => `Deploying ${d.model_name} to ${d.node}`,
    },
  );

export const useDeleteDeployment = () =>
  useApiMutation((c, d: Deployment) => c.deleteDeployment(d.id), {
    errorMessage: 'Could not remove the deployment',
    invalidate: ['deployments', 'overview'],
    success: (_, d) => `Removing ${d.model_name} from ${d.node}`,
  });

export const useRetryDeployment = () =>
  useApiMutation((c, d: Deployment) => c.retryDeployment(d.id), {
    errorMessage: 'Could not retry the deployment',
    invalidate: ['deployments', 'overview'],
  });

// The create dialog shows failures inline (it keeps the secret on screen), so it opts out of the
// shell's error toast.
export const useCreateKey = () =>
  useApiMutation((c, name: string) => c.createKey(name), { invalidate: ['keys', 'overview'] });

export const useDeleteKey = () =>
  useApiMutation((c, k: Key) => c.deleteKey(k.id), {
    errorMessage: 'Could not revoke the key',
    invalidate: ['keys', 'overview'],
    success: (_, k) => `Key ${k.name} revoked`,
  });

export const useSaveSettings = () =>
  useApiMutation((c, scheduler: Settings['scheduler']) => c.saveSettings(scheduler), {
    errorMessage: 'Could not save the settings',
    invalidate: ['settings', 'overview'],
    success: () => 'Settings saved',
  });

// Access changes alter /me (can_use, quota) and which keys are valid, so those refresh too.
const ACCESS_INVALIDATE = ['access', 'me', 'keys', 'overview'];

export const useSaveAccess = () =>
  useApiMutation(
    (c, v: AccessSettingsInput) => c.saveAccess(v),
    {
      errorMessage: 'Could not save the access settings',
      invalidate: ACCESS_INVALIDATE,
      success: (_, v) => (v.default_quota ? 'Default limit saved' : 'Access policy saved'),
    },
  );

export const useSaveAccessUser = () =>
  useApiMutation(
    (c, v: { username: string; input: AccessUserInput }) => c.saveAccessUser(v.username, v.input),
    {
      errorMessage: 'Could not save the user',
      invalidate: ACCESS_INVALIDATE,
      success: (user) => `User ${user.username} saved`,
    },
  );

export const useDeleteAccessUser = () =>
  useApiMutation((c, username: string) => c.deleteAccessUser(username), {
    errorMessage: 'Could not remove the user',
    invalidate: ACCESS_INVALIDATE,
    success: (_, username) => `User ${username} removed`,
  });

export interface SavedUser {
  username: string;
  /** The backend's message when this user could not be saved. */
  error: string | null;
}

/**
 * Saves several users at once and reports each outcome, so a dialog can keep the failures on
 * screen. One toast and one refetch for the batch instead of one per user.
 */
export function useSaveAccessUsers() {
  const client = useClient();
  const queryClient = useQueryClient();
  const notify = useNotify();
  return useMutation({
    mutationFn: async (entries: { username: string; input: AccessUserInput }[]) => {
      const results = await Promise.allSettled(
        entries.map((e) => client.saveAccessUser(e.username, e.input)),
      );
      return entries.map<SavedUser>((entry, i) => {
        const result = results[i];
        return {
          username: entry.username,
          error:
            result?.status === 'rejected'
              ? result.reason instanceof Error
                ? result.reason.message
                : 'Unknown error'
              : null,
        };
      });
    },
    // Failures are listed in the dialog, per user.
    meta: { silent: true },
    onSuccess: async (results) => {
      const saved = results.filter((r) => r.error === null).length;
      if (saved === 0) return;
      await invalidate(queryClient, ACCESS_INVALIDATE);
      notify.success(saved === 1 ? 'User saved' : `${saved} users saved`);
    },
  });
}
