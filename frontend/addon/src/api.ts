import {
  addonQueryKey,
  useAddonClient,
  useAddonMutation,
  useNotify,
  type AddonClient,
} from '@oakestra/dashboard-sdk';
import { keepPreviousData, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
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
  Drain,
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

/**
 * The parts of the client's `ApiError` read here. The class lives in `@oakestra/api`, which an
 * addon may only import types from, so failures are recognised by shape like the SDK does.
 */
interface BackendFailure extends Error {
  name: 'ApiError';
  status: number;
  body?: unknown;
}

export function isBackendFailure(error: unknown): error is BackendFailure {
  return (
    error instanceof Error &&
    error.name === 'ApiError' &&
    typeof (error as { status?: unknown }).status === 'number'
  );
}

/**
 * The backend answers errors as `{error: {code, message, details}}`. The client reads the
 * message from it but not the code or the details, so these read them from the kept body.
 */
function envelope(error: unknown): ErrorBody['error'] {
  if (!isBackendFailure(error)) return undefined;
  const body = error.body as ErrorBody | null | undefined;
  return typeof body === 'object' && body !== null ? body.error : undefined;
}

/** The backend's machine-readable code, such as `insufficient_quota`. */
export const errorCode = (error: unknown): string | undefined => envelope(error)?.code;

/** Structured context, such as `reason` from an inspection or a field map from validation. */
export const errorDetails = (error: unknown): Record<string, unknown> =>
  envelope(error)?.details ?? {};

/** A failed save whose `details` name the fields they belong to, which forms put on the field. */
class FieldFailure extends Error {
  readonly status: number;
  readonly fieldErrors: Record<string, string>;
  constructor(cause: BackendFailure, fieldErrors: Record<string, string>) {
    super(cause.message, { cause });
    this.name = 'FieldFailure';
    this.status = cause.status;
    this.fieldErrors = fieldErrors;
  }
}

/**
 * The same error with the string entries of its `details` as `fieldErrors`, so a form puts each
 * validation message on its field. Anything else passes through unchanged.
 */
export function withFieldErrors(error: unknown): unknown {
  if (!isBackendFailure(error)) return error;
  const fields = Object.entries(errorDetails(error)).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return fields.length === 0 ? error : new FieldFailure(error, Object.fromEntries(fields));
}

/** The typed backend calls, bound to the addon's client. */
export function createClient(client: AddonClient) {
  const id = encodeURIComponent;
  return {
    me: (signal?: AbortSignal) => client.get<Me>('/v1/me', { signal }),
    overview: (signal?: AbortSignal) => client.get<Overview>('/v1/overview', { signal }),
    models: (signal?: AbortSignal) =>
      client.get<{ models: Model[] }>('/v1/models', { signal }).then((r) => r.models),
    catalog: (signal?: AbortSignal) =>
      client.get<{ models: CatalogModel[] }>('/v1/catalog', { signal }).then((r) => r.models),
    createModel: (input: ModelInput) => client.post<Model>('/v1/models', { body: input }),
    inspectModel: (reference: string, signal?: AbortSignal) =>
      client.post<ModelInspection>('/v1/models/inspect', { body: { reference }, signal }),
    updateModel: (modelId: string, input: Partial<ModelInput>) =>
      client.patch<Model>(`/v1/models/${id(modelId)}`, { body: input }),
    deleteModel: (modelId: string) => client.delete<void>(`/v1/models/${id(modelId)}`),
    nodes: (signal?: AbortSignal) => client.get<NodesResponse>('/v1/nodes', { signal }),
    deployments: (signal?: AbortSignal) =>
      client
        .get<{ deployments: Deployment[] }>('/v1/deployments', { signal })
        .then((r) => r.deployments),
    createDeployment: (input: { model_id: string; cluster: string; node: string }) =>
      client.post<Deployment>('/v1/deployments', { body: input }),
    deleteDeployment: (deploymentId: string) =>
      client.delete<void>(`/v1/deployments/${id(deploymentId)}`),
    retryDeployment: (deploymentId: string) =>
      client.post<void>(`/v1/deployments/${id(deploymentId)}/retry`),
    clearDrain: (drain: { cluster: string; node: string; reference: string }) =>
      client.delete<void>(
        `/v1/drains?cluster=${encodeURIComponent(drain.cluster)}&node=${encodeURIComponent(
          drain.node,
        )}&reference=${encodeURIComponent(drain.reference)}`,
      ),
    keys: (signal?: AbortSignal) =>
      client.get<{ keys: Key[] }>('/v1/keys', { signal }).then((r) => r.keys),
    createKey: (name: string) => client.post<CreatedKey>('/v1/keys', { body: { name } }),
    deleteKey: (keyId: string) => client.delete<void>(`/v1/keys/${id(keyId)}`),
    settings: (signal?: AbortSignal) => client.get<Settings>('/v1/settings', { signal }),
    saveSettings: (scheduler: Settings['scheduler']) =>
      client.put<Settings>('/v1/settings', { body: { scheduler } }),
    access: (signal?: AbortSignal) => client.get<AccessSettings>('/v1/access', { signal }),
    saveAccess: (input: AccessSettingsInput) =>
      client.put<AccessSettings>('/v1/access', { body: input }),
    saveAccessUser: (username: string, input: AccessUserInput) =>
      client.put<AccessUser>(`/v1/access/users/${id(username)}`, { body: input }),
    deleteAccessUser: (username: string) =>
      client.delete<void>(`/v1/access/users/${id(username)}`),
    directory: (signal?: AbortSignal) =>
      client.get<Directory>('/v1/access/directory', { signal }),
    // The raw response, so the playground can read a streamed answer as it arrives. A non-2xx
    // answer still rejects with an ApiError.
    chat: (body: ChatRequest, signal?: AbortSignal) =>
      client.stream('/v1/playground/chat/completions', {
        method: 'POST',
        body,
        signal,
        headers: { Accept: 'application/json' },
      }),
    // vLLM's decision endpoint does not stream, so it is read as plain JSON.
    decide: (body: DecisionRequest, signal?: AbortSignal) =>
      client.post<DecisionResponse>('/v1/playground/systemone', { body, signal }),
    usage: (filter: UsageFilter, signal?: AbortSignal) =>
      client.get<UsageReport>('/v1/usage', {
        // An empty api_key_id is left out by the client, which means every key.
        query: { range: filter.range, group_by: filter.groupBy, api_key_id: filter.apiKeyId },
        signal,
      }),
  };
}

export type Client = ReturnType<typeof createClient>;

export function useClient(): Client {
  const client = useAddonClient();
  return useMemo(() => createClient(client), [client]);
}

// The shell and all addons share one QueryClient, so the addon id keeps the keys apart.
const key = (...parts: string[]) => addonQueryKey(ADDON_ID, ...parts);
const keys = (...parts: string[]): QueryKey[] => parts.map((part) => key(part));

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

/** The dialog shows a failure next to the field it belongs to, so nothing is toasted. */
export const useSaveModel = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (v: { id?: string; input: ModelInput }) =>
      (v.id ? client.updateModel(v.id, v.input) : client.createModel(v.input)).catch(
        (error: unknown) => {
          throw withFieldErrors(error);
        },
      ),
    errorMessage: false,
    invalidate: keys('models', 'overview'),
    success: (model) => `Model ${model.name} saved`,
  });
};

