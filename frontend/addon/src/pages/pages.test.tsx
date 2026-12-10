import { renderInHost } from '@oakestra/dashboard-sdk/testing';
import { act, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router';
import { ADDON_ID } from 'virtual:oakestra-addon';
import { describe, expect, it, vi } from 'vitest';

import {
  adminMe,
  catalogEntry,
  createBackend,
  created,
  deployment,
  key,
  memberMe,
  model,
  node,
  pull,
  usageReport,
  userMe,
} from '../../test/backend';
import { readChatStream, splitThinking } from '../chat-stream';
import {
  DeploymentStateBadge,
  formatElapsed,
  formatPull,
  isBackgroundPulling,
  PHASE_LABELS,
  pullHint,
  pullPercent,
} from '../lib';
import {
  assign,
  capacity,
  dropBlocker,
  EMPTY_PLAN,
  lingeringRemovals,
  prune,
  routeOf,
  slotsOn,
  unassign,
} from '../placement-plan';
import type {
  AccessSettings,
  AccessUser,
  Deployment,
  Directory,
  Model,
  ModelInspection,
} from '../types';
import { KeysPage } from './KeysPage';
import { ModelsPage } from './ModelsPage';
import { OverviewPage } from './OverviewPage';
import { PlacementPage } from './PlacementPage';
import { PlaygroundPage } from './PlaygroundPage';
import { SettingsPage } from './SettingsPage';
import { UsagePage } from './UsagePage';

const errorResponse = (status: number, code: string, message: string, details?: unknown) =>
  new Response(JSON.stringify({ error: { code, message, details } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const render = (ui: React.ReactElement, addonFetch: (r: Request) => Promise<Response>) =>
  renderInHost(ui, { addon: { addonId: ADDON_ID }, addonFetch });

describe('OverviewPage', () => {
  it('shows the endpoint, a curl snippet and the counts', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/overview': () => ({
        public_url: 'https://llm.example.com/',
        version: '1.2.3',
        oakestra: { reachable: true },
        models: 3,
        deployments: { total: 4, ready: 2 },
        keys: 5,
        scheduler: 'least-loaded',
      }),
    });
    render(<OverviewPage />, addonFetch);
    expect(await screen.findByText('https://llm.example.com/v1')).toBeTruthy();
    expect(screen.getByText('2 of 4')).toBeTruthy();
    expect(screen.getByText('least-loaded')).toBeTruthy();
    expect(screen.getByText(/llm\.example\.com\/v1\/chat\/completions/).textContent).toContain('"model": "auto"');
  });

  it('switches the snippet to the OpenAI SDKs', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/overview': () => ({
        public_url: 'https://llm.example.com/',
        version: '1.2.3',
        oakestra: { reachable: true },
        models: 1,
        deployments: { total: 1, ready: 1 },
        keys: 1,
        scheduler: 'least-inflight',
      }),
    });
    render(<OverviewPage />, addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: 'Python' }));
    expect(screen.getByText(/base_url="https:\/\/llm\.example\.com\/v1"/)).toBeTruthy();
    await user.click(screen.getByRole('tab', { name: 'JavaScript' }));
    expect(screen.getByText(/baseURL: "https:\/\/llm\.example\.com\/v1"/)).toBeTruthy();
  });

  it('shows both decision APIs in their own card', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/overview': () => ({
        public_url: 'https://llm.example.com/',
        version: '1.2.3',
        oakestra: { reachable: true },
        models: 1,
        deployments: { total: 1, ready: 1 },
        keys: 1,
        scheduler: 'least-inflight',
      }),
    });
    render(<OverviewPage />, addonFetch);
    // Its own card with both decision APIs, not a tab next to the client tools.
    expect(await screen.findByText(/llm\.example\.com\/v1\/systemone/)).toBeTruthy();
    expect(screen.getByText(/"state"/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy SystemOne snippet' })).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('tab', { name: 'OpenAI Decisions' }));
    expect(await screen.findByText(/llm\.example\.com\/v1\/decisions/)).toBeTruthy();
    expect(screen.getByText(/"predicate"/)).toBeTruthy();
    expect(screen.getByText(/d3 and Clef answer 501/)).toBeTruthy();
    // Try it opens the chat mode, the decisions card the decision mode.
    const links = screen.getAllByRole('link', { name: /Open in Playground/ }).map((l) => l.getAttribute('href'));
    expect(links).toHaveLength(2);
    expect(links[0]).toMatch(/playground\?mode=chat$/);
    expect(links[1]).toMatch(/playground\?mode=decision$/);
  });

  it('points a new admin at the first missing step', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => ({
        public_url: 'https://llm.example.com/',
        version: '1.2.3',
        oakestra: { reachable: true },
        models: 0,
        deployments: { total: 0, ready: 0 },
        keys: 0,
        scheduler: 'least-inflight',
      }),
    });
    render(<OverviewPage />, addonFetch);
    expect(await screen.findByText('Add your first model')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Go to Models/ })).toBeTruthy();
  });
});

