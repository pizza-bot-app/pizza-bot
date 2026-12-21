import { afterEach, describe, it, expect, vi } from "vitest";
import { ApiClient, ApiError, errorMessage, graphPath } from "./api-client.js";

describe("ApiClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects a failed thread-list request instead of treating it as an empty inbox", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch,
    });

    await expect(client.listThreads()).rejects.toThrow("list threads failed: 503");
  });

  it("lists logs with encoded filters and authorization headers", async () => {
    const captured: { url?: string; headers?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: { Authorization: "Bearer secret" },
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.headers = init?.headers;
        return new Response(JSON.stringify({ records: [], truncated: false }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await expect(
      client.listLogs({ levels: ["warn", "error"], search: "mcp failure", limit: 25 }),
    ).resolves.toEqual({ records: [], truncated: false });
    expect(captured.url).toBe(
      "http://x/logs?levels=warn%2Cerror&search=mcp+failure&limit=25",
    );
    expect(captured.headers).toEqual({ Authorization: "Bearer secret" });
  });

  it("clears logs with an authenticated DELETE request", async () => {
    const captured: { url?: string; method?: string; headers?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: { Authorization: "Bearer secret" },
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.headers = init?.headers;
        return new Response(JSON.stringify({ deleted: 2 }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    await expect(client.clearLogs()).resolves.toEqual({ deleted: 2 });
    expect(captured).toEqual({
      url: "http://x/logs",
      method: "DELETE",
      headers: { Authorization: "Bearer secret" },
    });
  });

  it("getState maps the snake_case wire shape back to ThreadState", async () => {
    const jsonFetch = (async () =>
      new Response(JSON.stringify({ thread_id: "t1", checkpoint_id: "c9", values: { a: 1 }, next: ["tools"], created_at: "ts" }), {
        status: 200,
      })) as unknown as typeof fetch;
    const client = new ApiClient({ baseUrl: "http://x", fetch: jsonFetch });
    const state = await client.getState("t1");
    expect(state).toEqual({ threadId: "t1", checkpointId: "c9", values: { a: 1 }, next: ["tools"], createdAt: "ts" });
  });

  it("stops the thread's running runs through the standard runs wire", async () => {
    const calls: Array<{ url: string; method?: string | undefined }> = [];
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method });
        return url.includes("/cancel")
          ? new Response(JSON.stringify({ status: "cancelled" }), { status: 200 })
          : new Response(JSON.stringify([{ run_id: "run 1" }]), { status: 200 });
      }) as unknown as typeof fetch,
    });

    await client.stopRun("thread/1");

    expect(calls).toEqual([
      { url: "http://x/threads/thread%2F1/runs?status=running&select=run_id", method: undefined },
      { url: "http://x/threads/thread%2F1/runs/run%201/cancel?wait=1", method: "POST" },
    ]);
  });

  it("answers a paused thread with a resume command keyed by interrupt id", async () => {
    const captured: { url?: string; body?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
        return new Response(JSON.stringify({ run_id: "r" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    await client.respond("t1", { interruptId: "int-1", decisions: [{ decision: "approve" }] });

    expect(captured).toEqual({
      url: "http://x/threads/t1/runs",
      body: {
        assistant_id: "pizza-bot",
        command: { resume: { "int-1": { decisions: [{ decision: "approve" }] } } },
        multitask_strategy: "enqueue",
        stream_subgraphs: true,
      },
    });
  });

  it("generateSkill POSTs the prompt to /skills/generate and returns the draft", async () => {
    const captured: { url?: string; method?: string | undefined; body?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
        return new Response(
          JSON.stringify({
            name: "Weekly Status",
            description: "d",
            body: "# body",
            declaredTools: ["mcp:outlook:send_email"],
            interruptOn: {
              "mcp:outlook:send_email": {
                allowedDecisions: ["approve", "edit", "reject"],
              },
            },
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    const draft = await client.generateSkill("summarize my open tickets");
    expect(draft).toEqual({
      name: "Weekly Status",
      description: "d",
      body: "# body",
      declaredTools: ["mcp:outlook:send_email"],
      interruptOn: {
        "mcp:outlook:send_email": {
          allowedDecisions: ["approve", "edit", "reject"],
        },
      },
    });
    expect(captured.url).toBe("http://x/skills/generate");
    expect(captured.method).toBe("POST");
    expect(captured.body).toEqual({ prompt: "summarize my open tickets" });
  });

  it.each([
    { filename: "review-change.zip", type: "application/zip" },
    { filename: "SKILL.md", type: "text/markdown" },
  ])("importSkill uploads $filename and returns the imported bundle", async ({ filename, type }) => {
    const captured: { url?: string; method?: string | undefined; body?: unknown } = {};
    const imported = {
      id: "review-change",
      name: "review-change",
      description: "Reviews changes.",
      body: "# Review",
      files: [],
      source: "user",
      declaredTools: [],
      interruptOn: {},
    };
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.body = init?.body;
        return new Response(JSON.stringify(imported), { status: 201 });
      }) as unknown as typeof fetch,
    });
    const file = new File(["skill"], filename, { type });

    await expect(client.importSkill(file)).resolves.toEqual(imported);
    expect(captured.url).toBe("http://x/skills/import");
    expect(captured.method).toBe("POST");
    expect(captured.body).toBeInstanceOf(FormData);
    expect((captured.body as FormData).get("file")).toBe(file);
  });

  it("importSkill surfaces the server validation detail", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () =>
        new Response(JSON.stringify({ error: "invalid_skill_md", detail: "SKILL.md needs a name." }), {
          status: 400,
        })) as unknown as typeof fetch,
    });

    await expect(client.importSkill(new File(["zip"], "bad.zip"))).rejects.toThrow(
      "SKILL.md needs a name.",
    );
  });

  it("setThreadPinned PATCHes the thread and returns the updated ThreadInfo", async () => {
    const captured: { url?: string; method?: string | undefined; body?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
        return new Response(
          JSON.stringify({ threadId: "t1", title: "First", source: "user", pinned: true, createdAt: "", lastActivityAt: "" }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    const info = await client.setThreadPinned("t1", true);
    expect(info.pinned).toBe(true);
    expect(captured.url).toBe("http://x/threads/t1");
    expect(captured.method).toBe("PATCH");
    expect(captured.body).toEqual({ pinned: true });
  });

  it("setThreadTitle PATCHes the thread and returns the updated ThreadInfo", async () => {
    const captured: { url?: string; method?: string | undefined; body?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
        return new Response(
          JSON.stringify({
            threadId: "t1",
            title: "A better title",
            source: "user",
            pinned: false,
            unread: false,
            createdAt: "",
            lastActivityAt: "",
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    const info = await client.setThreadTitle("t1", "A better title");
    expect(info.title).toBe("A better title");
    expect(captured.url).toBe("http://x/threads/t1");
    expect(captured.method).toBe("PATCH");
    expect(captured.body).toEqual({ title: "A better title" });
  });

  it("creates a thread in a folder through protocol metadata", async () => {
    const captured: { url?: string; method?: string; body?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
        return new Response(
          JSON.stringify({
            thread_id: "thread-1",
            status: "idle",
            metadata: { folder_id: "projects" },
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });

    await client.createThread("thread-1", "projects");
    expect(captured).toMatchObject({
      url: "http://x/threads",
      method: "POST",
      body: {
        thread_id: "thread-1",
        metadata: { folder_id: "projects" },
      },
    });
  });

  it("creates a thread addressed to an agent, with or without a folder", async () => {
    const bodies: unknown[] = [];
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(init!.body as string));
        return new Response(JSON.stringify({ thread_id: "t", status: "idle" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    await client.createThread("t1", undefined, "researcher");
    await client.createThread("t2", "projects", "researcher");
    await client.createThread("t3");
    expect(bodies).toEqual([
      { thread_id: "t1", metadata: { agent_id: "researcher" } },
      { thread_id: "t2", metadata: { folder_id: "projects", agent_id: "researcher" } },
      { thread_id: "t3" },
    ]);
  });

  it("moves a thread back to Unfiled with an explicit null folder", async () => {
    const captured: { url?: string; method?: string; body?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
        return new Response(
          JSON.stringify({
            threadId: "thread-1",
            title: "First",
            source: "user",
            pinned: false,
            unread: false,
            awaitingAction: false,
            createdAt: "",
            lastActivityAt: "",
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });

    await client.setThreadFolder("thread-1", null);
    expect(captured).toMatchObject({
      url: "http://x/threads/thread-1",
      method: "PATCH",
      body: { folderId: null },
    });
  });

  it("markThreadRead PATCHes unread:false and returns the updated ThreadInfo", async () => {
    const captured: { url?: string; method?: string | undefined; body?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
        return new Response(
          JSON.stringify({ threadId: "t1", title: "First", source: "user", pinned: false, unread: false, createdAt: "", lastActivityAt: "" }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    const info = await client.markThreadRead("t1");
    expect(info.unread).toBe(false);
    expect(captured.url).toBe("http://x/threads/t1");
    expect(captured.method).toBe("PATCH");
    expect(captured.body).toEqual({ unread: false });
  });

  it("deleteThread DELETEs the thread and returns the server's deleted flag", async () => {
    const captured: { url?: string; method?: string | undefined } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(await client.deleteThread("t1")).toBe(true);
    expect(captured.url).toBe("http://x/threads/t1");
    expect(captured.method).toBe("DELETE");
  });

  it("deleteAttachment DELETEs a discarded upload", async () => {
    const captured: { url?: string; method?: string | undefined } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(await client.deleteAttachment("a1")).toBe(true);
    expect(captured).toEqual({ url: "http://x/attachments/a1", method: "DELETE" });
  });

  it("keeps settings updates alive while a page is refreshing", async () => {
    const captured: { url?: string; init: RequestInit | undefined } = { init: undefined };
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.init = init;
        return new Response(JSON.stringify({ theme: "light" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect((await client.updateSettings({ theme: "light" })).theme).toBe("light");
    expect(captured.url).toBe("http://x/settings");
    expect(captured.init).toMatchObject({ method: "PUT", keepalive: true });
  });

  it("browses, creates, and removes backend-local folder grants", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return new Response(
          init?.method === "DELETE"
            ? JSON.stringify({ deleted: true })
            : url.includes("/browse")
              ? JSON.stringify({
                  currentPath: "/srv",
                  parentPath: null,
                  directories: [{ name: "project", path: "/srv/project" }],
                })
            : JSON.stringify({
                id: "project",
                label: "Project",
                path: "/srv/project",
                virtualPath: "/local/project",
                readOnly: false,
                createdAt: "now",
              }),
          { status: init?.method === "POST" ? 201 : 200 },
        );
      }) as unknown as typeof fetch,
    });

    expect(await client.browseLocalFolders("/srv")).toMatchObject({
      currentPath: "/srv",
      directories: [{ path: "/srv/project" }],
    });
    expect(
      await client.createLocalFolder({
        path: "/srv/project",
        readOnly: false,
      }),
    ).toMatchObject({ id: "project", readOnly: false });
    expect(await client.deleteLocalFolder("project")).toBe(true);
    expect(calls).toEqual([
      {
        url: "http://x/local-folders/browse?path=%2Fsrv",
        method: undefined,
        body: undefined,
      },
      {
        url: "http://x/local-folders",
        method: "POST",
        body: JSON.stringify({ path: "/srv/project", readOnly: false }),
      },
      {
        url: "http://x/local-folders/project",
        method: "DELETE",
        body: undefined,
      },
    ]);
  });

  it("creates, edits, links, and deletes todos", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const todo = {
      id: "t/1",
      title: "Reply",
      notes: "",
      importance: "normal",
      steps: [],
      completed: false,
      originThreadId: "th 1",
      createdAt: "now",
      updatedAt: "now",
    };
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        const body = init?.method === "DELETE"
          ? { deleted: true }
          : url === "http://x/todos" && !init?.method
            ? [todo]
            : todo;
        return new Response(JSON.stringify(body), { status: init?.method === "POST" ? 201 : 200 });
      }) as unknown as typeof fetch,
    });

    expect(await client.listTodos()).toEqual([todo]);
    expect(await client.createTodo({ title: "Reply", originThreadId: "th 1" })).toEqual(todo);
    expect(await client.updateTodo("t/1", { dueDate: null, completed: true })).toEqual(todo);
    expect(await client.deleteTodo("t/1")).toBe(true);
    expect(calls).toEqual([
      { url: "http://x/todos", method: undefined, body: undefined },
      {
        url: "http://x/todos",
        method: "POST",
        body: JSON.stringify({ title: "Reply", originThreadId: "th 1" }),
      },
      {
        url: "http://x/todos/t%2F1",
        method: "PATCH",
        body: JSON.stringify({ dueDate: null, completed: true }),
      },
      { url: "http://x/todos/t%2F1", method: "DELETE", body: undefined },
    ]);
  });

  it("surfaces a rejected todo as an ApiError with the server's sentence", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () =>
        new Response(JSON.stringify({ error: "title must not be empty" }), {
          status: 400,
        })) as unknown as typeof fetch,
    });

    const failure = await client.createTodo({ title: " " }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(errorMessage(failure)).toBe("title must not be empty");
  });

  it("assigns a todo and sets its check-in", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return new Response(JSON.stringify({ id: "t/1" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    await client.updateTodo("t/1", { owner: "researcher", checkIn: "0 9 * * 1-5" });
    await client.updateTodo("t/1", { owner: null });
    expect(calls).toEqual([
      {
        url: "http://x/todos/t%2F1",
        method: "PATCH",
        body: JSON.stringify({ owner: "researcher", checkIn: "0 9 * * 1-5" }),
      },
      { url: "http://x/todos/t%2F1", method: "PATCH", body: JSON.stringify({ owner: null }) },
    ]);
  });

  it("sends a graph owner, a snooze, the updates mode, and a check-in limit", async () => {
    const bodies: unknown[] = [];
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: "t1" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    await client.updateTodo("t1", { owner: "researcher" });
    await client.updateTodo("t1", { snoozedUntil: "2026-12-01T09:00:00.000Z" });
    await client.updateTodo("t1", { snoozedUntil: null });
    expect(bodies).toEqual([
      { owner: "researcher" },
      { snoozedUntil: "2026-12-01T09:00:00.000Z" },
      { snoozedUntil: null },
    ]);
  });

  it("surfaces a refused comment with the server's sentence", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () =>
        new Response(
          JSON.stringify({ error: "conflict", detail: "The owner is waiting for your answer to its question; answer that first." }),
          { status: 409 },
        )) as unknown as typeof fetch,
    });

    const failure = await client.commentOnTodo("t1", "hi").catch((error: unknown) => error);
    expect(errorMessage(failure)).toBe("The owner is waiting for your answer to its question; answer that first.");
  });

  it("watches authenticated thread-change events over SSE", async () => {
    const captured: { url?: string; headers?: RequestInit["headers"] } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: { Authorization: "Bearer secret" },
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.headers = init?.headers;
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("event: ready\ndata: {}\n\n"));
            controller.enqueue(
              new TextEncoder().encode(
                'event: changed\ndata: {"type":"upsert","threadId":"t1"}\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as unknown as typeof fetch,
    });
    const ready = vi.fn();
    const changed = vi.fn();

    await client.watchThreadChanges(new AbortController().signal, {
      onReady: ready,
      onChange: changed,
    });

    expect(captured.url).toBe("http://x/threads/events");
    expect(captured.headers).toEqual({
      accept: "text/event-stream",
      Authorization: "Bearer secret",
    });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("rejects a failed thread-change subscription", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(
      client.watchThreadChanges(new AbortController().signal, {
        onReady: () => {},
        onChange: () => {},
      }),
    ).rejects.toThrow("watch thread changes failed: 500");
  });

  it("cancels the thread-change response reader when its subscription is aborted", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: ready\ndata: {}\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    const abort = new AbortController();
    const watching = client.watchThreadChanges(abort.signal, {
      onReady: () => abort.abort(),
      onChange: () => {},
    });

    await expect(watching).resolves.toBeUndefined();
    expect(cancelled).toBe(true);
  });

  it("abandons a half-open thread-change stream after its heartbeat deadline", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    const watching = client.watchThreadChanges(
      new AbortController().signal,
      {
        onReady: () => {},
        onChange: () => {},
      },
    );
    const rejected = expect(watching).rejects.toThrow(
      "SSE stream received no data for 45000ms",
    );

    await vi.advanceTimersByTimeAsync(45_000);
    await rejected;
    expect(cancelled).toBe(true);
  });

  it("bounds opening a thread-change stream when the backend is half-open", async () => {
    vi.useFakeTimers();
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (() => new Promise<Response>(() => {})) as typeof fetch,
    });
    const watching = client.watchThreadChanges(
      new AbortController().signal,
      {
        onReady: () => {},
        onChange: () => {},
      },
    );
    const rejected = expect(watching).rejects.toThrow(
      "request timed out after 10000ms",
    );

    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
  });

  it("bounds status probes when a backend connection is half-open", async () => {
    vi.useFakeTimers();
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (() => new Promise<Response>(() => {})) as typeof fetch,
    });
    const status = client.getStatus();
    const rejected = expect(status).rejects.toThrow(
      "request timed out after 10000ms",
    );

    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
  });

  it("getState surfaces the durable awaiting_input flag as awaitingInput", async () => {
    const jsonFetch = (async () =>
      new Response(
        JSON.stringify({
          thread_id: "t1",
          checkpoint_id: "c9",
          values: {},
          next: ["tools"],
          created_at: "ts",
          awaiting_input: true,
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const client = new ApiClient({ baseUrl: "http://x", fetch: jsonFetch });
    expect((await client.getState("t1")).awaitingInput).toBe(true);
  });

  it("listTriggers GETs /triggers and returns the defs", async () => {
    const captured: { url?: string } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string) => {
        captured.url = url;
        return new Response(
          JSON.stringify([{ id: "trg_1", kind: "cron", enabled: true, cron: "0 9 * * *", createdAt: "ts" }]),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    const triggers = await client.listTriggers();
    expect(captured.url).toBe("http://x/triggers");
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ id: "trg_1", kind: "cron" });
  });

  it("listTriggers rejects a non-200 instead of masking it as an empty list", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(client.listTriggers()).rejects.toThrow("list triggers failed: 500");
  });

  it("reads a run's graph from its thread, not from the graph's current spec", async () => {
    const urls: string[] = [];
    const client = new ApiClient({
      baseUrl: "http://pizza.test",
      fetch: (async (url: string) => {
        urls.push(url);
        return Response.json({ id: "digest" });
      }) as unknown as typeof fetch,
    });
    expect(await client.getThreadGraph("run 1")).toEqual({ id: "digest" });
    expect(urls).toEqual(["http://pizza.test/threads/run%201/graph"]);
  });

  it("optional GET resolves to undefined on 404 but rejects other failures", async () => {
    const absent = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () => new Response("missing", { status: 404 })) as unknown as typeof fetch,
    });
    expect(await absent.getSkill("nope")).toBeUndefined();

    const broken = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(broken.getSkill("x")).rejects.toThrow("get skill failed: 500");
  });

  it("surfaces the server error detail in ApiError messages", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () =>
        new Response(JSON.stringify({ error: "boom", detail: "backend unavailable" }), {
          status: 503,
        })) as unknown as typeof fetch,
    });
    const error = await client.listModels().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      code: "boom",
      message: "list models failed: 503 backend unavailable",
    });
  });

  it("routes plugin graphs under their plugin and keeps them read-only", async () => {
    const urls: string[] = [];
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string) => {
        urls.push(url);
        return new Response("[]", { status: 200 });
      }) as unknown as typeof fetch,
    });
    await client.listGraphRuns("mail-tools/triage");
    await client.listGraphRuns("digest");
    expect(urls).toEqual(["http://x/plugins/mail-tools/graphs/triage/runs", "http://x/graphs/digest/runs"]);
    expect(graphPath("mail-tools/triage")).toBe("/plugins/mail-tools/graphs/triage");
    await expect(client.saveGraph({ version: 1, id: "mail-tools/triage", name: "T", nodes: [], edges: [] })).rejects.toThrow(/read-only/);
    await expect(client.deleteGraph("mail-tools/triage")).rejects.toThrow(/read-only/);
    expect(urls).toHaveLength(2);
  });

  it("asks the server to create a graph without replacing one", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init: RequestInit) => {
        requests.push({ url, init });
        return new Response(JSON.stringify({ error: "exists", detail: "a graph named g already exists" }), { status: 409 });
      }) as unknown as typeof fetch,
    });
    const error = await client
      .createGraph({ version: 1, id: "g", name: "G", nodes: [], edges: [] })
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 409 });
    expect(requests[0]).toMatchObject({ url: "http://x/graphs", init: { method: "POST" } });
    await expect(client.createGraph({ version: 1, id: "mail-tools/triage", name: "T", nodes: [], edges: [] })).rejects.toThrow(/read-only/);
    expect(requests).toHaveLength(1);
  });

  it("joins a list of validation problems into one detail", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async () =>
        new Response(
          JSON.stringify({ error: "invalid", detail: ["no edge leaves start", 'node "a" has no outgoing edge'] }),
          { status: 400 },
        )) as unknown as typeof fetch,
    });
    const error = await client
      .saveGraph({ version: 1, id: "g", name: "G", nodes: [], edges: [] })
      .catch((cause: unknown) => cause);
    expect(errorMessage(error)).toBe('no edge leaves start; node "a" has no outgoing edge');
  });

  it("shows a rejected request's own sentence as the user message", () => {
    const rejected = new ApiError(
      "update provider",
      400,
      "Bad Request",
      'Advanced request JSON cannot set "tools"; Pizza Bot controls those fields.',
    );

    expect(rejected.detail).toBe('Advanced request JSON cannot set "tools"; Pizza Bot controls those fields.');
    expect(errorMessage(rejected)).toBe('Advanced request JSON cannot set "tools"; Pizza Bot controls those fields.');
  });

  it("keeps the full message for machine codes, server errors, and missing details", () => {
    expect(errorMessage(new ApiError("list threads", 403, "Forbidden", "origin_not_allowed")))
      .toBe("list threads failed: 403 origin_not_allowed");
    expect(errorMessage(new ApiError("list models", 503, "Service Unavailable", "backend unavailable")))
      .toBe("list models failed: 503 backend unavailable");
    expect(errorMessage(new ApiError("get skill", 404, "Not Found")))
      .toBe("get skill failed: 404 Not Found");
    expect(errorMessage(new Error("offline"))).toBe("offline");
    expect(errorMessage("not an error")).toBeUndefined();
  });

  it("requests an unfiltered forced model catalog refresh", async () => {
    const captured: { url?: string } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string) => {
        captured.url = url;
        return new Response(JSON.stringify({ models: [], providers: [], default: "" }));
      }) as unknown as typeof fetch,
    });

    await client.listModels(true, true);

    expect(captured.url).toBe("http://x/models?include_disabled=true&refresh=true");
  });

  it("createTrigger POSTs the def and returns the server's created trigger", async () => {
    const captured: { url?: string; method?: string | undefined; body?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
        return new Response(
          JSON.stringify({ id: "trg_new", kind: "cron", enabled: true, cron: "0 8 * * 1", createdAt: "ts" }),
          { status: 201 },
        );
      }) as unknown as typeof fetch,
    });
    const created = await client.createTrigger({ kind: "cron", cron: "0 8 * * 1" });
    expect(captured.url).toBe("http://x/triggers");
    expect(captured.method).toBe("POST");
    expect(captured.body).toMatchObject({ kind: "cron" });
    expect(created.id).toBe("trg_new");
  });

  it("updateTrigger PATCHes /triggers/:id and returns the updated def", async () => {
    const captured: { url?: string; method?: string | undefined; body?: unknown } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
        return new Response(
          JSON.stringify({ id: "trg_1", kind: "cron", enabled: false, cron: "0 9 * * *", createdAt: "ts" }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    const updated = await client.updateTrigger("trg_1", { enabled: false });
    expect(captured.url).toBe("http://x/triggers/trg_1");
    expect(captured.method).toBe("PATCH");
    expect(captured.body).toEqual({ enabled: false });
    expect(updated.enabled).toBe(false);
  });

  it("deleteTrigger DELETEs /triggers/:id and returns the deleted flag", async () => {
    const captured: { url?: string; method?: string | undefined } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(await client.deleteTrigger("trg_1")).toBe(true);
    expect(captured.url).toBe("http://x/triggers/trg_1");
    expect(captured.method).toBe("DELETE");
  });

  it("runTrigger POSTs the manual /run route (no secret) and maps the run ids", async () => {
    const captured: { url?: string; method?: string | undefined; headers?: Record<string, string> } = {};
    const client = new ApiClient({
      baseUrl: "http://x",
      fetch: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.method = init?.method;
        captured.headers = init?.headers as Record<string, string>;
        return new Response(JSON.stringify({ run_id: "rn", thread_id: "tn", status: "running" }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const res = await client.runTrigger("trg_cron");
    expect(captured.url).toBe("http://x/triggers/trg_cron/run");
    expect(captured.method).toBe("POST");
    expect(captured.headers?.["x-trigger-secret"]).toBeUndefined();
    expect(res).toEqual({ runId: "rn", threadId: "tn", status: "running" });
  });

  it("fetchAttachment forwards configured authentication headers", async () => {
    let captured: RequestInit | undefined;
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: { authorization: "Bearer secret" },
      fetch: (async (_url: string, init?: RequestInit) => {
        captured = init;
        return new Response("bytes", { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect(await (await client.fetchAttachment("a/b")).text()).toBe("bytes");
    expect(captured?.headers).toEqual({ authorization: "Bearer secret" });
  });
});
