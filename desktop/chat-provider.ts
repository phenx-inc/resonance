import { calculateCost, emptyUsage, type TokenUsage } from "./usage-cost.js";

export type Provider = "openai" | "claude";

export const providerNames = { openai: "OpenAI", claude: "Claude" } as const;

export interface ChatModel { id: string; label: string }
export interface ChatMessage { role: "user" | "assistant"; content: string }
export interface Citation { offset: number; url: string; title: string }
export interface SearchActivity { attempted: number; completed: number; queries: string[] }
export interface ChatReply { text: string; citations: Citation[]; webSearch: SearchActivity | null; usage: TokenUsage }

export interface ChatTool {
  name: string;
  description: string;
  schema: object;
}

interface Turn {
  provider: Provider;
  key: string;
  model: string;
  instructions: string;
  history: ChatMessage[];
  web: boolean;
  tools: ChatTool[];
  signal: AbortSignal;
  execute(name: unknown, input: unknown, sources: ReadonlySet<string>): Promise<string>;
}

type RecordValue = Record<string, unknown>;

const baseURLs = {
  openai: "https://api.openai.com/v1",
  claude: "https://api.anthropic.com/v1",
};

function records(input: unknown): RecordValue[] {
  return Array.isArray(input)
    ? input.filter(value => value && typeof value === "object" && !Array.isArray(value)) : [];
}

export function webURL(value: unknown) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      ? url.href : null;
  } catch {
    return null;
  }
}

function modelID(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,150}$/.test(value);
}

function dialogModel(provider: Provider, id: string) {
  if (provider === "claude") return /^claude-/.test(id) && !/(?:deprecated|retired|embedding)/i.test(id);
  return /^(?:gpt-[56](?:[.-]|$)|gpt-4\.1(?:-|$)|o[34](?:-|$)|ft:gpt-(?:5|4\.1))/.test(id) &&
    !/(?:audio|realtime|transcribe|tts|image|codex|search|deep-research|instruct|chat-latest)/i.test(id);
}

function collectSources(sources: Set<string>, results: unknown) {
  for (const result of records(results)) {
    const url = webURL(result.url);
    if (url) sources.add(url);
  }
}

export class ChatProvider {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  private async request(provider: Provider, key: string, path: string, signal: AbortSignal, payload?: object) {
    const name = providerNames[provider];
    const headers: Record<string, string> = provider === "openai"
      ? { Authorization: "Bearer " + key } : { "x-api-key": key, "anthropic-version": "2023-06-01" };
    if (payload) headers["Content-Type"] = "application/json";
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    let response: Response;
    try {
      response = await this.fetcher(baseURLs[provider] + path, {
        method: payload ? "POST" : "GET", headers, redirect: "error", signal: requestSignal,
        body: payload && JSON.stringify(payload),
      });
    } catch {
      signal.throwIfAborted();
      throw new Error(requestSignal.aborted ? name + " took too long to respond." : "Could not connect to " + name + ".");
    }
    if (!response.ok) {
      if (response.status === 401) throw new Error(name + " rejected the API key. Check it in Settings.");
      if (response.status === 403) throw new Error(name + " denied access. Check your API key, model, and web search permissions.");
      if (response.status === 429) throw new Error(name + " reached a rate or usage limit. Check your provider account.");
      if (response.status === 400 || response.status === 404) {
        throw new Error(name + " rejected the request. Check the selected model and whether it supports web search.");
      }
      throw new Error(name + " returned an error (HTTP " + response.status + ").");
    }
    try {
      const data: unknown = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
      return data as RecordValue;
    } catch {
      signal.throwIfAborted();
      throw new Error(name + " returned an unreadable response.");
    }
  }

