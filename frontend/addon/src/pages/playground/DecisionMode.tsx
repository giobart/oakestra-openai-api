import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  CopyButton,
  EmptyState,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  InlineCode,
  Input,
  Kbd,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Textarea,
  cn,
  focusRingClassName,
  focusRingInsetClassName,
  plural,
  rowHoverClassName,
} from '@oakestra/ui';
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ListChecksIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { useClient, useRefreshMe } from '../../api';
import { curlCommand, formatCount, formatMs } from '../../lib';
import type {
  DecisionAnswer,
  DecisionQuestion,
  DecisionQuestionType,
  DecisionRequest,
  DecisionResponse,
} from '../../types';
import {
  buildDecisionRequest,
  draftFromPreset,
  emptyDraft,
  emptyOption,
  emptyQuestion,
  formatPercent,
  hasErrors,
  PRESETS,
  QUESTION_TYPES,
  readAnswers,
  readDiagnostics,
  validateDecision,
  viewAnswer,
  type AnswerView,
  type Bar,
  type DecisionDraft,
  type DecisionErrors,
  type DecisionPreset,
  type OptionDraft,
  type QuestionDraft,
} from './decision';
import { describeError, ModelPicker, pickModel, useModelChoices } from './shared';

interface DecisionRun {
  request: DecisionRequest;
  response?: DecisionResponse;
  ms?: number;
  error?: string;
}

/** The same request against the public endpoint, for reproducing it outside the dashboard. */
export const decisionCurl = (publicUrl: string, req: DecisionRequest): string =>
  curlCommand(publicUrl, JSON.stringify(req, null, 2), 'systemone');

const fieldIds = {
  state: 'dec-state',
  key: (id: number) => `dec-q${id}-key`,
  instructions: (id: number) => `dec-q${id}-instructions`,
  optionName: (option: number) => `dec-option${option}-name`,
  levels: (id: number) => `dec-q${id}-levels`,
};

/** Where a criteria problem is fixed: the first option row, or the levels. */
const criteriaField = (q: QuestionDraft): string | undefined =>
  q.type === 'choice'
    ? q.options[0] && fieldIds.optionName(q.options[0].id)
    : q.type === 'score'
      ? fieldIds.levels(q.id)
      : undefined;

/** The first field with a problem, in the order the form shows them. */
function firstInvalid(draft: DecisionDraft, errors: DecisionErrors): string | undefined {
  if (errors.state) return fieldIds.state;
  for (const q of draft.questions) {
    if (errors.key[q.id]) return fieldIds.key(q.id);
    if (errors.instructions[q.id]) return fieldIds.instructions(q.id);
    if (errors.criteria[q.id]) return criteriaField(q);
  }
  return undefined;
}

/**
 * The decision form's state and the last run. Like the chat session it lives above both modes,
 * so a filled-in form and its result survive a trip to the chat.
 */
