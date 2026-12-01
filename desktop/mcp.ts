import { callControl } from "./control.js";
import { channelTypes, filterTypes, object, spaceRooms } from "./eq.js";

const path = process.env.RESONANCE_SOCKET;
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const text = { type: "string" };

function fields(properties: Record<string, unknown>) {
  return { type: "object", additionalProperties: false, properties, required: Object.keys(properties) };
}

const tools = [
  {
    name: "get_current_eq", description: "Read the current headphone profile, EQ, Space effect, and context revision.",
    inputSchema: fields({}), annotations: { readOnlyHint: true },
  },
  {
    name: "get_output_device", description: "Read the selected output, sample rate, and routing state.",
    inputSchema: fields({}), annotations: { readOnlyHint: true },
  },
  {
    name: "list_presets", description: "List built-in and saved EQ presets with their full filter bands, Space settings, net frequency curves, and the current reference preset.",
    inputSchema: fields({}), annotations: { readOnlyHint: true },
  },
  {
    name: "get_listening_context",
    description: "Read the shared now-playing or manually entered song title and artist, the current reference, headphone frequency-response signature, available presets with full curves, and recent blind listening trials for this headphone profile.",
    inputSchema: fields({}), annotations: { readOnlyHint: true },
  },
  {
    name: "recommend_preset",
    description: "Immediately preview an existing preset for temporary listening. The listener can save or end the preview in Resonance.",
    inputSchema: fields({ preset_id: text, expected_revision: text, rationale: { ...text, maxLength: 500 } }),
  },
  {
    name: "propose_track_eq",
    description: "Propose a delta EQ adjustment layered on top of the active preset (-18 to +12 dB per band, up to 12 bands; auto-preamp prevents clipping). Apply with apply_eq.",
    inputSchema: fields({
      expected_revision: text,
      rationale: { ...text, maxLength: 500 },
      filters: {
        type: "array", maxItems: 12, minItems: 1,
        items: fields({
          type: { enum: filterTypes },
          frequency_hz: { type: "number", minimum: 20, maximum: 20_000 },
          gain_db: { type: "number", minimum: -18, maximum: 12 },
          q: { type: "number", minimum: .3, maximum: 6 },
          enabled: { type: "boolean" },
          channels: { enum: channelTypes },
        }),
      },
    }),
  },
  {
    name: "propose_full_eq",
    description: "Propose a complete self-contained EQ curve that replaces the active preset's filters during preview (-18 to +12 dB per band, up to 16 bands). Apply with apply_eq.",
    inputSchema: fields({
      expected_revision: text,
      rationale: { ...text, maxLength: 500 },
      filters: {
        type: "array", maxItems: 16, minItems: 0,
        items: fields({
          type: { enum: filterTypes },
          frequency_hz: { type: "number", minimum: 20, maximum: 20_000 },
          gain_db: { type: "number", minimum: -18, maximum: 12 },
          q: { type: "number", minimum: .3, maximum: 6 },
          enabled: { type: "boolean" },
          channels: { enum: channelTypes },
        }),
      },
    }),
  },
  {
    name: "propose_space",
    description: "Propose room reverb for the current sound, including any active EQ preview. Use off with amount 0 to turn reverb off. Apply the proposal with apply_eq.",
    inputSchema: fields({
      expected_revision: text,
      room: { enum: Object.keys(spaceRooms) },
      amount: { type: "integer", minimum: 0, maximum: 100 },
      rationale: { ...text, maxLength: 500 },
    }),
  },
  {
    name: "apply_eq", description: "Immediately apply a validated EQ or Space adjustment as a temporary preview. The listener can compare, save, or end the preview in Resonance.",
    inputSchema: fields({ proposal_id: text, expected_revision: text, mode: { type: "string", enum: ["preview"] } }),
  },
  {
    name: "cancel_preview", description: "End the specified EQ preview or discard its unapplied proposal.",
    inputSchema: fields({ proposal_id: text, expected_revision: text }),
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
let negotiatedVersion = versions[0];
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
        negotiatedVersion = typeof version === "string" && versions.includes(version) ? version : versions[0];
        emit({ id, result: {
          protocolVersion: negotiatedVersion,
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
      const data = object(await callControl(path, { name: params.name, arguments: params.arguments ?? {} }));
      emit({ id, result: {
        content: [{ type: "text", text: JSON.stringify(data) }],
        ...(negotiatedVersion >= "2025-06-18" ? { structuredContent: data } : {}),
      } });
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