  async models(provider: Provider, key: string, signal = AbortSignal.timeout(25_000)) {
    const data = await this.request(provider, key, provider === "claude" ? "/models?limit=100" : "/models", signal);
    const found = new Map<string, ChatModel>();
    for (const item of records(data.data)) {
      if (!modelID(item.id) || !dialogModel(provider, item.id) || item.lifecycle === "retired") continue;
      const label = typeof item.display_name === "string" ? item.display_name.slice(0, 120) : item.id;
      found.set(item.id, { id: item.id, label });
    }
    if (provider === "claude") return [...found.values()].slice(0, 80);
    return [...found.values()].sort((a, b) => {
      const snapshot = (id: string) => /-\d{4}-\d{2}-\d{2}$/.test(id);
      return Number(snapshot(a.id)) - Number(snapshot(b.id)) ||
        b.id.localeCompare(a.id, undefined, { numeric: true });
    }).slice(0, 80);
  }

  run(turn: Turn): Promise<ChatReply> {
    return turn.provider === "openai" ? this.openai(turn) : this.claude(turn);
  }

  private async openai(turn: Turn): Promise<ChatReply> {
    const input: object[] = [...turn.history];
    const tools: object[] = turn.tools.map(tool => ({
      type: "function", name: tool.name, description: tool.description, parameters: tool.schema, strict: false,
    }));
    if (turn.web) tools.push({ type: "web_search" });
    const answer = new Reply(turn.web);
    const sources = new Set<string>();
    for (let round = 0; round < 8; round++) {
      turn.signal.throwIfAborted();
      const data = await this.request("openai", turn.key, "/responses", turn.signal, {
        model: turn.model, instructions: turn.instructions, input, tools, store: false,
        include: ["reasoning.encrypted_content", ...(turn.web ? ["web_search_call.action.sources"] : [])],
        parallel_tool_calls: false, max_output_tokens: 4096,
        ...(turn.web ? { max_tool_calls: 4 } : {}),
      });
      answer.recordUsage("openai", turn.model, data.usage);
      const output = records(data.output);
      const calls = output.filter(item => item.type === "function_call" && typeof item.call_id === "string");
      for (const item of output) {
        if (item.type !== "web_search_call") continue;
        const action = item.action as RecordValue | undefined;
        answer.search(item.id, item.status === "completed", action?.queries ?? action?.query);
        collectSources(sources, action?.sources);
      }
      for (const message of output.filter(item => item.type === "message")) {
        for (const block of records(message.content)) {
          if (block.type === "output_text") {
            answer.add(block.text, records(block.annotations), true);
            collectSources(sources, block.annotations);
          }
          if (block.type === "refusal") answer.add(block.refusal, [], true);
        }
      }
      if (!calls.length || data.status === "incomplete") return answer.finish("OpenAI", data.status === "incomplete");
      // The complete output, including encrypted reasoning, accompanies the local tool results.
      input.push(...output.map(({ created_by: _createdBy, ...item }) => item));
      for (const call of calls.slice(0, 12)) {
        let args: unknown;
        try { args = typeof call.arguments === "string" ? JSON.parse(call.arguments) : undefined; } catch { /* invalid JSON */ }
        const result = args === undefined ? '{"error":"Invalid tool arguments."}' : await turn.execute(call.name, args, sources);
        input.push({ type: "function_call_output", call_id: call.call_id, output: result });
      }
    }
    return answer.finish("OpenAI", true);
  }

