export type IndexFile = {
  source_pdf: string;
  source_type: string;
  generated_at: string;
  embedding_model: string;
  chunk_count: number;
  chunks: Chunk[];
};

export type Chunk = {
  id: string;
  rule_no: string;
  rule_title: string;
  rule_part: string;
  part_title: string;
  section_no: string;
  section_title: string;
  subsection_no: string;
  page_start: number;
  page_end: number;
  source_url: string;
  source_anchor: string;
  source_href: string;
  keywords: string[];
  text: string;
  embedding?: number[];
};

export type SearchResult = {
  chunk: Chunk;
  score: number;
  keywordScore: number;
  vectorScore: number;
};

type Entry = {
  chunk: Chunk;
  normalizedAll: string;
  normalizedKey: string;
};

const punctuation = /[^\p{L}\p{N}\s]+/gu;
const multiSpace = /\s+/g;

const glossary: Record<string, string> = {
  "防守三秒": "defensive three-second violation",
  "进攻三秒": "offensive three-second rule",
  "三秒违例": "three-second violation",
  "走步": "traveling",
  "走步违例": "traveling",
  "两次运球": "double dribble",
  "翻腕": "carrying",
  "干扰球": "goaltending",
  "篮框干扰": "basket interference",
  "两罚一掷": "two free throw attempts and possession of the ball ball awarded to the offended team",
  "两罚并保留球权": "two free throw attempts and possession of the ball ball awarded to the offended team",
  "一罚一掷": "one free throw attempt and possession of the ball ball awarded to the offended team",
  "罚球加一掷": "free throw attempt and possession of the ball ball awarded to the offended team",
  "罚球加球权": "free throw attempt and possession of the ball ball awarded to the offended team",
  "保留球权": "possession of the ball ball awarded to the offended team",
  "清空路径犯规": "clear path foul",
  "快攻犯规": "transition take foul",
  "挑战": "coach challenge",
  "教练挑战": "coach challenge",
  "回放": "instant replay",
  "出界": "out of bounds",
  "界外球": "throw-in",
  "罚球": "free throw",
  "犯规": "foul",
  "恶意犯规": "flagrant foul",
  "跳球": "jump ball",
  "24秒": "shot clock",
  "14秒": "shot clock reset"
};

export type LoadedIndex = {
  file: IndexFile;
  entries: Entry[];
};

export function normalize(input: string): string {
  let replaced = input;
  for (const [source, target] of Object.entries(glossary)) {
    replaced = replaced.replaceAll(source, ` ${target} `);
  }
  replaced = replaced.toLowerCase();
  replaced = replaced.replace(punctuation, " ");
  replaced = replaced.replace(multiSpace, " ");
  return replaced.trim();
}

export function hydrateIndex(file: IndexFile): LoadedIndex {
  const entries = file.chunks.map((chunk) => {
    const keywords = chunk.keywords.join(" ");
    return {
      chunk,
      normalizedAll: normalize(`${chunk.rule_title} ${chunk.part_title} ${chunk.section_title} ${chunk.text} ${keywords}`),
      normalizedKey: normalize(`${chunk.rule_title} ${chunk.part_title} ${chunk.section_title} ${keywords}`)
    };
  });

  return { file, entries };
}

export function searchIndex(index: LoadedIndex, query: string, queryEmbedding: number[] | null, topK: number): SearchResult[] {
  const normalized = normalize(query);
  const tokens = uniqueTokens(normalized);
  const limit = topK > 0 ? topK : 4;
  const results: SearchResult[] = [];

  for (const entry of index.entries) {
    const keyword = keywordScore(tokens, normalized, entry);
    let vector = 0;
    if (queryEmbedding && Array.isArray(entry.chunk.embedding) && entry.chunk.embedding.length === queryEmbedding.length) {
      vector = cosineSimilarity(queryEmbedding, entry.chunk.embedding);
    }

    const score = queryEmbedding ? (keyword * 0.35) + (Math.max(vector, 0) * 0.65) : keyword;
    if (score <= 0) {
      continue;
    }

    results.push({
      chunk: entry.chunk,
      score,
      keywordScore: keyword,
      vectorScore: vector
    });
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

function uniqueTokens(input: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of input.split(/\s+/)) {
    if (part.length < 2 || seen.has(part)) {
      continue;
    }
    seen.add(part);
    out.push(part);
  }
  return out;
}

function keywordScore(tokens: string[], normalized: string, entry: Entry): number {
  if (!tokens.length) {
    return 0;
  }

  let score = 0;
  if (normalized && entry.normalizedAll.includes(normalized)) {
    score += 1.8;
  }

  for (const token of tokens) {
    if (entry.normalizedKey.includes(token)) {
      score += 1.4;
      continue;
    }
    if (entry.normalizedAll.includes(token)) {
      score += 0.55;
    }
  }

  return score / tokens.length;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) {
    return 0;
  }

  let dot = 0;
  let aNorm = 0;
  let bNorm = 0;

  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    aNorm += a[index] * a[index];
    bNorm += b[index] * b[index];
  }

  if (aNorm === 0 || bNorm === 0) {
    return 0;
  }

  return dot / (Math.sqrt(aNorm) * Math.sqrt(bNorm));
}
