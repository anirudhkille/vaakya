// Conversation context: history plus token accounting. Truncation arrives with
// Phase 5; for now the full history is sent on every request.
import type { ContentBlock, Message, Usage } from "./provider";

export class Context {
  readonly system: string;
  readonly messages: Message[] = [];
  readonly usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };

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
  }

  /** Reset the conversation but keep the system prompt and lifetime usage. */
  clear(): void {
    this.messages.length = 0;
  }

  get turns(): number {
    return this.messages.length;
  }
}