  private async claude(turn: Turn): Promise<ChatReply> {
    const messages: object[] = [...turn.history];
    const tools: object[] = turn.tools.map(tool => ({
      name: tool.name, description: tool.description, input_schema: tool.schema,
    }));
    if (turn.web) tools.push({ type: "web_search_20250305", name: "web_search", max_uses: 4 });
    const answer = new Reply(turn.web);
    const sources = new Set<string>();
    for (let round = 0; round < 8; round++) {
      turn.signal.throwIfAborted();
      const data = await this.request("claude", turn.key, "/messages", turn.signal, {
        model: turn.model, system: turn.instructions, messages, tools, max_tokens: 4096,
      });
      answer.recordUsage("claude", turn.model, data.usage);
      const content = records(data.content);
      for (const block of content) {
        if (block.type === "text") {
          answer.add(block.text, records(block.citations), false);
          collectSources(sources, block.citations);
        }
        if (block.type === "server_tool_use" && block.name === "web_search") {
          answer.search(block.id, false, (block.input as RecordValue | undefined)?.query);
        }
        if (block.type === "web_search_tool_result") {
          answer.search(block.tool_use_id, Array.isArray(block.content));
          collectSources(sources, block.content);
        }
      }
      const calls = content.filter(block => block.type === "tool_use" && typeof block.id === "string");
      if (!calls.length && data.stop_reason !== "pause_turn") {
        return answer.finish("Claude", data.stop_reason === "max_tokens");
      }
      messages.push({ role: "assistant", content });
      if (calls.length) {
        const results = [];
        for (const call of calls.slice(0, 12)) {
          results.push({ type: "tool_result", tool_use_id: call.id, content: await turn.execute(call.name, call.input, sources) });
        }
        messages.push({ role: "user", content: results });
      }
    }
    return answer.finish("Claude", true);
  }
}

class Reply {
  private text = "";
  private citations: Citation[] = [];
  private searches = new Map<string, boolean>();
  private queries = new Set<string>();
  private usage: TokenUsage = emptyUsage();

  constructor(private readonly web: boolean) {}

  recordUsage(provider: Provider, model: string, raw: unknown) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const data = raw as RecordValue;
    const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    const output = num(data.output_tokens);
    let uncachedInput = 0, cachedInput = 0;
    if (provider === "openai") {
      const totalInput = num(data.input_tokens);
      const details = data.input_tokens_details as RecordValue | undefined;
      cachedInput = Math.min(totalInput, num(details?.cached_tokens));
      uncachedInput = Math.max(0, totalInput - cachedInput);
    } else {
      uncachedInput = num(data.input_tokens) + num(data.cache_creation_input_tokens);
      cachedInput = num(data.cache_read_input_tokens);
    }
    const totalInput = uncachedInput + cachedInput;
    const { costUsd, estimated } = calculateCost(provider, model, uncachedInput, cachedInput, output);
    this.usage = {
      inputTokens: this.usage.inputTokens + totalInput,
      cachedInputTokens: this.usage.cachedInputTokens + cachedInput,
      outputTokens: this.usage.outputTokens + output,
      calls: this.usage.calls + 1,
      costUsd: this.usage.costUsd + costUsd,
      estimated: this.usage.estimated || estimated,
    };
  }

  search(id: unknown, complete: boolean, input?: unknown) {
    if (typeof id !== "string") return;
    this.searches.set(id, complete || this.searches.get(id) === true);
    for (const query of Array.isArray(input) ? input : [input]) {
      if (typeof query === "string" && query.trim() && this.queries.size < 10) {
        this.queries.add(query.trim().slice(0, 240));
      }
    }
  }

  add(value: unknown, sources: RecordValue[], inlineOffsets: boolean) {
    if (typeof value !== "string" || !value.trim()) return;
    const separator = this.text ? "\n\n" : "";
    const start = this.text.length + separator.length;
    this.text += separator + value;
    for (const source of sources) {
      const url = webURL(source.url);
      if (!url || this.citations.length >= 30) continue;
      const offset = inlineOffsets && typeof source.end_index === "number"
        ? Math.max(0, Math.min(value.length, source.end_index)) : value.length;
      const title = typeof source.title === "string" ? source.title.trim().slice(0, 200) : "";
      this.citations.push({ offset: start + offset, url, title: title || new URL(url).hostname });
    }
  }

  finish(provider: string, incomplete: boolean): ChatReply {
    if (!this.text && !incomplete) throw new Error(provider + " returned no reply.");
    const suffix = incomplete ? (this.text ? "\n\n" : "") + "The response reached its limit. Send a follow-up to continue." : "";
    const webSearch = this.web ? {
      attempted: this.searches.size, completed: [...this.searches.values()].filter(Boolean).length,
      queries: [...this.queries],
    } : null;
    return { text: this.text + suffix, citations: this.citations, webSearch, usage: this.usage };
  }
}