export function useDecisionSession() {
  const client = useClient();
  const refreshMe = useRefreshMe();
  const models = useModelChoices('decisions');
  const [draft, setDraft] = useState<DecisionDraft>(emptyDraft);
  const [run, setRun] = useState<DecisionRun | null>(null);
  const [busy, setBusy] = useState(false);
  // No errors before the first run; after that they update while typing.
  const [submitted, setSubmitted] = useState(false);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => abort.current?.abort(), []);

  const model = pickModel(models.choices, draft.model);
  const preview = buildDecisionRequest(draft, model || 'auto');
  const errors = validateDecision(draft);

  /** Starts a run; returns the id of the field to fix when the form is not ready. */
  function start(): string | undefined {
    setSubmitted(true);
    if (hasErrors(errors)) return firstInvalid(draft, errors);
    if (!model || busy) return undefined;
    void execute(buildDecisionRequest(draft, model));
    return undefined;
  }

  async function execute(request: DecisionRequest) {
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setRun({ request });
    const begin = performance.now();
    try {
      const response = await client.decide(request, controller.signal);
      setRun({ request, response, ms: performance.now() - begin });
    } catch (err) {
      // A stopped run leaves nothing worth showing; the form is still there to run it again.
      setRun(controller.signal.aborted ? null : { request, error: describeError(err) });
    } finally {
      if (abort.current === controller) abort.current = null;
      setBusy(false);
      void refreshMe();
    }
  }

  function reset() {
    abort.current?.abort();
    setDraft((current) => ({ ...emptyDraft(), model: current.model }));
    setRun(null);
    setSubmitted(false);
  }

  return {
    models,
    model,
    draft,
    setDraft,
    errors: submitted ? errors : undefined,
    preview,
    run,
    busy,
    start,
    stop: () => abort.current?.abort(),
    reset,
    loadPreset: (preset: DecisionPreset) => {
      setDraft((current) => draftFromPreset(preset, current.model));
      setSubmitted(false);
    },
    dirty:
      run !== null ||
      draft.state.trim() !== '' ||
      draft.instructions.trim() !== '' ||
      draft.questions.length !== 1 ||
      draft.questions.some(
        (q) =>
          q.key !== 'q1' ||
          q.instructions.trim() ||
          q.options.some((o) => o.name.trim() || o.description.trim()) ||
          q.yesWhen.trim() ||
          q.noWhen.trim() ||
          q.levels.trim(),
      ),
  };
}

export type DecisionSession = ReturnType<typeof useDecisionSession>;

