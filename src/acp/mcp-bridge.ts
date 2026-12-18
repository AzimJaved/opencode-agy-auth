import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Ajv, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { STILL_RUNNING_TEXT } from "./constants";
import { stripToolSummary } from "./stream-map";
import { toolSignature } from "./tool-signature";

export type JSONSchema7 = Record<string, unknown>;

export interface BridgeToolDef {
  name: string;
  description?: string;
  inputSchema: JSONSchema7;
}

export interface BridgeCall {
  /** ACP toolCallId. */
  callId: string;
  toolName: string;
  input: unknown;
}

export type ToolImage = { data: string; mimeType: string };
/** An OpenCode tool result as agy sees it: text plus optional base64 images. */
export type ToolOutcome = { text: string; isError: boolean; images?: ToolImage[] };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

interface Entry {
  callId: string;
  toolName: string;
  canon: string;
  claimed: boolean;
  timedOut: boolean;
  early?: ToolOutcome;
  settle?: (outcome: ToolOutcome) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class PendingTools {
  private readonly entries = new Map<string, Entry>();
  private late: Array<{ callId: string; outcome: ToolOutcome }> = [];

  constructor(
    private readonly opts: {
      softTimeoutMs: number | null;
      /** Called when the MCP client claims an expected call (agy's tools/call arrived). */
      onClaim?: (callId: string) => void;
    },
  ) {}

  get size(): number {
    return this.entries.size;
  }

  has(callId: string): boolean {
    return this.entries.has(callId);
  }

  expect(call: BridgeCall): void {
    this.entries.set(call.callId, {
      callId: call.callId,
      toolName: call.toolName,
      canon: canonical(stripToolSummary(call.input)),
      claimed: false,
      timedOut: false,
    });
  }

  /** Match ACP and MCP by exact normalized input, FIFO for identical calls. */
  private find(toolName: string, input: unknown): Entry | undefined {
    const canon = canonical(stripToolSummary(input));
    for (const entry of this.entries.values()) {
      if (entry.claimed || entry.toolName !== toolName) continue;
      if (entry.canon === canon) return entry;
    }
  }

  claim(toolName: string, input: unknown): Promise<ToolOutcome> {
    const entry = this.find(toolName, input);
    if (!entry) {
      return Promise.resolve({ text: `No pending OpenCode tool call for ${toolName}`, isError: true });
    }
    entry.claimed = true;
    this.opts.onClaim?.(entry.callId);
    if (entry.early) {
      this.entries.delete(entry.callId);
      return Promise.resolve(entry.early);
    }
    return new Promise<ToolOutcome>((resolve) => {
      entry.settle = resolve;
      const ms = this.opts.softTimeoutMs;
      if (ms !== null) {
        entry.timer = setTimeout(() => {
          entry.timer = undefined;
          entry.timedOut = true;
          entry.settle = undefined;
          resolve({ text: STILL_RUNNING_TEXT, isError: false });
        }, ms);
      }
    });
  }

  /** Removes an expected call that agy abandoned before ever parking or claiming it. */
  drop(callId: string): boolean {
    const entry = this.entries.get(callId);
    if (!entry || entry.claimed) return false;
    this.entries.delete(callId);
    return true;
  }

  resolve(callId: string, outcome: ToolOutcome): boolean {
    const entry = this.entries.get(callId);
    if (!entry) return false;
    if (entry.timedOut) {
      this.entries.delete(callId);
      this.late.push({ callId, outcome });
      return true;
    }
    if (entry.settle) {
      if (entry.timer) clearTimeout(entry.timer);
      this.entries.delete(callId);
      entry.settle(outcome);
      return true;
    }
    entry.early = outcome;
    return true;
  }

  rejectAll(text: string): void {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.settle?.({ text, isError: true });
    }
  }

  takeLateResults(): Array<{ callId: string; outcome: ToolOutcome }> {
    const out = this.late;
    this.late = [];
    return out;
  }