describe('ModelsPage', () => {
  it('lists models with their deployment count and creates one', async () => {
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [deployment] }),
      'POST /v1/models': () => created(model),
    });
    render(<ModelsPage />, backend.addonFetch);
    expect(await screen.findByText('qwen-7b')).toBeTruthy();
    expect(screen.getByText('16 GB')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('cell', { name: '1' })).toBeTruthy());

    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    // The engine settings stay folded away when creating.
    expect(screen.queryByLabelText('Extra engine arguments')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Create model' }));
    expect(screen.getByText('Enter a name.')).toBeTruthy();
    expect(screen.getByText('Enter the ModelPack reference.')).toBeTruthy();
    expect(backend.calls.some((c) => c.method === 'POST')).toBe(false);

    await user.type(screen.getByLabelText('Name'), 'llama');
    await user.type(screen.getByLabelText('ModelPack reference'), 'reg/llama:1');
    await user.type(screen.getByLabelText('Memory'), '7.5');
    expect(screen.getByText(/Requests 7680 MB/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create model' }));

    await waitFor(() => expect(backend.calls.some((c) => c.method === 'POST')).toBe(true));
    const post = backend.calls.find((c) => c.method === 'POST');
    expect(post?.body).toMatchObject({
      name: 'llama',
      reference: 'reg/llama:1',
      engine_image: '',
      engine_args: [],
      command: null,
      memory_mb: 7680,
      vgpus: 1,
      auto: true,
    });
  });

  const inspection: ModelInspection = {
    model: {
      repository: 'qwen3-27b',
      family: 'qwen3.5',
      param_size: '27b',
      precision: 'fp8',
      model_type: 'qwen3_5',
      weights_bytes: 30866866928,
      max_context: 262144,
      kv_bytes_per_token: 65536,
      reasoning: true,
      tool_calls: 'xml',
    },
    recommended: {
      memory_mb: 38 * 1024,
      vgpus: 1,
      context_length: 32768,
      engine_args: ['--reasoning-parser=qwen3', '--enable-auto-tool-choice', '--tool-call-parser=qwen3_coder'],
    },
  };

  it('fills in a new model from its artifact and checks it against the nodes', async () => {
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [] }),
      'GET /v1/deployments': () => ({ deployments: [] }),
      'GET /v1/nodes': () => ({
        nodes: [node({ name: 'spark', memory_mb: 100_000, memory_total_mb: 124_000 })],
        warnings: [],
      }),
      'POST /v1/models/inspect': () => inspection,
      'POST /v1/models': () => created(model),
    });
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    await user.type(screen.getByLabelText('ModelPack reference'), 'ghcr.io/org/qwen3-27b:v1');

    const details = await screen.findByRole('status', { name: 'Model details' });
    expect(within(details).getByText('qwen3.5 · 27b · fp8')).toBeTruthy();
    expect(within(details).getByText('29 GB weights')).toBeTruthy();
    expect(within(details).getByText('256k context')).toBeTruthy();
    expect(within(details).getByText('Thinking')).toBeTruthy();
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('qwen3-27b');
    expect((screen.getByLabelText('Memory') as HTMLInputElement).value).toBe('38');
    expect(await screen.findByText(/Fits on spark\./)).toBeTruthy();
    // Applied already, so there is nothing to offer.
    expect(screen.queryByRole('button', { name: 'Use recommended' })).toBeNull();
    expect(backend.calls.filter((c) => c.path === '/v1/models/inspect')).toHaveLength(1);
    expect(backend.calls.find((c) => c.path === '/v1/models/inspect')?.body).toEqual({
      reference: 'ghcr.io/org/qwen3-27b:v1',
    });

    await user.click(screen.getByRole('button', { name: 'Create model' }));
    await waitFor(() =>
      expect(backend.calls.some((c) => c.method === 'POST' && c.path === '/v1/models')).toBe(true),
    );
    expect(backend.calls.find((c) => c.path === '/v1/models' && c.method === 'POST')?.body).toMatchObject({
      name: 'qwen3-27b',
      memory_mb: 38 * 1024,
      vgpus: 1,
      engine_args: inspection.recommended.engine_args,
    });
  });

  it('keeps what the user typed and offers the recommendation instead', async () => {
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [] }),
      'GET /v1/deployments': () => ({ deployments: [] }),
      'GET /v1/nodes': () => ({
        nodes: [node({ name: 'small', memory_total_mb: 16_384 }), node({ name: 'cpu', vgpus: 0 })],
        warnings: [],
      }),
      'POST /v1/models/inspect': () => inspection,
    });
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    await user.type(screen.getByLabelText('Name'), 'mine');
    await user.type(screen.getByLabelText('Memory'), '64');
    await user.type(screen.getByLabelText('ModelPack reference'), 'ghcr.io/org/qwen3-27b:v1');

    await screen.findByRole('status', { name: 'Model details' });
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('mine');
    expect((screen.getByLabelText('Memory') as HTMLInputElement).value).toBe('64');
    const warning = screen.getByText('No node can run this model').closest('[role="alert"]');
    expect(warning?.textContent).toMatch(/small has room for 14 GB\./);
    expect(warning?.textContent).toMatch(/cpu has no GPU\./);

    await user.click(screen.getByRole('button', { name: 'Use recommended' }));
    expect((screen.getByLabelText('Memory') as HTMLInputElement).value).toBe('38');
    expect(screen.queryByRole('button', { name: 'Use recommended' })).toBeNull();
  });

  it('says why a model cannot be read and leaves the form alone', async () => {
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [] }),
      'GET /v1/deployments': () => ({ deployments: [] }),
      'GET /v1/nodes': () => ({ nodes: [], warnings: [] }),
      'POST /v1/models/inspect': () =>
        new Response(
          JSON.stringify({ error: { code: 'unprocessable', message: 'ghcr.io/org/x:v1 does not exist or is private' } }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    await user.type(screen.getByLabelText('ModelPack reference'), 'ghcr.io/org/x:v1');
    expect(await screen.findByText(/Could not read the model: .*does not exist or is private/)).toBeTruthy();
    expect((screen.getByLabelText('Memory') as HTMLInputElement).value).toBe('');
  });

  it('refuses the reserved name auto before calling the backend', async () => {
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [] }),
    });
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    await user.type(screen.getByLabelText('Name'), 'Auto');
    await user.type(screen.getByLabelText('ModelPack reference'), 'reg/x:1');
    await user.type(screen.getByLabelText('Memory'), '4');
    await user.click(screen.getByRole('button', { name: 'Create model' }));
    expect(screen.getByText(/"auto" is reserved/)).toBeTruthy();
    expect(backend.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('edits from the row menu, opening the engine section for a model with engine args', async () => {
    const tuned: Model = { ...model, engine_args: ['--max-model-len', '8192'] };
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [tuned] }),
      'GET /v1/deployments': () => ({ deployments: [] }),
      'PATCH /v1/models/m1': () => tuned,
    });
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Actions for qwen-7b' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));

    const args = (await screen.findByLabelText('Extra engine arguments')) as HTMLTextAreaElement;
    expect(args.value).toBe('--max-model-len\n8192');
    const memory = screen.getByLabelText('Memory') as HTMLInputElement;
    expect(memory.value).toBe('16');

    // Switching the unit converts the amount instead of reinterpreting it.
    await user.click(screen.getByRole('radio', { name: 'MB' }));
    expect(memory.value).toBe('16384');
    await user.clear(memory);
    await user.type(memory, '20000');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(backend.calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(backend.calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({
      memory_mb: 20000,
      engine_args: ['--max-model-len', '8192'],
    });
  });

  it('serves decisions with prefix caching and warns about an old engine image', async () => {
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [{ ...model, capabilities: ['chat', 'decisions'] }] }),
      'GET /v1/deployments': () => ({ deployments: [] }),
      'POST /v1/models': () => created(model),
    });
    render(<ModelsPage />, backend.addonFetch);
    const row = (await screen.findByText('qwen-7b')).closest('tr')!;
    expect(within(row).getByText('Chat')).toBeTruthy();
    expect(within(row).getByText('Decisions')).toBeTruthy();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    const chat = await screen.findByRole('checkbox', { name: 'Chat' });
    const decisions = screen.getByRole('checkbox', { name: 'Decisions' });
    expect(chat.getAttribute('aria-checked')).toBe('true');
    expect(decisions.getAttribute('aria-checked')).toBe('false');

    await user.click(decisions);
    await user.click(chat);
    expect(screen.getByText(/--logprobs-mode=raw_logprobs/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Engine/ }));
    // vLLM already caches prefixes for generative models, and d3 cannot, so nothing is added.
    expect((screen.getByLabelText('Extra engine arguments') as HTMLTextAreaElement).value).toBe('');
    await user.type(screen.getByLabelText('Engine image'), 'docker.io/vllm/vllm-openai:v0.31.0');
    expect(screen.getByText('This engine image is too old for decisions')).toBeTruthy();

    await user.type(screen.getByLabelText('Name'), 'judge');
    await user.type(screen.getByLabelText('ModelPack reference'), 'reg/judge:1');
    await user.type(screen.getByLabelText('Memory'), '8');
    await user.click(screen.getByRole('button', { name: 'Create model' }));
    await waitFor(() => expect(backend.calls.some((c) => c.method === 'POST')).toBe(true));
    expect(backend.calls.find((c) => c.method === 'POST')?.body).toMatchObject({
      capabilities: ['decisions'],
      engine_args: [],
    });
  });

  it('requires a capability and locks them while the model is deployed', async () => {
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [deployment] }),
    });
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    await user.click(await screen.findByRole('checkbox', { name: 'Chat' }));
    await user.click(screen.getByRole('button', { name: 'Create model' }));
    expect(screen.getByText('Pick at least one.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.getByRole('cell', { name: '1' })).toBeTruthy());
    await user.click(screen.getByRole('button', { name: 'Actions for qwen-7b' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    expect((await screen.findByRole('checkbox', { name: 'Decisions' })).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/Locked while the model has deployments/)).toBeTruthy();
  });

  it('shows a failed save inside the dialog and keeps it open', async () => {
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [] }),
      'POST /v1/models': () =>
        new Response(
          JSON.stringify({ error: { code: 'conflict', message: 'model "llama" already exists' } }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    await user.type(screen.getByLabelText('Name'), 'llama');
    await user.type(screen.getByLabelText('ModelPack reference'), 'reg/llama:1');
    await user.type(screen.getByLabelText('Memory'), '8');
    await user.click(screen.getByRole('button', { name: 'Create model' }));

    const dialog = within(screen.getByRole('dialog'));
    expect(await dialog.findByText('model "llama" already exists')).toBeTruthy();
    expect(dialog.getByRole('button', { name: 'Create model' })).toBeTruthy();
  });

  const dialogRoutes = (inspect: () => Response, extra: Record<string, () => unknown> = {}) => ({
    'GET /v1/me': () => adminMe,
    'GET /v1/models': () => ({ models: [] }),
    'GET /v1/deployments': () => ({ deployments: [] }),
    'GET /v1/nodes': () => ({ nodes: [], warnings: [], drains: [] }),
    'POST /v1/models/inspect': inspect,
    ...extra,
  });

  it('shows a missing reference as a field error and disables Save', async () => {
    const backend = createBackend(
      dialogRoutes(() =>
        errorResponse(422, 'unprocessable', 'reg/x:1 does not exist', { reason: 'not_found' }),
      ),
    );
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    const input = screen.getByLabelText('ModelPack reference');
    await user.type(input, 'reg/x:1');
    expect(await screen.findByText('reg/x:1 does not exist')).toBeTruthy();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect((screen.getByRole('button', { name: 'Create model' }) as HTMLButtonElement).disabled).toBe(true);

    // Editing the reference lifts the block until the next inspection answers.
    await user.type(input, '2');
    expect((screen.getByRole('button', { name: 'Create model' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('only warns about a private registry and still saves', async () => {
    const backend = createBackend(
      dialogRoutes(
        () => errorResponse(422, 'unprocessable', 'registry asked for credentials', { reason: 'private' }),
        { 'POST /v1/models': () => created(model) },
      ),
    );
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    await user.type(screen.getByLabelText('Name'), 'llama');
    await user.type(screen.getByLabelText('ModelPack reference'), 'reg/llama:1');
    await user.type(screen.getByLabelText('Memory'), '8');
    expect(
      await screen.findByText('Could not verify this reference: registry asked for credentials. It will be saved as is.'),
    ).toBeTruthy();
    expect(screen.getByLabelText('ModelPack reference').getAttribute('aria-invalid')).toBe('false');
    await user.click(screen.getByRole('button', { name: 'Create model' }));
    await waitFor(() => expect(backend.calls.some((c) => c.method === 'POST' && c.path === '/v1/models')).toBe(true));
  });

  it('does not wait for the inspection before saving', async () => {
    const backend = createBackend(
      dialogRoutes(() => errorResponse(503, 'unavailable', 'slow', { reason: 'unreachable' }), {
        'POST /v1/models': () => created(model),
      }),
    );
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    await user.type(screen.getByLabelText('ModelPack reference'), 'reg/llama:1');
    // Straight after typing the debounced inspection has not even started.
    expect((screen.getByRole('button', { name: 'Create model' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('puts the server verdict on the reference field after a save', async () => {
    const backend = createBackend(
      dialogRoutes(() => errorResponse(404, 'not_found', 'no mock'), {
        'POST /v1/models': () =>
          errorResponse(422, 'unprocessable', 'invalid model', { reference: 'reg/llama:1 is not a ModelPack' }),
      }),
    );
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    await user.type(screen.getByLabelText('Name'), 'llama');
    await user.type(screen.getByLabelText('ModelPack reference'), 'reg/llama:1');
    await user.type(screen.getByLabelText('Memory'), '8');
    await user.click(screen.getByRole('button', { name: 'Create model' }));
    expect(await screen.findByText('reg/llama:1 is not a ModelPack')).toBeTruthy();
    expect(screen.getByLabelText('ModelPack reference').getAttribute('aria-invalid')).toBe('true');
  });

  it('tells the user to wait when every deployment is already being removed', async () => {
    const backend = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({
        deployments: [{ ...deployment, state: 'deleting', phase: 'stopping', phase_since: 1 }],
      }),
    });
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByRole('cell', { name: '1' })).toBeTruthy());
    await user.click(await screen.findByRole('button', { name: `Actions for ${model.name}` }));
    await user.click(await screen.findByRole('menuitem', { name: /delete/i }));
    expect(await screen.findByText(/still being removed from its nodes/)).toBeTruthy();
    expect(screen.queryByText(/Remove them on the Placement page/)).toBeNull();
  });

  it('offers the add action in the empty state', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/models': () => ({ models: [] }),
      'GET /v1/deployments': () => ({ deployments: [] }),
    });
    render(<ModelsPage />, addonFetch);
    expect(await screen.findByText('No models yet')).toBeTruthy();
    expect(await screen.findByRole('button', { name: /add model/i })).toBeTruthy();
  });

  it('hides the mutation controls for a non-admin', async () => {
    const { addonFetch, calls } = createBackend({
      'GET /v1/me': () => userMe,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [] }),
    });
    render(<ModelsPage />, addonFetch);
    await screen.findByText('qwen-7b');
    await waitFor(() => expect(calls.some((c) => c.path === '/v1/me')).toBe(true));
    expect(screen.queryByRole('button', { name: /add model/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /actions for/i })).toBeNull();
  });
});

describe('model catalog', () => {
  const routes = (models: Model[], catalog: () => unknown) => ({
    'GET /v1/me': () => adminMe,
    'GET /v1/models': () => ({ models }),
    'GET /v1/deployments': () => ({ deployments: [] }),
    'GET /v1/nodes': () => ({ nodes: [], warnings: [] }),
    'GET /v1/catalog': catalog,
  });

  it('lists cards and opens the dialog prefilled from one', async () => {
    const backend = createBackend(routes([], () => ({ models: [catalogEntry()] })));
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    expect(await screen.findByText('Qwen 3.8 27B (FP8)')).toBeTruthy();
    expect(screen.getByText('Reasoning')).toBeTruthy();
    expect(screen.getByText('28.7 GB download')).toBeTruthy();
    expect(screen.getByText('256k context')).toBeTruthy();
    expect(screen.getByText('Apache-2.0')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Add Qwen 3.8 27B (FP8)' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('qwen3.8-27b');
    expect((screen.getByLabelText('ModelPack reference') as HTMLInputElement).value).toBe(
      'ghcr.io/robertjndw/models/qwen3.8-27b-fp8:v1',
    );
    expect((screen.getByLabelText('Memory') as HTMLInputElement).value).toBe('38');
    expect((screen.getByLabelText('Extra engine arguments') as HTMLTextAreaElement).value).toBe(
      '--reasoning-parser=qwen3',
    );
  });

  it('adds a decision model with its capability and engine arguments', async () => {
    const d3 = catalogEntry({
      name: 'd3-mini',
      title: 'vLLM-SR d3-mini',
      reference: 'ghcr.io/robertjndw/models/d3-mini:v1',
      use_cases: ['decisions'],
      capabilities: ['decisions'],
      engine_args: [],
    });
    const backend = createBackend(routes([], () => ({ models: [d3] })));
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    expect(await screen.findByText('Decisions')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Add vLLM-SR d3-mini' }));
    expect((await screen.findByRole('checkbox', { name: 'Decisions' })).getAttribute('aria-checked')).toBe('true');
    expect((await screen.findByRole('checkbox', { name: 'Chat' })).getAttribute('aria-checked')).toBe('false');
    await user.click(screen.getByRole('button', { name: /Engine/ }));
    expect((screen.getByLabelText('Extra engine arguments') as HTMLTextAreaElement).value).toBe('');
  });

  it('marks a reference that is already a model as added', async () => {
    const backend = createBackend(
      routes([{ ...model, reference: ' ghcr.io/robertjndw/models/qwen3.8-27b-fp8:v1 ' }], () => ({
        models: [catalogEntry()],
      })),
    );
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    expect(await screen.findByText('Added')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add Qwen 3.8 27B (FP8)' })).toBeNull();
  });

  it('opens an empty dialog for Add your own', async () => {
    const backend = createBackend(routes([], () => ({ models: [catalogEntry()] })));
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await user.click(await screen.findByRole('button', { name: 'Add your own' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('ModelPack reference') as HTMLInputElement).value).toBe('');
  });

  it('hides unknown facts and leaves memory empty for the inspection', async () => {
    const unknown = catalogEntry({
      download_bytes: 0,
      max_context: 0,
      memory_mb: 0,
      params: '',
      precision: '',
      engine_args: [],
    });
    const backend = createBackend(routes([], () => ({ models: [unknown] })));
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    await screen.findByText('Qwen 3.8 27B (FP8)');
    expect(screen.queryByTitle('Memory the node needs')).toBeNull();
    expect(screen.queryByTitle('Disk space for the weights')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add Qwen 3.8 27B (FP8)' }));
    expect((screen.getByLabelText('Memory') as HTMLInputElement).value).toBe('');
  });

  it('still offers Add your own when the catalog fails', async () => {
    const backend = createBackend(
      routes([], () => errorResponse(503, 'unavailable', 'github is unreachable')),
    );
    render(<ModelsPage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /add model/i }));
    expect(await screen.findByText('Could not load the catalog')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Add your own' }));
    expect(screen.getByLabelText('Name')).toBeTruthy();
  });
});

describe('PlacementPage', () => {
  const routes = (deployments: unknown[]) => ({
    'GET /v1/me': () => adminMe,
    'GET /v1/nodes': () => ({
      nodes: [node(), node({ name: 'worker-2', modelpack_csi: false })],
      warnings: ['cluster far-away did not answer'],
    }),
    'GET /v1/deployments': () => ({ deployments }),
    'GET /v1/models': () => ({ models: [model] }),
  });

  it('shows the nodes with their deployments and which nodes cannot take a model', async () => {
    const { addonFetch } = createBackend(routes([deployment]));
    render(<PlacementPage />, addonFetch);
    expect(await screen.findByText('cluster far-away did not answer')).toBeTruthy();

    const first = within(await screen.findByTestId('node-worker-1'));
    expect(await first.findByRole('button', { name: `Retry ${model.name}` })).toBeTruthy();
    const second = within(screen.getByTestId('node-worker-2'));
    expect(second.getByText(/No ModelPack CSI driver/)).toBeTruthy();
    expect(second.queryByRole('button', { name: /Add a model/ })).toBeNull();

    // The failure reason sits behind the failed badge, reachable by keyboard as well as hover.
    const user = userEvent.setup();
    await user.hover(first.getByRole('button', { name: 'failed' }));
    expect((await screen.findByRole('tooltip')).textContent).toContain('image pull failed');
  });

  it('shows the API as the entry point with a route to every node serving a model', async () => {
    const { addonFetch } = createBackend(routes([]));
    render(<PlacementPage />, addonFetch);
    const gateway = within(await screen.findByTestId('gateway'));
    expect(gateway.getByText('no routes')).toBeTruthy();
    expect(screen.queryByTestId('routes')).toBeNull();

    const user = userEvent.setup();
    const good = within(await screen.findByTestId('node-worker-1'));
    await user.click(await good.findByRole('button', { name: 'Add a model to worker-1' }));
    await user.click(await screen.findByRole('menuitem', { name: new RegExp(model.name) }));
    // A staged placement draws a planned route but is not counted as one yet.
    expect(screen.getByTestId('routes').querySelectorAll('circle')).toHaveLength(2);
    expect(gateway.getByText('no routes')).toBeTruthy();
  });

  it('places a model from the node menu without dragging', async () => {
    const { addonFetch } = createBackend(routes([]));
    render(<PlacementPage />, addonFetch);
    const user = userEvent.setup();
    const good = within(await screen.findByTestId('node-worker-1'));
    await user.click(await good.findByRole('button', { name: 'Add a model to worker-1' }));
    await user.click(await screen.findByRole('menuitem', { name: new RegExp(model.name) }));
    expect(good.getByText('new')).toBeTruthy();
    expect(good.getByText('16 GB free')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('1 to deploy');
  });

  it('stages a dropped model, updates the free capacity and deploys on apply', async () => {
    const { addonFetch, calls } = createBackend({
      ...routes([]),
      'POST /v1/deployments': () => created(deployment),
    });
    render(<PlacementPage />, addonFetch);
    const posts = () => calls.filter((c) => c.method === 'POST').map((c) => c.body);

    const card = await screen.findByTestId(`model-${model.name}`);
    await waitFor(() => expect(card.getAttribute('draggable')).toBe('true'));
    const good = await screen.findByTestId('node-worker-1');
    const bad = screen.getByTestId('node-worker-2');
    expect(within(good).getByText('32 GB free')).toBeTruthy();
    expect(within(good).getByText('1 of 1 free')).toBeTruthy();

    fireEvent.dragStart(card);
    expect(within(bad).getByText(/No ModelPack CSI driver/)).toBeTruthy();
    fireEvent.drop(bad);
    fireEvent.drop(good);

    expect(within(good).getByText('new')).toBeTruthy();
    expect(within(good).getByText('16 GB free')).toBeTruthy();
    expect(within(good).getByText('0 of 1 free')).toBeTruthy();
    expect(within(bad).queryByText('new')).toBeNull();
    expect(posts()).toEqual([]);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(posts()).toEqual([{ model_id: model.id, cluster: 'edge', node: 'worker-1' }]),
    );
  });

  it('removes a deployment only once the plan is applied', async () => {
    const { addonFetch, calls } = createBackend({
      ...routes([deployment]),
      'DELETE /v1/deployments/d1': () => new Response(null, { status: 202 }),
    });
    render(<PlacementPage />, addonFetch);
    const deletes = () => calls.filter((c) => c.method === 'DELETE');

    const user = userEvent.setup();
    const first = within(await screen.findByTestId('node-worker-1'));
    await user.click(await first.findByRole('button', { name: `Take ${model.name} off this node` }));
    expect(first.getByText('to remove')).toBeTruthy();
    expect(first.getByText('1 of 1 free')).toBeTruthy();
    expect(deletes()).toEqual([]);

    await user.click(first.getByRole('button', { name: 'Keep' }));
    expect(first.queryByText('to remove')).toBeNull();

    await user.click(first.getByRole('button', { name: `Take ${model.name} off this node` }));
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(deletes()).toHaveLength(1));
  });
  const downloading: Deployment = {
    ...deployment,
    state: 'scheduling',
    phase: 'downloading',
    phase_since: Date.now() - 12 * 60_000,
    error: '',
  };

  it('shows the phase in one word with its elapsed time, and the full phase on hover', async () => {
    const { addonFetch } = createBackend(routes([downloading]));
    render(<PlacementPage />, addonFetch);
    const first = within(await screen.findByTestId('node-worker-1'));
    const badge = await first.findByRole('button', { name: /^Downloading · 12 min$/ });
    expect(first.queryByText('scheduling')).toBeNull();
    // The model name and the remove button stay in the slot next to the badge.
    expect(first.getByText(model.name)).toBeTruthy();
    expect(first.getByRole('button', { name: `Take ${model.name} off this node` })).toBeTruthy();
    await userEvent.setup().hover(badge);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Downloading image and model');
  });

  it('shows the download percentage in the badge and the bytes and layers on hover', async () => {
    const { addonFetch } = createBackend(routes([{ ...downloading, pull: pull() }]));
    render(<PlacementPage />, addonFetch);
    const first = within(await screen.findByTestId('node-worker-1'));
    const badge = await first.findByRole('button', { name: /^Downloading · 42%$/ });
    await userEvent.setup().hover(badge);
    expect((await screen.findByRole('tooltip')).textContent).toContain(
      'Downloading image and model: 4.2 GB of 10 GB, 3 of 7 layers',
    );
  });

  it('shows only layer counts while the total size is unknown', async () => {
    const unknown = pull({ downloaded_bytes: 0, total_bytes: 0 });
    const { addonFetch } = createBackend(routes([{ ...downloading, pull: unknown }]));
    render(<PlacementPage />, addonFetch);
    const first = within(await screen.findByTestId('node-worker-1'));
    const badge = await first.findByRole('button', { name: /^Downloading · 12 min$/ });
    await userEvent.setup().hover(badge);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Downloading image and model: 3 of 7 layers');
  });

  it('keeps the plain failed badge when the node is still downloading in the background', async () => {
    const failed: Deployment = { ...deployment, pull: pull() };
    const { addonFetch } = createBackend(routes([failed]));
    render(<PlacementPage />, addonFetch);
    const first = within(await screen.findByTestId('node-worker-1'));
    const badge = await first.findByRole('button', { name: /^failed · 42%$/ });
    expect(first.getByRole('button', { name: `Retry ${model.name}` })).toBeTruthy();
    await userEvent.setup().hover(badge);
    expect((await screen.findByRole('tooltip')).textContent).toContain(
      'image pull failed. Still downloading on the node: 42% (4.2 GB of 10 GB, 3 of 7 layers)',
    );
  });

  it('tells the user to retry once a failed deployment finished downloading', async () => {
    const done: Deployment = { ...deployment, pull: pull({ state: 'done', downloaded_bytes: 10 * 1024 ** 3, layers_done: 7 }) };
    const { addonFetch } = createBackend(routes([done]));
    render(<PlacementPage />, addonFetch);
    const first = within(await screen.findByTestId('node-worker-1'));
    const badge = await first.findByRole('button', { name: /^failed$/ });
    await userEvent.setup().hover(badge);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Model downloaded, press Retry to start it');
  });

  it('computes download progress defensively', () => {
    expect(pullPercent(pull())).toBe(42);
    expect(pullPercent(pull({ total_bytes: 0 }))).toBeNull();
    expect(pullPercent(pull({ downloaded_bytes: 99.9, total_bytes: 100 }))).toBe(99);
    expect(pullPercent(pull({ downloaded_bytes: 500, total_bytes: 100 }))).toBe(100);
    expect(pullPercent(pull({ downloaded_bytes: -5, total_bytes: 100 }))).toBe(0);
    expect(formatPull(pull({ total_bytes: 0, layers_total: 0 }))).toBe('');
    expect(pullHint({ ...deployment, pull: pull({ total_bytes: 0, layers_total: 0 }) })).toBe(
      'Still downloading on the node',
    );
    expect(isBackgroundPulling({ ...deployment, pull: pull() })).toBe(true);
    expect(isBackgroundPulling({ ...deployment, pull: pull({ state: 'done' }) })).toBe(false);
    expect(isBackgroundPulling({ ...deployment, state: 'ready', pull: pull() })).toBe(false);
  });

  it('adds the percentage to the badge only when one is given', () => {
    renderBare(<DeploymentStateBadge state="failed" percent={7} />);
    expect(screen.getByText('failed · 7%')).toBeTruthy();
  });

  it('shows a transient problem behind the phase badge', async () => {
    const { addonFetch } = createBackend(routes([{ ...downloading, error: 'node unreachable, retrying' }]));
    render(<PlacementPage />, addonFetch);
    const first = within(await screen.findByTestId('node-worker-1'));
    const user = userEvent.setup();
    await user.hover(await first.findByRole('button', { name: /^Downloading/ }));
    expect((await screen.findByRole('tooltip')).textContent).toContain(
      'Downloading image and model: node unreachable, retrying',
    );
  });

  it('gives a stopping deployment no remove or move controls', async () => {
    const stopping: Deployment = { ...downloading, state: 'deleting', phase: 'stopping' };
    const { addonFetch } = createBackend(routes([stopping]));
    render(<PlacementPage />, addonFetch);
    const first = within(await screen.findByTestId('node-worker-1'));
    expect(await first.findByText(/Stopping/)).toBeTruthy();
    expect(first.queryByRole('button', { name: `Take ${model.name} off this node` })).toBeNull();
    expect(first.getByText(model.name).closest('li')?.getAttribute('draggable')).toBeNull();
  });

  it('warns before removing a model that is still downloading', async () => {
    const { addonFetch } = createBackend(routes([downloading]));
    render(<PlacementPage />, addonFetch);
    const user = userEvent.setup();
    const first = within(await screen.findByTestId('node-worker-1'));
    await user.click(await first.findByRole('button', { name: `Take ${model.name} off this node` }));
    expect(await screen.findByText(/keeps downloading until it finishes or times out/)).toBeTruthy();
  });

  it('notes a drain on the node and refuses its reference there', async () => {
    const until = Date.now() + 20 * 60_000;
    const { addonFetch } = createBackend({
      ...routes([]),
      'GET /v1/nodes': () => ({
        nodes: [node()],
        warnings: [],
        drains: [{ cluster: 'edge', node: 'worker-1', reference: model.reference, model_name: 'old-qwen', until }],
      }),
    });
    render(<PlacementPage />, addonFetch);
    const user = userEvent.setup();
    const first = within(await screen.findByTestId('node-worker-1'));
    expect(await first.findByText(/Still stopping old-qwen here until/)).toBeTruthy();
    await user.click(first.getByRole('button', { name: 'Add a model to worker-1' }));
    const item = await screen.findByRole('menuitem', { name: new RegExp(model.name) });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toContain('Still stopping old-qwen here until');
  });
});

describe('placement plan', () => {
  const worker = node();
  const big: Model = { ...model, id: 'm2', name: 'big', memory_mb: 40000, vgpus: 0 };
  const ready: Deployment = { ...deployment, state: 'ready', error: '' };

  it('routes to a node only while a model there is ready, and marks the ones on their way', () => {
    const slots = (deployments: Deployment[], plan = EMPTY_PLAN) => slotsOn(worker, deployments, [model], plan);
    expect(routeOf(slots([]))).toBeNull();
    expect(routeOf(slots([deployment]))).toBeNull();
    expect(routeOf(slots([ready]))).toBe('live');
    // Still served until the removal is applied.
    const removing = unassign(EMPTY_PLAN, { kind: 'deployed', model, deployment: ready }, worker);
    expect(routeOf(slots([ready], removing))).toBe('live');
    expect(routeOf(slots([{ ...ready, state: 'starting' }]))).toBe('planned');
    expect(routeOf(slots([], assign(EMPTY_PLAN, model, worker, [])))).toBe('planned');
  });

  it('counts planned models against free memory and GPUs', () => {
    const plan = assign(EMPTY_PLAN, model, worker, []);
    const left = capacity(worker, slotsOn(worker, [], [model], plan));
    expect(left).toMatchObject({ memoryFree: 32768 - 16384, gpusFree: 0 });
  });

  it('gives back what a planned removal frees', () => {
    const slots = slotsOn(worker, [ready], [model], { added: [], removed: [ready.id] });
    expect(capacity(worker, slots)).toMatchObject({ memoryFree: 32768 + 16384, gpusFree: 1 });
    // Only the GPU of the model that stays is taken; memory already reflects it.
    expect(capacity(worker, slotsOn(worker, [ready], [model], EMPTY_PLAN))).toMatchObject({
      memoryFree: 32768,
      gpusFree: 0,
    });
  });

  it('refuses a model that does not fit or is already there', () => {
    expect(dropBlocker(worker, big, [])).toMatch(/Needs 39 GB/);
    const taken = slotsOn(worker, [ready], [model], EMPTY_PLAN);
    expect(dropBlocker(worker, model, taken)).toMatch(/already on this node/);
    expect(dropBlocker(worker, { ...big, memory_mb: 1, vgpus: 1 }, taken)).toMatch(/Needs 1 GPU, 0 free/);
  });

  it('refuses a reference that a node is still draining, until the drain ends', () => {
    const w = node();
    const drain = { cluster: w.cluster, node: w.name, reference: model.reference, model_name: 'old', until: 5000 };
    expect(dropBlocker(w, model, [], [drain])).toMatch(/Still stopping old here until/);
    expect(dropBlocker(w, { ...model, reference: 'other/ref:1' }, [], [drain])).toBeNull();
  });

  it('flags removals whose node may keep downloading', () => {
    const sending: Deployment = { ...deployment, phase: 'sending' };
    const loading: Deployment = { ...deployment, id: 'd2', phase: 'loading' };
    const plan = { added: [], removed: ['d1', 'd2'] };
    expect(lingeringRemovals(plan, [sending, loading]).map((d) => d.id)).toEqual(['d1']);
  });

  it('labels every phase and formats the elapsed time coarsely', () => {
    expect(PHASE_LABELS).toEqual({
      creating: 'Creating service',
      placing: 'Choosing node',
      sending: 'Sending to node',
      downloading: 'Downloading image and model',
      loading: 'Loading model',
      stopping: 'Stopping',
    });
    expect(formatElapsed(45_000)).toBe('45 s');
    expect(formatElapsed(12 * 60_000)).toBe('12 min');
    expect(formatElapsed(125 * 60_000)).toBe('2 h 5 min');
  });

  it('keeps counting the elapsed time while the polled data stays the same', () => {
    vi.useFakeTimers();
    try {
      renderBare(<DeploymentStateBadge state="scheduling" phase="downloading" phaseSince={Date.now() - 5_000} />);
      expect(screen.getByText('Downloading image and model · 5 s')).toBeTruthy();
      act(() => vi.advanceTimersByTime(3_000));
      expect(screen.getByText('Downloading image and model · 8 s')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a deployment when its model is dropped back on the node', () => {
    const plan = assign({ added: [], removed: [ready.id] }, model, worker, [ready]);
    expect(plan).toEqual(EMPTY_PLAN);
  });

  it('drops entries whose subject is gone or already deployed', () => {
    const plan = { added: [{ modelId: model.id, cluster: 'edge', node: 'worker-1' }], removed: ['gone'] };
    expect(prune(plan, [ready], [model], [worker])).toEqual(EMPTY_PLAN);
  });
});

describe('KeysPage', () => {
  it('shows the secret once after creating a key', async () => {
    let keys = [key];
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/keys': () => ({ keys }),
      'POST /v1/keys': () => {
        keys = [...keys, { ...key, id: 'k2', name: 'ci' }];
        return created({ key: keys[1], secret: 'sk-secret-value' });
      },
    });
    render(<KeysPage />, addonFetch);
    expect(await screen.findByText('editor')).toBeTruthy();

    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /create key/i }));
    await user.type(screen.getByLabelText('Name'), 'ci');
    await user.click(screen.getByRole('button', { name: 'Create key' }));

    expect((await screen.findByTestId('key-secret')).textContent).toBe('sk-secret-value');
    expect(screen.getByText(/will not be shown again/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByText('sk-secret-value')).toBeNull());
    expect(await screen.findByText('ci')).toBeTruthy();
  });
});

describe('KeysPage revoke', () => {
  it('revokes a key from the row menu after confirming', async () => {
    let revoked = false;
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/keys': () => ({ keys: revoked ? [] : [key] }),
      'DELETE /v1/keys/k1': () => {
        revoked = true;
        return new Response(null, { status: 204 });
      },
    });
    render(<KeysPage />, addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Actions for editor' }));
    await user.click(await screen.findByRole('menuitem', { name: /revoke/i }));
    await user.click(await screen.findByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('No API keys yet')).toBeTruthy();
  });
});

describe('access', () => {
  it('shows an empty state instead of the keys page without access', async () => {
    const { addonFetch, calls } = createBackend({ 'GET /v1/me': () => userMe });
    render(<KeysPage />, addonFetch);
    expect(await screen.findByText(/You do not have access to this feature/)).toBeTruthy();
    expect(calls.some((c) => c.path === '/v1/keys')).toBe(false);
  });

  it('shows an empty state instead of the playground without access', async () => {
    const { addonFetch } = createBackend({ 'GET /v1/me': () => userMe });
    render(<PlaygroundPage />, addonFetch);
    expect(await screen.findByText(/You do not have access to this feature/)).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
  });

  it('lets a member create a key and shows their quota', async () => {
    let keys = [{ ...key, owner: 'viewer' }];
    const { addonFetch, calls } = createBackend({
      'GET /v1/me': () => memberMe,
      'GET /v1/keys': () => ({ keys }),
      'POST /v1/keys': () => {
        keys = [...keys, { ...key, id: 'k2', name: 'ci', owner: 'viewer' }];
        return created({ key: keys[1], secret: 'sk-secret-value' });
      },
    });
    render(<KeysPage />, addonFetch);
    expect(await screen.findByText('editor')).toBeTruthy();
    expect((await screen.findByTestId('quota-summary')).textContent).toContain('250 of 1K');
    expect(screen.queryByRole('columnheader', { name: 'Owner' })).toBeNull();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /create key/i }));
    await user.type(screen.getByLabelText('Name'), 'ci');
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    expect((await screen.findByTestId('key-secret')).textContent).toBe('sk-secret-value');
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/keys')).toBe(true);
  });

  it('shows the owner column to admins', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/keys': () => ({ keys: [key, { ...key, id: 'k2', name: 'ci', owner: 'alice' }] }),
    });
    render(<KeysPage />, addonFetch);
    expect(await screen.findByRole('columnheader', { name: 'Owner' })).toBeTruthy();
    expect(screen.getByText('admin-managed')).toBeTruthy();
    expect(screen.getByText('alice')).toBeTruthy();
  });

  it('explains an exhausted quota in the playground', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/me': () => memberMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [{ ...deployment, state: 'ready', error: '' }] }),
      'POST /v1/playground/chat/completions': () =>
        new Response(
          JSON.stringify({
            error: {
              type: 'insufficient_quota',
              code: 'insufficient_quota',
              message: 'token quota of 1000 per 30d used up; try again later or ask an administrator',
            },
          }),
          { status: 429 },
        ),
    });
    render(<PlaygroundPage />, addonFetch);
    await userEvent.setup().type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('Your token quota is used up');
  });
});

