import type { Chunk, IndexFile, LoadedIndex } from "./index-data";
import { hydrateIndex, normalize, searchIndex } from "./index-data";
import { chatCompletion, embedText, streamChatCompletion } from "./openai";

export type Citation = {
  basis: number;
  rule_no: string;
  rule_part: string;
  section_no: string;
  subsection_no: string;
  title: string;
  page: number;
  source_label: string;
  href: string;
  excerpt: string;
};

export type QueryResponse = {
  status: string;
  ready: boolean;
  answer: string;
  citations: Citation[];
  debug?: Record<string, string>;
};

export type SystemStatus = {
  ready: boolean;
  index_path: string;
  index_exists: boolean;
  chunk_count: number;
  index_has_embeddings: boolean;
  index_embedding_model: string;
  index_source_type: string;
  has_openai_key: boolean;
  query_pipeline: string;
  embedding_model: string;
  chat_model: string;
};

export type WorkerEnv = {
  OPENAI_API_KEY?: string;
  OPENAI_EMBEDDING_MODEL?: string;
  OPENAI_CHAT_MODEL?: string;
  QUERY_TOP_K?: string;
  ASSETS: Fetcher;
};

type PreparedQuery = {
  citations: Citation[];
  systemPrompt: string;
  userPrompt: string;
  debug: Record<string, string>;
};

let cachedIndex: LoadedIndex | null = null;

export async function getSystemStatus(env: WorkerEnv): Promise<SystemStatus> {
  const index = await loadIndex(env);
  const hasEmbeddings = index.file.embedding_model !== "";
  let queryPipeline = "needs-ingestion";

  switch (true) {
    case !index.file.chunk_count:
      queryPipeline = "needs-ingestion";
      break;
    case !hasEmbeddings:
      queryPipeline = "keyword-retrieval";
      break;
    case !env.OPENAI_API_KEY:
      queryPipeline = "indexed-no-openai-key";
      break;
    default:
      queryPipeline = "hybrid-retrieval-llm";
  }

  return {
    ready: Boolean(env.OPENAI_API_KEY),
    index_path: "/data/rule_index.json",
    index_exists: true,
    chunk_count: index.file.chunks.length,
    index_has_embeddings: hasEmbeddings,
    index_embedding_model: index.file.embedding_model,
    index_source_type: index.file.source_type,
    has_openai_key: Boolean(env.OPENAI_API_KEY),
    query_pipeline: queryPipeline,
    embedding_model: env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small",
    chat_model: env.OPENAI_CHAT_MODEL || "gpt-5.4"
  };
}

export async function runQuery(env: WorkerEnv, question: string): Promise<QueryResponse> {
  const prepared = await prepareQuery(env, question);
  if ("early" in prepared) {
    return prepared.early;
  }

  try {
    const answer = await chatCompletion(
      env.OPENAI_API_KEY!,
      env.OPENAI_CHAT_MODEL || "gpt-5.4",
      prepared.systemPrompt,
      prepared.userPrompt
    );

    return {
      status: "ok",
      ready: true,
      answer: answer.trim(),
      citations: prepared.citations,
      debug: prepared.debug
    };
  } catch (error) {
    prepared.debug.generation_error = toMessage(error);
    return {
      status: "retrieved_only",
      ready: true,
      answer: "Relevant rule passages were found, but the LLM answer generation failed. The retrieved rule book basis is shown below.",
      citations: prepared.citations,
      debug: prepared.debug
    };
  }
}

export async function streamQuery(
  env: WorkerEnv,
  question: string,
  emit: (event: string, payload: unknown) => void | Promise<void>
): Promise<void> {
  const prepared = await prepareQuery(env, question);
  if ("early" in prepared) {
    await emit("delta", { text: prepared.early.answer });
    await emit("done", { ok: false });
    return;
  }

  await emit("citations", prepared.citations);

  try {
    await streamChatCompletion(
      env.OPENAI_API_KEY!,
      env.OPENAI_CHAT_MODEL || "gpt-5.4",
      prepared.systemPrompt,
      prepared.userPrompt,
      async (delta) => emit("delta", { text: delta })
    );
    await emit("done", { ok: true });
  } catch (error) {
    await emit("error", { message: toMessage(error) });
    await emit("done", { ok: false });
  }
}

