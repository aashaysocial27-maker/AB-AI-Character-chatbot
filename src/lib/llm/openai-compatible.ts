import "server-only";
import OpenAI from "openai";
import { MAX_OUTPUT_TOKENS, type StreamReply } from "./types";

/**
 * OpenAI and Groq share the Chat Completions format: the persona is simply the
 * first message, with role "system", followed by the user/assistant turns.
 */
function createStreamer(baseURL?: string, vision = true): StreamReply {
  return async function* ({ apiKey, model, systemInstruction, messages, images, signal }) {
    const client = new OpenAI({ apiKey, baseURL, maxRetries: 1 });

    const stream = await client.chat.completions.create(
      {
        model,
        stream: true,
        max_completion_tokens: MAX_OUTPUT_TOKENS,
        messages: [
          { role: "system", content: systemInstruction },
          ...messages.map((m, i) =>
            m.role === "model"
              ? { role: "assistant" as const, content: m.text }
              : {
                  role: "user" as const,
                  content:
                    vision && images?.length && i === messages.length - 1
                      ? [
                          { type: "text" as const, text: m.text },
                          ...images.map((img) => ({
                            type: "image_url" as const,
                            image_url: { url: `data:${img.mediaType};base64,${img.data}` },
                          })),
                        ]
                      : m.text,
                },
          ),
        ],
      },
      { signal },
    );

    for await (const chunk of stream) {
      const text = chunk.choices[0]?.delta?.content;
      if (text) yield text;
    }
  };
}

export const streamOpenAI = createStreamer();
// The listed Groq models read text only, so pictures are left out there.
export const streamGroq = createStreamer("https://api.groq.com/openai/v1", false);
