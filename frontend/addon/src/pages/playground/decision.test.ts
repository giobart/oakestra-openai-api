import { describe, expect, it } from 'vitest';

import { deployment, model } from '../../../test/backend';
import type { Deployment, Model } from '../../types';
import {
  buildDecisionRequest,
  confidenceShare,
  emptyQuestion,
  formatPercent,
  hasErrors,
  modelChoices,
  nextQuestionKey,
  parseMode,
  parseState,
  readAnswers,
  readDiagnostics,
  readLegend,
  validateDecision,
  viewAnswer,
  type DecisionDraft,
  type QuestionDraft,
} from './decision';

describe('parseMode', () => {
  it('reads decision and falls back to chat for anything else', () => {
    expect(parseMode('decision')).toBe('decision');
    expect(parseMode('chat')).toBe('chat');
    expect(parseMode('')).toBe('chat');
    expect(parseMode(null)).toBe('chat');
    expect(parseMode('Decision')).toBe('chat');
  });
});

describe('modelChoices', () => {
  const ready = (name: string): Deployment => ({ ...deployment, model_name: name, state: 'ready', error: '' });
  const chatModel: Model = { ...model, name: 'chatty', capabilities: ['chat'] };
  const both: Model = { ...model, name: 'qwen3', capabilities: ['chat', 'decisions'] };
  const judge: Model = { ...model, name: 'judge', auto: false, capabilities: ['decisions'] };
  const models = [chatModel, both, judge];
  const deployments = [ready('chatty'), ready('qwen3'), ready('judge'), { ...ready('idle'), state: 'starting' as const }];

  it('keeps only ready models that serve the capability', () => {
    expect(modelChoices(deployments, models, 'chat')).toEqual(['auto', 'chatty', 'qwen3']);
    expect(modelChoices(deployments, models, 'decisions')).toEqual(['auto', 'judge', 'qwen3']);
  });

  it('offers auto only when a ready auto model has the capability', () => {
    const onlyJudge = [ready('chatty'), ready('judge')];
    expect(modelChoices(onlyJudge, models, 'decisions')).toEqual(['judge']);
    expect(modelChoices(onlyJudge, models, 'chat')).toEqual(['auto', 'chatty']);
  });

  it('treats a model without capabilities as chat only', () => {
    const legacy = { ...model, name: 'old' } as Partial<Model> as Model;
    delete (legacy as Partial<Model>).capabilities;
    expect(modelChoices([ready('old')], [legacy], 'chat')).toEqual(['auto', 'old']);
    expect(modelChoices([ready('old')], [legacy], 'decisions')).toEqual([]);
  });
});

