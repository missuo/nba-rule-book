const baseURL = "https://api.openai.com/v1";

type APIError = {
  error?: {
    message?: string;
    type?: string;
  };
};

export async function embedText(apiKey: string, model: string, input: string): Promise<number[]> {
  const response = await fetch(`${baseURL}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": "nba-rule-book-worker/0.1"
    },
    body: JSON.stringify({
      model,
      input: [input],
      encoding_format: "float"
    })
  });

  if (!response.ok) {
    throw await toAPIError(response);
  }

  const payload = await response.json() as {
    data?: Array<{ embedding?: number[] }>;
  };

  const embedding = payload.data?.[0]?.embedding;
  if (!embedding) {
    throw new Error("Embedding response was empty.");
  }

  return embedding;
}

export async function chatCompletion(apiKey: string, model: string, systemPrompt: string, userPrompt: string): Promise<string> {
  const response = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": "nba-rule-book-worker/0.1"
    },
    body: JSON.stringify({
      model,
      stream: false,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ]
    })
  });

  if (!response.ok) {
    throw await toAPIError(response);
  }

  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };

  const content = decodeChatContent(payload.choices?.[0]?.message?.content);
  if (!content) {
    throw new Error("Chat response had no usable content.");
  }

  return content;
}

export async function streamChatCompletion(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  onDelta: (delta: string) => void | Promise<void>
): Promise<void> {
  const response = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": "nba-rule-book-worker/0.1"
    },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ]
    })
  });

  if (!response.ok) {
    throw await toAPIError(response);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Streaming response body is not available.");
  }

  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });

    let separatorIndex = buffer.indexOf("\n\n");
    while (separatorIndex >= 0) {
      const block = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex + 2);
      await processSSEBlock(block, onDelta);
      separatorIndex = buffer.indexOf("\n\n");
    }
  }

  if (buffer.trim()) {
    await processSSEBlock(buffer, onDelta);
  }
}

async function processSSEBlock(block: string, onDelta: (delta: string) => void | Promise<void>): Promise<void> {
  if (!block.trim()) {
    return;
  }

  const lines = block.split("\n");
  const dataLines = lines
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6));

  if (!dataLines.length) {
    return;
  }

  const payload = dataLines.join("\n");
  if (payload === "[DONE]") {
    return;
  }

  const parsed = JSON.parse(payload) as {
    choices?: Array<{ delta?: { content?: unknown } }>;
  };

  for (const choice of parsed.choices ?? []) {
    const text = decodeChatContent(choice.delta?.content);
    if (!text) {
      continue;
    }
    await onDelta(text);
  }
}

function decodeChatContent(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }

  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }

  return "";
}

async function toAPIError(response: Response): Promise<Error> {
  const text = await response.text();
  try {
    const payload = JSON.parse(text) as APIError;
    const message = payload.error?.message;
    const type = payload.error?.type;
    if (message) {
      return new Error(type ? `OpenAI API error (${type}): ${message}` : message);
    }
  } catch {
    // Fall through.
  }

  return new Error(`OpenAI API returned status ${response.status}.`);
}