const accessUser = (username: string, overrides: Partial<AccessUser> = {}): AccessUser => ({
  username,
  granted: false,
  quota_override: false,
  token_quota: null,
  used_tokens: 0,
  keys: 0,
  created_at: 1,
  updated_at: 1,
  ...overrides,
});

const accessSettings = (overrides: Partial<AccessSettings> = {}): AccessSettings => ({
  policy: 'granted',
  default_quota: { tokens: 1_000_000, window: '30d' },
  policies: ['admins', 'granted', 'everyone'],
  windows: ['1d', '7d', '30d'],
  users: [],
  ...overrides,
});

/** An admin's Settings page with the given access state; `routes` adds or overrides handlers. */
function renderAccess(
  access: AccessSettings,
  directory: Directory = { available: false, users: [] },
  routes: Parameters<typeof createBackend>[0] = {},
) {
  const backend = createBackend({
    'GET /v1/me': () => adminMe,
    'GET /v1/settings': () => ({
      scheduler: { strategy: 'least-inflight', config: null },
      strategies: ['least-inflight'],
    }),
    'GET /v1/access': () => access,
    'GET /v1/access/directory': () => directory,
    'PUT /v1/access': () => access,
    ...routes,
  });
  render(<SettingsPage />, backend.addonFetch);
  return backend;
}

