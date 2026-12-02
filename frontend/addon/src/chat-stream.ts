import type { ChatUsage } from './types';

export interface ChatChunk {
  /** Model name from the engine's response. For "auto" this is the model that answered. */
  model?: string;
  content?: string;
  usage?: ChatUsage;
}

interface CompletionPayload {
  model?: string;
  choices?: { delta?: { content?: string | null }; message?: { content?: string | null } }[];
  usage?: ChatUsage | null;
  error?: { message?: string };
}

function toChunk(payload: CompletionPayload): ChatChunk {
  // vLLM reports a failure that happens mid-stream as an ordinary event with an error object;
  // the HTTP status was already 200 by then.
  if (payload.error) throw new Error(payload.error.message || 'The engine reported an error.');
  const choice = payload.choices?.[0];
  const content = choice?.delta?.content ?? choice?.message?.content;
  return { model: payload.model, content: content ?? undefined, usage: payload.usage ?? undefined };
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
