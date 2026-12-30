import OpenAI from 'openai';
import * as config from './config.js';

const clients = new Map<string, OpenAI>();

function getClientForReviewer(): { client: OpenAI; model: string } {
  const baseURL = config.REVIEWER_API_BASE;
  const apiKey = config.REVIEWER_API_KEY;
  const model = config.REVIEWER_MODEL_NAME;

  const cacheKey = `${baseURL}|${apiKey}`;
  if (!clients.has(cacheKey)) {
    clients.set(cacheKey, new OpenAI({ baseURL, apiKey }));
  }

  return { client: clients.get(cacheKey)!, model };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCallResponse {
  content: string | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
}

export async function askLLMWithTools(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  signal?: AbortSignal,
  model?: string
): Promise<ToolCallResponse> {
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 10 * 60 * 1000);

  if (signal) {
    signal.addEventListener('abort', () => abortController.abort(), { once: true });
  }

  try {
    const openaiMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = messages.map(m => {
      if (m.role === 'tool') {
        return {
          role: 'tool' as const,
          tool_call_id: m.tool_call_id!,
          content: m.content ?? '',
        };
      }
      if (m.role === 'assistant' && m.tool_calls) {
        return {
          role: 'assistant' as const,
          content: m.content ?? null,
          tool_calls: m.tool_calls,
        };
      }
      return {
        role: m.role,
        content: m.content ?? '',
      };
    });

    const { client, model: defaultModel } = getClientForReviewer();
    const res = await client.chat.completions.create(
      {
        model: model ?? defaultModel,
        messages: openaiMessages,
        tools: tools.map(t => ({ type: 'function' as const, function: t.function })),
        tool_choice: 'auto',
      },
      { signal: abortController.signal }
    );
    const msg = res.choices[0]?.message;
    return {
      content: msg?.content ?? null,
      tool_calls: msg?.tool_calls
        ? msg.tool_calls.map(tc => ({
            id: tc.id,
            type: tc.type as 'function',
            function: { name: tc.function.name, arguments: tc.function.arguments },
          }))
        : undefined,
    };
  } finally {
    clearTimeout(timeout);
  }
}