export function DecisionMode({
  session,
  publicUrl,
}: {
  session: DecisionSession;
  publicUrl: string | undefined;
}) {
  const { draft, setDraft, errors, model, busy } = session;

  function submit() {
    const invalid = session.start();
    if (invalid) document.getElementById(invalid)?.focus();
  }

  const setQuestion = (id: number, change: Partial<QuestionDraft>) =>
    setDraft((current) => ({
      ...current,
      questions: current.questions.map((q) => (q.id === id ? { ...q, ...change } : q)),
    }));

  return (
    <div className="oai:grid oai:items-start oai:gap-6 oai:lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      {/* The keydown listener catches the run shortcut from the fields inside; the form itself
          never takes focus. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <form
        aria-label="Decision request"
        noValidate
        className="oai:flex oai:flex-col oai:overflow-hidden oai:rounded-lg oai:border oai:bg-card"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onKeyDown={(event) => {
          // Enter alone adds a line in the textareas, so the run shortcut needs a modifier.
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            submit();
          }
        }}
      >
        <div className="oai:flex oai:flex-col oai:gap-5 oai:p-4 oai:sm:p-5">
          <Field data-invalid={!!errors?.state}>
            <FieldLabel htmlFor={fieldIds.state}>State</FieldLabel>
            <Textarea
              id={fieldIds.state}
              rows={6}
              spellCheck={false}
              value={draft.state}
              onChange={(e) => setDraft((d) => ({ ...d, state: e.target.value }))}
              placeholder={'{\n  "subject": "Cannot sign in",\n  "customer_tier": "enterprise"\n}'}
              className={cn(
                'oai:max-h-80 oai:min-h-32',
                /^\s*[[{]/.test(draft.state) && 'oai:font-mono oai:text-sm',
              )}
              aria-invalid={!!errors?.state}
              aria-describedby="dec-state-hint"
            />
            <FieldDescription id="dec-state-hint">
              What the model decides about. Plain text, or JSON when it starts with{' '}
              <InlineCode>{'{'}</InlineCode> or <InlineCode>[</InlineCode>.
            </FieldDescription>
            <FieldError>{errors?.state}</FieldError>
          </Field>

          <Field>
            <FieldLabel htmlFor="dec-instructions">
              Instructions <span className="oai:font-normal oai:text-muted-foreground">(optional)</span>
            </FieldLabel>
            <Textarea
              id="dec-instructions"
              rows={2}
              value={draft.instructions}
              onChange={(e) => setDraft((d) => ({ ...d, instructions: e.target.value }))}
              placeholder="You triage incoming support tickets."
              className="oai:max-h-40 oai:min-h-16"
              aria-describedby="dec-instructions-hint"
            />
            <FieldDescription id="dec-instructions-hint">
              Leave empty for Decision 3.0 (d3) and Clef models: their prompt is fixed and vLLM
              rejects instructions.
            </FieldDescription>
          </Field>

          <fieldset className="oai:flex oai:flex-col oai:gap-3">
            <legend className="oai:mb-3 oai:flex oai:w-full oai:items-baseline oai:justify-between oai:text-sm oai:font-medium">
              Questions
              <span className="oai:text-xs oai:font-normal oai:text-muted-foreground">
                {plural(draft.questions.length, 'question')}, answered in one request
              </span>
            </legend>
            {draft.questions.map((question, index) => (
              <QuestionRow
                key={question.id}
                index={index}
                question={question}
                errors={errors}
                canRemove={draft.questions.length > 1}
                onChange={(change) => setQuestion(question.id, change)}
                onRemove={() =>
                  setDraft((d) => ({
                    ...d,
                    questions: d.questions.filter((q) => q.id !== question.id),
                  }))
                }
              />
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="oai:self-start"
              onClick={() =>
                setDraft((d) => ({
                  ...d,
                  questions: [...d.questions, emptyQuestion(d.questions.map((q) => q.key.trim()))],
                }))
              }
            >
              <PlusIcon aria-hidden /> Add question
            </Button>
          </fieldset>

          <RequestPreview request={session.preview} publicUrl={publicUrl} />
        </div>

        <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-2 oai:border-t oai:bg-muted/30 oai:px-4 oai:py-3 oai:sm:px-5">
          <ModelPicker
            variant="outline"
            choices={session.models.choices}
            model={model}
            onChange={(m) => setDraft((d) => ({ ...d, model: m }))}
          />
          <span className="oai:hidden oai:text-xs oai:text-muted-foreground oai:sm:inline">
            <Kbd>{RUN_MODIFIER}</Kbd> + <Kbd>Enter</Kbd> to run
          </span>
          {busy ? (
            <Button type="button" variant="outline" className="oai:ml-auto" onClick={session.stop}>
              <SquareIcon aria-hidden className="oai:fill-current" /> Stop
            </Button>
          ) : (
            <Button type="submit" className="oai:ml-auto" disabled={!model}>
              <PlayIcon aria-hidden /> Run
            </Button>
          )}
        </div>
      </form>

      <section aria-label="Decision result" aria-busy={busy} className="oai:flex oai:min-w-0 oai:flex-col oai:gap-3">
        <DecisionResult session={session} />
      </section>
    </div>
  );
}

// The form runs on either key; the hint names the one this keyboard has.
const RUN_MODIFIER =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent) ? 'Cmd' : 'Ctrl';

function QuestionRow({
  index,
  question,
  errors,
  canRemove,
  onChange,
  onRemove,
}: {
  index: number;
  question: QuestionDraft;
  errors: DecisionErrors | undefined;
  canRemove: boolean;
  onChange: (change: Partial<QuestionDraft>) => void;
  onRemove: () => void;
}) {
  const number = index + 1;
  const keyError = errors?.key[question.id];
  const instructionsError = errors?.instructions[question.id];
  const criteriaError = errors?.criteria[question.id];
  const typeId = `dec-q${question.id}-type`;
  const keyId = fieldIds.key(question.id);
  return (
    <fieldset className="oai:flex oai:flex-col oai:gap-3 oai:rounded-md oai:border oai:bg-background/60 oai:p-3">
      <legend className="oai:sr-only">Question {number}</legend>
      <div className="oai:flex oai:items-end oai:gap-2">
        <Field className="oai:w-36 oai:min-w-0 oai:shrink oai:gap-1.5" data-invalid={!!keyError}>
          <FieldLabel htmlFor={keyId} className="oai:text-xs">
            ID
          </FieldLabel>
          <Input
            id={keyId}
            value={question.key}
            onChange={(e) => onChange({ key: e.target.value })}
            spellCheck={false}
            autoComplete="off"
            className="oai:h-8 oai:font-mono oai:text-sm"
            aria-invalid={!!keyError}
          />
        </Field>
        <Field className="oai:w-40 oai:min-w-0 oai:shrink oai:gap-1.5">
          <FieldLabel htmlFor={typeId} className="oai:text-xs">
            Type
          </FieldLabel>
          <Select
            value={question.type}
            onValueChange={(type) => onChange({ type: type as DecisionQuestionType })}
          >
            <SelectTrigger id={typeId} size="sm" className="oai:w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(QUESTION_TYPES) as DecisionQuestionType[]).map((type) => (
                <SelectItem key={type} value={type}>
                  {QUESTION_TYPES[type].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {canRemove ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="oai:ml-auto oai:text-muted-foreground"
            aria-label={`Remove question ${question.key.trim() || number}`}
            onClick={onRemove}
          >
            <Trash2Icon aria-hidden />
          </Button>
        ) : null}
      </div>
      {keyError ? <FieldError className="oai:-mt-1">{keyError}</FieldError> : null}
      <p className="oai:-mt-1 oai:text-xs oai:text-muted-foreground">
        {QUESTION_TYPES[question.type].description}
      </p>
      <Field data-invalid={!!instructionsError}>
        <FieldLabel htmlFor={fieldIds.instructions(question.id)}>Question</FieldLabel>
        <Input
          id={fieldIds.instructions(question.id)}
          value={question.instructions}
          onChange={(e) => onChange({ instructions: e.target.value })}
          placeholder={PLACEHOLDERS[question.type]}
          aria-invalid={!!instructionsError}
        />
        <FieldError>{instructionsError}</FieldError>
      </Field>
      {question.type === 'choice' ? (
        <ChoiceOptions question={question} error={criteriaError} onChange={onChange} />
      ) : question.type === 'noul' ? (
        <div className="oai:grid oai:gap-3 oai:sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor={`dec-q${question.id}-yes`}>
              Yes when <span className="oai:font-normal oai:text-muted-foreground">(optional)</span>
            </FieldLabel>
            <Input
              id={`dec-q${question.id}-yes`}
              value={question.yesWhen}
              onChange={(e) => onChange({ yesWhen: e.target.value })}
              placeholder="Data is missing or corrupted"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`dec-q${question.id}-no`}>
              No when <span className="oai:font-normal oai:text-muted-foreground">(optional)</span>
            </FieldLabel>
            <Input
              id={`dec-q${question.id}-no`}
              value={question.noWhen}
              onChange={(e) => onChange({ noWhen: e.target.value })}
              placeholder="Only access is affected"
            />
          </Field>
        </div>
      ) : (
        <Field data-invalid={!!criteriaError}>
          <FieldLabel htmlFor={fieldIds.levels(question.id)}>Levels, lowest first</FieldLabel>
          <Textarea
            id={fieldIds.levels(question.id)}
            rows={3}
            value={question.levels}
            onChange={(e) => onChange({ levels: e.target.value })}
            placeholder={'low\nmedium\nhigh\ncritical'}
            className="oai:max-h-48 oai:min-h-20"
            aria-invalid={!!criteriaError}
            aria-describedby={`dec-q${question.id}-levels-hint`}
          />
          <FieldDescription id={`dec-q${question.id}-levels-hint`} className="oai:text-xs">
            One per line. The answer is the expected level, counted from 0.
          </FieldDescription>
          <FieldError>{criteriaError}</FieldError>
        </Field>
      )}
    </fieldset>
  );
}

const PLACEHOLDERS: Record<DecisionQuestionType, string> = {
  choice: 'Which team should handle this ticket?',
  noul: 'Does the customer report losing data?',
  score: 'How urgent is this ticket?',
};

function ChoiceOptions({
  question,
  error,
  onChange,
}: {
  question: QuestionDraft;
  error: string | undefined;
  onChange: (change: Partial<QuestionDraft>) => void;
}) {
  const setOption = (id: number, change: Partial<OptionDraft>) =>
    onChange({ options: question.options.map((o) => (o.id === id ? { ...o, ...change } : o)) });
  return (
    <fieldset className="oai:flex oai:flex-col oai:gap-2" data-invalid={!!error}>
      <legend className="oai:mb-2 oai:text-sm oai:font-medium">Options</legend>
      {question.options.map((option, i) => (
        <div
          key={option.id}
          className="oai:grid oai:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] oai:items-center oai:gap-2"
        >
          <Input
            id={fieldIds.optionName(option.id)}
            aria-label={`Option ${i + 1} name`}
            value={option.name}
            onChange={(e) => setOption(option.id, { name: e.target.value })}
            placeholder={i === 0 ? 'billing' : 'Name'}
            spellCheck={false}
            className="oai:h-8"
            aria-invalid={!!error}
          />
          <Input
            aria-label={`Option ${i + 1} description`}
            value={option.description}
            onChange={(e) => setOption(option.id, { description: e.target.value })}
            placeholder={i === 0 ? 'Invoices and payments (optional)' : 'Description (optional)'}
            className="oai:h-8"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="oai:text-muted-foreground"
            aria-label={`Remove option ${i + 1}`}
            disabled={question.options.length === 1}
            onClick={() => onChange({ options: question.options.filter((o) => o.id !== option.id) })}
          >
            <XIcon aria-hidden />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="oai:self-start oai:text-muted-foreground"
        onClick={() => onChange({ options: [...question.options, emptyOption()] })}
      >
        <PlusIcon aria-hidden /> Add option
      </Button>
      {error ? <FieldError>{error}</FieldError> : null}
    </fieldset>
  );
}

function RequestPreview({
  request,
  publicUrl,
}: {
  request: DecisionRequest;
  publicUrl: string | undefined;
}) {
  const code = publicUrl ? decisionCurl(publicUrl, request) : JSON.stringify(request, null, 2);
  return (
    <Collapsible className="oai:rounded-md oai:border">
      <CollapsibleTrigger
        className={cn(
          'oai:group oai:flex oai:w-full oai:cursor-pointer oai:items-center oai:justify-between oai:gap-3 oai:rounded-md oai:px-3 oai:py-2 oai:text-left oai:text-sm oai:font-medium oai:data-[state=open]:rounded-b-none oai:data-[state=open]:border-b',
          rowHoverClassName,
          focusRingInsetClassName,
        )}
      >
        {publicUrl ? 'Request as curl' : 'Request body'}
        <ChevronDownIcon
          aria-hidden
          className="oai:size-4 oai:shrink-0 oai:text-muted-foreground oai:transition-transform oai:duration-200 oai:group-data-[state=open]:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="oai:relative">
        <pre className="oai:max-h-72 oai:overflow-auto oai:bg-muted/50 oai:p-3 oai:pr-12 oai:font-mono oai:text-xs">
          {code}
        </pre>
        <CopyButton
          value={code}
          label="Copy request"
          className="oai:absolute oai:top-1.5 oai:right-1.5"
        />
      </CollapsibleContent>
    </Collapsible>
  );
}

function DecisionResult({ session }: { session: DecisionSession }) {
  const { run, busy } = session;
  if (!run) return <DecisionWelcome onPick={session.loadPreset} />;
  if (busy) {
    return (
      <>
        <p className="oai:text-sm oai:text-muted-foreground" role="status">
          <span className="oai:motion-safe:animate-pulse">Deciding</span>
        </p>
        {Object.keys(run.request.questions).map((key) => (
          <Skeleton key={key} className="oai:h-40 oai:w-full oai:rounded-lg" />
        ))}
      </>
    );
  }
  if (run.error || !run.response) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertCircleIcon aria-hidden />
        <AlertTitle>The decision failed</AlertTitle>
        <AlertDescription>{run.error ?? 'The gateway sent no answer.'}</AlertDescription>
      </Alert>
    );
  }
  const response = run.response;
  const asked = run.request.questions;
  const answers = readAnswers(response.answers, Object.keys(asked));
  const diagnostics = readDiagnostics(response.diagnostics);
  return (
    <>
      {answers.length === 0 ? (
        <Alert variant="warning">
          <AlertCircleIcon aria-hidden />
          <AlertTitle>No answers</AlertTitle>
          <AlertDescription>The model returned no answers.</AlertDescription>
        </Alert>
      ) : (
        answers.map(({ key, answer }) => (
          <AnswerCard key={key} id={key} answer={answer} question={asked[key]} />
        ))
      )}
      {diagnostics.length > 0 ? <Diagnostics rows={diagnostics} label="Diagnostics" /> : null}
      <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-2 oai:px-1 oai:text-xs oai:text-muted-foreground">
        <Badge variant="outline">{response.model ?? run.request.model}</Badge>
        <span data-testid="decision-stats">{formatStats(run.ms ?? 0, response.usage)}</span>
        <CopyButton
          value={JSON.stringify(response, null, 2)}
          label="Copy response JSON"
          size="icon-xs"
        />
      </div>
    </>
  );
}

/** The chat footer's style: latency first, then token counts, joined by middots. */
function formatStats(ms: number, usage: DecisionResponse['usage']): string {
  const parts = [formatMs(ms)];
  if (typeof usage?.input_tokens === 'number') {
    parts.push(`${formatCount(usage.input_tokens)} input tokens`);
  }
  if (typeof usage?.output_tokens === 'number') {
    parts.push(`${formatCount(usage.output_tokens)} output tokens`);
  }
  return parts.join(' · ');
}

const TYPE_LABELS: Record<AnswerView['type'], string> = {
  choice: QUESTION_TYPES.choice.label,
  noul: QUESTION_TYPES.noul.label,
  score: QUESTION_TYPES.score.label,
  unknown: 'Answer',
};

function AnswerCard({
  id,
  answer,
  question,
}: {
  id: string;
  answer: DecisionAnswer;
  question: DecisionQuestion | undefined;
}) {
  const view = viewAnswer(answer, question?.type);
  const titleId = `dec-answer-${id}`;
  return (
    <article
      aria-labelledby={titleId}
      data-testid="decision-answer-card"
      className="oai:flex oai:flex-col oai:gap-4 oai:rounded-lg oai:border oai:bg-card oai:p-4"
    >
      <header className="oai:flex oai:items-start oai:justify-between oai:gap-4">
        <div className="oai:min-w-0 oai:space-y-1">
          <h3 id={titleId} className="oai:flex oai:items-center oai:gap-2 oai:text-sm oai:font-medium">
            <span className="oai:truncate oai:font-mono">{id}</span>
            <Badge variant="secondary" className="oai:font-normal">
              {TYPE_LABELS[view.type]}
            </Badge>
          </h3>
          {question?.instructions ? (
            <p className="oai:text-sm oai:text-pretty oai:text-muted-foreground">
              {question.instructions}
            </p>
          ) : null}
        </div>
        {view.confidence !== undefined ? (
          <div className="oai:shrink-0 oai:text-right">
            <p className="oai:text-lg oai:leading-6 oai:font-semibold oai:tabular-nums">
              {formatPercent(view.confidence)}
            </p>
            <p className="oai:text-xs oai:text-muted-foreground">confidence</p>
          </div>
        ) : null}
      </header>

      <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-2">
        <span className="oai:text-xs oai:text-muted-foreground">Answer</span>
        <Badge data-testid="decision-answer" className="oai:px-2.5 oai:py-1 oai:text-sm oai:tabular-nums">
          {view.badge}
        </Badge>
        {view.detail ? (
          <span data-testid="decision-detail" className="oai:text-sm oai:text-muted-foreground">
            {view.detail}
          </span>
        ) : null}
      </div>

      {view.bars.length > 0 ? (
        <ProbabilityBars bars={view.bars} ordinal={view.type === 'score'} />
      ) : null}
    </article>
  );
}

function ProbabilityBars({ bars, ordinal }: { bars: Bar[]; ordinal: boolean }) {
  return (
    <ul
      aria-label={ordinal ? 'Probabilities by level, lowest first' : 'Probabilities'}
      className="oai:flex oai:flex-col oai:gap-2"
    >
      {bars.map((bar, i) => {
        const percent = Math.min(100, Math.max(0, bar.p * 100));
        return (
          <li
            key={`${bar.label}-${i}`}
            data-winner={bar.winner || undefined}
            className="oai:grid oai:grid-cols-[minmax(0,9rem)_minmax(0,1fr)_3.75rem] oai:items-center oai:gap-3 oai:text-sm"
          >
            <span
              className={cn(
                'oai:truncate',
                bar.winner ? 'oai:font-medium oai:text-foreground' : 'oai:text-muted-foreground',
              )}
              title={bar.label}
            >
              {bar.label}
            </span>
            <span aria-hidden className="oai:h-2 oai:overflow-hidden oai:rounded-full oai:bg-muted">
              <span
                className={cn(
                  'oai:block oai:h-full oai:rounded-full oai:transition-[width] oai:duration-500',
                  bar.winner ? 'oai:bg-primary' : 'oai:bg-muted-foreground/35',
                )}
                // A sliver for tiny shares, so a listed option never looks like a missing bar.
                style={{ width: `${bar.p > 0 ? Math.max(percent, 1) : 0}%` }}
              />
            </span>
            <span
              className={cn(
                'oai:text-right oai:text-xs oai:tabular-nums',
                bar.winner ? 'oai:font-medium oai:text-foreground' : 'oai:text-muted-foreground',
              )}
            >
              {formatPercent(bar.p)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Diagnostics({ rows, label }: { rows: { key: string; text: string }[]; label: string }) {
  return (
    <Collapsible>
      <CollapsibleTrigger
        className={cn(
          'oai:group oai:flex oai:cursor-pointer oai:items-center oai:gap-1 oai:rounded-sm oai:text-xs oai:font-medium oai:text-muted-foreground oai:transition-colors oai:hover:text-foreground',
          focusRingClassName,
        )}
      >
        <ChevronDownIcon
          aria-hidden
          className="oai:size-3 oai:-rotate-90 oai:transition-transform oai:duration-200 oai:group-data-[state=open]:rotate-0"
        />
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <dl className="oai:mt-2 oai:grid oai:grid-cols-[auto_minmax(0,1fr)] oai:gap-x-3 oai:gap-y-1 oai:rounded-md oai:bg-muted/50 oai:p-2.5 oai:font-mono oai:text-xs">
          {rows.map((row) => (
            <div key={row.key} className="oai:contents">
              <dt className="oai:text-muted-foreground">{row.key}</dt>
              <dd className="oai:break-all">{row.text}</dd>
            </div>
          ))}
        </dl>
      </CollapsibleContent>
    </Collapsible>
  );
}

function DecisionWelcome({ onPick }: { onPick: (preset: DecisionPreset) => void }) {
  return (
    <EmptyState
      framed
      icon={<ListChecksIcon />}
      title="Ask for a decision"
      description="Describe a state, ask questions with fixed answers, and see how likely each answer is."
      className="oai:min-h-80"
      actions={
        <div className="oai:flex oai:max-w-xl oai:flex-wrap oai:justify-center oai:gap-2">
          {PRESETS.map((preset) => (
            <Button
              key={preset.title}
              type="button"
              variant="outline"
              size="sm"
              className="oai:rounded-full"
              title={preset.description}
              onClick={() => onPick(preset)}
            >
              {preset.title}
            </Button>
          ))}
        </div>
      }
    />
  );
}
