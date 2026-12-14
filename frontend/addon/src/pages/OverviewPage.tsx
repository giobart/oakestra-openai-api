import { useAddonPath } from '@oakestra/dashboard-sdk';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  CodeBlock,
  CopyButton,
  Page,
  QueryErrorAlert,
  SectionCard,
  Skeleton,
  Stack,
  StatCard,
  StatGroup,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@oakestra/ui';
import { ChartCard } from '@oakestra/ui/chart';
import { ArrowRightIcon, LightbulbIcon } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Link } from 'react-router';

import { useCanUse, useIsAdmin, useOverview, useUsage } from '../api';
import { baseUrl, curlCommand, formatCount } from '../lib';
import type { Overview } from '../types';
import type { PlaygroundMode } from './playground/decision';

// recharts stays out of the overview's first load; the card shows a skeleton until it arrives.
const UsageChart = lazy(() =>
  import('../components/usage-chart').then((m) => ({ default: m.UsageChart })),
);

function curlSnippet(publicUrl: string): string {
  return curlCommand(
    publicUrl,
    `{
    "model": "auto",
    "messages": [{"role": "user", "content": "Hello!"}]
  }`,
  );
}

function pythonSnippet(publicUrl: string): string {
  return `from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl(publicUrl)}",
    api_key="<YOUR_API_KEY>",
)

response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(response.choices[0].message.content)`;
}

function javascriptSnippet(publicUrl: string): string {
  return `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${baseUrl(publicUrl)}",
  apiKey: "<YOUR_API_KEY>",
});

const response = await client.chat.completions.create({
  model: "auto",
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(response.choices[0].message.content);`;
}

// Both decision examples ask the same questions about the same text, so the two formats can be
// compared side by side. "auto" only routes to models that serve decisions.

function systemOneSnippet(publicUrl: string): string {
  return curlCommand(
    publicUrl,
    `{
    "model": "auto",
    "state": "My order arrived broken and nobody answers my emails.",
    "questions": {
      "team": {
        "type": "choice",
        "instructions": "Which team should handle this?",
        "criteria": {"billing": "Invoices and refunds", "shipping": "Deliveries and damage", "support": null}
      },
      "angry": {
        "type": "noul",
        "instructions": "Is the customer angry?",
        "criteria": null
      }
    }
  }`,
    'systemone',
  );
}

function openAIDecisionsSnippet(publicUrl: string): string {
  return curlCommand(
    publicUrl,
    `{
    "model": "auto",
    "input": "My order arrived broken and nobody answers my emails.",
    "questions": [
      {
        "type": "choice",
        "name": "team",
        "instructions": "Which team should handle this?",
        "choices": [{"value": "billing"}, {"value": "shipping"}, {"value": "support"}]
      },
      {
        "type": "predicate",
        "name": "angry",
        "instructions": "Is the customer angry?"
      }
    ]
  }`,
    'decisions',
  );
}

const DECISION_SNIPPETS = [
  {
    id: 'systemone',
    label: 'SystemOne',
    language: 'shell',
    hint: "vLLM's own decisions API. Every decision model serves it, including Decision 3.0 (d3) and Clef.",
    build: systemOneSnippet,
  },
  {
    id: 'decisions',
    label: 'OpenAI Decisions',
    language: 'shell',
    hint: "OpenAI's Decisions API, so client.decisions.create in the OpenAI Python SDK works too. Only generative models such as Qwen3 serve it; d3 and Clef answer 501.",
    build: openAIDecisionsSnippet,
  },
] as const;

const SNIPPETS = [
  { id: 'curl', label: 'curl', language: 'shell', build: curlSnippet },
  { id: 'python', label: 'Python', language: 'python', build: pythonSnippet },
  { id: 'javascript', label: 'JavaScript', language: 'javascript', build: javascriptSnippet },
] as const;

interface Snippet {
  id: string;
  label: string;
  language?: string;
  /** A line above the code, when the tabs differ in more than the client. */
  hint?: string;
  build: (publicUrl: string) => string;
}

