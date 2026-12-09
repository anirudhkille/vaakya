// Conversation context: history plus token accounting. The loop may replace the
// history wholesale after compaction, so callers must treat it as mutable state.
import type { ContentBlock, Message, Usage } from "./provider";

export class Context {
  readonly system: string;
  /** Current history. Never reassign; use replaceHistory so references stay valid. */
  readonly messages: Message[] = [];
  readonly usage: Usage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
  };

  constructor(system: string) {
    this.system = system;
  }

  addUser(text: string): void {
    this.messages.push({ role: "user", content: [{ type: "text", text }] });
  }

  addAssistant(content: ContentBlock[]): void {
    this.messages.push({ role: "assistant", content });
  }

  addToolResults(content: ContentBlock[]): void {
    this.messages.push({ role: "user", content });
  }

  recordUsage(usage: Usage): void {
    this.usage.inputTokens += usage.inputTokens;
    this.usage.outputTokens += usage.outputTokens;
    this.usage.cachedInputTokens =
      (this.usage.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
    this.usage.cacheWriteTokens =
      (this.usage.cacheWriteTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  }

  /** Swap the history in place, preserving the array identity. */
  replaceHistory(messages: Message[]): void {
    this.messages.splice(0, this.messages.length, ...messages);
  }

  /** Reset the conversation but keep the system prompt and lifetime usage. */
  clear(): void {
    this.messages.length = 0;
  }

  get turns(): number {
    return this.messages.length;
  }
}