async function prepareQuery(env: WorkerEnv, question: string): Promise<PreparedQuery | { early: QueryResponse }> {
  const trimmed = question.trim();
  if (!trimmed) {
    throw new Error("question is required");
  }

  const debug: Record<string, string> = {
    question: trimmed,
    normalized_question: normalize(trimmed)
  };

  const index = await loadIndex(env);
  debug.chunk_count = String(index.file.chunks.length);
  debug.index_embedding_model = index.file.embedding_model;
  debug.index_source_type = index.file.source_type;

  if (!env.OPENAI_API_KEY) {
    return {
      early: {
        status: "needs_api_key",
        ready: false,
        answer: "The local index is ready, but the OpenAI API key is not configured. Add OPENAI_API_KEY to enable semantic retrieval and grounded answer generation.",
        citations: [],
        debug
      }
    };
  }

  let queryEmbedding: number[] | null = null;
  try {
    queryEmbedding = await embedText(env.OPENAI_API_KEY, env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small", trimmed);
  } catch (error) {
    debug.embedding_error = toMessage(error);
  }

  const topK = parsePositiveInt(env.QUERY_TOP_K) || 4;
  const results = searchIndex(index, trimmed, queryEmbedding, topK);
  if (!results.length) {
    return {
      early: {
        status: "no_match",
        ready: true,
        answer: "I don't know based on the NBA Rule Book excerpts provided.",
        citations: [],
        debug
      }
    };
  }

  debug.retrieved_count = String(results.length);
  debug.top_rule = chunkReference(results[0].chunk);

  const citations: Citation[] = [];
  const contextBlocks: string[] = [];

  results.forEach((result, indexPosition) => {
    const basis = indexPosition + 1;
    const title = citationTitle(result.chunk);
    const sourceLabel = chunkReference(result.chunk);
    const href = citationHref(result.chunk);

    citations.push({
      basis,
      rule_no: result.chunk.rule_no,
      rule_part: result.chunk.rule_part,
      section_no: result.chunk.section_no,
      subsection_no: result.chunk.subsection_no,
      title,
      page: result.chunk.page_start,
      source_label: sourceLabel,
      href,
      excerpt: excerpt(result.chunk.text, 360)
    });

    contextBlocks.push(`[Basis ${basis} | ${sourceLabel} | ${title} | ${href}]\n${result.chunk.text}`);
  });

  const systemPrompt = [
    "You are an NBA rules assistant.",
    "You must answer only from the provided NBA Rule Book excerpts.",
    "You must be 100% grounded in the provided excerpts and must not use outside basketball knowledge or inference.",
    "If the excerpts do not directly support a reliable answer, respond exactly: I don't know based on the NBA Rule Book excerpts provided.",
    "Do not guess, paraphrase uncertainly, or fill gaps.",
    "Your answer should be clear and specific, not a one-sentence summary when the rule is nuanced.",
    "Explain the rule in plain language and make the reasoning easy to follow.",
    "When supported by the excerpts, explicitly cover: what the rule means, when it applies, what penalty or result follows, and any important exception or limit.",
    "If the user's wording is colloquial, map it to the official NBA rule terminology when answering.",
    "Every material claim in the answer must cite at least one basis number in square brackets, such as [Basis 1].",
    "Do not invent basis numbers or cite any basis that was not provided in the excerpts.",
    "Use this exact format:",
    "Answer:",
    "- <bottom-line answer in the same language as the question, with inline [Basis N] references>",
    "- <clear explanation of when the rule applies, with inline [Basis N] references>",
    "- <clear explanation of the penalty, result, or enforcement, with inline [Basis N] references>",
    "- <exception or limit, if directly supported, with inline [Basis N] references>",
    "",
    "Basis:",
    "- [Basis 1] <rule reference> | <title> | <URL> | <what this basis establishes>",
    "- [Basis 2] <rule reference> | <title> | <URL> | <what this basis establishes>",
    "",
    "If there is not enough support, use this exact format instead:",
    "Answer:",
    "I don't know based on the NBA Rule Book excerpts provided.",
    "",
    "Basis:",
    "- None"
  ].join("\n");

  const userPrompt = `Question:\n${trimmed}\n\nReturn an answer only if it is directly supported by the excerpts below.\n\nRule excerpts:\n${contextBlocks.join("\n\n")}`;

  return {
    citations,
    systemPrompt,
    userPrompt,
    debug
  };
}

async function loadIndex(env: WorkerEnv): Promise<LoadedIndex> {
  if (cachedIndex) {
    return cachedIndex;
  }

  const request = new Request(new URL("/data/rule_index.json", "https://assets.local").toString());
  const response = await env.ASSETS.fetch(request);
  if (!response.ok) {
    throw new Error("The local rule index asset is missing.");
  }

  const file = await response.json() as IndexFile;
  cachedIndex = hydrateIndex(file);
  return cachedIndex;
}

function parsePositiveInt(value: string | undefined): number {
  if (!value) {
    return 0;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function excerpt(text: string, maxLength: number): string {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLength)}...`;
}

function citationTitle(chunk: Chunk): string {
  if (chunk.part_title && chunk.section_title) {
    return `${chunk.part_title} — ${chunk.section_title}`;
  }
  if (chunk.section_title) {
    return chunk.section_title;
  }
  if (chunk.part_title) {
    return chunk.part_title;
  }
  return chunk.rule_title;
}

function citationHref(chunk: Chunk): string {
  return chunk.source_href?.trim() || chunk.source_url?.trim() || "";
}

function chunkReference(chunk: Chunk): string {
  const parts = [`Rule ${chunk.rule_no}`];
  if (chunk.rule_part) {
    parts.push(`Part ${chunk.rule_part}`);
  }
  if (chunk.section_no) {
    const sectionRef = chunk.subsection_no
      ? `Section ${chunk.section_no}(${chunk.subsection_no})`
      : `Section ${chunk.section_no}`;
    parts.push(sectionRef);
  }
  return parts.join(", ");
}

function toMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "Unknown error";
}
