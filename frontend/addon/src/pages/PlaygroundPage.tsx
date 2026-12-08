import { useAddonPath, useSearchParam } from '@oakestra/dashboard-sdk';
import {
  Button,
  CopyButton,
  EmptyState,
  PageHeader,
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
    <AccessGate>
      <PlaygroundContent />
    </AccessGate>
  );
}

const DESCRIPTIONS: Record<PlaygroundMode, string> = {
  chat: 'Chat with a deployed model through the gateway. Requests run as you, without an API key.',
  decision:
    'Ask a deployed model for structured decisions through the gateway. Requests run as you, without an API key.',
};

// The shell's tabs are underlined; in a toolbar a pill reads better as "pick one of two views".
const segmentList =
  'oai:h-9 oai:w-fit oai:gap-0.5 oai:overflow-y-hidden oai:rounded-lg oai:border-0 oai:bg-muted oai:p-0.5';
const segmentTrigger =
  'oai:mb-0 oai:h-8 oai:rounded-md oai:border-0 oai:px-3 oai:data-[state=active]:bg-background oai:data-[state=active]:shadow-xs oai:dark:data-[state=active]:bg-input/50';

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
    <Tabs
      value={mode}
      onValueChange={(value) => setModeParam(parseMode(value))}
      className="oai:flex oai:flex-col oai:gap-6"
    >
      <PageHeader title="Playground" description={DESCRIPTIONS[mode]} actions={actions} />

      <div className="oai:-mt-2 oai:flex oai:flex-wrap oai:items-center oai:justify-between oai:gap-x-4 oai:gap-y-2">
        <TabsList aria-label="Playground mode" className={segmentList}>
          <TabsTrigger value="chat" className={segmentTrigger}>
            <MessagesSquareIcon aria-hidden /> Chat
          </TabsTrigger>
          <TabsTrigger value="decision" className={segmentTrigger}>
            <ListChecksIcon aria-hidden /> Decision
          </TabsTrigger>
        </TabsList>
        <QuotaSummary />
      </div>

      <TabsContent value="chat">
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
  if (models.pending) return <Skeleton className="oai:h-[32rem] oai:w-full" />;
  if (models.choices.length > 0) return <>{children}</>;
  if (mode === 'chat') {
    return (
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
      action={
        admin ? (
          <Button asChild>
            <Link to={path('models')}>Go to models</Link>
          </Button>
        ) : undefined
      }
    />
  );
}
