import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApiClient,
  GraphListing,
  ModelsInfo,
  StatusInfo,
  SkillCatalogInfo,
  SkillBundle,
  AgentCatalogInfo,
  AgentDefinition,
  ToolCatalogInfo,
  MemoryInfo,
  McpServerRow,
  McpServerEntryWire,
  ProviderView,
  PluginInfo,
} from "@/api-client";
import type { GraphSpec, Todo, TodoAssignment, TodoCreateInput, TodoPatch, TriggerDef } from "@pizza-bot/core";

const LOAD_RETRY_MS = 1_000;
const MAX_LOAD_RETRY_MS = 30_000;

function useAdminData<D>(
  load: () => Promise<D>,
  initial: D,
  intervalMs?: number,
  enabled = true,
): { data: D; loading: boolean; refresh: () => Promise<D> } {
  const [data, setData] = useState<D>(initial);
  const [loading, setLoading] = useState(true);
  const latestRequest = useRef(0);

  const commit = useCallback((request: number, next: D) => {
    if (request !== latestRequest.current) return;
    setData(next);
    setLoading(false);
  }, []);

  const refresh = useCallback(async () => {
    const request = ++latestRequest.current;
    const next = await load();
    commit(request, next);
    return next;
  }, [commit, load]);

  useEffect(() => {
    if (!enabled) {
      latestRequest.current += 1;
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = LOAD_RETRY_MS;
    const tick = () => {
      const request = ++latestRequest.current;
      void load()
        .then((next) => {
          if (alive) commit(request, next);
        })
        .catch(() => {
          if (!alive || request !== latestRequest.current) return;
          setLoading(false);
          if (intervalMs !== undefined) return;
          // Nothing else reloads unpolled data if the page opens before the server is ready.
          retryTimer = setTimeout(() => {
            if (request === latestRequest.current) tick();
          }, retryDelay);
          retryDelay = Math.min(retryDelay * 2, MAX_LOAD_RETRY_MS);
        });
    };
    tick();
    if (intervalMs === undefined) {
      return () => {
        alive = false;
        clearTimeout(retryTimer);
      };
    }
    const id = setInterval(tick, intervalMs);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [commit, load, intervalMs, enabled]);

  return { data, loading, refresh };
}

function refreshAfter<A extends unknown[], R>(
  mutate: (...args: A) => Promise<R>,
  refresh: () => Promise<unknown>,
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    const result = await mutate(...args);
    await refresh();
    return result;
  };
}

async function settleRefreshes(
  tasks: Array<Promise<unknown> | undefined>,
): Promise<void> {
  const results = await Promise.allSettled(
    tasks.filter((task): task is Promise<unknown> => task !== undefined),
  );
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure) throw failure.reason;
}

export function useSkillsAdmin(client: ApiClient, enabled = true) {
  const { data: skills, refresh } = useAdminData(
    useCallback(() => client.listSkills(), [client]),
    { skills: [] } as SkillCatalogInfo,
    undefined,
    enabled,
  );

  const create = refreshAfter((bundle: SkillBundle) => client.createSkill(bundle), refresh);
  const importSkill = refreshAfter((file: File) => client.importSkill(file), refresh);
  const update = refreshAfter((id: string, bundle: SkillBundle) => client.updateSkill(id, bundle), refresh);
  const setEnabled = refreshAfter(
    (id: string, enabled: boolean) => client.setSkillEnabled(id, enabled),
    refresh,
  );
  const remove = refreshAfter((id: string) => client.deleteSkill(id), refresh);
  const getBundle = useCallback((id: string) => client.getSkill(id), [client]);
  const generate = useCallback((prompt: string) => client.generateSkill(prompt), [client]);

  return { skills, refresh, create, importSkill, update, setEnabled, remove, getBundle, generate };
}

/**
 * The agent list loads wherever display names are needed; the tool catalog the
 * editor picks from loads only while `editing`.
 */
/** `intervalMs` keeps readiness current where it decides what can be chosen, e.g. the To: field. */
export function useAgentsAdmin(client: ApiClient, enabled = true, editing = enabled, intervalMs?: number) {
  const { data: agents, refresh } = useAdminData(
    useCallback(() => client.listAgents(), [client]),
    { agents: [] } as AgentCatalogInfo,
    intervalMs,
    enabled,
  );
  const { data: tools } = useAdminData(
    useCallback(() => client.listTools(), [client]),
    { builtins: [], servers: [] } as ToolCatalogInfo,
    undefined,
    editing,
  );

  const create = refreshAfter((definition: AgentDefinition) => client.createAgent(definition), refresh);
  const update = refreshAfter(
    (id: string, definition: AgentDefinition) => client.updateAgent(id, definition),
    refresh,
  );
  const setEnabled = refreshAfter(
    (id: string, enabled: boolean) => client.setAgentEnabled(id, enabled),
    refresh,
  );
  const remove = refreshAfter((id: string) => client.deleteAgent(id), refresh);
  const getDefinition = useCallback((id: string) => client.getAgent(id), [client]);
  const generate = useCallback((prompt: string) => client.generateAgent(prompt), [client]);

  return { agents, tools, refresh, create, update, setEnabled, remove, getDefinition, generate };
}

