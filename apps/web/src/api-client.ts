/** HTTP client for API server operations. */
import { createParser } from "eventsource-parser";
import type {
  ApprovalVerdict,
  ApprovalVerdictSpan,
  ThreadState,
  TriggerDef,
  AppSettings,
  AppSettingsPatch,
  AttachmentMeta,
  EvidenceEntry,
  ModelCatalogStatus,
  ProviderAuthMethod,
  ProviderFieldOption,
  InterruptOnPolicy,
  CreateLocalFolderInput,
  LocalFolder,
  LocalFolderBrowseResult,
  LocalFolderList,
  GraphSpec,
  ListedGraph,
  Todo,
  TodoAssignment,
  TodoCreateInput,
  TodoPatch,
  PushConfig,
  PushSubscriptionUpsert,
  PushSubscriptionView,
} from "@pizza-bot/core";
import type { ResumeCommand, ThreadStateValues } from "@pizza-bot/core";
import {
  ASSISTANT_ID,
  parseGraphRef,
  threadStateWireSchema,
  type ThreadStateWire,
} from "@pizza-bot/core";
import type { PluginLoadStatus } from "@pizza-bot/plugin-api";

export interface ApiClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

const SSE_IDLE_TIMEOUT_MS = 45_000;
const SSE_CONNECT_TIMEOUT_MS = 10_000;
const STATUS_REQUEST_TIMEOUT_MS = 10_000;

/** Consistent error for any non-2xx server response. */
export class ApiError extends Error {
  constructor(
    readonly action: string,
    readonly status: number,
    readonly statusText: string,
    readonly detail?: string,
    readonly code?: string,
  ) {
    super(`${action} failed: ${status} ${detail ?? statusText}`);
    this.name = "ApiError";
  }

  /** The server's own sentence for a rejected request; the full message otherwise. */
  get userMessage(): string {
    // Routes put either a machine code (`origin_not_allowed`) or a sentence in the body;
    // only a sentence reads on its own, and 5xx details are not written for users.
    const sentence = this.detail && /\s/.test(this.detail.trim()) ? this.detail.trim() : undefined;
    return this.status >= 400 && this.status < 500 && sentence ? sentence : this.message;
  }
}

/** Text for a form or toast, or undefined when the thrown value is not an error. */
export function errorMessage(err: unknown): string | undefined {
  if (err instanceof ApiError) return err.userMessage;
  return err instanceof Error ? err.message : undefined;
}

interface RequestInitLike {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  keepalive?: boolean;
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly doFetch: typeof fetch;