  requeueLateResults(items: Array<{ callId: string; outcome: ToolOutcome }>): void {
    if (items.length > 0) this.late.unshift(...items);
  }
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const prefix = "Bearer ";
  if (!header?.startsWith(prefix)) return false;
  const given = Buffer.from(header.slice(prefix.length));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

function errorResult(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

export class McpBridge {
  private clientSeen = false;
  private waiters: Array<(connected: boolean) => void> = [];
  private closed = false;
  private current: { mcp: Server; transport: StreamableHTTPServerTransport };
  private http!: HttpServer;
  url = "";

  private constructor(
    readonly token: string,
    readonly callError: (name: string, input: unknown) => string | undefined,
    private readonly makePair: (onList: () => void) => { mcp: Server; transport: StreamableHTTPServerTransport },
    private readonly log: ((msg: string) => void) | undefined,
  ) {
    this.current = makePair(() => this.markClient());
  }

  static async start(opts: {
    tools: BridgeToolDef[];
    pending: PendingTools;
    log?: (msg: string) => void;
  }): Promise<McpBridge> {
    const { tools, pending, log } = opts;
    const options = { strict: false, strictSchema: true, addUsedSchema: false, ownProperties: true, allErrors: true };
    const ajv = addFormats(new Ajv(options));
    const draft2020 = addFormats(new Ajv2020(options));
    const validators = new Map<string, ValidateFunction>();
    for (const tool of tools) {
      try {
        const schema = tool.inputSchema;
        const compiler = schema.$schema === "https://json-schema.org/draft/2020-12/schema" ? draft2020 : ajv;
        const validate = compiler.compile(schema);
        if ("$async" in validate) throw new Error("async schemas are not supported");
        validators.set(tool.name, validate);
      } catch (error) {
        log?.(
          `schema for tool ${tool.name} could not be compiled, refusing calls: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const callError = (name: string, input: unknown): string | undefined => {
      const validate = validators.get(name);
      if (!validate) return `Unknown or unsupported OpenCode tool: ${name}`;
      if (!input || typeof input !== "object" || Array.isArray(input) || !validate(input)) {
        const detail = ajv.errorsText(validate.errors);
        log?.(`invalid input for ${name}: ${detail}`);
        const sig = toolSignature(tools.find((t) => t.name === name)!);
        const hint = sig === name ? "" : `. Expected arguments: ${sig}`;
        return `Invalid input for OpenCode tool ${name}: ${detail}${hint}`;
      }
    };

    const makePair = (onList: () => void) => {
      const mcp = new Server({ name: "opencode-bridge", version: "1.0.0" }, { capabilities: { tools: {} } });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomBytes(16).toString("hex"),
        enableJsonResponse: true,
      });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => {
        onList();
        return {
          tools: tools.map((t) => ({
            name: t.name,
            ...(t.description === undefined ? {} : { description: t.description }),
            inputSchema: t.inputSchema as { type: "object"; [k: string]: unknown },
          })),
        };
      });
      mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
        const name = request.params.name;
        const input = stripToolSummary(request.params.arguments ?? {});
        const error = callError(name, input);
        if (error) return errorResult(error);
        const outcome = await pending.claim(name, input);
        return {
          content: [
            { type: "text" as const, text: outcome.text },
            ...(outcome.images ?? []).map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
          ],
          ...(outcome.isError ? { isError: true } : {}),
        };
      });
      return { mcp, transport };
    };

    const token = randomBytes(32).toString("hex");
    const bridge = new McpBridge(token, callError, makePair, log);
    await bridge.current.mcp.connect(bridge.current.transport);
    bridge.http = createServer((req, res) => {
      void bridge.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      bridge.http.once("error", reject);
      bridge.http.listen(0, "127.0.0.1", () => resolve());
    });
    bridge.url = `http://127.0.0.1:${(bridge.http.address() as AddressInfo).port}/mcp`;
    return bridge;
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!tokenMatches(req.headers.authorization, this.token)) {
      res.writeHead(401, { "Content-Type": "text/plain" }).end("Unauthorized");
      return;
    }
    try {
      let parsed: unknown;
      if (req.method === "POST") {
        try {
          parsed = JSON.parse(await this.readBody(req));
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" }).end("Invalid JSON");
          return;
        }
        const messages = Array.isArray(parsed) ? parsed : [parsed];
        if (messages.some((m) => isInitializeRequest(m)) && this.current.transport.sessionId !== undefined) {
          const old = this.current;
          this.current = this.makePair(() => this.markClient());
          await this.current.mcp.connect(this.current.transport);
          this.log?.("MCP client re-initialized; replaced transport");
          void old.mcp.close().catch(() => {});
        }
      }
      await this.current.transport.handleRequest(req, res, parsed);
    } catch (error) {
      this.log?.(`bridge request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) res.writeHead(500).end();
    }
  }

  private markClient(): void {
    this.clientSeen = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake(true);
  }

  waitForClient(timeoutMs: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.clientSeen) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const wake = (connected: boolean) => {
        clearTimeout(timer);
        resolve(connected);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== wake);
        resolve(false);
      }, timeoutMs);
      this.waiters.push(wake);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake(false);
    await this.current.mcp.close().catch(() => {});
    await new Promise<void>((resolve) => {
      this.http.close(() => resolve());
      this.http.closeAllConnections();
    });
  }
}