const putsTo = (backend: ReturnType<typeof createBackend>, path: string) =>
  backend.calls.filter((c) => c.method === 'PUT' && c.path === path);

describe('SettingsPage access', () => {
  it('confirms a narrowing policy change and names who loses access', async () => {
    const backend = renderAccess(
      accessSettings({
        policy: 'everyone',
        users: [
          accessUser('bob', { keys: 2 }),
          accessUser('carol', { granted: true, keys: 1 }),
          accessUser('admin', { keys: 4 }),
        ],
      }),
      {
        available: true,
        users: [
          { name: 'admin', roles: ['Admin'] },
          { name: 'alice', roles: ['Application_Provider'] },
          { name: 'bob', roles: [] },
          { name: 'carol', roles: [] },
        ],
      },
    );
    const user = userEvent.setup();
    // Under "everyone" the directory user without a row is listed too.
    expect(await screen.findByTestId('access-row-alice')).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'Selected users' }));

    const dialog = await screen.findByRole('alertdialog');
    // alice and bob lose access; carol is granted and admin is an administrator.
    expect(dialog.textContent).toContain('2 users will lose access: alice and bob.');
    expect(dialog.textContent).toContain('Their 2 API keys stop working until access is restored.');
    expect(putsTo(backend, '/v1/access')).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: 'Restrict access' }));
    await waitFor(() => expect(putsTo(backend, '/v1/access')).toHaveLength(1));
    expect(putsTo(backend, '/v1/access')[0]?.body).toEqual({ policy: 'granted' });
  });

  it('widens the policy right away, without asking', async () => {
    const backend = renderAccess(accessSettings({ policy: 'admins' }));
    await userEvent.setup().click(await screen.findByRole('radio', { name: 'All dashboard users' }));
    await waitFor(() => expect(putsTo(backend, '/v1/access')).toHaveLength(1));
    expect(putsTo(backend, '/v1/access')[0]?.body).toEqual({ policy: 'everyone' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('saves a default limit typed as shorthand', async () => {
    const backend = renderAccess(accessSettings({ default_quota: { tokens: null, window: '30d' } }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('radio', { name: 'Limited' }));
    const tokens = screen.getByRole('textbox', { name: 'Tokens per user' });
    await user.type(tokens, '1.5M');
    expect(screen.getByText('1.5M tokens, about 50K per day')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '1,000,000 tokens' }));
    expect((tokens as HTMLInputElement).value).toBe('1,000,000');
    await user.clear(tokens);
    await user.type(tokens, '1500000');
    expect((tokens as HTMLInputElement).value).toBe('1,500,000');
    await user.click(screen.getByRole('button', { name: 'Save default limit' }));
    await waitFor(() => expect(putsTo(backend, '/v1/access')).toHaveLength(1));
    expect(putsTo(backend, '/v1/access')[0]?.body).toEqual({
      default_quota: { tokens: 1_500_000, window: '30d' },
    });
  });

  it('edits a user limit in place', async () => {
    const access = accessSettings({ users: [accessUser('bob', { granted: true, used_tokens: 900_000 })] });
    const backend = renderAccess(access, undefined, {
      'PUT /v1/access/users/bob': () => access.users[0],
    });
    const user = userEvent.setup();
    const cell = await screen.findByRole('button', { name: 'Limit for bob: Default (1M)' });
    // 90% of the default limit is past the warning mark.
    expect(screen.getByRole('progressbar', { name: 'bob used 90% of their limit' })).toBeTruthy();
    await user.click(cell);
    await user.click(await screen.findByRole('radio', { name: 'Custom' }));
    await user.type(screen.getByRole('textbox', { name: 'Tokens' }), '2m');
    expect(screen.getByText('2M tokens, about 66.7K per day')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save limit' }));
    await waitFor(() => expect(putsTo(backend, '/v1/access/users/bob')).toHaveLength(1));
    expect(putsTo(backend, '/v1/access/users/bob')[0]?.body).toEqual({
      granted: true,
      quota_override: true,
      token_quota: 2_000_000,
    });
  });

  it('switches access for a user under Selected users', async () => {
    const backend = renderAccess(accessSettings({ users: [accessUser('alice')] }), undefined, {
      'PUT /v1/access/users/alice': () => accessUser('alice', { granted: true }),
    });
    await userEvent.setup().click(await screen.findByRole('switch', { name: 'Access for alice' }));
    await waitFor(() => expect(putsTo(backend, '/v1/access/users/alice')).toHaveLength(1));
    expect(putsTo(backend, '/v1/access/users/alice')[0]?.body).toEqual({
      granted: true,
      quota_override: false,
      token_quota: null,
    });
  });

  it('adds several directory users with one limit and reports the one that failed', async () => {
    const backend = renderAccess(
      accessSettings({ users: [accessUser('bob', { granted: true })] }),
      {
        available: true,
        users: [
          { name: 'admin', roles: ['Admin'] },
          { name: 'bob', roles: [] },
          { name: 'carol', roles: ['Application_Provider'] },
          { name: 'dave', roles: [] },
        ],
      },
      {
        'PUT /v1/access/users/carol': () => accessUser('carol', { granted: true }),
        'PUT /v1/access/users/dave': () =>
          new Response(JSON.stringify({ error: { code: 'invalid', message: 'database is locked' } }), {
            status: 422,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add users' }));
    const dialog = await screen.findByRole('dialog');
    const admin = within(dialog).getByRole('option', { name: /admin/ });
    expect(admin.textContent).toContain('Already has access');
    expect(admin.getAttribute('aria-disabled')).toBe('true');
    expect(within(dialog).getByRole('option', { name: /bob/ }).textContent).toContain('Already listed');

    await user.click(within(dialog).getByRole('option', { name: /carol/ }));
    await user.click(within(dialog).getByRole('option', { name: /dave/ }));
    await user.click(within(dialog).getByRole('radio', { name: 'Unlimited' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add 2 users' }));

    await waitFor(() => expect(within(dialog).getByText('Could not save dave')).toBeTruthy());
    expect(within(dialog).getByText(/database is locked/)).toBeTruthy();
    for (const name of ['carol', 'dave']) {
      expect(putsTo(backend, `/v1/access/users/${name}`)[0]?.body).toEqual({
        granted: true,
        quota_override: true,
        token_quota: null,
      });
    }
    // Only the failure stays selected, ready for a retry.
    expect(within(dialog).getByRole('button', { name: 'Add 1 user' })).toBeTruthy();
  });

  it('takes typed usernames when the directory is unavailable', async () => {
    const saved = (call: { path: string }) => accessUser(call.path.split('/').pop() ?? '');
    const backend = renderAccess(accessSettings({ policy: 'everyone' }), undefined, {
      'PUT /v1/access/users/erin': saved,
      'PUT /v1/access/users/frank': saved,
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Set user limits' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('textbox', { name: 'Usernames' }), 'erin, frank{Enter}erin');
    await user.click(within(dialog).getByRole('radio', { name: 'Custom' }));
    await user.type(within(dialog).getByRole('textbox', { name: 'Tokens' }), '500k');
    await user.click(within(dialog).getByRole('button', { name: 'Set limit for 2 users' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(putsTo(backend, '/v1/access/users/erin')[0]?.body).toEqual({
      granted: false,
      quota_override: true,
      token_quota: 500_000,
    });
    expect(putsTo(backend, '/v1/access/users/frank')).toHaveLength(1);
  });

  it('marks administrators and explains rows that cannot be removed', async () => {
    renderAccess(
      accessSettings({
        users: [accessUser('admin'), accessUser('ghost', { keys: 3, created_at: 0, updated_at: 0 })],
      }),
      { available: true, users: [{ name: 'admin', roles: ['Admin'] }] },
    );
    const adminRow = await screen.findByTestId('access-row-admin');
    expect(within(adminRow).getByText('Admin')).toBeTruthy();
    expect(within(adminRow).queryByRole('switch')).toBeNull();
    const remove = within(screen.getByTestId('access-row-ghost')).getByRole('button', {
      name: 'Remove ghost',
    });
    expect(remove.getAttribute('aria-disabled')).toBe('true');
    fireEvent.focus(remove);
    expect((await screen.findAllByText(/They are listed because they own API keys/)).length).toBeGreaterThan(0);
  });

  it('sorts users by usage', async () => {
    renderAccess(
      accessSettings({
        users: [
          accessUser('amy', { used_tokens: 10 }),
          accessUser('ben', { used_tokens: 5_000 }),
          accessUser('cat', { used_tokens: 300 }),
        ],
      }),
    );
    await screen.findByTestId('access-row-amy');
    await userEvent.setup().click(screen.getByRole('button', { name: /Used \(30 days\)/ }));
    const order = screen.getAllByTestId(/^access-row-/).map((r) => r.dataset.testid);
    expect(order).toEqual(['access-row-ben', 'access-row-cat', 'access-row-amy']);
  });
});

describe('SettingsPage', () => {
  it('shows the current strategy and keeps Save disabled until it changes', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/settings': () => ({
        scheduler: { strategy: 'round-robin', config: null },
        strategies: ['round-robin', 'least-loaded'],
      }),
    });
    render(<SettingsPage />, addonFetch);
    const current = await screen.findByRole('radio', { name: 'round-robin' });
    expect(current.getAttribute('aria-checked')).toBe('true');
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await userEvent.setup().click(screen.getByRole('radio', { name: 'least-loaded' }));
    expect(save.disabled).toBe(false);
  });
});

const overviewBody = {
  public_url: 'https://llm.example.com/',
  version: '1.2.3',
  oakestra: { reachable: true },
  models: 1,
  deployments: { total: 1, ready: 1 },
  keys: 0,
  scheduler: 'least-inflight',
};

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });

describe('PlaygroundPage', () => {
  const ready: Deployment = { ...deployment, state: 'ready', error: '' };

  it('streams the reply and sends the whole conversation', async () => {
    const { addonFetch, calls } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [ready] }),
      'POST /v1/playground/chat/completions': () =>
        sse([
          { model: 'qwen-7b', choices: [{ delta: { content: 'Hel' } }] },
          { choices: [{ delta: { content: 'lo!' } }] },
          { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
        ]),
    });
    render(<PlaygroundPage />, addonFetch);
    const user = userEvent.setup();
    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Hi{Enter}');
    await waitFor(() => expect(screen.getByTestId('assistant-message').textContent).toBe('Hello!'));
    expect(await screen.findByText(/2 tokens/)).toBeTruthy();
    // The footer names the model that answered; the picker still says "auto".
    expect(screen.getByText('qwen-7b')).toBeTruthy();

    await user.type(input, 'Again{Enter}');
    await waitFor(() => expect(screen.getAllByTestId('assistant-message')).toHaveLength(2));
    const sent = calls.filter((c) => c.path === '/v1/playground/chat/completions').map((c) => c.body);
    // "auto" is the default because the ready model is eligible for it.
    expect(sent[1]).toMatchObject({
      model: 'auto',
      stream: true,
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello!' },
        { role: 'user', content: 'Again' },
      ],
    });
  });

  it('shows a gateway error next to the message', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [ready] }),
      'POST /v1/playground/chat/completions': () =>
        new Response(JSON.stringify({ error: { message: 'no deployment is ready for model "auto"' } }), {
          status: 503,
        }),
    });
    render(<PlaygroundPage />, addonFetch);
    await userEvent.setup().type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('no deployment is ready');
  });

  it('folds the thinking away once the answer starts and keeps it out of the history', async () => {
    const { addonFetch, calls } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [ready] }),
      'POST /v1/playground/chat/completions': () =>
        sse([
          { model: 'qwen-7b', choices: [{ delta: { reasoning: 'The user greets. ' } }] },
          { choices: [{ delta: { reasoning: 'Greet back.' } }] },
          { choices: [{ delta: { content: 'Hello!' } }] },
        ]),
    });
    render(<PlaygroundPage />, addonFetch);
    const user = userEvent.setup();
    const input = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(input, 'Hi{Enter}');
    await waitFor(() => expect(screen.getByTestId('assistant-message').textContent).toBe('Hello!'));

    const trigger = await screen.findByRole('button', { name: /Thought/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await user.click(trigger);
    expect(screen.getByTestId('assistant-reasoning').textContent).toBe('The user greets. Greet back.');

    await user.type(input, 'Again{Enter}');
    await waitFor(() => expect(screen.getAllByTestId('assistant-message')).toHaveLength(2));
    const sent = calls.filter((c) => c.path === '/v1/playground/chat/completions').map((c) => c.body);
    expect(sent[1]).toMatchObject({
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello!' },
        { role: 'user', content: 'Again' },
      ],
    });
  });

  it('separates <think> text from an engine without a reasoning parser and can turn thinking off', async () => {
    const { addonFetch, calls } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [ready] }),
      'POST /v1/playground/chat/completions': () =>
        sse([
          { model: 'qwen-7b', choices: [{ delta: { content: 'Count the words.</th' } }] },
          { choices: [{ delta: { content: 'ink>\n\nHello there!' } }] },
        ]),
    });
    render(<PlaygroundPage />, addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Parameters/ }));
    await user.click(screen.getByRole('switch', { name: 'Think before answering' }));
    await user.keyboard('{Escape}');
    await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Hi{Enter}');

    await waitFor(() =>
      expect(screen.getByTestId('assistant-message').textContent).toBe('Hello there!'),
    );
    await user.click(screen.getByRole('button', { name: /Thought/ }));
    expect(screen.getByTestId('assistant-reasoning').textContent).toBe('Count the words.');
    const sent = calls.find((c) => c.path === '/v1/playground/chat/completions')?.body;
    expect(sent).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
  });

  const both: Model = { ...model, id: 'm2', name: 'qwen3', capabilities: ['chat', 'decisions'] };
  const readyBoth: Deployment = { ...ready, id: 'd2', model_id: 'm2', model_name: 'qwen3' };

  function LocationProbe() {
    return <output data-testid="location">{useLocation().search}</output>;
  }

  const decisionResponse = {
    id: 'dec-1',
    object: 'structured_decision',
    created: 1,
    model: 'qwen3',
    answers: {
      team: {
        type: 'choice',
        choice: 'authentication',
        probabilities: { billing: 0.05, authentication: 0.81, infrastructure: 0.1, product: 0.04 },
        confidence: 0.81,
      },
      urgency: {
        type: 'score',
        score: 2.4,
        legend: { 0: 'low', 1: 'medium', 2: 'high', 3: 'critical' },
        probabilities: { 0: 0.02, 1: 0.08, 2: 0.38, 3: 0.52 },
        confidence: 0.52,
      },
      data_loss: { type: 'noul', noul: 0.03, probabilities: { yes: 0.03, no: 0.97 }, confidence: 0.97 },
    },
    usage: { input_tokens: 120, output_tokens: 4 },
    diagnostics: { label_mass: 0.97, argmax_is_label: true },
  };

  it('switches to decisions in the URL and keeps the chat transcript', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [model, both] }),
      'GET /v1/deployments': () => ({ deployments: [ready, readyBoth] }),
      'POST /v1/playground/chat/completions': () =>
        sse([{ model: 'qwen-7b', choices: [{ delta: { content: 'Hello!' } }] }]),
    });
    render(
      <>
        <PlaygroundPage />
        <LocationProbe />
      </>,
      addonFetch,
    );
    const user = userEvent.setup();
    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Hi{Enter}');
    await waitFor(() => expect(screen.getByTestId('assistant-message').textContent).toBe('Hello!'));

    await user.click(screen.getByRole('tab', { name: 'Decision' }));
    expect(screen.getByTestId('location').textContent).toBe('?mode=decision');
    expect(await screen.findByRole('form', { name: 'Decision request' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    // Only the model that serves decisions is offered, and auto can route to it.
    await user.click(screen.getByRole('button', { name: 'Model: auto' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByText('qwen-7b')).toBeNull();
    expect(within(menu).getByText('qwen3')).toBeTruthy();
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('tab', { name: 'Chat' }));
    expect(screen.getByTestId('location').textContent).toBe('');
    expect(screen.getByTestId('assistant-message').textContent).toBe('Hello!');
  });

  it('runs a decision preset and shows the answers with sorted probabilities', async () => {
    const { addonFetch, calls } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [both] }),
      'GET /v1/deployments': () => ({ deployments: [readyBoth] }),
      'POST /v1/playground/systemone': () => decisionResponse,
    });
    renderInHost(<PlaygroundPage />, {
      addon: { addonId: ADDON_ID },
      addonFetch,
      route: `/addons/${ADDON_ID}/playground?mode=decision`,
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Triage a support ticket' }));
    expect((screen.getByLabelText('State') as HTMLTextAreaElement).value).toContain('Cannot sign in');
    await user.click(screen.getByRole('button', { name: 'Run' }));

    const cards = await screen.findAllByTestId('decision-answer-card');
    expect(cards.map((c) => c.querySelector('h3 span')?.textContent)).toEqual(['team', 'urgency', 'data_loss']);
    const [team, urgency, loss] = cards as [HTMLElement, HTMLElement, HTMLElement];
    expect(within(team).getByTestId('decision-answer').textContent).toBe('authentication');
    expect(within(team).getByText('Which team should handle this ticket?')).toBeTruthy();
    const bars = (card: HTMLElement) =>
      within(card)
        .getAllByRole('listitem')
        .map((li) => li.firstChild?.textContent);
    expect(bars(team)).toEqual(['authentication', 'infrastructure', 'billing', 'product']);
    expect(within(team).getAllByRole('listitem')[0]!.getAttribute('data-winner')).toBe('true');
    expect(within(team).getAllByText('81%')).toHaveLength(2);

    // Levels stay in order, named from the legend, with the nearest one marked.
    expect(within(urgency).getByTestId('decision-answer').textContent).toBe('2.4');
    expect(within(urgency).getByTestId('decision-detail').textContent).toBe('closest to high');
    expect(bars(urgency)).toEqual(['low', 'medium', 'high', 'critical']);
    expect(within(urgency).getAllByRole('listitem')[2]!.getAttribute('data-winner')).toBe('true');

    expect(within(loss).getByTestId('decision-answer').textContent).toBe('No');
    expect(within(loss).getByTestId('decision-detail').textContent).toBe('3% probability of yes');
    expect(bars(loss)).toEqual(['yes', 'no']);

    await user.click(screen.getByRole('button', { name: 'Diagnostics' }));
    expect(screen.getByText('label_mass')).toBeTruthy();
    expect(screen.getByTestId('decision-stats').textContent).toMatch(/120 input tokens · 4 output tokens/);

    const sent = calls.find((c) => c.path === '/v1/playground/systemone')?.body;
    expect(sent).toEqual({
      model: 'auto',
      state: {
        subject: 'Cannot sign in after the password reset',
        body: expect.any(String) as string,
        customer_tier: 'enterprise',
      },
      questions: {
        team: {
          type: 'choice',
          instructions: 'Which team should handle this ticket?',
          criteria: {
            billing: 'Invoices, payments and plans',
            authentication: 'Sign-in, passwords and single sign-on',
            infrastructure: 'Outages, errors and performance',
            product: null,
          },
        },
        urgency: {
          type: 'score',
          instructions: 'How urgent is this ticket?',
          criteria: ['low', 'medium', 'high', 'critical'],
        },
        data_loss: {
          type: 'noul',
          instructions: 'Does the customer report losing data?',
          criteria: { true: 'Data is missing, deleted or corrupted' },
        },
      },
    });
  });

  it('checks the decision form before sending it', async () => {
    const { addonFetch, calls } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [both] }),
      'GET /v1/deployments': () => ({ deployments: [readyBoth] }),
    });
    renderInHost(<PlaygroundPage />, {
      addon: { addonId: ADDON_ID },
      addonFetch,
      route: `/addons/${ADDON_ID}/playground?mode=decision`,
    });
    const user = userEvent.setup();
    const state = await screen.findByLabelText('State');
    await user.type(state, '{{"broken": ');
    await user.click(screen.getByRole('button', { name: 'Run' }));
    expect(screen.getByText(/Not valid JSON/)).toBeTruthy();
    expect(screen.getByText('Enter the question.')).toBeTruthy();
    expect(document.activeElement).toBe(state);
    expect(calls.some((c) => c.path === '/v1/playground/systemone')).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Add question' }));
    expect(screen.getAllByRole('textbox', { name: 'Question' })).toHaveLength(2);
    const ids = screen.getAllByRole('textbox', { name: 'Id' }) as HTMLInputElement[];
    expect(ids.map((input) => input.value)).toEqual(['q1', 'q2']);
    await user.clear(ids[1]!);
    await user.type(ids[1]!, 'q1');
    expect(screen.getByText('Another question has this id.')).toBeTruthy();
    // Both are called q1 for now; the second one goes.
    await user.click(screen.getAllByRole('button', { name: 'Remove question q1' })[1]!);
    expect(screen.getAllByRole('textbox', { name: 'Question' })).toHaveLength(1);
    expect(screen.queryByText('Another question has this id.')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Add option' }));
    expect(screen.getAllByRole('textbox', { name: /^Option \d name$/ })).toHaveLength(3);
    await user.click(screen.getByRole('button', { name: 'Remove option 3' }));
    expect(screen.getAllByRole('textbox', { name: /^Option \d name$/ })).toHaveLength(2);
  });

  it('shows why a model cannot answer a decision', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [both] }),
      'GET /v1/deployments': () => ({ deployments: [readyBoth] }),
      'POST /v1/playground/systemone': () =>
        new Response(
          JSON.stringify({
            error: {
              type: 'invalid_request_error',
              code: 'model_not_supported',
              message: 'model qwen3 does not serve /v1/systemone',
            },
          }),
          { status: 400 },
        ),
    });
    renderInHost(<PlaygroundPage />, {
      addon: { addonId: ADDON_ID },
      addonFetch,
      route: `/addons/${ADDON_ID}/playground?mode=decision`,
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Moderate a review' }));
    await user.click(screen.getByRole('button', { name: 'Run' }));
    expect((await screen.findByRole('alert')).textContent).toContain('does not serve /v1/systemone');
  });

  it('explains that no decision model is ready when only chat models are', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [ready] }),
    });
    renderInHost(<PlaygroundPage />, {
      addon: { addonId: ADDON_ID },
      addonFetch,
      route: `/addons/${ADDON_ID}/playground?mode=decision`,
    });
    expect(await screen.findByText('No decision model is ready')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to models' })).toBeTruthy();
  });

  it('points to placement while no model is ready', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/me': () => adminMe,
      'GET /v1/overview': () => overviewBody,
      'GET /v1/models': () => ({ models: [model] }),
      'GET /v1/deployments': () => ({ deployments: [deployment] }),
    });
    render(<PlaygroundPage />, addonFetch);
    expect(await screen.findByText('No model is ready')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to placement' })).toBeTruthy();
  });
});

