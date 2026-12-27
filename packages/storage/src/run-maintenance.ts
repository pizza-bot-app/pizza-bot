/** Best-effort indexing, titles, and presentation updates after a run completes. */
import type { ThreadStore } from "./threads.js";
import type { SearchStore, IndexableMessage } from "./search.js";
import { messageText, messageRole } from "./search.js";
import { markdownToPlainText } from "./plain-text.js";
import {
  isDefaultTitle,
  cleanTitle,
  TITLE_SYSTEM_PROMPT,
  buildTitleUserMessage,
} from "./title.js";

const PREVIEW_MAX = 140;

export interface RunMaintenanceDeps {
  readonly threadStore: ThreadStore;
  readonly search: SearchStore;
  getMessages(threadId: string): Promise<IndexableMessage[]>;
  generateTitle(userMessage: string, assistantMessage: string): Promise<string | undefined>;
  log?: (msg: string) => void;
}

/** Tool, system, and textless messages do not produce sidebar previews. */
export function previewOf(
  messages: IndexableMessage[],
): { lastMessage?: string; lastMessageRole?: string } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const role = messageRole(m);
    if (role === "tool" || role === "system") continue;
    const raw = messageText(m).trim();
    if (!raw) continue;
    // A message that is only markers, such as "---", still needs a preview.
    const text = markdownToPlainText(raw) || raw.replace(/\s+/g, " ");
    return {
      lastMessage: text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX)}…` : text,
      lastMessageRole: role,
    };
  }
  return {};
}

export function firstTextByRole(messages: IndexableMessage[], role: string): string {
  for (const m of messages) {
    if (messageRole(m) !== role) continue;
    const text = messageText(m).trim();
    if (text) return text;
  }
  return "";
}

export class RunMaintenance {
  constructor(private readonly deps: RunMaintenanceDeps) {}

  /** Reindexing must create the thread row before title generation reads it. */
  async onRunEnd(threadId: string): Promise<void> {
    const messages = await this.reindexThread(threadId);
    await this.maybeGenerateTitle(threadId, messages);
  }

  async reindexThread(threadId: string): Promise<IndexableMessage[] | undefined> {
    let messages: IndexableMessage[] | undefined;
    try {
      // Run activity remains authoritative even if checkpoint reads or indexing fail.
      this.deps.threadStore.ensure({ threadId });
      this.deps.threadStore.touch(threadId);
      messages = await this.deps.getMessages(threadId);
      this.deps.search.reindexThread(threadId, messages);
      this.deps.threadStore.update(threadId, previewOf(messages));
    } catch (error) {
      // Search indexing is best-effort.
      this.logFailure("reindex", threadId, error);
    }
    return messages;
  }

  /**
   * Generate only from a completed opening exchange, and never replace a
   * non-default title.
   */
  async maybeGenerateTitle(threadId: string, loaded?: IndexableMessage[]): Promise<void> {
    try {
      const thread = this.deps.threadStore.get(threadId);
      if (!thread || !isDefaultTitle(thread.title)) return;

      const messages = loaded ?? (await this.deps.getMessages(threadId));
      const userMessage = firstTextByRole(messages, "human");
      const assistantMessage = firstTextByRole(messages, "ai");
      if (!userMessage || !assistantMessage) return;

      const raw = await this.deps.generateTitle(userMessage, assistantMessage);
      const title = cleanTitle(raw);
      if (!title) return;

      // Recheck after the model call to avoid overwriting a concurrent rename.
      const fresh = this.deps.threadStore.get(threadId);
      if (!fresh || !isDefaultTitle(fresh.title)) return;
      this.deps.threadStore.update(threadId, { title });
      this.deps.log?.(`✨ Generated title for thread ${threadId}: "${title}"`);
    } catch (error) {
      // Title generation is best-effort.
      this.logFailure("title generation", threadId, error);
    }
  }

  private logFailure(step: string, threadId: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.deps.log?.(`[maintenance] ${step} failed for thread ${threadId}: ${detail}`);
  }
}

export { TITLE_SYSTEM_PROMPT, buildTitleUserMessage };