function SnippetTabs({ publicUrl, snippets }: { publicUrl: string; snippets: readonly Snippet[] }) {
  return (
    <Tabs defaultValue={snippets[0]!.id}>
      <TabsList variant="segmented">
        {snippets.map((s) => (
          <TabsTrigger key={s.id} value={s.id}>
            {s.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {snippets.map((s) => (
        <TabsContent key={s.id} value={s.id} className="oai:pt-2">
          <Stack gap="sm">
            {s.hint ? <p className="oai:text-sm oai:text-muted-foreground">{s.hint}</p> : null}
            <CodeBlock code={s.build(publicUrl)} title={`${s.label} snippet`} language={s.language} />
          </Stack>
        </TabsContent>
      ))}
    </Tabs>
  );
}

interface NextStep {
  title: string;
  text: string;
  to: string;
  action: string;
}

/** The first thing missing before a request can succeed; null once the basics are in place. */
function nextStep(data: Overview, canUse: boolean, path: (...s: string[]) => string): NextStep | null {
  if (data.models === 0) {
    return {
      title: 'Add your first model',
      text: 'Define a model to serve, then place it on a worker.',
      to: path('models'),
      action: 'Go to Models',
    };
  }
  if (data.deployments.ready === 0) {
    return {
      title: 'Place a model on a worker',
      text: 'No deployment is ready yet, so requests have nothing to run on.',
      to: path('placement'),
      action: 'Go to Placement',
    };
  }
  if (data.keys === 0 && canUse) {
    return {
      title: 'Create an API key',
      text: 'Clients authenticate to the endpoint with a bearer key.',
      to: path('keys'),
      action: 'Go to API keys',
    };
  }
  return null;
}

// plural from @oakestra/ui prints the raw number; these totals need the compact form (12K).
function countOf(n: number, noun: string): string {
  return `${formatCount(n)} ${n === 1 ? noun : `${noun}s`}`;
}

function TrafficCard() {
  const path = useAddonPath();
  const usage = useUsage({ range: '24h', groupBy: 'source', apiKeyId: '' });
  const total = usage.data?.total;
  const description = total
    ? `${countOf(total.requests, 'request')} and ${countOf(total.prompt_tokens + total.completion_tokens, 'token')} in the last 24 hours.`
    : 'Requests in the last 24 hours.';

  if (usage.isError) {
    return (
      <SectionCard title="Traffic" description={description}>
        <QueryErrorAlert
          title="Could not load the usage"
          error={usage.error}
          onRetry={() => void usage.refetch()}
        />
      </SectionCard>
    );
  }
  return (
    <ChartCard
      title="Traffic"
      description={description}
      actions={
        <Button asChild variant="ghost" size="sm">
          <Link to={path('usage')}>
            View usage <ArrowRightIcon aria-hidden />
          </Link>
        </Button>
      }
      height={176}
      loading={!usage.data}
      empty={usage.data?.total.requests === 0}
      emptyLabel="No requests in the last 24 hours."
    >
      {usage.data ? (
        <Suspense fallback={<Skeleton className="oai:h-full oai:w-full" />}>
          <UsageChart report={usage.data} metric="requests" className="oai:h-full" />
        </Suspense>
      ) : null}
    </ChartCard>
  );
}

function PlaygroundLink({ mode }: { mode: PlaygroundMode }) {
  const path = useAddonPath();
  return (
    <Button asChild variant="ghost" size="sm">
      <Link to={`${path('playground')}?mode=${mode}`}>
        Open in Playground <ArrowRightIcon aria-hidden />
      </Link>
    </Button>
  );
}

/** Unlinked cards (undefined) render as plain tiles, e.g. admin-only pages for other users. */
const statLink = (to: string | undefined) => (to ? <Link to={to} /> : undefined);

export function OverviewPage() {
  const overview = useOverview();
  const admin = useIsAdmin();
  const canUse = useCanUse();
  const path = useAddonPath();
  const data = overview.data;
  const loading = !data;
  const step = data ? nextStep(data, canUse, path) : null;
  const { deployments } = data ?? { deployments: { ready: 0, total: 0 } };

  return (
    <Page
      title="OpenAI API"
      description="An OpenAI-compatible endpoint backed by models running on your Oakestra workers."
      meta={data ? <span>Backend version {data.version}</span> : null}
    >
      {overview.isError ? (
        <QueryErrorAlert
          title="Could not load the overview"
          error={overview.error}
          onRetry={() => void overview.refetch()}
        />
      ) : null}

      {step ? (
        <Alert variant="info">
          <LightbulbIcon aria-hidden />
          <AlertTitle>{step.title}</AlertTitle>
          <AlertDescription>
            <p>{step.text}</p>
            <Button asChild variant="link" size="sm" className="oai:mt-1 oai:h-auto oai:p-0">
              <Link to={step.to}>
                {step.action} <ArrowRightIcon aria-hidden />
              </Link>
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <StatGroup>
        <StatCard label="Models" value={data?.models} loading={loading} asChild>
          {statLink(path('models'))}
        </StatCard>
        <StatCard
          label="Deployments"
          value={data ? `${deployments.ready}/${deployments.total}` : undefined}
          hint="ready"
          tone={data && deployments.total > 0 && deployments.ready === 0 ? 'warning' : 'default'}
          loading={loading}
          asChild
        >
          {statLink(path('placement'))}
        </StatCard>
        <StatCard label="API keys" value={data?.keys} loading={loading} asChild={canUse}>
          {statLink(canUse ? path('keys') : undefined)}
        </StatCard>
        <StatCard
          label="Oakestra"
          value={
            data ? (
              <span className="oai:flex oai:h-9 oai:items-center">
                <StatusBadge tone={data.oakestra.reachable ? 'success' : 'destructive'}>
                  {data.oakestra.reachable ? 'Reachable' : 'Unreachable'}
                </StatusBadge>
              </span>
            ) : undefined
          }
          hint={data?.oakestra.reachable ? 'control plane' : (data?.oakestra.error ?? 'control plane')}
          loading={loading}
        />
        <StatCard
          label="Scheduler"
          value={data?.scheduler}
          hint="strategy for auto"
          loading={loading}
          asChild={admin}
        >
          {statLink(admin ? path('settings') : undefined)}
        </StatCard>
      </StatGroup>

      <TrafficCard />

      <SectionCard title="Endpoint" description="Point any OpenAI client at this base URL.">
        {data ? (
          <div className="oai:flex oai:items-center oai:gap-2">
            <code className="oai:min-w-0 oai:flex-1 oai:truncate oai:rounded-md oai:bg-muted oai:px-3 oai:py-2 oai:font-mono oai:text-sm">
              {baseUrl(data.public_url)}
            </code>
            <CopyButton value={baseUrl(data.public_url)} label="Copy endpoint URL" variant="outline" />
          </div>
        ) : (
          <Skeleton className="oai:h-9 oai:w-full" />
        )}
      </SectionCard>

      <SectionCard
        title="Try it"
        description='Model "auto" lets the scheduler pick a ready model. Create a key on the API keys page.'
        actions={<PlaygroundLink mode="chat" />}
      >
        {data ? (
          <SnippetTabs publicUrl={data.public_url} snippets={SNIPPETS} />
        ) : (
          <Skeleton className="oai:h-48 oai:w-full" />
        )}
      </SectionCard>

      {/* Its own card: the tabs above are ways to call the chat API, while these tabs are two
          different decision APIs, each with its own body and its own set of models. */}
      <SectionCard
        title="Structured decisions"
        description="Ask typed questions about a text and get a probability for every option."
        actions={<PlaygroundLink mode="decision" />}
      >
        {data ? (
          <SnippetTabs publicUrl={data.public_url} snippets={DECISION_SNIPPETS} />
        ) : (
          <Skeleton className="oai:h-48 oai:w-full" />
        )}
      </SectionCard>
    </Page>
  );
}
