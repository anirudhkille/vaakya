import OpenAI from "openai";
import { randomUUID } from "node:crypto";

const sessionId = randomUUID();

const apiKey = process.env.VAK_API_KEY;
if (!apiKey) {
  throw new Error("VAK_API_KEY is not set. Copy .env.example to .env and add your key.");
}

const client = new OpenAI({
  baseURL: process.env.VAK_BASE_URL ?? "https://opencode.ai/zen/go/v1",
  apiKey,
  defaultHeaders: {
    "x-opencode-session": sessionId,
    "User-Agent": "vaakya/0.0.1",
  },
});

const stream = await client.chat.completions.create({
  model: process.env.VAK_MODEL ?? "deepseek-v4.1-flash",
  messages: [{ role: "user", content: "Hello, who are you?" }],
  stream: true,
});

for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
}
console.log();
