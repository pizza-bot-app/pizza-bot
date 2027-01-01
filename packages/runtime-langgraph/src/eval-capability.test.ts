import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCatalog, SkillCatalog } from "@pizza-bot/core";

const mocks = vi.hoisted(() => ({
  createDeepAgent: vi.fn(),
  createSubAgentMiddleware: vi.fn(),
  createCodeInterpreterMiddleware: vi.fn(),
  modelCallLimitMiddleware: vi.fn(),
  toolCallLimitMiddleware: vi.fn(),
}));

vi.mock("deepagents", async () => {
  const actual = await vi.importActual<typeof import("deepagents")>("deepagents");
  return {
    ...actual,
    createDeepAgent: mocks.createDeepAgent,
    createSubAgentMiddleware: mocks.createSubAgentMiddleware,
  };
});

vi.mock("@langchain/quickjs", () => ({
  createCodeInterpreterMiddleware: mocks.createCodeInterpreterMiddleware,
  validateResponseSchema: vi.fn(),
  DEFAULT_MAX_PTC_CALLS: 256,
  DEFAULT_MEMORY_LIMIT: 1024,
  DEFAULT_MAX_STACK_SIZE: 512,
}));

vi.mock("langchain", async () => {
  const actual = await vi.importActual<typeof import("langchain")>("langchain");
  return {
    ...actual,
    modelCallLimitMiddleware: mocks.modelCallLimitMiddleware,
    toolCallLimitMiddleware: mocks.toolCallLimitMiddleware,
  };
});

import { createPizzaBotAgent } from "./index.js";

function mailAgent(interrupt = false): AgentCatalog {
  return new Map([[
    "mailer",
    {
      id: "mailer",
      name: "Mailer",
      description: "Sends mail.",
      systemPrompt: "Send carefully.",
      source: "user",
      declaredTools: ["mcp:outlook:send"],
      skills: [],
      interruptOn: interrupt
        ? { "mcp:outlook:send": { allowedDecisions: ["approve", "edit", "reject"] } }
        : {},
    },
  ]]);
}

const guideSkill: SkillCatalog = new Map([[
  "guide",
  {
    id: "guide",
    name: "guide",
    description: "Explains the product.",
    source: "builtin",
    files: [{
      path: "/skills/guide/SKILL.md",
      content: "---\nname: guide\ndescription: Explains the product.\n---\n\nRead the references.",
    }],
  },
]]);

interface RosterSpec {
  tools?: unknown[];
  interruptOn?: unknown;
  middleware: Array<{ name?: string }>;
}

function dispatchedRoster(): RosterSpec[] {
  const options = mocks.createSubAgentMiddleware.mock.calls.at(-1)![0] as {
    subagents: RosterSpec[];
  };
  return options.subagents;
}

