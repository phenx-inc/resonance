import { callControl } from "./control.js";
import { channelTypes, filterTypes, object } from "./eq.js";

const path = process.env.RESONANCE_SOCKET;
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const text = { type: "string" };

function fields(properties: Record<string, unknown>) {
  return { type: "object", additionalProperties: false, properties, required: Object.keys(properties) };
}

const tools = [
  {
    name: "get_current_eq", description: "Read the current headphone profile, EQ, and context revision.",
    inputSchema: fields({}), annotations: { readOnlyHint: true },
  },
  {
    name: "propose_track_eq",
    description: "Propose a small EQ change for the listener's requested sound. Pass only filter parameters and a brief rationale. Each band is limited to ±1 dB.",
    inputSchema: fields({
      expected_revision: text,
      rationale: { ...text, maxLength: 500 },
      filters: {
        type: "array", maxItems: 6, minItems: 1,
        items: fields({
          type: { enum: filterTypes },
          frequency_hz: { type: "number", minimum: 20, maximum: 20_000 },
          gain_db: { type: "number", minimum: -1, maximum: 1 },
          q: { type: "number", minimum: .3, maximum: 6 },
          enabled: { type: "boolean" },
          channels: { enum: channelTypes },
        }),
      },
    }),
  },
  {
    name: "apply_eq", description: "Request a temporary preview. The listener must approve the request in Resonance.",
    inputSchema: fields({ proposal_id: text, expected_revision: text, mode: { const: "preview" } }),
  },
  {
    name: "restore_reference", description: "Restore the listener's saved reference EQ.",
    inputSchema: fields({ expected_revision: text }),
  },
];

function emit(response: object) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...response }) + "\n");
}

let phase: "new" | "negotiated" | "ready" = "new";
async function receive(line: string) {
  let id: unknown = null;
  try {
    let request: Record<string, unknown>;
    try { request = object(JSON.parse(line)); } catch {
      emit({ id, error: { code: -32700, message: "Invalid JSON-RPC message." } });
      return;
    }
    if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      if ("method" in request) emit({ id, error: { code: -32600, message: "Invalid request." } });
      return;
    }
    if (!Object.hasOwn(request, "id")) {
      if (request.method === "notifications/initialized" && phase === "negotiated") phase = "ready";
      return;
    }
    id = request.id;
    if (typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id))) {
      emit({ id: null, error: { code: -32600, message: "Invalid request identifier." } });
      return;
    }
    switch (request.method) {
      case "initialize": {
        const version = object(request.params).protocolVersion;
        if (phase !== "new") {
          emit({ id, error: { code: -32600, message: "This MCP session is already initialized." } });
          return;
        }
        phase = "negotiated";
        emit({ id, result: {
          protocolVersion: typeof version === "string" && versions.includes(version) ? version : versions[0],
          capabilities: { tools: {} }, serverInfo: { name: "resonance", version: "0.1.0" },
        } });
        return;
      }
      case "ping":
        emit({ id, result: {} });
        return;
      case "tools/list":
      case "tools/call":
        if (phase !== "ready") {
          emit({ id, error: { code: -32002, message: "Initialize the MCP session first." } });
          return;
        }
        break;
      default:
        emit({ id, error: { code: -32601, message: "Method not found." } });
        return;
    }
    if (request.method === "tools/list") {
      emit({ id, result: { tools } });
      return;
    }
    const params = object(request.params);
    if (!tools.some(tool => tool.name === params.name)) {
      emit({ id, error: { code: -32602, message: "Unknown tool." } });
      return;
    }
    try {
      if (!path) throw new Error("Copy the MCP configuration from Resonance to get the local socket path.");
      const data = await callControl(path, { name: params.name, arguments: params.arguments ?? {} });
      emit({ id, result: { content: [{ type: "text", text: JSON.stringify(data) }] } });
    } catch (error) {
      emit({ id, result: { isError: true, content: [{ type: "text", text: (error as Error).message }] } });
    }
  } catch (error) {
    emit({ id, error: { code: -32602, message: (error as Error).message } });
  }
}

// Use newline-delimited JSON-RPC over stdio and keep diagnostics off stdout.
let partial = "";
let queue = Promise.resolve();
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  partial += chunk;
  const lines = partial.split("\n");
  partial = lines.pop() ?? "";
  if (Buffer.byteLength(partial) > 65_536) {
    process.stderr.write("MCP request too large.\n");
    process.exitCode = 1;
    break;
  }
  for (const line of lines) {
    if (!line.trim()) continue;
    if (Buffer.byteLength(line) > 65_536) {
      emit({ id: null, error: { code: -32600, message: "MCP request too large." } });
      continue;
    }
    queue = queue.then(() => receive(line));
  }
  await queue;
}
