import { splitLines } from '../../lib';
import type {
  Capability,
  DecisionAnswer,
  DecisionQuestion,
  DecisionQuestionType,
  DecisionRequest,
  Deployment,
  Model,
} from '../../types';

export type PlaygroundMode = 'chat' | 'decision';

/** The `?mode=` search param; anything unknown is the chat, so old links keep working. */
export const parseMode = (value: string | null): PlaygroundMode =>
  value === 'decision' ? 'decision' : 'chat';

export const MODE_CAPABILITY: Record<PlaygroundMode, Capability> = {
  chat: 'chat',
  decision: 'decisions',
};

/** A backend from before capabilities existed sends none, and those models only serve chat. */
export const capabilitiesOf = (model: Pick<Model, 'capabilities'> | undefined): Capability[] =>
  model?.capabilities?.length ? model.capabilities : ['chat'];

/**
 * Ready models that serve `capability`, sorted by name, with "auto" first if any of them is
 * eligible for it. The gateway routes auto per capability, so offering it for a capability no
 * ready auto model has would only produce a 503.
 */
export function modelChoices(
  deployments: readonly Deployment[],
  models: readonly Model[],
  capability: Capability,
): string[] {
  const byName = new Map(models.map((m) => [m.name, m]));
  const serves = (name: string) => capabilitiesOf(byName.get(name)).includes(capability);
  const ready = new Set(
    deployments.filter((d) => d.state === 'ready' && serves(d.model_name)).map((d) => d.model_name),
  );
  const names = [...ready].sort();
  const auto = models.some((m) => m.auto && ready.has(m.name));
  return auto ? ['auto', ...names] : names;
}

export type ParsedState = { ok: true; value: string | object } | { ok: false; error: string };

/**
 * Text that starts like JSON is sent as JSON, so the model gets structured state; a typo there
 * is reported instead of silently sending the text as a string.
 */