export function usePluginsAdmin(client: ApiClient, enabled = true) {
  const { data: plugins, loading, refresh } = useAdminData(
    useCallback(() => client.listPlugins(), [client]),
    [] as PluginInfo[],
    undefined,
    enabled,
  );

  const importPlugin = refreshAfter((file: File) => client.importPlugin(file), refresh);
  const remove = refreshAfter((name: string) => client.deletePlugin(name), refresh);
  const refreshPlugin = refreshAfter(
    (name: string) => client.refreshPlugin(name),
    refresh,
  );

  return {
    plugins,
    loading,
    refresh,
    importPlugin,
    remove,
    refreshPlugin,
  };
}

export function useMemoriesAdmin(client: ApiClient, intervalMs = 5_000, enabled = true) {
  const { data: memories, refresh } = useAdminData(
    useCallback(() => client.listMemories(), [client]),
    [] as MemoryInfo[],
    intervalMs,
    enabled,
  );

  const create = refreshAfter((id: string, content: string) => client.createMemory(id, content), refresh);
  const update = refreshAfter((id: string, content: string) => client.updateMemory(id, content), refresh);
  const remove = refreshAfter((id: string) => client.deleteMemory(id), refresh);
  const getContent = useCallback((id: string) => client.getMemory(id), [client]);

  return { memories, refresh, create, update, remove, getContent };
}

export function useMcpServersAdmin(client: ApiClient, intervalMs = 5_000, enabled = true) {
  const { data: servers, loading, refresh } = useAdminData(
    useCallback(() => client.listMcpServers(), [client]),
    [] as McpServerRow[],
    intervalMs,
    enabled,
  );

  const create = refreshAfter((id: string, entry: McpServerEntryWire) => client.createMcpServer(id, entry), refresh);
  const update = refreshAfter((id: string, entry: McpServerEntryWire) => client.updateMcpServer(id, entry), refresh);
  const setEnabled = refreshAfter(
    (id: string, enabled: boolean) => client.setMcpServerEnabled(id, enabled),
    refresh,
  );
  const reconnect = refreshAfter(
    (id: string) => client.reconnectMcpServer(id),
    refresh,
  );
  const remove = refreshAfter((id: string) => client.deleteMcpServer(id), refresh);
  const getDoc = useCallback((id: string) => client.getMcpServer(id), [client]);
  const getTools = useCallback((id: string) => client.listMcpServerTools(id), [client]);

  return {
    servers,
    loading,
    refresh,
    create,
    update,
    setEnabled,
    reconnect,
    remove,
    getDoc,
    getTools,
  };
}

// Provider changes can alter both model catalogs and live health, so callers
// publish one authoritative refresh only after the related writes settle.
export function useProvidersAdmin(
  client: ApiClient,
  onModelsStale?: () => Promise<unknown>,
  onStatusStale?: () => Promise<unknown>,
) {
  const { data: providers, loading, refresh } = useAdminData(
    useCallback(() => client.listProviders(), [client]),
    [] as ProviderView[],
  );
  const { data: defaultModel, refresh: refreshDefault } = useAdminData(
    useCallback(() => client.getDefaultModel(), [client]),
    null as string | null,
  );

  const refreshAuthoritative = useCallback(
    () =>
      settleRefreshes([
        refresh(),
        onModelsStale?.(),
        onStatusStale?.(),
      ]),
    [refresh, onModelsStale, onStatusStale],
  );
  const refreshDefaultAndModels = useCallback(
    () =>
      settleRefreshes([
        refreshDefault(),
        onModelsStale?.(),
        onStatusStale?.(),
      ]),
    [refreshDefault, onModelsStale, onStatusStale],
  );

  const save = useCallback(async (
    id: string,
    config: { method: string; values: Record<string, string> },
  ) => {
    let mutationFailed = false;
    let mutationError: unknown;
    try {
      await client.updateProvider(id, config);
    } catch (cause) {
      mutationFailed = true;
      mutationError = cause;
    }

    try {
      await refreshAuthoritative();
    } catch (refreshError) {
      if (!mutationFailed) throw refreshError;
    }
    if (mutationFailed) throw mutationError;
  }, [client, refreshAuthoritative]);

  const remove = refreshAfter(
    (id: string) => client.deleteProvider(id),
    refreshAuthoritative,
  );
  const setDefault = refreshAfter((model: string | null) => client.setDefaultModel(model), refreshDefaultAndModels);
  const fieldOptions = useCallback(
    (id: string, fieldKey: string) => client.providerFieldOptions(id, fieldKey),
    [client],
  );

  return { providers, loading, defaultModel, refresh, save, remove, setDefault, fieldOptions };
}

export function useModels(client: ApiClient): {
  models: ModelsInfo;
  refresh: () => Promise<ModelsInfo>;
  retry: () => Promise<ModelsInfo>;
} {
  const forceRefresh = useRef(false);
  const { data: models, refresh } = useAdminData(
    useCallback(async () => {
      const force = forceRefresh.current;
      forceRefresh.current = false;
      return client.listModels(force);
    }, [client]),
    { models: [], providers: [], default: "", automatic: null } as ModelsInfo,
  );
  const retry = useCallback(() => {
    forceRefresh.current = true;
    return refresh();
  }, [refresh]);
  return { models, refresh, retry };
}