describe('readChatStream', () => {
  it('joins events split across reads and stops at [DONE]', async () => {
    const parts = ['data: {"choices":[{"delta":{"content":"a"}}]}\n', '\ndata: {"choi', 'ces":[{"delta":{"content":"b"}}]}\n\n', 'data: [DONE]\n\n'];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const p of parts) controller.enqueue(new TextEncoder().encode(p));
        controller.close();
      },
    });
    const out: string[] = [];
    for await (const chunk of readChatStream(body)) if (chunk.content) out.push(chunk.content);
    expect(out).toEqual(['a', 'b']);
  });

  it('reads reasoning under both field names', async () => {
    const body = new Response(
      'data: {"choices":[{"delta":{"reasoning_content":"a"}}]}\n\ndata: {"choices":[{"delta":{"reasoning":"b"}}]}\n\n',
    ).body!;
    const out: string[] = [];
    for await (const chunk of readChatStream(body)) if (chunk.reasoning) out.push(chunk.reasoning);
    expect(out).toEqual(['a', 'b']);
  });

  it('throws an error event from the engine', async () => {
    const body = new Response('data: {"error":{"message":"out of memory"}}\n\n').body!;
    await expect(readChatStream(body).next()).rejects.toThrow('out of memory');
  });
});

describe('splitThinking', () => {
  it.each([
    ['plain answer', 'Hello', { reasoning: '', content: 'Hello' }],
    ['tagged block', '<think>\nhmm\n</think>\n\nHello', { reasoning: 'hmm', content: 'Hello' }],
    ['opened by the template', 'hmm</think>Hello', { reasoning: 'hmm', content: 'Hello' }],
    ['still thinking', '<think>hm', { reasoning: 'hm', content: '' }],
    ['quoted tags in an answer', 'Use <think> and </think> tags.', { reasoning: '', content: 'Use <think> and </think> tags.' }],
  ])('%s', (_, text, want) => {
    expect(splitThinking(text)).toEqual(want);
  });
});

