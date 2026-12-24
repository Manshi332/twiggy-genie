import { config } from "../config.js";

/**
 * Minimal OpenAI-compatible chat client with tool calling and streaming.
 * Works with Gemini (OpenAI-compat endpoint), Groq, OpenRouter, OpenAI… by changing env vars.
 * We avoid an agent framework on purpose: the loop is ~100 lines and every guardrail is visible.
 */
export interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string } }
export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
export interface ToolDef { type: "function"; function: { name: string; description?: string; parameters: unknown } }
export interface Usage { prompt_tokens: number; completion_tokens: number }
export interface LlmResult { content: string; tool_calls: ToolCall[]; usage: Usage }

/** The agent depends on this signature only, so tests can swap in a scripted fake model. */
export type Llm = (req: { messages: ChatMessage[]; tools: ToolDef[]; onText?: (delta: string) => void }) => Promise<LlmResult>;

export class LlmError extends Error {}

export const openAiCompatibleLlm: Llm = async ({ messages, tools, onText }) => {
  if (!config.llm.apiKey) throw new LlmError("LLM_API_KEY is not set. Add a Gemini, Groq or OpenRouter key to .env.");
  const body = {
    model: config.llm.model,
    messages,
    tools,
    tool_choice: "auto",
    temperature: 0.2,
    stream: true,
    stream_options: { include_usage: true },
  };
  let res: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.llm.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status !== 429 && res.status < 500) break;
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); // rate limited or provider hiccup
  }
  if (!res || !res.ok || !res.body) throw new LlmError(`LLM error ${res?.status}: ${(await res?.text())?.slice(0, 300)}`);

  let content = "";
  const calls: ToolCall[] = [];
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let json: any;
      try { json = JSON.parse(data); } catch { continue; }
      if (json.usage) {
        usage.prompt_tokens = json.usage.prompt_tokens ?? usage.prompt_tokens;
        usage.completion_tokens = json.usage.completion_tokens ?? usage.completion_tokens;
      }
      const delta = json.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) { content += delta.content; onText?.(delta.content); }
      for (const tc of delta.tool_calls ?? []) {
        // Providers stream tool calls in pieces keyed by index; some send each call whole.
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: tc.id ?? `call_${i}`, type: "function", function: { name: "", arguments: "" } };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].function.name += tc.function.name;
        if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
      }
    }
  }
  return { content, tool_calls: calls.filter(Boolean), usage };
};

export function costUsd(u: Usage) {
  return (u.prompt_tokens * config.llm.priceInPerM + u.completion_tokens * config.llm.priceOutPerM) / 1_000_000;
}