export const useDeleteModel = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (model: Model) => client.deleteModel(model.id),
    errorMessage: 'Could not delete the model',
    invalidate: keys('models', 'overview'),
    success: (_, model) => `Model ${model.name} deleted`,
  });
};

export const useCreateDeployment = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (input: { model_id: string; cluster: string; node: string }) =>
      client.createDeployment(input),
    errorMessage: 'Could not deploy the model',
    invalidate: keys('deployments', 'overview'),
    success: (d) => `Deploying ${d.model_name} to ${d.node}`,
  });
};

export const useDeleteDeployment = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (d: Deployment) => client.deleteDeployment(d.id),
    errorMessage: 'Could not remove the deployment',
    invalidate: keys('deployments', 'overview'),
    success: (_, d) => `Removing ${d.model_name} from ${d.node}`,
  });
};

/**
 * Ends a drain the operator knows is over. The addon cannot see a download on a node whose CSI
 * driver it cannot read, so it keeps the node reserved until the drain times out; this says the
 * node is free, and the model can go back on it at once.
 */
export const useClearDrain = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (drain: Drain) => client.clearDrain(drain),
    errorMessage: 'Could not clear the download',
    invalidate: keys('nodes'),
    success: (_, drain) => `${drain.node} is free for ${drain.model_name} again`,
  });
};

