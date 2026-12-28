/** Tools over the user's Todo list for the root agent and graph tool nodes; subagents never receive them. */
import { tool, type StructuredToolInterface, type ToolRunnableConfig } from "@langchain/core/tools";
import { z } from "zod";
import {
  todoAssignmentSchema,
  todoCreateSchema,
  todoPatchSchema,
  TODO_STEPS_MAX,
  type GraphBuiltinTodoRef,
  type Todo,
  type TodoAccess,
} from "@pizza-bot/core";

const LIST_LIMIT = 50;
const NOTES_PREVIEW = 300;

const dueDate = z
  .string()
  .describe("Calendar date as YYYY-MM-DD in the user's local zone; use the current date from context.");

const listSchema = z.object({
  includeCompleted: z.boolean().optional().describe("Also return completed Todos. Defaults to false."),
  limit: z.number().int().min(1).max(LIST_LIMIT).optional().describe(`At most this many, newest first. Defaults to ${LIST_LIMIT}.`),
});

const createSchema = z.object({
  title: z.string().describe("Short imperative title, e.g. 'Renew passport'."),
  notes: z
    .string()
    .optional()
    .describe(
      "Required. A short brief for whoever works on this later without this conversation: what was " +
        "asked, the decisions made so far, and what done means.",
    ),
  dueDate: dueDate.optional(),
  importance: z.enum(["normal", "high"]).optional(),
  steps: z.array(z.string()).max(TODO_STEPS_MAX).optional().describe("Checklist step titles, in order."),
  linkConversation: z
    .boolean()
    .optional()
    .describe("Record this conversation as the Todo's origin, so the user can return to it. Defaults to true."),
});

const updateSchema = z.object({
  id: z.string().describe("The Todo id from list_todos or create_todo."),
  title: z.string().optional(),
  notes: z.string().optional().describe("Replaces the notes."),
  dueDate: dueDate.nullable().optional().describe("YYYY-MM-DD, or null to clear the due date."),
  importance: z.enum(["normal", "high"]).optional(),
  completed: z.boolean().optional(),
  steps: z
    .array(z.object({ id: z.string().optional(), title: z.string(), completed: z.boolean().optional() }))
    .max(TODO_STEPS_MAX)
    .optional()
    .describe("Replaces the whole checklist. Repeat a step's id to keep it; omit id for a new step."),
});

const assignSchema = z.object({
  id: z.string().describe("The Todo id from list_todos or create_todo."),
  owner: z
    .string()
    .min(1)
    .nullable()
    .describe("An agent's id, or null to return the Todo to the user."),
  checkIn: todoAssignmentSchema.shape.checkIn.describe(
    "Five-field cron in the user's local time for how often it checks in. Omit to keep the current " +
      "schedule (none for a new assignment); null to stop scheduled check-ins.",
  ),
});

function threadIdOf(config: ToolRunnableConfig | undefined): string | undefined {
  const threadId = (config?.configurable as { thread_id?: unknown } | undefined)?.thread_id;
  return typeof threadId === "string" && threadId ? threadId : undefined;
}

function view(todo: Todo): Record<string, unknown> {
  return {
    id: todo.id,
    title: todo.title,
    ...(todo.notes
      ? { notes: todo.notes.length > NOTES_PREVIEW ? `${todo.notes.slice(0, NOTES_PREVIEW)}…` : todo.notes }
      : {}),
    ...(todo.dueDate ? { dueDate: todo.dueDate } : {}),
    importance: todo.importance,
    ...(todo.owner ? { owner: todo.owner } : {}),
    ...(todo.checkIn ? { checkIn: todo.checkIn } : {}),
    completed: todo.completed,
    steps: todo.steps,
    ...(todo.originThreadId ? { fromConversation: true } : {}),
  };
}

function invalid(error: z.ZodError): Error {
  return new Error(
    `Invalid Todo: ${error.issues.map((issue) => `${issue.path.join(".") || "input"} ${issue.message}`).join("; ")}`,
  );
}

