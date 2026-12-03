import type { ChatUsage } from './types';

export interface ChatChunk {
  /** Model name from the engine's response. For "auto" this is the model that answered. */
  model?: string;
  content?: string;
  /** What the model thought before answering, when the engine separates it (a reasoning parser). */
  reasoning?: string;
  usage?: ChatUsage;
}

interface ChoicePart {
  content?: string | null;
  /** The older name of the field, which some servers still send. */
  reasoning_content?: string | null;
  reasoning?: string | null;
}

interface CompletionPayload {
  model?: string;
  choices?: { delta?: ChoicePart; message?: ChoicePart }[];
  usage?: ChatUsage | null;
  error?: { message?: string };
}

function toChunk(payload: CompletionPayload): ChatChunk {
  // vLLM reports a failure that happens mid-stream as an ordinary event with an error object;
  // the HTTP status was already 200 by then.
  if (payload.error) throw new Error(payload.error.message || 'The engine reported an error.');
  const choice = payload.choices?.[0];
  const part = choice?.delta ?? choice?.message;
  return {
    model: payload.model,
    content: part?.content ?? undefined,
    reasoning: part?.reasoning ?? part?.reasoning_content ?? undefined,
    usage: payload.usage ?? undefined,
  };
}

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/**
 * Splits a reply from an engine without a reasoning parser into thinking and answer. Chat
 * templates that open the <think> block in the prompt (Qwen3 with thinking on) leave only the
 * closing tag in the reply, so text before a lone </think> is thinking too. While a reply that
 * started with <think> is still streaming, all of it is thinking so far.
 */
export function splitThinking(text: string): { reasoning: string; content: string } {
  const close = text.indexOf(THINK_CLOSE);
  if (close >= 0) {
    const before = text.slice(0, close);
    const open = before.indexOf(THINK_OPEN);
    // A <think> block in the middle of an answer is quoted text, not thinking.
    if (open < 0 || before.slice(0, open).trim() === '') {
      return {
        reasoning: (open < 0 ? before : before.slice(open + THINK_OPEN.length)).trim(),
        content: text.slice(close + THINK_CLOSE.length).trimStart(),
      };
    }
  }
  const trimmed = text.trimStart();
  if (trimmed.startsWith(THINK_OPEN)) {
    return { reasoning: trimmed.slice(THINK_OPEN.length).trimStart(), content: '' };
  }
  return { reasoning: '', content: text };
}

/** Reads an OpenAI chat completion event stream, one chunk per `data:` event. */
export async function* readChatStream(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      // Events may arrive split across reads, so only complete lines are parsed.
      const lines = buffer.split(/\r?\n/);
      buffer = done ? '' : (lines.pop() ?? '');
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        if (data) yield toChunk(JSON.parse(data) as CompletionPayload);
      }
      if (done) return;
    }
  } finally {
    // Cancels the request if the caller stops reading early (Stop button, leaving the page).
    await reader.cancel().catch(() => undefined);
  }
}

/** Reads a non-streamed chat completion body. */
export async function readChatResponse(response: Response): Promise<ChatChunk> {
  return toChunk((await response.json()) as CompletionPayload);
}