describe('parseState', () => {
  it('sends text as it is and JSON as a value', () => {
    expect(parseState('  a ticket  ')).toEqual({ ok: true, value: 'a ticket' });
    expect(parseState('{"a": 1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseState(' [1, 2]')).toEqual({ ok: true, value: [1, 2] });
  });

  it('reports JSON that does not parse', () => {
    const parsed = parseState('{"a": ');
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.error).toMatch(/^Not valid JSON/);
  });
});

const question = (overrides: Partial<QuestionDraft> = {}): QuestionDraft => ({
  id: 1,
  key: 'q1',
  type: 'choice',
  instructions: 'Which team?',
  options: [],
  yesWhen: '',
  noWhen: '',
  levels: '',
  ...overrides,
});

const option = (id: number, name: string, description = '') => ({ id, name, description });

const draft = (overrides: Partial<DecisionDraft> = {}): DecisionDraft => ({
  model: '',
  state: '{"subject": "Locked out"}',
  instructions: '  Triage tickets. ',
  questions: [
    question({
      key: ' team ',
      instructions: ' Which team? ',
      options: [option(1, ' billing ', ' Invoices '), option(2, 'auth'), option(3, '', '')],
    }),
    question({ id: 2, key: 'loss', type: 'noul', instructions: 'Data loss?', yesWhen: ' Data is gone ' }),
    question({ id: 3, key: 'open', type: 'noul', instructions: 'Open?' }),
    question({ id: 4, key: 'urgency', type: 'score', instructions: 'Urgency?', levels: 'low\n\n high \n' }),
  ],
  ...overrides,
});

describe('buildDecisionRequest', () => {
  it('sends questions keyed by id with criteria shaped per type', () => {
    expect(buildDecisionRequest(draft(), 'auto')).toEqual({
      model: 'auto',
      state: { subject: 'Locked out' },
      instructions: 'Triage tickets.',
      questions: {
        team: {
          type: 'choice',
          instructions: 'Which team?',
          criteria: { billing: 'Invoices', auth: null },
        },
        loss: { type: 'noul', instructions: 'Data loss?', criteria: { true: 'Data is gone' } },
        open: { type: 'noul', instructions: 'Open?', criteria: null },
        urgency: { type: 'score', instructions: 'Urgency?', criteria: ['low', 'high'] },
      },
    });
  });

  it('leaves out empty instructions and sends unparsable JSON as text for the preview', () => {
    const req = buildDecisionRequest(draft({ instructions: ' ', state: '{oops' }), 'm');
    expect(req).not.toHaveProperty('instructions');
    expect(req.state).toBe('{oops');
  });
});

describe('validateDecision', () => {
  it('accepts a complete form', () => {
    expect(hasErrors(validateDecision(draft()))).toBe(false);
  });

  it('names every missing piece', () => {
    const errors = validateDecision(
      draft({
        state: '{bad',
        questions: [
          question({ id: 7, key: 'a', instructions: '', options: [option(1, '', '')] }),
          question({ id: 8, key: 'a', type: 'score', instructions: 'Urgency?', levels: 'low' }),
          question({ id: 9, key: '9lives', options: [option(2, '', 'no name')] }),
          question({ id: 10, key: '', options: [option(3, 'x'), option(4, 'x')] }),
        ],
      }),
    );
    expect(errors.state).toMatch(/Not valid JSON/);
    expect(errors.instructions[7]).toBe('Enter the question.');
    expect(errors.criteria[7]).toBe('Add at least one option.');
    expect(errors.key[7]).toBeUndefined();
    expect(errors.key[8]).toBe('Another question has this id.');
    expect(errors.criteria[8]).toBe('Enter at least 2 levels, one per line.');
    expect(errors.key[9]).toMatch(/^Start with a letter/);
    expect(errors.criteria[9]).toBe('Every option needs a name.');
    expect(errors.key[10]).toBe('Enter an id.');
    expect(errors.criteria[10]).toBe('Option names must differ.');
    expect(validateDecision(draft({ state: ' ', questions: [] }))).toMatchObject({
      state: 'Enter the state to decide on.',
      questions: 'Add at least one question.',
    });
  });

  it('numbers new questions with the first free id', () => {
    expect(nextQuestionKey([])).toBe('q1');
    expect(nextQuestionKey(['q1', 'q3'])).toBe('q2');
    expect(emptyQuestion(['q1', 'q2']).key).toBe('q3');
  });
});

describe('readAnswers', () => {
  it('keeps the order of the questions asked, then any others', () => {
    const answers = readAnswers({ b: { type: 'noul' }, extra: { type: 'choice' }, a: { type: 'score' }, bad: 3 }, ['a', 'b', 'gone']);
    expect(answers.map((a) => a.key)).toEqual(['a', 'b', 'extra']);
  });

  it('gives nothing for shapes it does not know', () => {
    expect(readAnswers(undefined)).toEqual([]);
    expect(readAnswers([{ type: 'choice' }])).toEqual([]);
    expect(readAnswers('x')).toEqual([]);
  });
});

describe('viewAnswer', () => {
  it('shows a choice with bars sorted and the choice marked', () => {
    const view = viewAnswer({
      type: 'choice',
      choice: 'billing',
      probabilities: { shipping: 0.01, billing: 0.97, security: 0.02 },
      confidence: 0.95,
    });
    expect(view).toMatchObject({ type: 'choice', badge: 'billing', confidence: 0.95 });
    expect(view.bars.map((b) => [b.label, b.winner])).toEqual([
      ['billing', true],
      ['security', false],
      ['shipping', false],
    ]);
  });

  it('turns the probability of yes into Yes or No', () => {
    const no = viewAnswer({ type: 'noul', noul: 0.02, probabilities: { no: 0.98, yes: 0.02 } });
    expect(no).toMatchObject({ badge: 'No', detail: '2% probability of yes' });
    expect(no.bars.map((b) => [b.label, b.winner])).toEqual([
      ['yes', false],
      ['no', true],
    ]);
    expect(viewAnswer({ type: 'noul', noul: 0.5, probabilities: {} }).badge).toBe('Yes');
    // Without the number, the yes entry stands in for it.
    expect(viewAnswer({ type: 'noul', probabilities: { yes: 0.7, no: 0.3 } }).badge).toBe('Yes');
  });

  it('shows the expected level with its nearest name and keeps the levels in order', () => {
    const view = viewAnswer({
      type: 'score',
      score: 0.6,
      legend: { 0: 'calm', 1: 'annoyed', 2: 'furious' },
      probabilities: { 2: 0.1, 0: 0.5, 1: 0.4 },
    });
    expect(view).toMatchObject({ badge: '0.6', detail: 'closest to annoyed' });
    expect(view.bars.map((b) => [b.label, b.p, b.winner])).toEqual([
      ['calm', 0.5, false],
      ['annoyed', 0.4, true],
      ['furious', 0.1, false],
    ]);
    expect(viewAnswer({ type: 'score', score: 0.2, legend: ['calm', 'annoyed'] }).detail).toBe('closest to calm');
  });

  it('works out the expected level when the score is missing', () => {
    const view = viewAnswer({ type: 'score', probabilities: { 0: 0.5, 1: 0.5 } });
    expect(view).toMatchObject({ badge: '0.5' });
  });

  it('falls back to the question type, and survives anything else', () => {
    expect(viewAnswer({ choice: 'a', probabilities: { a: 1 } }, 'choice').badge).toBe('a');
    const odd = viewAnswer({ type: 'mystery' as never, probabilities: [1, 2], score: 'x', confidence: 'high' });
    expect(odd).toMatchObject({ type: 'unknown', badge: '-', bars: [] });
    expect(odd.confidence).toBeUndefined();
    expect(viewAnswer({ type: 'score', score: 'high' }).badge).toBe('-');
    expect(viewAnswer({ type: 'noul', noul: 'yes' }).badge).toBe('-');
  });
});

describe('formatting', () => {
  it('reads diagnostics of any type', () => {
    expect(readDiagnostics({ label_mass: 0.98765, argmax_is_label: true, extra: [1] })).toEqual([
      { key: 'label_mass', text: '0.9877' },
      { key: 'argmax_is_label', text: 'yes' },
      { key: 'extra', text: '[1]' },
    ]);
    expect(readDiagnostics([1, 2])).toEqual([]);
  });

  it('reads legends as maps or lists', () => {
    expect([...readLegend({ 0: 'low', 1: 'high', x: 'skip' })]).toEqual([
      [0, 'low'],
      [1, 'high'],
    ]);
    expect([...readLegend(['low', 'high'])]).toEqual([
      [0, 'low'],
      [1, 'high'],
    ]);
    expect(readLegend('nope').size).toBe(0);
  });

  it('formats shares and confidences', () => {
    expect(formatPercent(0.873)).toBe('87.3%');
    expect(formatPercent(1)).toBe('100%');
    expect(formatPercent(0.0004)).toBe('<0.1%');
    expect(formatPercent(0)).toBe('0%');
    expect(confidenceShare(0.4)).toBe(0.4);
    expect(confidenceShare(87)).toBe(0.87);
    expect(confidenceShare(-1)).toBe(0);
  });
});