describe('UsagePage', () => {
  it('shows totals, the chart and the groups, and regroups on request', async () => {
    const backend = createBackend({
      'GET /v1/keys': () => ({ keys: [key] }),
      'GET /v1/usage': (call) => usageReport({ group_by: call.query.get('group_by') as 'api_key' }),
    });
    render(<UsagePage />, backend.addonFetch);

    expect(await screen.findByText('12K')).toBeTruthy();
    expect(screen.getByText('8.6K in / 3.4K out')).toBeTruthy();
    expect(screen.getByText('5%')).toBeTruthy();
    expect(screen.getByText('600 ms')).toBeTruthy();
    expect(screen.getByText('32.5 tok/s')).toBeTruthy();
    expect(screen.getByRole('img', { name: /Tokens per interval over the last 24h/ })).toBeTruthy();
    const table = screen.getByRole('table', { name: 'Usage by source' });
    expect(within(table).getByText('editor')).toBeTruthy();
    expect(within(table).getByText('1.25 s')).toBeTruthy();
    expect(within(table).getByText('21.7 tok/s')).toBeTruthy();

    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Last 7d' }));
    await waitFor(() =>
      expect(backend.calls.some((c) => c.path === '/v1/usage' && c.query.get('range') === '7d')).toBe(true),
    );
    await user.click(screen.getByRole('radio', { name: 'Requests' }));
    expect(await screen.findByText('Requests over time')).toBeTruthy();
  });

  it('groups by type: chat or decisions', async () => {
    const backend = createBackend({
      'GET /v1/keys': () => ({ keys: [key] }),
      'GET /v1/usage': (call) => usageReport({ group_by: call.query.get('group_by') as 'type' }),
    });
    renderInHost(<UsagePage />, {
      addon: { addonId: ADDON_ID },
      addonFetch: backend.addonFetch,
      route: `/addons/${ADDON_ID}/usage?group_by=type`,
    });
    expect(await screen.findByRole('table', { name: 'Usage by type' })).toBeTruthy();
    expect(backend.calls.find((c) => c.path === '/v1/usage')?.query.get('group_by')).toBe('type');
  });

  it('narrows to one key from the table', async () => {
    const backend = createBackend({
      'GET /v1/keys': () => ({ keys: [key] }),
      'GET /v1/usage': () => usageReport(),
    });
    render(<UsagePage />, backend.addonFetch);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'editor' }));

    await waitFor(() => {
      const last = backend.calls.filter((c) => c.path === '/v1/usage').at(-1)!;
      expect(last.query.get('api_key_id')).toBe('k1');
      expect(last.query.get('group_by')).toBe('model');
    });
    expect(await screen.findByText('API key: editor')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Show every API key' }));
    await waitFor(() => expect(screen.queryByText('API key: editor')).toBeNull());
  });

  it('explains an empty window', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/keys': () => ({ keys: [] }),
      'GET /v1/usage': () =>
        usageReport({
          series: [],
          groups: [],
          total: { requests: 0, prompt_tokens: 0, completion_tokens: 0, errors: 0, avg_ttft_ms: 0, output_tps: 0 },
        }),
    });
    render(<UsagePage />, addonFetch);
    expect(await screen.findByText('No requests yet')).toBeTruthy();
  });
});

