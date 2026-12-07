import { useAddonPath } from '@oakestra/dashboard-sdk';
import {
  Badge,
  Button,
  CopyButton,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  Kbd,
  PageHeader,
  Popover,
  PopoverContent,
  PopoverTrigger,
  QueryErrorAlert,
  Skeleton,
  Switch,
  Textarea,
} from '@oakestra/ui';
import {
  ArrowUpIcon,
  BoxIcon,
  BrainIcon,
  ChevronDownIcon,
  MessagesSquareIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  SquarePenIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';

import {
  BackendError,
  useClient,
  useDeployments,
  useModels,
  usePublicUrl,
  useRefreshMe,
} from '../api';
import { AccessGate, QuotaSummary } from '../components/access';
import { readChatResponse, readChatStream, splitThinking } from '../chat-stream';
import {
  Bubble,
  BubbleContent,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
  Message,
  MessageContent,
  MessageFooter,
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '../components/chat';
import { curlCommand, formatCount, formatMs, formatTps } from '../lib';
import type { ChatMessage, ChatRequest, ChatUsage } from '../types';

interface Turn extends ChatMessage {
  id: number;
  /** What an assistant turn thought before answering; never sent back to the model. */
  reasoning?: string;
  /** From sending until the answer started, once it has. */
  thinkingMs?: number;
  /** Set on assistant turns once they finish. */
  stats?: { model: string; ms: number; firstTokenMs?: number; usage?: ChatUsage };
  error?: string;
  stopped?: boolean;
}

interface Options {
  model: string;
  system: string;
  temperature: string;
  maxTokens: string;
  stream: boolean;
  /** Off asks a model with a thinking mode (Qwen3 and others) to answer directly. */
  thinking: boolean;
}

type SetOption = <K extends keyof Options>(key: K, value: Options[K]) => void;

const SUGGESTIONS = [
  'Say hello in three languages.',
  'Explain in two sentences what an edge orchestrator does.',
  'Write a haiku about GPUs.',
];

/** Ready models sorted by name, with "auto" first if any of them is eligible for it. */
function useModelChoices() {
  const deployments = useDeployments();
  const models = useModels();
  const choices = useMemo(() => {
    const ready = new Set(
      deployments.data?.filter((d) => d.state === 'ready').map((d) => d.model_name),
    );
    const names = [...ready].sort();
    const auto = models.data?.some((m) => m.auto && ready.has(m.name)) ?? false;
    return auto ? ['auto', ...names] : names;
  }, [deployments.data, models.data]);
  return {
    choices,
    pending: deployments.isPending || models.isPending,
    error: deployments.error ?? models.error,
    refetch: () => void Promise.all([deployments.refetch(), models.refetch()]),
  };
}

function buildRequest(opts: Options, history: ChatMessage[]): ChatRequest {
  const messages: ChatMessage[] = opts.system.trim()
    ? [{ role: 'system', content: opts.system.trim() }, ...history]
    : history;
  const req: ChatRequest = { model: opts.model, messages, stream: opts.stream };
  const temperature = Number.parseFloat(opts.temperature);
  if (opts.temperature.trim() && Number.isFinite(temperature)) req.temperature = temperature;
  const maxTokens = Number.parseInt(opts.maxTokens, 10);
  if (opts.maxTokens.trim() && maxTokens > 0) req.max_tokens = maxTokens;
  if (opts.stream) req.stream_options = { include_usage: true };
  // Templates without the variable ignore it, so it is safe to send to any model.
  if (!opts.thinking) req.chat_template_kwargs = { enable_thinking: false };
  return req;
}

/** The same request against the public endpoint, for reproducing it outside the dashboard. */
const curlFor = (publicUrl: string, req: ChatRequest): string =>
  curlCommand(publicUrl, JSON.stringify(req, null, 2));

/** The gateway's quota message names the limit and window; the prefix says what happened. */
function describeError(err: unknown): string {
  if (err instanceof BackendError && err.status === 429 && err.code === 'insufficient_quota') {
    return `Your token quota is used up. ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function formatStats(stats: NonNullable<Turn['stats']>): string {
  const parts = [formatMs(stats.ms)];
  if (stats.firstTokenMs !== undefined) {
    parts.push(`first token ${formatMs(stats.firstTokenMs)}`);
  }
  if (stats.usage) {
    parts.push(`${formatCount(stats.usage.completion_tokens)} tokens`);
    if (stats.ms > 0) {
      parts.push(formatTps((stats.usage.completion_tokens * 1000) / stats.ms));
    }
  }
  return parts.join(' · ');
}

function UserTurn({ turn }: { turn: Turn }) {
  return (
    <Message align="end">
      <MessageContent>
        <Bubble variant="muted" align="end">
          <BubbleContent className="oai:whitespace-pre-wrap">{turn.content}</BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
}

/**
 * The model's thinking as a trace line. It stays open while the model thinks, so the reasoning
 * can be watched as it streams, and folds away once the answer starts; a click overrides both.
 */
function ThinkingTrace({ turn, thinking }: { turn: Turn; thinking: boolean }) {
  const [userOpen, setUserOpen] = useState<boolean>();
  return (
    <Trace>
      <TraceCollapsible open={userOpen ?? thinking} onOpenChange={setUserOpen}>
        <TraceCollapsibleTrigger>
          <TraceLine status={thinking ? 'running' : undefined}>
            <TraceIcon>
              <BrainIcon />
            </TraceIcon>
            <TraceTitle>{thinking ? 'Thinking' : 'Thought'}</TraceTitle>
            {!thinking && turn.thinkingMs !== undefined ? (
              <TraceDescription>{formatMs(turn.thinkingMs)}</TraceDescription>
            ) : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent
          data-testid="assistant-reasoning"
          className="oai:text-sm oai:whitespace-pre-wrap"
        >
          {turn.reasoning}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

function AssistantTurn({ turn, running }: { turn: Turn; running: boolean }) {
  const waiting = running && !turn.content && !turn.reasoning;
  return (
    <Message>
      <MessageContent>
        {turn.reasoning ? (
          <ThinkingTrace turn={turn} thinking={running && !turn.content} />
        ) : null}
        {turn.content || waiting ? (
          <Bubble variant="ghost">
            <BubbleContent data-testid="assistant-message" className="oai:whitespace-pre-wrap">
              {waiting ? (
                // The default highlight is the text color at low alpha, which is hard to see on
                // normal text. Muted text with a foreground highlight shows up in both themes.
                <span className="oai:shimmer oai:text-muted-foreground oai:[--shimmer-color:var(--foreground)]">
                  Thinking
                </span>
              ) : (
                turn.content
              )}
            </BubbleContent>
          </Bubble>
        ) : null}
        {turn.error ? (
          <Bubble variant="destructive">
            <BubbleContent role="alert">{turn.error}</BubbleContent>
          </Bubble>
        ) : null}
        {turn.stats || turn.stopped ? (
          <MessageFooter className="oai:gap-2">
            {turn.stats ? (
              <>
                <Badge variant="outline">{turn.stats.model}</Badge>
                <span>{formatStats(turn.stats)}</span>
              </>
            ) : (
              <span>Stopped</span>
            )}
            {turn.content ? (
              <CopyButton value={turn.content} label="Copy reply" size="icon-xs" />
            ) : null}
          </MessageFooter>
        ) : null}
      </MessageContent>
    </Message>
  );
}

function ModelPicker({
  choices,
  model,
  onChange,
}: {
  choices: string[];
  model: string;
  onChange: (model: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <InputGroupButton size="sm" aria-label={`Model: ${model}`}>
          <BoxIcon aria-hidden />
          {model}
          <ChevronDownIcon aria-hidden />
        </InputGroupButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="oai:min-w-56">
        <DropdownMenuLabel>Model</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={model} onValueChange={onChange}>
          {choices.map((name) => (
            <DropdownMenuRadioItem key={name} value={name}>
              {name === 'auto' ? (
                <span className="oai:flex oai:flex-col">
                  auto
                  <span className="oai:text-xs oai:text-muted-foreground">
                    The routing strategy picks a model per request
                  </span>
                </span>
              ) : (
                name
              )}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ParametersPopover({ opts, set }: { opts: Options; set: SetOption }) {
  const changed = [
    opts.system.trim() !== '',
    opts.temperature.trim() !== '',
    opts.maxTokens.trim() !== '',
    !opts.stream,
    !opts.thinking,
  ].filter(Boolean).length;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <InputGroupButton size="sm">
          <SlidersHorizontalIcon aria-hidden />
          Parameters
          {changed > 0 ? (
            <Badge variant="secondary" className="oai:px-1.5">
              {changed}
            </Badge>
          ) : null}
        </InputGroupButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="oai:w-80">
        <FieldGroup className="oai:gap-4">
          <Field>
            <FieldLabel htmlFor="pg-system">System prompt</FieldLabel>
            <Textarea
              id="pg-system"
              value={opts.system}
              onChange={(event) => set('system', event.target.value)}
              placeholder="You are a helpful assistant."
              rows={3}
              className="oai:max-h-40"
            />
          </Field>
          <div className="oai:grid oai:grid-cols-2 oai:gap-3">
            <Field>
              <FieldLabel htmlFor="pg-temperature">Temperature</FieldLabel>
              <Input
                id="pg-temperature"
                type="number"
                inputMode="decimal"
                min={0}
                max={2}
                step={0.1}
                placeholder="Default"
                value={opts.temperature}
                onChange={(event) => set('temperature', event.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="pg-max-tokens">Max tokens</FieldLabel>
              <Input
                id="pg-max-tokens"
                type="number"
                inputMode="numeric"
                min={1}
                placeholder="Default"
                value={opts.maxTokens}
                onChange={(event) => set('maxTokens', event.target.value)}
              />
            </Field>
          </div>
          <Field orientation="horizontal">
            <Switch
              id="pg-stream"
              checked={opts.stream}
              onCheckedChange={(checked) => set('stream', checked)}
            />
            <FieldLabel htmlFor="pg-stream">Stream the answer</FieldLabel>
          </Field>
          <Field orientation="horizontal">
            <Switch
              id="pg-thinking"
              checked={opts.thinking}
              onCheckedChange={(checked) => set('thinking', checked)}
              aria-describedby="pg-thinking-hint"
            />
            <FieldLabel htmlFor="pg-thinking">Think before answering</FieldLabel>
          </Field>
          <FieldDescription id="pg-thinking-hint" className="oai:-mt-2">
            For models with a thinking mode, such as Qwen3. Off answers faster; models without
            one ignore it.
          </FieldDescription>
          <FieldDescription>Empty fields keep the engine's defaults.</FieldDescription>
        </FieldGroup>
      </PopoverContent>
    </Popover>
  );
}

function Welcome({ onPick }: { onPick: (text: string) => void }) {
  return (
    <div className="oai:flex oai:flex-1 oai:flex-col oai:items-center oai:justify-center oai:gap-4 oai:p-6">
      <EmptyState
        icon={<SparklesIcon />}
        title="Try a model"
        description="Replies come through the gateway, the same way an API client gets them."
        className="oai:py-0"
      />
      <div className="oai:flex oai:max-w-xl oai:flex-wrap oai:justify-center oai:gap-2">
        {SUGGESTIONS.map((text) => (
          <Button
            key={text}
            variant="outline"
            size="sm"
            className="oai:rounded-full"
            onClick={() => onPick(text)}
          >
            {text}
          </Button>
        ))}
      </div>
    </div>
  );
}

export function PlaygroundPage() {
  return (
    <AccessGate>
      <PlaygroundContent />
    </AccessGate>
  );
}

function PlaygroundContent() {
  const refreshMe = useRefreshMe();
  const client = useClient();
  const path = useAddonPath();
  const publicUrl = usePublicUrl().data;
  const { choices, pending, error, refetch } = useModelChoices();
  const [opts, setOpts] = useState<Options>({
    model: '',
    system: '',
    temperature: '',
    maxTokens: '',
    stream: true,
    thinking: true,
  });
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const nextId = useRef(0);

  // Fall back to the first choice if the selected model is no longer ready.
  const model = choices.includes(opts.model) ? opts.model : (choices[0] ?? '');
  const set: SetOption = (key, value) => setOpts((current) => ({ ...current, [key]: value }));

  useEffect(() => () => abort.current?.abort(), []);

  const history = (list: Turn[]): ChatMessage[] =>
    list.filter((t) => !t.error && t.content).map(({ role, content }) => ({ role, content }));
  const preview = buildRequest({ ...opts, model: model || 'auto' }, [
    ...history(turns),
    ...(draft.trim() ? [{ role: 'user' as const, content: draft.trim() }] : []),
  ]);

  function update(id: number, change: (turn: Turn) => Partial<Turn>) {
    setTurns((list) => list.map((t) => (t.id === id ? { ...t, ...change(t) } : t)));
  }

  async function send(text: string) {
    if (!text || !model || busy) return;
    const user: Turn = { id: nextId.current++, role: 'user', content: text };
    const reply: Turn = { id: nextId.current++, role: 'assistant', content: '' };
    const req = buildRequest({ ...opts, model }, [...history(turns), user]);
    setTurns((list) => [...list, user, reply]);
    setDraft('');
    setBusy(true);

    const controller = new AbortController();
    abort.current = controller;
    const start = performance.now();
    let firstTokenMs: number | undefined;
    let thinkingMs: number | undefined;
    let usage: ChatUsage | undefined;
    // An engine with a reasoning parser sends thinking in its own field; without one it arrives
    // inside the text and is split out of the whole text so far, since a tag can span chunks.
    let parsed = '';
    let raw = '';
    const show = () => {
      const view = parsed ? { reasoning: parsed, content: raw } : splitThinking(raw);
      if (view.reasoning && view.content && thinkingMs === undefined) {
        thinkingMs = performance.now() - start;
      }
      update(reply.id, () => ({ content: view.content, reasoning: view.reasoning || undefined }));
    };
    try {
      const response = await client.chat(req, controller.signal);
      let routed = model;
      if (req.stream && response.body) {
        for await (const chunk of readChatStream(response.body)) {
          if (chunk.usage) usage = chunk.usage;
          if (chunk.model) routed = chunk.model;
          if (!chunk.content && !chunk.reasoning) continue;
          firstTokenMs ??= performance.now() - start;
          parsed += chunk.reasoning ?? '';
          raw += chunk.content ?? '';
          show();
        }
      } else {
        const result = await readChatResponse(response);
        usage = result.usage;
        if (result.model) routed = result.model;
        parsed = result.reasoning ?? '';
        raw = result.content ?? '';
        show();
      }
      const ms = performance.now() - start;
      // A reply that ran out of tokens while thinking has thought for all of its time.
      thinkingMs ??= ms;
      update(reply.id, (t) => ({
        stats: { model: routed, ms, firstTokenMs, usage },
        thinkingMs: t.reasoning ? thinkingMs : undefined,
      }));
    } catch (err) {
      update(reply.id, () =>
        controller.signal.aborted
          ? { stopped: true }
          : { error: describeError(err) },
      );
    } finally {
      if (abort.current === controller) abort.current = null;
      setBusy(false);
      void refreshMe();
    }
  }

  function clear() {
    abort.current?.abort();
    setTurns([]);
  }

  const noModels = !pending && !error && choices.length === 0;

  return (
    <div className="oai:flex oai:flex-col oai:gap-6">
      <PageHeader
        title="Playground"
        description="Chat with a deployed model through the gateway. Requests run as you, without an API key."
        actions={
          <>
            {publicUrl ? (
              <CopyButton
                value={curlFor(publicUrl, preview)}
                label="Copy as curl"
                text="Copy as curl"
                variant="outline"
              />
            ) : null}
            <Button variant="outline" size="sm" onClick={clear} disabled={turns.length === 0}>
              <SquarePenIcon aria-hidden /> New chat
            </Button>
          </>
        }
      />

      <QuotaSummary />

      {error ? (
        <QueryErrorAlert title="Could not load the models" error={error} onRetry={refetch} />
      ) : pending ? (
        <Skeleton className="oai:h-[32rem] oai:w-full" />
      ) : noModels ? (
        <EmptyState
          icon={<MessagesSquareIcon />}
          title="No model is ready"
          description="Deploy a model on the Placement page. Once it is ready you can chat with it here."
          action={
            <Button asChild>
              <Link to={path('placement')}>Go to placement</Link>
            </Button>
          }
        />
      ) : (
        <section
          aria-label="Conversation"
          className="oai:flex oai:h-[calc(100dvh-15rem)] oai:min-h-[32rem] oai:flex-col oai:overflow-hidden oai:rounded-lg oai:border oai:bg-card"
        >
          {turns.length === 0 ? (
            <Welcome onPick={(text) => void send(text)} />
          ) : (
            <MessageScrollerProvider autoScroll>
              <MessageScroller className="oai:flex-1">
                <MessageScrollerViewport>
                  <MessageScrollerContent className="oai:mx-auto oai:w-full oai:max-w-3xl oai:gap-6 oai:px-4 oai:py-6">
                    {turns.map((turn, i) => (
                      <MessageScrollerItem
                        key={turn.id}
                        messageId={String(turn.id)}
                        scrollAnchor={turn.role === 'user'}
                      >
                        {turn.role === 'user' ? (
                          <UserTurn turn={turn} />
                        ) : (
                          <AssistantTurn turn={turn} running={busy && i === turns.length - 1} />
                        )}
                      </MessageScrollerItem>
                    ))}
                  </MessageScrollerContent>
                </MessageScrollerViewport>
                <MessageScrollerButton />
              </MessageScroller>
            </MessageScrollerProvider>
          )}

          <form
            className="oai:mx-auto oai:flex oai:w-full oai:max-w-3xl oai:flex-col oai:gap-2 oai:px-4 oai:pb-4"
            onSubmit={(event) => {
              event.preventDefault();
              void send(draft.trim());
            }}
          >
            <InputGroup className="oai:bg-background">
              <InputGroupTextarea
                aria-label="Message"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  // Enter sends, Shift+Enter adds a newline. While an IME is composing, Enter
                  // confirms the composition and must not send.
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void send(draft.trim());
                  }
                }}
                placeholder="Send a message"
                className="oai:max-h-48 oai:min-h-14"
                autoFocus
              />
              <InputGroupAddon align="block-end">
                <ModelPicker choices={choices} model={model} onChange={(m) => set('model', m)} />
                <ParametersPopover opts={opts} set={set} />
                {busy ? (
                  <InputGroupButton
                    variant="default"
                    size="icon-sm"
                    className="oai:ml-auto oai:rounded-full"
                    aria-label="Stop"
                    onClick={() => abort.current?.abort()}
                  >
                    <SquareIcon aria-hidden className="oai:fill-current" />
                  </InputGroupButton>
                ) : (
                  <InputGroupButton
                    type="submit"
                    variant="default"
                    size="icon-sm"
                    className="oai:ml-auto oai:rounded-full"
                    aria-label="Send"
                    disabled={!draft.trim() || !model}
                  >
                    <ArrowUpIcon aria-hidden />
                  </InputGroupButton>
                )}
              </InputGroupAddon>
            </InputGroup>
            <p className="oai:text-center oai:text-xs oai:text-muted-foreground">
              <Kbd>Enter</Kbd> to send, <Kbd>Shift</Kbd> + <Kbd>Enter</Kbd> for a new line
            </p>
          </form>
        </section>
      )}
    </div>
  );
}
