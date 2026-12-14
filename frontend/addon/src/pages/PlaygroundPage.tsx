import { useAddonPath, useSearchParam } from '@oakestra/dashboard-sdk';
import {
  Button,
  CopyButton,
  EmptyState,
  Page,
  QueryErrorAlert,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@oakestra/ui';
import {
  ListChecksIcon,
  MessagesSquareIcon,
  RotateCcwIcon,
  SquarePenIcon,
} from 'lucide-react';
import { Link } from 'react-router';

import { useIsAdmin, usePublicUrl } from '../api';
import { AccessGate, QuotaSummary } from '../components/access';
import { ChatMode, chatCurl, useChatSession } from './playground/ChatMode';
import { parseMode, type PlaygroundMode } from './playground/decision';
import { DecisionMode, decisionCurl, useDecisionSession } from './playground/DecisionMode';
import type { useModelChoices } from './playground/shared';

export function PlaygroundPage() {
  return (
    <AccessGate title="Playground">
      <PlaygroundContent />
    </AccessGate>
  );
}

const DESCRIPTIONS: Record<PlaygroundMode, string> = {
  chat: 'Chat with a deployed model through the gateway. Requests run as you, without an API key.',
  decision:
    'Ask a deployed model for structured decisions through the gateway. Requests run as you, without an API key.',
};

function PlaygroundContent() {
  const publicUrl = usePublicUrl().data;
  const [modeParam, setModeParam] = useSearchParam('mode', 'chat');
  const mode = parseMode(modeParam);
  // Both sessions live here rather than in their tabs, so switching keeps a chat transcript,
  // a filled-in decision form and any request still in flight.
  const chat = useChatSession();
  const decision = useDecisionSession();

  const actions =
    mode === 'chat' ? (
      <>
        {publicUrl ? (
          <CopyButton
            value={chatCurl(publicUrl, chat.preview)}
            label="Copy as curl"
            text="Copy as curl"
            variant="outline"
          />
        ) : null}
        <Button variant="outline" size="sm" onClick={chat.clear} disabled={chat.turns.length === 0}>
          <SquarePenIcon aria-hidden /> New chat
        </Button>
      </>
    ) : (
      <>
        {publicUrl ? (
          <CopyButton
            value={decisionCurl(publicUrl, decision.preview)}
            label="Copy as curl"
            text="Copy as curl"
            variant="outline"
          />
        ) : null}
        <Button variant="outline" size="sm" onClick={decision.reset} disabled={!decision.dirty}>
          <RotateCcwIcon aria-hidden /> Reset
        </Button>
      </>
    );

  return (
    // The chat scrolls inside its own panel, so it takes the height left in the viewport; the
    // decision form is long and scrolls with the page.
    <Page
      title="Playground"
      description={DESCRIPTIONS[mode]}
      meta={<QuotaSummary />}
      actions={actions}
      fill={mode === 'chat'}
    >
      <Tabs
        value={mode}
        onValueChange={(value) => setModeParam(parseMode(value))}
        className="oai:flex oai:min-h-0 oai:flex-col oai:gap-4"
      >
        <TabsList variant="segmented" aria-label="Playground mode">
          <TabsTrigger value="chat">
            <MessagesSquareIcon aria-hidden /> Chat
          </TabsTrigger>
          <TabsTrigger value="decision">
            <ListChecksIcon aria-hidden /> Decision
          </TabsTrigger>
        </TabsList>
        <TabsContent value="chat" className="oai:flex oai:min-h-0 oai:flex-1 oai:flex-col">
          <ModelsGate mode="chat" models={chat.models}>
            <ChatMode session={chat} />
          </ModelsGate>
        </TabsContent>
        <TabsContent value="decision">
          <ModelsGate mode="decision" models={decision.models}>
            <DecisionMode session={decision} publicUrl={publicUrl} />
          </ModelsGate>
        </TabsContent>
      </Tabs>
    </Page>
  );
}

/** Loading, failure and "nothing to talk to" states, shared by both modes. */
function ModelsGate({
  mode,
  models,
  children,
}: {
  mode: PlaygroundMode;
  models: ReturnType<typeof useModelChoices>;
  children: React.ReactNode;
}) {
  const path = useAddonPath();
  const admin = useIsAdmin();
  if (models.error) {
    return (
      <QueryErrorAlert title="Could not load the models" error={models.error} onRetry={models.refetch} />
    );
  }
  if (models.pending) return <Skeleton className="oai:h-96 oai:w-full" />;
  if (models.choices.length > 0) return <>{children}</>;
  if (mode === 'chat') {
    return (
      <EmptyState
        icon={<MessagesSquareIcon />}
        title="No model is ready"
        description="Deploy a model on the Placement page. Once it is ready you can chat with it here."
        actions={
          <Button asChild>
            <Link to={path('placement')}>Go to Placement</Link>
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      icon={<ListChecksIcon />}
      title="No decision model is ready"
      description={
        admin
          ? 'Tick Decisions under Serves when you add or edit a model, then deploy it on the Placement page.'
          : 'No ready model serves decisions yet. Ask an administrator to deploy one.'
      }
      actions={
        admin ? (
          <Button asChild>
            <Link to={path('models')}>Go to Models</Link>
          </Button>
        ) : undefined
      }
    />
  );
}