describe("Pizza Bot graph assembly", () => {
  beforeEach(() => {
    mocks.createDeepAgent.mockReset();
    mocks.createDeepAgent.mockResolvedValue({});
    mocks.createSubAgentMiddleware.mockReset();
    mocks.createSubAgentMiddleware.mockReturnValue({ name: "subAgentMiddleware" });
    mocks.createCodeInterpreterMiddleware.mockReset();
    mocks.createCodeInterpreterMiddleware.mockImplementation((options) => ({
      name: "CodeInterpreterMiddleware",
      options,
      // The worker wrapper rebuilds the eval tool from upstream's own instance.
      tools: [
        {
          name: "eval",
          description: "Runs code.",
          schema: {
            type: "object",
            properties: { code: { type: "string" } },
            required: ["code"],
          },
        },
      ],
      wrapModelCall: (request: unknown, handler: (r: unknown) => unknown) => handler(request),
    }));
    mocks.modelCallLimitMiddleware.mockReset();
    mocks.modelCallLimitMiddleware.mockReturnValue({ name: "ModelCallLimitMiddleware" });
    mocks.toolCallLimitMiddleware.mockReset();
    mocks.toolCallLimitMiddleware.mockReturnValue({ name: "ToolCallLimitMiddleware" });
  });

  it("keeps eval available without agents, with nothing to dispatch to", async () => {
    await createPizzaBotAgent("prompt", { model: { modelId: "test" } as never });

    const params = mocks.createDeepAgent.mock.calls[0]![0] as {
      middleware: Array<{ name?: string }>;
      subagents?: unknown[];
    };
    expect(params.middleware.map((middleware) => middleware.name)).toContain(
      "currentDateTime",
    );
    expect(params.middleware.map((middleware) => middleware.name)).toEqual(
      expect.arrayContaining([
        "ModelCallLimitMiddleware",
        "ToolCallLimitMiddleware",
      ]),
    );
    expect(mocks.modelCallLimitMiddleware).toHaveBeenCalledWith({
      runLimit: 40,
      exitBehavior: "end",
    });
    expect(mocks.toolCallLimitMiddleware).toHaveBeenCalledWith({
      runLimit: 100,
      exitBehavior: "continue",
    });
    expect(params.subagents).toBeUndefined();
    expect(mocks.createCodeInterpreterMiddleware).toHaveBeenCalledWith(
      expect.objectContaining({ subagents: false }),
    );
  });

  it("uses the configured tool-call limit", async () => {
    await createPizzaBotAgent("prompt", {
      model: { modelId: "test" } as never,
      maxToolCalls: 73,
    });
    expect(mocks.toolCallLimitMiddleware).toHaveBeenCalledWith({
      runLimit: 73,
      exitBehavior: "continue",
    });

    mocks.toolCallLimitMiddleware.mockClear();
    await createPizzaBotAgent("prompt", {
      model: { modelId: "test" } as never,
      maxToolCalls: -1,
    });
    const params = mocks.createDeepAgent.mock.calls.at(-1)![0] as {
      middleware: Array<{ name?: string }>;
    };
    expect(mocks.toolCallLimitMiddleware).not.toHaveBeenCalled();
    expect(params.middleware.map((middleware) => middleware.name))
      .not.toContain("ToolCallLimitMiddleware");
  });

  it("uses the configured subagent limit and omits both limiters when unlimited", async () => {
    await createPizzaBotAgent("prompt", {
      model: { modelId: "test" } as never,
      checkpointer: {},
      agents: mailAgent(),
      tools: { "mcp:outlook:send": { name: "outlook__send" } },
      catalog: { outlook: ["send"] },
      maxSubagentToolCalls: 73,
    });
    expect(mocks.toolCallLimitMiddleware.mock.calls).toEqual([
      [{ runLimit: 100, exitBehavior: "continue" }],
      [{ runLimit: 73, exitBehavior: "continue" }],
    ]);

    mocks.toolCallLimitMiddleware.mockClear();
    await createPizzaBotAgent("prompt", {
      model: { modelId: "test" } as never,
      checkpointer: {},
      agents: mailAgent(),
      tools: { "mcp:outlook:send": { name: "outlook__send" } },
      catalog: { outlook: ["send"] },
      maxToolCalls: -1,
      maxSubagentToolCalls: -1,
    });

    const rootParams = mocks.createDeepAgent.mock.calls.at(-1)![0] as {
      middleware: Array<{ name?: string }>;
    };
    const workerParams = dispatchedRoster()[0]!;
    expect(mocks.toolCallLimitMiddleware).not.toHaveBeenCalled();
    expect(rootParams.middleware.map((middleware) => middleware.name))
      .not.toContain("ToolCallLimitMiddleware");
    expect(workerParams.middleware.map((middleware) => middleware.name))
      .not.toContain("ToolCallLimitMiddleware");
  });

  it("dispatches each agent as a declarative spec behind its declared tools and HITL policy", async () => {
    const send = { name: "outlook__send" };
    await createPizzaBotAgent("prompt", {
      model: { modelId: "test" } as never,
      checkpointer: {},
      agents: mailAgent(true),
      tools: { "mcp:outlook:send": send },
      catalog: { outlook: ["send"] },
    });

    const subagentParams = dispatchedRoster()[0]!;
    expect(subagentParams).toEqual(
      expect.objectContaining({
        tools: [send, expect.objectContaining({ name: "ask_user" })],
        interruptOn: {
          outlook__send: { allowedDecisions: ["approve", "edit", "reject"] },
          ask_user: expect.objectContaining({ allowedDecisions: ["respond"] }),
        },
      }),
    );
    expect(subagentParams).not.toHaveProperty("runnable");
    expect(subagentParams).not.toHaveProperty("skills");
    expect(subagentParams.middleware.map((middleware) => middleware.name))
      .not.toContain("SkillsMiddleware");
    expect(mocks.modelCallLimitMiddleware.mock.calls).toEqual([
      [{ runLimit: 40, exitBehavior: "end" }],
      [{ runLimit: 40, exitBehavior: "end" }],
    ]);
    expect(mocks.toolCallLimitMiddleware.mock.calls).toEqual([
      [{ runLimit: 100, exitBehavior: "continue" }],
      [{ runLimit: 150, exitBehavior: "continue" }],
    ]);
    const params = mocks.createDeepAgent.mock.calls[0]![0] as {
      subagents?: unknown[];
      skills?: string[];
    };
    expect(params.subagents).toBeUndefined();
    expect(params.skills).toBeUndefined();
    expect(mocks.createCodeInterpreterMiddleware).toHaveBeenCalledWith(
      expect.objectContaining({ subagents: true }),
    );
  });

  it("mounts native skills on the orchestrator only for its root skills", async () => {
    await createPizzaBotAgent("prompt", {
      model: { modelId: "test" } as never,
      skills: guideSkill,
      rootSkills: ["guide", "not-installed"],
    });
    const mounted = mocks.createDeepAgent.mock.calls.at(-1)![0] as { skills?: string[] };
    expect(mounted.skills).toEqual(["/skills/guide/"]);

    await createPizzaBotAgent("prompt", {
      model: { modelId: "test" } as never,
      skills: guideSkill,
    });
    const unmounted = mocks.createDeepAgent.mock.calls.at(-1)![0] as { skills?: string[] };
    expect(unmounted.skills).toBeUndefined();
  });

  it("adds live local-folder context to the orchestrator and subagents", async () => {
    await createPizzaBotAgent("prompt", {
      model: { modelId: "test" } as never,
      agents: mailAgent(),
      tools: { "mcp:outlook:send": { name: "outlook__send" } },
      catalog: { outlook: ["send"] },
      localFolders: () => [],
    });

    const params = mocks.createDeepAgent.mock.calls[0]![0] as {
      middleware: Array<{ name?: string }>;
    };
    expect(params.middleware.map((middleware) => middleware.name)).toEqual(
      expect.arrayContaining([
        "currentDateTime",
        "localFolderContext",
      ]),
    );

    const subagentParams = dispatchedRoster()[0]!;
    expect(subagentParams.middleware.map((middleware) => middleware.name)).toEqual(
      expect.arrayContaining([
        "currentDateTime",
        "localFolderContext",
      ]),
    );
  });

  it("requires durable checkpoints when an agent enables HITL", async () => {
    await expect(
      createPizzaBotAgent("prompt", {
        model: { modelId: "test" } as never,
        agents: mailAgent(true),
      }),
    ).rejects.toThrow("checkpointer is required for HITL");
  });
});