export function parseState(text: string): ParsedState {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return { ok: true, value: trimmed };
  try {
    return { ok: true, value: JSON.parse(trimmed) as object };
  } catch (err) {
    return { ok: false, error: `Not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export interface OptionDraft {
  /** Stable across edits and removals, for React keys and field ids. */
  id: number;
  name: string;
  description: string;
}

/**
 * One question as the form edits it. Every type's criteria are kept, so switching the type back
 * and forth does not throw away what was typed.
 */
export interface QuestionDraft {
  id: number;
  /** The id the question is sent and answered under. */
  key: string;
  type: DecisionQuestionType;
  instructions: string;
  options: OptionDraft[];
  yesWhen: string;
  noWhen: string;
  /** Score levels, one per line, lowest first. */
  levels: string;
}

export interface DecisionDraft {
  model: string;
  state: string;
  instructions: string;
  questions: QuestionDraft[];
}

export const QUESTION_TYPES: Record<DecisionQuestionType, { label: string; description: string }> = {
  choice: { label: 'Choice', description: 'Pick one of the options' },
  noul: { label: 'Yes / no', description: 'Answer yes or no' },
  score: { label: 'Score', description: 'Place it on an ordered scale' },
};

/** Keeps ids usable as JSON keys in any client and readable in the result cards. */
export const QUESTION_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

let nextId = 1;
const newId = (): number => nextId++;

export const emptyOption = (): OptionDraft => ({ id: newId(), name: '', description: '' });

/** The first free q1, q2, ... so a new question never collides with one the user renamed. */
export function nextQuestionKey(taken: readonly string[]): string {
  for (let n = 1; ; n++) if (!taken.includes(`q${n}`)) return `q${n}`;
}

export const emptyQuestion = (taken: readonly string[] = []): QuestionDraft => ({
  id: newId(),
  key: nextQuestionKey(taken),
  type: 'choice',
  instructions: '',
  options: [emptyOption(), emptyOption()],
  yesWhen: '',
  noWhen: '',
  levels: '',
});

export const emptyDraft = (): DecisionDraft => ({
  model: '',
  state: '',
  instructions: '',
  questions: [emptyQuestion()],
});

/** Rows without a name or description are blank lines in the editor, not options. */
const filledOptions = (q: QuestionDraft) =>
  q.options.filter((o) => o.name.trim() || o.description.trim());

function toQuestion(q: QuestionDraft): DecisionQuestion {
  const instructions = q.instructions.trim();
  if (q.type === 'choice') {
    const criteria: Record<string, string | null> = {};
    for (const o of filledOptions(q)) criteria[o.name.trim()] = o.description.trim() || null;
    return { type: 'choice', instructions, criteria };
  }
  if (q.type === 'noul') {
    const criteria: { true?: string; false?: string } = {};
    if (q.yesWhen.trim()) criteria.true = q.yesWhen.trim();
    if (q.noWhen.trim()) criteria.false = q.noWhen.trim();
    return { type: 'noul', instructions, criteria: Object.keys(criteria).length ? criteria : null };
  }
  return { type: 'score', instructions, criteria: splitLines(q.levels) };
}

/**
 * The request as the form describes it. State that does not parse yet goes out as text, so the
 * preview still shows something while the user is typing; `validateDecision` stops the real run.
 * A repeated question id keeps the last question, as JSON would.
 */
export function buildDecisionRequest(draft: DecisionDraft, model: string): DecisionRequest {
  const parsed = parseState(draft.state);
  const questions: Record<string, DecisionQuestion> = {};
  for (const q of draft.questions) questions[q.key.trim()] = toQuestion(q);
  const req: DecisionRequest = {
    model,
    state: parsed.ok ? parsed.value : draft.state.trim(),
    questions,
  };
  if (draft.instructions.trim()) req.instructions = draft.instructions.trim();
  return req;
}

export interface DecisionErrors {
  state?: string;
  questions?: string;
  /** Each keyed by the question's draft id. */
  key: Record<number, string>;
  instructions: Record<number, string>;
  criteria: Record<number, string>;
}

export function validateDecision(draft: DecisionDraft): DecisionErrors {
  const errors: DecisionErrors = { key: {}, instructions: {}, criteria: {} };
  const parsed = parseState(draft.state);
  if (!draft.state.trim()) errors.state = 'Enter the state to decide on.';
  else if (!parsed.ok) errors.state = parsed.error;
  if (draft.questions.length === 0) errors.questions = 'Add at least one question.';

  const keys = draft.questions.map((q) => q.key.trim());
  for (const [i, q] of draft.questions.entries()) {
    const key = keys[i]!;
    if (!key) errors.key[q.id] = 'Enter an id.';
    else if (!QUESTION_KEY.test(key))
      errors.key[q.id] = "Start with a letter or '_', then letters, digits, '_' or '-'.";
    else if (keys.indexOf(key) !== i) errors.key[q.id] = 'Another question has this id.';

    if (!q.instructions.trim()) errors.instructions[q.id] = 'Enter the question.';

    if (q.type === 'choice') {
      const options = filledOptions(q);
      const names = options.map((o) => o.name.trim());
      if (options.length === 0) errors.criteria[q.id] = 'Add at least one option.';
      else if (names.some((n) => !n)) errors.criteria[q.id] = 'Every option needs a name.';
      else if (new Set(names).size !== names.length)
        errors.criteria[q.id] = 'Option names must differ.';
    } else if (q.type === 'score' && splitLines(q.levels).length < 2) {
      errors.criteria[q.id] = 'Enter at least 2 levels, one per line.';
    }
  }
  return errors;
}

export const hasErrors = (errors: DecisionErrors): boolean =>
  !!errors.state ||
  !!errors.questions ||
  [errors.key, errors.instructions, errors.criteria].some((m) => Object.keys(m).length > 0);

export interface Probability {
  label: string;
  p: number;
}

/**
 * A probabilities map as label and share, in the engine's order. Non-numeric values are
 * skipped; anything that is not an object gives nothing.
 */
export function readProbabilities(value: unknown): Probability[] {
  if (!isRecord(value)) return [];
  return Object.entries(value)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
    .map(([label, p]) => ({ label, p }));
}

/** Highest first; ties by label so the order does not flicker between identical runs. */
export const sortProbabilities = (entries: readonly Probability[]): Probability[] =>
  [...entries].sort((a, b) => b.p - a.p || a.label.localeCompare(b.label));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** The answers in the order the questions were asked, then any the request did not name. */
export function readAnswers(
  value: unknown,
  order: readonly string[] = [],
): { key: string; answer: DecisionAnswer }[] {
  if (!isRecord(value)) return [];
  const keys = [...order.filter((k) => k in value), ...Object.keys(value).filter((k) => !order.includes(k))];
  return keys.filter((k) => isRecord(value[k])).map((key) => ({ key, answer: value[key] as DecisionAnswer }));
}

/** Score legend as level index to name; a list counts from 0. */
export function readLegend(value: unknown): Map<number, string> {
  const legend = new Map<number, string>();
  const entries = Array.isArray(value)
    ? value.map((name, i) => [String(i), name] as const)
    : isRecord(value)
      ? Object.entries(value)
      : [];
  for (const [index, name] of entries) {
    const i = Number(index);
    if (Number.isInteger(i) && (typeof name === 'string' || typeof name === 'number')) {
      legend.set(i, String(name));
    }
  }
  return legend;
}

export interface Bar extends Probability {
  winner: boolean;
}

/** What a result card shows for one answer, whatever its type. */
export interface AnswerView {
  type: DecisionQuestionType | 'unknown';
  /** The answer in a word or number: the option, Yes or No, or the expected level. */
  badge: string;
  /** A line under the badge, e.g. the probability of yes or the nearest level. */
  detail?: string;
  bars: Bar[];
  confidence?: number;
}

const mark = (bars: Probability[], winner: string | undefined): Bar[] =>
  bars.map((b) => ({ ...b, winner: b.label === winner }));

/**
 * Turns an answer into a card's content. The type comes from the answer, or from the question
 * that was asked when the answer leaves it out; unknown types get their probabilities as they
 * are.
 */
export function viewAnswer(answer: DecisionAnswer, askedType?: DecisionQuestionType): AnswerView {
  const type = answer.type && answer.type in QUESTION_TYPES ? answer.type : askedType;
  const probabilities = readProbabilities(answer.probabilities);
  const confidence = num(answer.confidence);
  const view = { confidence: confidence === undefined ? undefined : confidenceShare(confidence) };

  if (type === 'choice') {
    const sorted = sortProbabilities(probabilities);
    const chosen = typeof answer.choice === 'string' ? answer.choice : sorted[0]?.label;
    const winner = sorted.some((b) => b.label === chosen) ? chosen : sorted[0]?.label;
    return { ...view, type, badge: chosen ?? '-', bars: mark(sorted, winner) };
  }

  if (type === 'noul') {
    const lookup = (name: string) => probabilities.find((b) => b.label.toLowerCase() === name)?.p;
    const yes = num(answer.noul) ?? lookup('yes') ?? lookup('true');
    // Yes first and no second reads like the question; other labels follow as sent.
    const rank = (label: string) => ['yes', 'true', 'no', 'false'].indexOf(label.toLowerCase());
    const bars = [...probabilities].sort(
      (a, b) => (rank(a.label) + 5) % 5 - (rank(b.label) + 5) % 5,
    );
    if (yes === undefined) {
      const top = sortProbabilities(probabilities)[0]?.label;
      return { ...view, type, badge: top ?? '-', bars: mark(bars, top) };
    }
    const isYes = yes >= 0.5;
    const winner = bars.find((b) => rank(b.label) >= 0 && rank(b.label) < 2 === isYes)?.label;
    return {
      ...view,
      type,
      badge: isYes ? 'Yes' : 'No',
      detail: `${formatPercent(confidenceShare(yes))} probability of yes`,
      bars: mark(bars, winner),
    };
  }

  if (type === 'score') {
    const legend = readLegend(answer.legend);
    const index = (label: string) => (/^\d+$/.test(label) ? Number(label) : undefined);
    // Levels are ordinal, so the bars stay in level order instead of by probability.
    const levels = [...probabilities].sort(
      (a, b) => (index(a.label) ?? Infinity) - (index(b.label) ?? Infinity),
    );
    const expected =
      num(answer.score) ??
      (levels.length && levels.every((b) => index(b.label) !== undefined)
        ? levels.reduce((sum, b) => sum + index(b.label)! * b.p, 0)
        : undefined);
    const known = [...new Set([...legend.keys(), ...levels.map((b) => index(b.label)).filter((i) => i !== undefined)])];
    const nearest =
      expected === undefined || known.length === 0
        ? undefined
        : known.reduce((best, i) => (Math.abs(i - expected) < Math.abs(best - expected) ? i : best));
    const name = (i: number | undefined) => (i === undefined ? undefined : (legend.get(i) ?? String(i)));
    const bars = levels.map((b) => ({
      label: name(index(b.label)) ?? b.label,
      p: b.p,
      winner: nearest !== undefined && index(b.label) === nearest,
    }));
    return {
      ...view,
      type,
      badge: expected === undefined ? '-' : formatNumber(expected),
      detail: nearest === undefined ? undefined : `closest to ${name(nearest)}`,
      bars,
    };
  }

  const sorted = sortProbabilities(probabilities);
  return { ...view, type: 'unknown', badge: sorted[0]?.label ?? '-', bars: mark(sorted, sorted[0]?.label) };
}

/** Diagnostics rows, any keys the engine sends, in its order. */
export function readDiagnostics(value: unknown): { key: string; text: string }[] {
  if (!isRecord(value)) return [];
  return Object.entries(value).map(([key, v]) => ({ key, text: display(v) }));
}

/** Up to two decimals, without trailing zeros: 0.6, 1.25, 2. */
const formatNumber = (n: number): string => String(Math.round(n * 100) / 100);

/** A value from an undocumented field, readable whatever its type. */
export function display(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/0+$/, '');
  }
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '-';
  return JSON.stringify(value);
}

/** 0.873 as "87.3%" and 1 as "100%", with "<0.1%" for a share that would otherwise read as zero. */
export function formatPercent(share: number): string {
  const percent = share * 100;
  if (percent > 0 && percent < 0.1) return '<0.1%';
  return `${percent.toFixed(1).replace(/\.0$/, '')}%`;
}

/** A confidence given as a share or as a percentage, as a share. */
export const confidenceShare = (value: number): number =>
  Math.min(1, Math.max(0, value > 1 ? value / 100 : value));

interface PresetQuestion {
  key: string;
  type: DecisionQuestionType;
  instructions: string;
  options?: [name: string, description: string][];
  yesWhen?: string;
  noWhen?: string;
  levels?: string[];
}

export interface DecisionPreset {
  title: string;
  description: string;
  state: string;
  instructions: string;
  questions: PresetQuestion[];
}

export const PRESETS: DecisionPreset[] = [
  {
    title: 'Triage a support ticket',
    description: 'Route it to a team, rate its urgency and check for data loss',
    state: JSON.stringify(
      {
        subject: 'Cannot sign in after the password reset',
        body: 'Since resetting my password this morning every login fails with "invalid token". Our whole team is locked out and we have a release today.',
        customer_tier: 'enterprise',
      },
      null,
      2,
    ),
    instructions: 'You triage incoming support tickets for a SaaS product.',
    questions: [
      {
        key: 'team',
        type: 'choice',
        instructions: 'Which team should handle this ticket?',
        options: [
          ['billing', 'Invoices, payments and plans'],
          ['authentication', 'Sign-in, passwords and single sign-on'],
          ['infrastructure', 'Outages, errors and performance'],
          ['product', ''],
        ],
      },
      {
        key: 'urgency',
        type: 'score',
        instructions: 'How urgent is this ticket?',
        levels: ['low', 'medium', 'high', 'critical'],
      },
      {
        key: 'data_loss',
        type: 'noul',
        instructions: 'Does the customer report losing data?',
        yesWhen: 'Data is missing, deleted or corrupted',
      },
    ],
  },
  {
    title: 'Moderate a review',
    description: 'Judge the tone and check for contact details',
    state:
      'The battery died after two days and support never answered. Write to jane.doe@example.com if you want the details. Avoid this shop.',
    instructions: '',
    questions: [
      {
        key: 'tone',
        type: 'score',
        instructions: 'How upset is the reviewer?',
        levels: ['calm', 'annoyed', 'furious'],
      },
      {
        key: 'contact',
        type: 'noul',
        instructions: 'Does the review contain personal contact details?',
        yesWhen: 'It contains a phone number, email address or street address',
        noWhen: 'It names no way to reach a person',
      },
    ],
  },
];

export function draftFromPreset(preset: DecisionPreset, model: string): DecisionDraft {
  return {
    model,
    state: preset.state,
    instructions: preset.instructions,
    questions: preset.questions.map((q) => ({
      id: newId(),
      key: q.key,
      type: q.type,
      instructions: q.instructions,
      options: q.options?.map(([name, description]) => ({ id: newId(), name, description })) ?? [
        emptyOption(),
        emptyOption(),
      ],
      yesWhen: q.yesWhen ?? '',
      noWhen: q.noWhen ?? '',
      levels: q.levels?.join('\n') ?? '',
    })),
  };
}
