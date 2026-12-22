import { describe, it, expect } from "vitest";
import { ToolMessage } from "@langchain/core/messages";
import { GraphDrained, GraphInterrupt } from "@langchain/langgraph";
import { ToolInvocationError } from "langchain";
import { toolErrorRecoveryMiddleware } from "./tool-error-middleware.js";

function wrapToolCall() {
  const mw = toolErrorRecoveryMiddleware() as unknown as {
    wrapToolCall: (
      req: { toolCall: { id?: string; name: string; args?: unknown } },
      handler: (req: unknown) => Promise<unknown>,
    ) => Promise<unknown>;
  };
  return mw.wrapToolCall;
}

const request = (name = "task", id = "call_1") => ({ toolCall: { id, name, args: {} } });

describe("toolErrorRecoveryMiddleware", () => {
  it("passes a successful tool result straight through", async () => {
    const wrap = wrapToolCall();
    const ok = new ToolMessage({ content: "done", tool_call_id: "call_1", name: "task" });
    const out = await wrap(request(), async () => ok);
    expect(out).toBe(ok);
  });

  it("converts a thrown tool error into a status:error ToolMessage the model can retry", async () => {
    const wrap = wrapToolCall();
    const out = (await wrap(request("task", "call_9"), async () => {
      throw new Error("subagent_type: Required");
    })) as ToolMessage;
    expect(ToolMessage.isInstance(out)).toBe(true);
    expect(out.status).toBe("error");
    expect(out.tool_call_id).toBe("call_9");
    expect(out.name).toBe("task");
    expect(String(out.content)).toContain("subagent_type: Required");
    expect(String(out.content)).toContain("try again");
  });

  it("does not blame the arguments when the tool failed on authorization", async () => {
    const wrap = wrapToolCall();
    const out = (await wrap(request("web_search", "call_auth"), async () => {
      throw new Error(
        "Authorization error - Insufficient permissions. Open Settings → AWS to authenticate.",
      );
    })) as ToolMessage;

    expect(String(out.content)).toContain("Insufficient permissions");
    expect(String(out.content)).toContain("credentials");
    expect(String(out.content)).not.toMatch(/fix the arguments/);
  });

  it("tells the model to stop retrying a persistently rate-limited source", async () => {
    const wrap = wrapToolCall();
    const rateLimit = Object.assign(new Error("request rejected"), {
      code: "RATE_LIMIT",
    });
    const out = (await wrap(request("search", "call_rate"), async () => {
      throw rateLimit;
    })) as ToolMessage;

    expect(String(out.content)).toContain("rate-limited");
    expect(String(out.content)).toContain("Retry this tool at most once");
    expect(String(out.content)).toContain("partial results");
    expect(String(out.content)).not.toContain("fix the arguments");
  });

  it("recognizes a nested HTTP 429 without relying on provider message text", async () => {
    const wrap = wrapToolCall();
    const rateLimit = Object.assign(new Error("request rejected"), { status: 429 });
    const invocationError = new ToolInvocationError(rateLimit, {
      id: "call_rate",
      name: "search",
      args: {},
      type: "tool_call",
    });
    const out = (await wrap(request("search", "call_rate"), async () => {
      throw invocationError;
    })) as ToolMessage;

    expect(String(out.content)).toContain("rate-limited");
    expect(String(out.content)).not.toContain("fix the arguments");
  });

  it("RE-THROWS a graph interrupt (HITL must still pause, not be swallowed)", async () => {
    const wrap = wrapToolCall();
    const interrupt = new GraphInterrupt([{ value: "approve?", id: "i1" }]);
    await expect(
      wrap(request(), async () => {
        throw interrupt;
      }),
    ).rejects.toBe(interrupt);
  });

  it("re-throws a drain so the run can stop and resume later", async () => {
    const wrap = wrapToolCall();
    const drained = new GraphDrained("shutting down");
    await expect(
      wrap(request(), async () => {
        throw drained;
      }),
    ).rejects.toBe(drained);
  });

  it("handles a non-Error throw by stringifying it", async () => {
    const wrap = wrapToolCall();
    const out = (await wrap(request(), async () => {
      throw "boom";
    })) as ToolMessage;
    expect(out.status).toBe("error");
    expect(String(out.content)).toContain("boom");
  });

  it("unwraps tool input errors without exposing their embedded stack", async () => {
    const wrap = wrapToolCall();
    const parseError = new Error("Received tool input did not match expected schema");
    parseError.stack = `${parseError.message}\n    at DynamicStructuredTool.call (/workspace/tool.ts:1:1)`;
    const invocationError = new ToolInvocationError(parseError, {
      id: "call_2",
      name: "search_accounts",
      args: { condition: {} },
      type: "tool_call",
    });

    const out = (await wrap(request("search_accounts", "call_2"), async () => {
      throw invocationError;
    })) as ToolMessage;

    expect(String(out.content)).toContain(parseError.message);
    expect(String(out.content)).not.toContain("DynamicStructuredTool.call");
  });
});