  constructor(opts: ApiClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.headers = opts.headers ?? {};
    // Browser fetch requires a global receiver; an unbound reference can throw
    // "Illegal invocation". Custom fetch implementations retain their receiver.
    this.doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * The single request path: encodes JSON bodies, forwards auth headers, and
   * throws {@link ApiError} on any non-2xx so a failure is never mistaken for an
   * empty-but-successful response.
   */
  private async send(action: string, path: string, init: RequestInitLike = {}): Promise<Response> {
    const isForm = init.body instanceof FormData;
    const headers: Record<string, string> = {
      ...(init.body !== undefined && !isForm ? { "content-type": "application/json" } : {}),
      ...this.headers,
      ...init.headers,
    };
    const res = await this.doFetch(`${this.baseUrl}${path}`, {
      method: init.method,
      headers,
      body:
        init.body === undefined
          ? undefined
          : isForm
            ? (init.body as FormData)
            : JSON.stringify(init.body),
      ...(init.keepalive ? { keepalive: true } : {}),
    });
    if (!res.ok) throw await apiError(action, res);
    return res;
  }

  private async json<T>(action: string, path: string, init?: RequestInitLike): Promise<T> {
    return (await (await this.send(action, path, init)).json()) as T;
  }

  /** 404 resolves to undefined (absent resource); any other failure throws. */
  private async optional<T>(
    action: string,
    path: string,
    timeoutMs?: number,
  ): Promise<T | undefined> {
    const url = `${this.baseUrl}${path}`;
    const init = { headers: this.headers };
    const res =
      timeoutMs === undefined
        ? await this.doFetch(url, init)
        : await fetchWithTimeout(this.doFetch, url, init, timeoutMs);
    if (res.status === 404) return undefined;
    if (!res.ok) throw await apiError(action, res);
    return (await res.json()) as T;
  }

  async getState(threadId: string, checkpointId?: string): Promise<ThreadState> {
    const q = checkpointId ? `?checkpoint_id=${encodeURIComponent(checkpointId)}` : "";
    const res = await this.send("get state", `/threads/${encodeURIComponent(threadId)}/state${q}`);
    return fromWireState(decode(threadStateWireSchema, await res.json(), "getState"));
  }

  /** Resumes a paused thread without attaching a stream; a client watching the thread joins the run. */
  async respond(threadId: string, response: ResumeCommand): Promise<void> {
    const { interruptId, ...answer } = response;
    await this.send("answer", `/threads/${encodeURIComponent(threadId)}/runs`, {
      method: "POST",
      body: {
        assistant_id: ASSISTANT_ID,
        command: { resume: { [interruptId]: answer } },
        multitask_strategy: "enqueue",
        stream_subgraphs: true,
      },
    });
  }

  /** Cancels the thread's running runs, waiting for each to stop. */
  async stopRun(threadId: string): Promise<void> {
    const thread = `/threads/${encodeURIComponent(threadId)}`;
    const running = await this.json<Array<{ run_id: string }>>(
      "list runs",
      `${thread}/runs?status=running&select=run_id`,
    );
    await Promise.all(
      running.map((run) =>
        this.send("stop run", `${thread}/runs/${encodeURIComponent(run.run_id)}/cancel?wait=1`, { method: "POST" }),
      ),
    );
  }

  async listThreads(): Promise<ThreadInfo[]> {
    return this.json("list threads", "/threads/list");
  }

  async createThread(threadId: string, folderId?: string, agentId?: string): Promise<void> {
    const metadata = {
      ...(folderId ? { folder_id: folderId } : {}),
      ...(agentId ? { agent_id: agentId } : {}),
    };
    await this.send("create thread", "/threads", {
      method: "POST",
      body: {
        thread_id: threadId,
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      },
    });
  }

  async listFolders(): Promise<FolderInfo[]> {
    return this.json("list folders", "/folders");
  }

  async createFolder(name: string): Promise<FolderInfo> {
    return this.json("create folder", "/folders", {
      method: "POST",
      body: { name },
    });
  }

  async renameFolder(folderId: string, name: string): Promise<FolderInfo> {
    return this.json("rename folder", `/folders/${encodeURIComponent(folderId)}`, {
      method: "PATCH",
      body: { name },
    });
  }

  async deleteFolder(folderId: string): Promise<boolean> {
    return deletedFlag(
      await this.json("delete folder", `/folders/${encodeURIComponent(folderId)}`, {
        method: "DELETE",
      }),
    );
  }

  async listTodos(): Promise<Todo[]> {
    return this.json("list todos", "/todos");
  }

  async createTodo(input: TodoCreateInput): Promise<Todo> {
    return this.json("create todo", "/todos", { method: "POST", body: input });
  }

  async getTodo(todoId: string): Promise<Todo> {
    return this.json("read todo", `/todos/${encodeURIComponent(todoId)}`);
  }

  async updateTodo(todoId: string, patch: TodoPatch & TodoAssignment): Promise<Todo> {
    return this.json("update todo", `/todos/${encodeURIComponent(todoId)}`, {
      method: "PATCH",
      body: patch,
    });
  }

  async deleteTodo(todoId: string): Promise<boolean> {
    return deletedFlag(
      await this.json("delete todo", `/todos/${encodeURIComponent(todoId)}`, {
        method: "DELETE",
      }),
    );
  }

  async commentOnTodo(todoId: string, text: string): Promise<Todo> {
    return this.json("comment on todo", `/todos/${encodeURIComponent(todoId)}/comments`, {
      method: "POST",
      body: { text },
    });
  }

  async getPushConfig(): Promise<PushConfig> {
    return this.json("read push configuration", "/push");
  }

  /** Without preferences this registers or refreshes the device and returns its stored ones. */
  async savePushSubscription(input: PushSubscriptionUpsert): Promise<PushSubscriptionView> {
    return this.json("save push subscription", "/push/subscription", { method: "PUT", body: input });
  }

  async removePushSubscription(endpoint: string): Promise<void> {
    await this.send("remove push subscription", "/push/subscription/remove", {
      method: "POST",
      body: { endpoint },
    });
  }

  async sendTestPush(endpoint: string): Promise<void> {
    await this.send("send test notification", "/push/subscription/test", {
      method: "POST",
      body: { endpoint },
    });
  }

  async watchThreadChanges(
    signal: AbortSignal,
    handlers: { onReady: () => void; onChange: () => void },
  ): Promise<void> {
    const res = await fetchWithTimeout(
      this.doFetch,
      `${this.baseUrl}/threads/events`,
      {
        headers: { accept: "text/event-stream", ...this.headers },
      },
      SSE_CONNECT_TIMEOUT_MS,
      signal,
    );
    if (!res.ok) throw await apiError("watch thread changes", res);
    if (!res.body) throw new Error("watch thread changes failed: response has no body");

    const parser = createParser({
      maxBufferSize: 64 * 1024,
      onEvent: (event) => {
        if (event.event === "ready") handlers.onReady();
        else if (event.event === "changed") handlers.onChange();
      },
    });
    await consumeSseBody(res.body, signal, (chunk) => parser.feed(chunk));
  }

  /** Returns undefined only when the server has no status yet (404). */
  async getStatus(): Promise<StatusInfo | undefined> {
    return this.optional(
      "get status",
      "/status",
      STATUS_REQUEST_TIMEOUT_MS,
    );
  }

  async listLogs(query: LogQueryParams = {}): Promise<LogQueryResult> {
    return this.json("list logs", `/logs${logQuerySuffix(query, true)}`);
  }

  async downloadLogs(query: LogQueryParams = {}): Promise<Blob> {
    return (await this.send("download logs", `/logs/download${logQuerySuffix(query, false)}`)).blob();
  }

  async clearLogs(): Promise<{ deleted: number }> {
    return this.json("clear logs", "/logs", { method: "DELETE" });
  }

  async listModels(refresh = false): Promise<ModelsInfo> {
    const query = new URLSearchParams();
    if (refresh) query.set("refresh", "true");
    return this.json("list models", `/models${query.size > 0 ? `?${query}` : ""}`);
  }

  async listTools(): Promise<ToolCatalogInfo> {
    return this.json("list tools", "/tools");
  }

  async listSkills(): Promise<SkillCatalogInfo> {
    return this.json("list skills", "/skills");
  }

  /** Returns undefined for unknown IDs. */
  async getSkill(id: string): Promise<SkillBundle | undefined> {
    return this.optional("get skill", `/skills/${encodeURIComponent(id)}`);
  }

  async createSkill(bundle: SkillBundle): Promise<SkillBundle> {
    return this.json("create skill", "/skills", { method: "POST", body: bundle });
  }

  /** Imports a Markdown or ZIP skill file as a custom skill. */
  async importSkill(file: File): Promise<SkillBundle> {
    const form = new FormData();
    form.set("file", file);
    return this.json("import skill", "/skills/import", { method: "POST", body: form });
  }

  /** Replaces the complete bundle except its immutable ID. */
  async updateSkill(id: string, bundle: SkillBundle): Promise<SkillBundle> {
    return this.json("update skill", `/skills/${encodeURIComponent(id)}`, { method: "PATCH", body: bundle });
  }

  async setSkillEnabled(id: string, enabled: boolean): Promise<SkillCatalogEntryInfo> {
    return this.json("update skill enablement", `/skills/${encodeURIComponent(id)}/enabled`, {
      method: "PUT",
      body: { enabled },
    });
  }

  async deleteSkill(id: string): Promise<boolean> {
    return deletedFlag(await this.json("delete skill", `/skills/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }

  /** Drafts a skill from a natural-language description. */
  async generateSkill(prompt: string): Promise<SkillDraft> {
    return this.json("generate skill", "/skills/generate", { method: "POST", body: { prompt } });
  }

  async listAgents(): Promise<AgentCatalogInfo> {
    return this.json("list agents", "/agents");
  }

  async getAgentMemory(id: string): Promise<AgentMemory> {
    return this.json("read agent notes", `/agents/${encodeURIComponent(id)}/memory`);
  }

  async setAgentMemory(id: string, content: string): Promise<AgentMemory> {
    return this.json("save agent notes", `/agents/${encodeURIComponent(id)}/memory`, {
      method: "PUT",
      body: { content },
    });
  }

  async getAgent(id: string): Promise<AgentDefinition | undefined> {
    return this.optional("get agent", `/agents/${encodeURIComponent(id)}`);
  }

  async createAgent(definition: AgentDefinition): Promise<AgentDefinition> {
    return this.json("create agent", "/agents", { method: "POST", body: definition });
  }

  async updateAgent(id: string, definition: AgentDefinition): Promise<AgentDefinition> {
    return this.json("update agent", `/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: definition });
  }

  async setAgentEnabled(id: string, enabled: boolean): Promise<AgentCatalogEntryInfo> {
    return this.json("update agent enablement", `/agents/${encodeURIComponent(id)}/enabled`, {
      method: "PUT",
      body: { enabled },
    });
  }

  async deleteAgent(id: string): Promise<boolean> {
    return deletedFlag(await this.json("delete agent", `/agents/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }

  /** Drafts an agent, with tools chosen from the connected catalog. */
  async generateAgent(prompt: string): Promise<AgentDraft> {
    return this.json("generate agent", "/agents/generate", { method: "POST", body: { prompt } });
  }

  async listMcpServers(): Promise<McpServerRow[]> {
    return (await this.json<{ servers: McpServerRow[] }>("list mcp servers", "/mcp-servers")).servers;
  }

  /** Returns undefined for plugin or unknown IDs. */
  async getMcpServer(id: string): Promise<McpServerDoc | undefined> {
    return this.optional("get mcp server", `/mcp-servers/${encodeURIComponent(id)}`);
  }

  async listMcpServerTools(id: string): Promise<McpToolInfo[]> {
    return (
      await this.json<{ tools: McpToolInfo[] }>(
        "list mcp server tools",
        `/mcp-servers/${encodeURIComponent(id)}/tools`,
      )
    ).tools;
  }

  /** Returns after reconnection completes. */
  async createMcpServer(id: string, entry: McpServerEntryWire): Promise<McpServerRow> {
    return this.json("create mcp server", "/mcp-servers", { method: "POST", body: { id, ...entry } });
  }

  async updateMcpServer(id: string, entry: McpServerEntryWire): Promise<McpServerRow> {
    return this.json("update mcp server", `/mcp-servers/${encodeURIComponent(id)}`, { method: "PATCH", body: entry });
  }

  async setMcpServerEnabled(id: string, enabled: boolean): Promise<McpServerRow> {
    return this.json("update MCP server enablement", `/mcp-servers/${encodeURIComponent(id)}/enabled`, {
      method: "PUT",
      body: { enabled },
    });
  }

  async reconnectMcpServer(id: string): Promise<McpServerRow> {
    return this.json(
      "reconnect MCP server",
      `/mcp-servers/${encodeURIComponent(id)}/reconnect`,
      { method: "POST" },
    );
  }

  async deleteMcpServer(id: string): Promise<boolean> {
    return deletedFlag(
      await this.json("delete mcp server", `/mcp-servers/${encodeURIComponent(id)}`, { method: "DELETE" }),
    );
  }

  async listPlugins(): Promise<PluginInfo[]> {
    return (await this.json<PluginsResponse>("list plugins", "/plugins")).plugins;
  }

  /** Installs a plugin ZIP into the writable install dir and reloads it live. */
  async importPlugin(file: File): Promise<{ name: string }> {
    const form = new FormData();
    form.set("file", file);
    return this.json("import plugin", "/plugins/import", { method: "POST", body: form });
  }

  /** Removes a user-installed plugin. Shipped and external plugins are not removable. */
  async deletePlugin(name: string): Promise<boolean> {
    return deletedFlag(
      await this.json("delete plugin", `/plugins/${encodeURIComponent(name)}`, { method: "DELETE" }),
    );
  }

  async refreshPlugin(name: string): Promise<void> {
    await this.send(
      "refresh plugin",
      `/plugins/${encodeURIComponent(name)}/refresh`,
      { method: "POST" },
    );
  }

  async listMemories(): Promise<MemoryInfo[]> {
    return (await this.json<{ memories: MemoryInfo[] }>("list memories", "/memories")).memories;
  }

  /** Returns undefined for unknown IDs. */
  async getMemory(id: string): Promise<MemoryDoc | undefined> {
    return this.optional("get memory", `/memories/${encodeURIComponent(id)}`);
  }

  async createMemory(id: string, content: string): Promise<MemoryDoc> {
    return this.json("create memory", "/memories", { method: "POST", body: { id, content } });
  }

  async updateMemory(id: string, content: string): Promise<MemoryDoc> {
    return this.json("update memory", `/memories/${encodeURIComponent(id)}`, { method: "PUT", body: { content } });
  }

  async deleteMemory(id: string): Promise<boolean> {
    return deletedFlag(await this.json("delete memory", `/memories/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }

  async listTriggers(): Promise<TriggerDef[]> {
    return this.json("list triggers", "/triggers");
  }

  /** Returns undefined for missing triggers. */
  async getTrigger(id: string): Promise<TriggerDef | undefined> {
    return this.optional("get trigger", `/triggers/${encodeURIComponent(id)}`);
  }

  /** The server schedules the trigger before responding. */
  async createTrigger(def: Partial<TriggerDef>): Promise<TriggerDef> {
    return this.json("create trigger", "/triggers", { method: "POST", body: def });
  }

  /** Reschedules before responding. */
  async updateTrigger(id: string, patch: Partial<TriggerDef>): Promise<TriggerDef> {
    return this.json("update trigger", `/triggers/${encodeURIComponent(id)}`, { method: "PATCH", body: patch });
  }

  async deleteTrigger(id: string): Promise<boolean> {
    return deletedFlag(await this.json("delete trigger", `/triggers/${encodeURIComponent(id)}`, { method: "DELETE" }));
  }

  /** Uses the local authenticated path and deliberately omits the webhook secret. */
  async runTrigger(id: string): Promise<{ runId: string; threadId: string; status: string }> {
    return toRunIds(
      await this.json("run trigger", `/triggers/${encodeURIComponent(id)}/run`, { method: "POST", body: {} }),
    );
  }

  async listGraphs(): Promise<GraphListing> {
    return this.json("list graphs", "/graphs");
  }

  /** The spec a run started with, which later edits to the graph do not change. */
  async getThreadGraph(threadId: string): Promise<GraphSpec | undefined> {
    return this.optional("get run graph", `/threads/${encodeURIComponent(threadId)}/graph`);
  }

  /** Replaces any user graph saved under the spec's id; plugin graphs are read-only. */
  async saveGraph(spec: GraphSpec): Promise<GraphSpec> {
    return this.json("save graph", userGraphPath(spec.id), { method: "PUT", body: spec });
  }

  /** Saves only under a free id; refused (409) when a graph already holds it. */
  async createGraph(spec: GraphSpec): Promise<GraphSpec> {
    assertUserGraph(spec.id);
    return this.json("create graph", "/graphs", { method: "POST", body: spec });
  }

  /** Refused (409) while a trigger targets the graph. */
  async deleteGraph(id: string): Promise<boolean> {
    return deletedFlag(await this.json("delete graph", userGraphPath(id), { method: "DELETE" }));
  }

  /** Drafts a graph from a description; a draft the model could not make valid carries its errors. */
  async generateGraph(prompt: string): Promise<GraphDraft> {
    return this.json("generate graph", "/graphs/generate", { method: "POST", body: { prompt } });
  }

  async listGraphRuns(id: string): Promise<ThreadInfo[]> {
    return this.json("list graph runs", `${graphPath(id)}/runs`);
  }

  async startGraphRun(
    id: string,
    input: Record<string, unknown> = {},
  ): Promise<{ threadId: string; runId: string }> {
    const res = await this.json<{ thread_id: string; run_id: string }>(
      "start graph run",
      `${graphPath(id)}/runs`,
      { method: "POST", body: { input } },
    );
    return { threadId: res.thread_id, runId: res.run_id };
  }

  /** Returns highlighted FTS hits. */
  async searchMessages(query: string, limit = 50): Promise<SearchHit[]> {
    return this.json("search messages", `/threads/search?q=${encodeURIComponent(query)}&limit=${limit}`);
  }

  /**
   * Prefer the stable message ID. The raw-history index supports freshly streamed
   * messages whose persistent ID is not yet available. Omitting `agentId` keeps the
   * source's agent; null forwards to the default assistant.
   */
  async forkThread(
    threadId: string,
    target: { messageId?: string; messageIndex?: number; title?: string; agentId?: string | null },
  ): Promise<ThreadInfo> {
    return this.json("fork thread", `/threads/${encodeURIComponent(threadId)}/fork`, { method: "POST", body: target });
  }

  async setThreadPinned(threadId: string, pinned: boolean): Promise<ThreadInfo> {
    return this.json("pin thread", `/threads/${encodeURIComponent(threadId)}`, { method: "PATCH", body: { pinned } });
  }

  async setThreadTitle(threadId: string, title: string): Promise<ThreadInfo> {
    return this.json("rename thread", `/threads/${encodeURIComponent(threadId)}`, { method: "PATCH", body: { title } });
  }

  async setThreadFolder(threadId: string, folderId: string | null): Promise<ThreadInfo> {
    return this.json("move thread", `/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: { folderId },
    });
  }

  async snoozeThread(threadId: string, until: string | null): Promise<ThreadInfo> {
    return this.json("snooze thread", `/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: { snoozedUntil: until },
    });
  }

  async markThreadRead(threadId: string): Promise<ThreadInfo> {
    return this.json("mark thread read", `/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: { unread: false },
    });
  }

  async deleteThread(threadId: string): Promise<boolean> {
    return deletedFlag(
      await this.json("delete thread", `/threads/${encodeURIComponent(threadId)}`, { method: "DELETE" }),
    );
  }

  /** Metadata only; a citation audit resolves quotes against {@link getEvidence}. */
  async listEvidence(threadId: string): Promise<EvidenceEntry[]> {
    const { evidence } = await this.json<{ evidence: EvidenceEntry[] }>(
      "list evidence",
      `/threads/${encodeURIComponent(threadId)}/evidence`,
    );
    return evidence;
  }

  async getEvidence(id: string): Promise<EvidenceDoc | undefined> {
    return this.optional("get evidence", `/evidence/${encodeURIComponent(id)}`);
  }

  /** The server's grading of a pending approval's citations, one entry per action. */
  async getInterruptGrounding(
    threadId: string,
    interruptId: string,
  ): Promise<InterruptGrounding | undefined> {
    return this.optional(
      "get interrupt grounding",
      `/threads/${encodeURIComponent(threadId)}/interrupts/${encodeURIComponent(interruptId)}/grounding`,
    );
  }

  /** Oldest first; each verdict carries the tiers the audit reached at dispatch. */
  async listApprovalVerdicts(threadId: string): Promise<ApprovalVerdict[]> {
    const { verdicts } = await this.json<{ verdicts: ApprovalVerdict[] }>(
      "list approval verdicts",
      `/threads/${encodeURIComponent(threadId)}/approval-verdicts`,
    );
    return verdicts;
  }

  /**
   * Returns a durable `attachment://<id>` reference. Rejected size or MIME type
   * responses throw so callers can surface the upload failure.
   */
  async uploadAttachment(file: File, threadId?: string): Promise<AttachmentMeta> {
    const form = new FormData();
    form.set("file", file);
    if (threadId) form.set("thread_id", threadId);
    return this.json("upload attachment", "/attachments", { method: "POST", body: form });
  }

  async deleteAttachment(id: string): Promise<boolean> {
    return deletedFlag(
      await this.json("delete attachment", `/attachments/${encodeURIComponent(id)}`, { method: "DELETE" }),
    );
  }

  async fetchAttachment(id: string): Promise<Blob> {
    return (await this.send("download attachment", `/attachments/${encodeURIComponent(id)}`)).blob();
  }

  /** Returns undefined only when settings have never been written (404). */
  async getSettings(): Promise<AppSettings | undefined> {
    return this.optional("get settings", "/settings");
  }

  async updateSettings(patch: AppSettingsPatch): Promise<AppSettings> {
    return this.json("update settings", "/settings", { method: "PUT", body: patch, keepalive: true });
  }

  /** Returns the full saved list, which other clients may also have changed. */
  async setFavoriteModel(model: string, favorite: boolean): Promise<string[]> {
    const body = (await this.json("save favorite model", "/settings/favorite-models", {
      method: "PUT",
      body: { model, favorite },
      keepalive: true,
    })) as { favoriteModels: string[] };
    return body.favoriteModels;
  }

  async listLocalFolders(): Promise<LocalFolderList> {
    return this.json("list local folders", "/local-folders");
  }

  async browseLocalFolders(path?: string): Promise<LocalFolderBrowseResult> {
    const query = path ? `?path=${encodeURIComponent(path)}` : "";
    return this.json(
      "browse backend folders",
      `/local-folders/browse${query}`,
    );
  }

  async createLocalFolder(input: CreateLocalFolderInput): Promise<LocalFolder> {
    return this.json("add local folder", "/local-folders", {
      method: "POST",
      body: input,
    });
  }

  async deleteLocalFolder(id: string): Promise<boolean> {
    return deletedFlag(
      await this.json(
        "remove local folder",
        `/local-folders/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      ),
    );
  }

  /** Secret values are redacted. */
  async listProviders(): Promise<ProviderView[]> {
    return (await this.json<{ providers: ProviderView[] }>("list providers", "/providers")).providers;
  }

  /**
   * Secret fields accept an `${ENV_REF}` name or {@link SECRET_UNCHANGED}, never
   * a raw credential.
   */
  async updateProvider(
    id: string,
    config: { method: string; values: Record<string, string> },
  ): Promise<ProviderConfigView> {
    return this.json("update provider", `/providers/${encodeURIComponent(id)}`, { method: "PUT", body: config });
  }

  /** Choices for a field the schema marks `optionsSource: "dynamic"`. */
  async providerFieldOptions(id: string, fieldKey: string): Promise<ProviderFieldOptionsView> {
    return this.json(
      "load provider field options",
      `/providers/${encodeURIComponent(id)}/fields/${encodeURIComponent(fieldKey)}/options`,
    );
  }

  async deleteProvider(id: string): Promise<boolean> {
    return (
      (await this.json("delete provider", `/providers/${encodeURIComponent(id)}`, { method: "DELETE" })) as {
        ok: boolean;
      }
    ).ok;
  }

  /** Returns null when no default model is set. */
  async getDefaultModel(): Promise<string | null> {
    const body = await this.optional<{ default: string | null }>("get default model", "/providers/default");
    return body?.default ?? null;
  }

  async setDefaultModel(model: string | null): Promise<string | null> {
    return (
      (await this.json("set default model", "/providers/default", { method: "PUT", body: { default: model } })) as {
        default: string | null;
      }
    ).default;
  }
}

async function fetchWithTimeout(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Response> {
  const ac = new AbortController();
  const onAbort = () => ac.abort(parentSignal?.reason);
  if (parentSignal?.aborted) onAbort();
  else parentSignal?.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error(`request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([
      doFetch(url, { ...init, signal: ac.signal }),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onAbort);
  }
}

async function consumeSseBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  feed: (chunk: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await readSseChunk(reader);
      if (done) break;
      feed(decoder.decode(value, { stream: true }));
    }
    feed(decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

async function readSseChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `SSE stream received no data for ${SSE_IDLE_TIMEOUT_MS}ms`,
          ),
        ),
      SSE_IDLE_TIMEOUT_MS,
    );
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([reader.read(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Prevents an unchanged redacted secret from being overwritten. */
export const SECRET_UNCHANGED = "__unchanged__";

async function apiError(action: string, res: Response): Promise<ApiError> {
  const body = await res
    .clone()
    .json()
    .then((body: unknown) => {
      if (body && typeof body === "object") {
        const b = body as { detail?: string | string[]; error?: string; message?: string };
        // Validation routes answer with a list of problems.
        const detail = Array.isArray(b.detail) ? b.detail.join("; ") : b.detail;
        return {
          detail: detail ?? b.message ?? b.error,
          code: b.error,
        };
      }
      return undefined;
    })
    .catch(() => undefined);
  return new ApiError(
    action,
    res.status,
    res.statusText,
    body?.detail,
    body?.code,
  );
}

function deletedFlag(body: unknown): boolean {
  return (body as { deleted: boolean }).deleted;
}

function toRunIds(body: unknown): { runId: string; threadId: string; status: string } {
  const j = body as { run_id: string; thread_id: string; status: string };
  return { runId: j.run_id, threadId: j.thread_id, status: j.status };
}

function logQuerySuffix(query: LogQueryParams, includePaging: boolean): string {
  const params = new URLSearchParams();
  if (query.levels?.length) params.set("levels", query.levels.join(","));
  if (query.processes?.length) params.set("processes", query.processes.join(","));
  if (query.components?.length) params.set("components", query.components.join(","));
  if (query.search) params.set("search", query.search);
  if (includePaging && query.since) params.set("since", query.since);
  if (includePaging && query.limit !== undefined) params.set("limit", String(query.limit));
  return params.size > 0 ? `?${params}` : "";
}

export interface ThreadInfo {
  threadId: string;
  title: string;
  source: "user" | "trigger" | "fork";
  folderId?: string;
  pinned: boolean;
  /**
   * Server-managed unread state is independent of client-only running state.
   */
  unread: boolean;
  awaitingAction: boolean;
  /** While in the future, the user has deferred this waiting thread. */
  snoozedUntil?: string;
  createdAt: string;
  lastActivityAt: string;
  parentThreadId?: string;
  parentCheckpointId?: string;
  modelId?: string;
  /** Set for a graph run; the thread renders as a graph, not a conversation. */
  graphId?: string;
  /** The agent this thread talks to; absent means Pizza Bot. Fixed at creation. */
  agentId?: string;
  /** An agent's work thread for a Todo; listed only while it awaits the user. */
  background?: true;
  todoId?: string;
  lastMessage?: string;
  lastMessageRole?: string;
}

/** An agent's own notes file; `enabled` mirrors the Memory setting, which gates the agent's access. */
export interface AgentMemory {
  content: string;
  updatedAt?: string;
  enabled: boolean;
  available: boolean;
}

/**
 * A plugin graph lives under its plugin's prefix, so its qualified id never
 * travels as an encoded `%2F` that a reverse proxy may refuse or decode.
 */
export function graphPath(id: string): string {
  const ref = parseGraphRef(id);
  if (ref?.source === "plugin") {
    return `/plugins/${encodeURIComponent(ref.pluginName)}/graphs/${encodeURIComponent(ref.localId)}`;
  }
  return `/graphs/${encodeURIComponent(id)}`;
}

function assertUserGraph(id: string): void {
  if (parseGraphRef(id)?.source === "plugin") throw new Error(`Graph ${id} comes from a plugin and is read-only.`);
}

function userGraphPath(id: string): string {
  assertUserGraph(id);
  return `/graphs/${encodeURIComponent(id)}`;
}

export interface GraphListing {
  graphs: ListedGraph[];
  invalid: Array<{ file: string; errors: string[] }>;
}

export interface GraphDraft {
  spec: Record<string, unknown>;
  errors: string[];
}

export interface FolderInfo {
  folderId: string;
  name: string;
  sortOrder: number;
  createdAt: string;
}

export interface StatusInfo {
  /** Absent from servers older than 2.0. */
  protocolVersion?: number;
  model: string;
  timezone: string;
  contextWindow?: number;
  inference: {
    available: boolean;
    connected: number;
    total: number;
    providers: Array<{
      name: string;
      label: string;
      status: "connected" | "unavailable";
      modelCount: number;
      decisionModelCount?: number;
    }>;
  };
  mcp: {
    available: boolean;
    loaded: number;
    total: number;
    disabled: number;
    servers: Array<{
      name: string;
      status: "loading" | "retrying" | "loaded" | "error" | "crashed" | "disabled";
      toolCount: number;
      crashedAt?: string;
      detail?: string;
      stderrTail?: string[];
    }>;
  };
  timestamp: string;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  id: string;
  timestamp: string;
  level: LogLevel;
  process: string;
  pid: number;
  component: string;
  event?: string;
  message: string;
  error?: {
    name: string;
    message: string;
    stack?: string;
    code?: string;
    cause?: unknown;
  };
  context?: Record<string, unknown>;
}

export interface LogQueryParams {
  levels?: LogLevel[];
  processes?: string[];
  components?: string[];
  search?: string;
  since?: string;
  limit?: number;
}

export interface LogQueryResult {
  records: LogRecord[];
  latestTimestamp?: string;
  truncated: boolean;
}

export interface ToolCatalogEntryInfo {
  ref: string;
  name: string;
  description?: string;
}

export interface ToolCatalogInfo {
  builtins: ToolCatalogEntryInfo[];
  servers: Array<{
    server: string;
    wildcard: string;
    tools: ToolCatalogEntryInfo[];
  }>;
}

export interface SkillCatalogEntryInfo {
  id: string;
  name: string;
  description: string;
  source: "plugin" | "builtin" | "user";
  overrides?: "plugin" | "builtin";
  pluginName?: string;
  /** The skill folder is a symlink; it is read-only here and edited at `linkTarget`. */
  linked?: boolean;
  linkTarget?: string;
  /** Grants the skill's SKILL.md still declares; skills cannot grant tools, so these are inert. */
  ignoredToolGrants?: {
    keys: Array<"tools" | "mcp" | "interruptOn">;
    tools: string[];
    interruptOn: string[];
  };
  enabled: boolean;
  /** Ids of the agents that mount this skill; an unclaimed skill is Pizza Bot's own. */
  usedBy?: string[];
}

export interface SkillCatalogInfo {
  skills: SkillCatalogEntryInfo[];
}

export interface SkillSiblingFile {
  path: string;
  /** Binary resources are base64-encoded on the JSON wire. */
  content: string;
  encoding?: "base64";
  mimeType?: string;
}

/**
 * Name, description, and body compose `SKILL.md`; `files` contains sibling
 * resources. Editing a built-in or plugin bundle creates a user override.
 */
export interface SkillBundle {
  id: string;
  name: string;
  description: string;
  body: string;
  files: SkillSiblingFile[];
  source: "plugin" | "builtin" | "user";
  overrides?: "plugin" | "builtin";
  pluginName?: string;
}

export interface SkillDraft {
  name: string;
  description: string;
  body: string;
}

export interface AgentCatalogEntryInfo {
  id: string;
  name: string;
  description: string;
  source: "plugin" | "builtin" | "user";
  overrides?: "plugin" | "builtin";
  pluginName?: string;
  /** The agent file is a symlink; it is read-only here and edited at `linkTarget`. */
  linked?: boolean;
  linkTarget?: string;
  /** Provider-qualified model id; absent inherits the conversation model. */
  model?: string;
  declaredTools: string[];
  skills: string[];
  interruptOn: InterruptOnPolicy;
  enabled: boolean;
  status: "disabled" | "loading" | "ready" | "unavailable";
  statusDetail?: string;
  mcpDependencies: Array<{
    id: string;
    enabled: boolean;
    status: McpServerRow["status"] | "missing";
  }>;
}

export interface AgentCatalogInfo {
  agents: AgentCatalogEntryInfo[];
}

/** The editable definition: frontmatter fields plus the system prompt body. */
export interface AgentDefinition {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  model?: string;
  declaredTools: string[];
  skills: string[];
  interruptOn: InterruptOnPolicy;
  source: "plugin" | "builtin" | "user";
  overrides?: "plugin" | "builtin";
  pluginName?: string;
}

/** A gen-AI agent draft, pre-filtered to real tool refs. */
export interface AgentDraft {
  name: string;
  description: string;
  body: string;
  declaredTools: string[];
  interruptOn: InterruptOnPolicy;
}

export type McpServerEntryWire =
  | {
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
      enabled?: boolean;
    }
  | {
      type?: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
      enabled?: boolean;
    };

export interface McpServerRow {
  id: string;
  source: "user" | "plugin";
  pluginName?: string;
  entry: McpServerEntryWire;
  enabled: boolean;
  status: "loading" | "retrying" | "connected" | "error" | "crashed" | "disabled";
  toolCount: number;
  crashedAt?: string;
  detail?: string;
  dependentAgents: Array<{
    id: string;
    name: string;
    source: "plugin" | "builtin" | "user";
    pluginName?: string;
    enabled: boolean;
  }>;
}

export interface PluginInfo {
  id: string;
  name: string;
  apiVersion?: string;
  version?: string;
  displayName?: string;
  description?: string;
  author?: string;
  homepage?: string;
  status?: PluginLoadStatus;
  detail?: string;
  engine?: string;
  capabilities?: {
    required: string[];
    optional: string[];
  };
  removable: boolean;
  /** The plugin folder is a symlink; removing it drops only the link. */
  linked?: boolean;
  linkTarget?: string;
  contributions: { agents: number; skills: number; mcpServers: number; graphs: number };
  materialization?: {
    state: "synced" | "stale" | "error";
    sourceRoots: string[];
    lastSyncedAt?: string;
    detail?: string;
  };
}

export interface PluginsResponse {
  plugins: PluginInfo[];
}

export interface McpServerDoc {
  id: string;
  source: "user";
  entry: McpServerEntryWire;
}

export interface McpToolInfo {
  name: string;
  description?: string;
}

export interface EvidenceDoc extends EvidenceEntry {
  body: string;
}

export interface InterruptGrounding {
  /** The judge that graded these spans, or `null` when claim checking is off. */
  judge: string | null;
  actions: Array<{ spans: ApprovalVerdictSpan[] }>;
}

export interface MemoryInfo {
  id: string;
  preview: string;
  size: number;
  updatedAt: string;
}

export interface MemoryDoc {
  id: string;
  content: string;
  updatedAt?: string;
}

export interface ModelsInfo {
  models: Array<{
    id: string;
    displayName: string;
    provider: string;
    contextWindow?: number;
  }>;
  /** Models that score questions instead of chatting; absent from every chat picker. */
  decisionModels?: Array<{ id: string; displayName: string; provider: string }>;
  providers?: ModelCatalogStatus[];
  /** Display names keyed by provider id. */
  providerLabels?: Record<string, string>;
  default: string;
  /** The model Automatic resolves to, independent of any saved default. */
  automatic: string | null;
}

/**
 * Password fields expose only presence; their values are never serialized.
 */
export type RedactedValue = { hasValue: boolean; available?: boolean } | string;

export interface ProviderConfigView {
  id?: string;
  method: string;
  values: Record<string, RedactedValue>;
}

export interface ProviderView {
  id: string;
  label: string;
  configurable: boolean;
  availableWithoutConfig: boolean;
  authSchema?: readonly ProviderAuthMethod[];
  config?: ProviderConfigView;
}

export interface ProviderFieldOptionsView {
  options: ProviderFieldOption[];
  /** The saved value, which `/providers` redacts for dynamic-option fields. */
  selected?: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  avatar: string;
  description: string;
  suggestedPrompts: Array<{ suggestion: string; prompt: string }>;
}

export interface SearchHit {
  threadId: string;
  messageId: string;
  role: string;
  snippet: string;
  highlights: Array<{ text: string; highlighted: boolean }>;
  rank: number;
}

/**
 * Throws at the trust boundary when a server response violates the wire schema.
 */
function decode<T>(schema: WireSchema<T>, raw: unknown, ctx: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${ctx}: unexpected response shape from server: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Structural schema interface avoids a direct client dependency on Zod. */
interface WireSchema<T> {
  safeParse(
    data: unknown,
  ): { success: true; data: T } | { success: false; error: { message: string } };
}

function fromWireState(s: ThreadStateWire): ThreadState {
  return {
    threadId: s.thread_id,
    checkpointId: s.checkpoint_id,
    // The wire intentionally leaves runtime-specific checkpoint channels opaque.
    values: (s.values ?? {}) as ThreadStateValues,
    next: s.next,
    createdAt: s.created_at,
    ...(s.awaiting_input !== undefined ? { awaitingInput: s.awaiting_input } : {}),
    ...(s.running !== undefined ? { running: s.running } : {}),
    ...(s.tasks ? { interrupts: s.tasks.flatMap((task) => task.interrupts ?? []) } : {}),
  };
}