export const useRetryDeployment = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (d: Deployment) => client.retryDeployment(d.id),
    errorMessage: 'Could not retry the deployment',
    invalidate: keys('deployments', 'overview'),
  });
};

// The create dialog shows failures inline (it keeps the secret on screen), so nothing is toasted.
export const useCreateKey = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (name: string) => client.createKey(name).catch((error: unknown) => {
      throw withFieldErrors(error);
    }),
    errorMessage: false,
    invalidate: keys('keys', 'overview'),
  });
};

export const useDeleteKey = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (k: Key) => client.deleteKey(k.id),
    errorMessage: 'Could not revoke the key',
    invalidate: keys('keys', 'overview'),
    success: (_, k) => `Key ${k.name} revoked`,
  });
};

// Access changes alter /me (can_use, quota) and which keys are valid, so those refresh too.
const ACCESS_INVALIDATE = keys('access', 'me', 'keys', 'overview');

/** What the settings form changed: each part is sent only when it differs from the saved one. */
export interface SettingsChange {
  scheduler?: Settings['scheduler'];
  access?: AccessSettingsInput;
}

/**
 * Saves the settings form. Scheduler and access live behind two endpoints, so one save may send
 * two requests; the form shows a failure of either, nothing is toasted.
 */
export const useSaveSettings = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: async (change: SettingsChange) => {
      try {
        if (change.scheduler) await client.saveSettings(change.scheduler);
        if (change.access) await client.saveAccess(change.access);
      } catch (error) {
        throw withFieldErrors(error);
      }
    },
    errorMessage: false,
    invalidate: [...keys('settings'), ...ACCESS_INVALIDATE],
    success: 'Settings saved',
  });
};

/**
 * One user's access row. The switch in the list toasts a failure; the limit dialog shows it
 * itself and passes `false`.
 */
export const useSaveAccessUser = (errorMessage: string | false = 'Could not save the user') => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (v: { username: string; input: AccessUserInput }) =>
      client.saveAccessUser(v.username, v.input),
    errorMessage,
    invalidate: ACCESS_INVALIDATE,
    success: (user) => `User ${user.username} saved`,
  });
};

export const useDeleteAccessUser = () => {
  const client = useClient();
  return useAddonMutation({
    mutationFn: (username: string) => client.deleteAccessUser(username),
    errorMessage: 'Could not remove the user',
    invalidate: ACCESS_INVALIDATE,
    success: (_, username) => `User ${username} removed`,
  });
};

export interface SavedUser {
  username: string;
  /** The backend's message when this user could not be saved. */
  error: string | null;
}

/**
 * Saves several users at once and reports each outcome, so a dialog can keep the failures on
 * screen. One toast and one refetch for the batch instead of one per user, and none of either
 * when nothing was saved.
 */
export function useSaveAccessUsers() {
  const client = useClient();
  const notify = useNotify();
  const savedCount = (results: SavedUser[]) => results.filter((r) => r.error === null).length;
  return useAddonMutation({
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
    errorMessage: false,
    invalidate: (results) => (savedCount(results) > 0 ? ACCESS_INVALIDATE : []),
    onSuccess: (results) => {
      const saved = savedCount(results);
      if (saved > 0) notify.success(saved === 1 ? 'User saved' : `${saved} users saved`);
    },
  });
}