export function todoTools(todos: TodoAccess) {
  const listTodos = tool(
    (input: z.infer<typeof listSchema>) => {
      const all = todos.list({ includeCompleted: input.includeCompleted ?? false });
      const shown = all.slice(0, input.limit ?? LIST_LIMIT).map(view);
      return JSON.stringify(all.length > shown.length ? { todos: shown, omitted: all.length - shown.length } : shown);
    },
    {
      name: "list_todos",
      description:
        "List the user's Todos (their to-do list), incomplete ones by default. " +
        "Use it when the user asks about their Todos or to find a Todo's id before updating it.",
      schema: listSchema,
    },
  );

  const createTodo = tool(
    (input: z.infer<typeof createSchema>, config?: ToolRunnableConfig) => {
      if (!input.notes?.trim()) {
        throw new Error(
          "create_todo needs a brief in notes: what the user asked, the decisions made so far, and what " +
            "done means. Whoever works on this Todo later cannot read this conversation's details.",
        );
      }
      const threadId = input.linkConversation === false ? undefined : threadIdOf(config);
      const parsed = todoCreateSchema.safeParse({
        title: input.title,
        notes: input.notes,
        ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
        ...(input.importance !== undefined ? { importance: input.importance } : {}),
        ...(input.steps ? { steps: input.steps.map((title) => ({ title })) } : {}),
        ...(threadId ? { originThreadId: threadId } : {}),
      });
      if (!parsed.success) throw invalid(parsed.error);
      return JSON.stringify(view(todos.create(parsed.data)));
    },
    {
      name: "create_todo",
      description:
        "Add a Todo to the user's to-do list. Only call this when the user asks you to " +
        "add, track, or remind them of something; never create Todos on your own initiative.",
      schema: createSchema,
    },
  );

  const updateTodo = tool(
    (input: z.infer<typeof updateSchema>) => {
      const { id, ...patch } = input;
      const parsed = todoPatchSchema.safeParse(patch);
      if (!parsed.success) throw invalid(parsed.error);
      const updated = todos.update(id, parsed.data);
      if (!updated) throw new Error(`No Todo has id ${JSON.stringify(id)}; call list_todos for current ids.`);
      return JSON.stringify(view(updated));
    },
    {
      name: "update_todo",
      description:
        "Edit one of the user's Todos: rename it, change notes, due date, importance, or " +
        "steps, or mark it complete or incomplete. Only when the user asks for the change.",
      schema: updateSchema,
    },
  );

  const assignTodo = tool(
    async (input: z.infer<typeof assignSchema>) => {
      const updated = await todos.assign(input.id, {
        owner: input.owner,
        ...(input.checkIn !== undefined ? { checkIn: input.checkIn } : {}),
      });
      if (!updated) throw new Error(`No Todo has id ${JSON.stringify(input.id)}; call list_todos for current ids.`);
      return JSON.stringify(view(updated));
    },
    {
      name: "assign_todo",
      description:
        "Assign one of the user's Todos to an agent, which starts on it in a background check-in, " +
        "or take it back. Only when the user asks for it. " +
        "Tell the user who has it and any check-in schedule. A checkIn without nextRunAt is paused; say so.",
      schema: assignSchema,
    },
  );

  return [listTodos, createTodo, updateTodo, assignTodo] as const;
}

/**
 * Built-in Todo tools exposed to declarative graph `tool` nodes. `assign_todo`
 * is withheld: only the user assigns Todos to agents.
 */
export function graphTodoTools(todos: TodoAccess): Record<GraphBuiltinTodoRef, StructuredToolInterface> {
  const [listTodos, createTodo, updateTodo] = todoTools(todos);
  return {
    "builtin:create_todo": createTodo,
    "builtin:list_todos": listTodos,
    "builtin:update_todo": updateTodo,
  };
}