export function useTriggers(client: ApiClient, intervalMs = 5_000, enabled = true) {
  const { data: triggers, loading, refresh } = useAdminData(
    useCallback(() => client.listTriggers(), [client]),
    [] as TriggerDef[],
    intervalMs,
    enabled,
  );

  const create = refreshAfter((def: Partial<TriggerDef>) => client.createTrigger(def), refresh);
  const update = refreshAfter((id: string, patch: Partial<TriggerDef>) => client.updateTrigger(id, patch), refresh);
  const remove = refreshAfter((id: string) => client.deleteTrigger(id), refresh);
  const run = refreshAfter((id: string) => client.runTrigger(id), refresh);

  return { triggers, loading, refresh, create, update, remove, run };
}

/** Unpolled: callers refresh it from the thread-change stream, which also reports Todo edits. */
export function useTodos(client: ApiClient) {
  const { data: todos, loading, refresh } = useAdminData(
    useCallback(() => client.listTodos(), [client]),
    [] as Todo[],
  );

  const create = refreshAfter((input: TodoCreateInput) => client.createTodo(input), refresh);
  const update = refreshAfter(
    (id: string, patch: TodoPatch & TodoAssignment) => client.updateTodo(id, patch),
    refresh,
  );
  const remove = refreshAfter((id: string) => client.deleteTodo(id), refresh);
  const comment = refreshAfter((id: string, text: string) => client.commentOnTodo(id, text), refresh);

  const load = useCallback((id: string) => client.getTodo(id), [client]);

  return { todos, loading, refresh, load, create, update, remove, comment };
}

export function useGraphs(client: ApiClient, intervalMs = 5_000, enabled = true) {
  const { data: listing, loading, refresh } = useAdminData(
    useCallback(() => client.listGraphs(), [client]),
    EMPTY_GRAPH_LISTING,
    intervalMs,
    enabled,
  );
  const save = refreshAfter((spec: GraphSpec) => client.saveGraph(spec), refresh);
  const create = refreshAfter((spec: GraphSpec) => client.createGraph(spec), refresh);
  const remove = refreshAfter((id: string) => client.deleteGraph(id), refresh);
  const generate = useCallback((prompt: string) => client.generateGraph(prompt), [client]);
  // Only a successful load replaces the placeholder, so an empty loaded list is distinguishable.
  const loaded = listing !== EMPTY_GRAPH_LISTING;
  return { listing, loaded, loading, refresh, save, create, remove, generate };
}

const EMPTY_GRAPH_LISTING: GraphListing = { graphs: [], invalid: [] };

export interface ServerStatus {
  status: StatusInfo | undefined;
  // undefined until the first poll resolves; false once a poll fails (server unreachable).
  reachable: boolean | undefined;
}

export interface ServerStatusAdmin extends ServerStatus {
  refresh: () => Promise<StatusInfo | undefined>;
}

export function useStatus(
  client: ApiClient,
  intervalMs = 15_000,
  loadingIntervalMs = 1_000,
): ServerStatusAdmin {
  const [state, setState] = useState<ServerStatus>({ status: undefined, reachable: undefined });
  const latestRequest = useRef(0);
  const manualRefresh = useRef<() => Promise<StatusInfo | undefined>>(
    () => Promise.resolve(undefined),
  );

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reached = false;
    const delayFor = (status: StatusInfo | undefined) => {
      const mcpLoading =
        status === undefined ||
        status.mcp.servers.some(
          (server) => server.status === "loading" || server.status === "retrying",
        );
      return mcpLoading ? loadingIntervalMs : intervalMs;
    };
    const failureDelay = () => (reached ? intervalMs : loadingIntervalMs);
    const schedule = (delay: number) => {
      if (alive) timer = setTimeout(() => void tick(), delay);
    };
    const load = async () => {
      const request = ++latestRequest.current;
      try {
        const status = await client.getStatus();
        reached = true;
        const current = alive && request === latestRequest.current;
        if (current) {
          setState((prev) => ({ status: status ?? prev.status, reachable: true }));
        }
        return { status, current };
      } catch (error) {
        const current = alive && request === latestRequest.current;
        if (current) setState((prev) => ({ ...prev, reachable: false }));
        return { error, current };
      }
    };

    const tick = async () => {
      const result = await load();
      if (!result.current) return;
      schedule("status" in result ? delayFor(result.status) : failureDelay());
    };

    manualRefresh.current = async () => {
      if (timer !== undefined) clearTimeout(timer);
      const result = await load();
      if (result.current) {
        schedule("status" in result ? delayFor(result.status) : failureDelay());
      }
      if ("error" in result) throw result.error;
      return result.status;
    };

    void tick();
    return () => {
      alive = false;
      latestRequest.current += 1;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [client, intervalMs, loadingIntervalMs]);

  const refresh = useCallback(() => manualRefresh.current(), []);
  return { ...state, refresh };
}