describe('OverviewPage traffic', () => {
  it('summarizes the last 24 hours and links to Usage', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/overview': () => ({
        public_url: 'https://llm.example.com/',
        version: '1.2.3',
        oakestra: { reachable: true },
        models: 1,
        deployments: { total: 1, ready: 1 },
        keys: 1,
        scheduler: 'least-inflight',
      }),
      'GET /v1/usage': () => usageReport({ group_by: 'source' }),
    });
    render(<OverviewPage />, addonFetch);
    expect(await screen.findByText('40 requests and 12K tokens in the last 24 hours.')).toBeTruthy();
    expect(screen.getByRole('link', { name: /View usage/ }).getAttribute('href')).toMatch(/\/usage$/);
    expect(await screen.findByRole('img', { name: /Requests per interval/ })).toBeTruthy();
  });

  it('uses the singular for one request', async () => {
    const { addonFetch } = createBackend({
      'GET /v1/overview': () => ({
        public_url: '',
        version: '1.2.3',
        oakestra: { reachable: true },
        models: 1,
        deployments: { total: 1, ready: 1 },
        keys: 0,
        scheduler: 'least-inflight',
      }),
      'GET /v1/usage': () =>
        usageReport({
          group_by: 'source',
          total: { requests: 1, prompt_tokens: 1, completion_tokens: 0, errors: 0, avg_ttft_ms: 3, output_tps: 0 },
        }),
    });
    render(<OverviewPage />, addonFetch);
    expect(await screen.findByText('1 request and 1 token in the last 24 hours.')).toBeTruthy();
  });
});
