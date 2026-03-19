# NBA Rule Book Query App — Design

## 1. Overview

A retrieval-augmented generation (RAG) application that answers natural-language questions about NBA rules using the official NBA Rule Book as the single source of truth. Every answer is grounded in retrieved rule text and includes citations.

## 2. Goals

- Accept natural-language questions about NBA rules (English and Chinese)
- Retrieve the most relevant rule passages via hybrid search
- Generate concise, grounded answers with explicit rule citations
- Minimize hallucination by constraining the LLM to retrieved evidence
- Deploy as a lightweight Cloudflare Worker with zero backend infrastructure

## 3. Non-Goals

- General basketball knowledge assistant
- Training or fine-tuning a custom model
- Live game events, statistics, or officiating video review
- Multi-season rule book comparison (future scope)

## 4. Architecture

The system has two pipelines: offline ingestion and online query.

### 4.1 Offline Ingestion (Python)

1. Scrape the official NBA rulebook pages from `official.nba.com`
2. Parse HTML to extract structured rule content (rule, part, section)
3. Split content into retrieval chunks using structure-aware boundaries
4. Attach metadata: rule number, part, section, title, source URL, keywords
5. Apply manual text fixes from `review/manual_fixes.json`
6. Generate embeddings via OpenAI `text-embedding-3-small`
7. Run automated quality review (duplicate detection, coverage, text quality)
8. Output a single `data/rule_index.json` file containing all chunks and embeddings

### 4.2 Online Query (Cloudflare Worker)

1. Receive user question via the web UI or API
2. Normalize query text (including Chinese-to-English basketball term glossary)
3. Generate a query embedding via OpenAI
4. Run hybrid retrieval: keyword scoring (0.35 weight) + vector cosine similarity (0.65 weight)
5. Select top-k chunks as evidence context
6. Send evidence + question to OpenAI chat completion with a strict grounding prompt
7. Stream the answer back to the client via SSE with inline basis citations

## 5. Technology Stack

| Component              | Technology                                       |
|------------------------|--------------------------------------------------|
| Ingestion scripts      | Python 3 (`pypdf`, stdlib `html.parser`, `urllib`)|
| Embedding model        | OpenAI `text-embedding-3-small`                  |
| Chat model             | OpenAI `gpt-5.4`                                 |
| Runtime                | Cloudflare Workers                               |
| Web framework          | Hono                                             |
| Language               | TypeScript                                       |
| Static assets          | Cloudflare Workers Assets                        |
| Data store             | Static JSON file served as a worker asset        |
| Frontend               | Vanilla HTML/CSS/JS (no framework)               |

## 6. Data Source

The rule index is built by scraping the official NBA rulebook at `official.nba.com`. The ingestion script (`scripts/ingest_rulebook.py`) discovers all rule page URLs from the navigation menu, then extracts structured content from each page. This replaces the earlier PDF-based approach and provides direct links to official rule sections.

PDF ingestion is still supported as a fallback via the `--source pdf` flag.

## 7. Chunking Strategy

Chunks follow the document structure rather than fixed token counts:

- **Rule** — top-level grouping (Rules 1-14)
- **Part** — optional sub-grouping within a rule (e.g., Rule 12 Part A, Part B)
- **Section** — primary retrieval unit
- **Subsection** — when a section contains a top-level ordered list, each item becomes a separate chunk with shared section context

Each chunk carries metadata:

```
id, rule_no, rule_title, rule_part, part_title, section_no, section_title,
subsection_no, page_start, page_end, source_url, source_anchor, source_href,
keywords[], text, embedding[]
```

## 8. Retrieval Design

### 8.1 Hybrid Scoring

NBA rules contain exact legal-style terminology and natural-language meaning. The system uses both:

- **Keyword retrieval** — normalized token matching against chunk text, titles, and keywords. Title/keyword matches score higher (1.4x) than body matches (0.55x). Exact full-query matches get a bonus (1.8x).
- **Vector retrieval** — cosine similarity between query embedding and chunk embeddings.
- **Combined score** — `keyword * 0.35 + vector * 0.65` when embeddings are available; keyword-only otherwise.

### 8.2 Query Normalization

A glossary maps Chinese basketball terms to their official English equivalents before search. Examples:

| Input       | Normalized                        |
|-------------|-----------------------------------|
| 防守三秒    | defensive three-second violation  |
| 走步        | traveling                         |
| 清空路径犯规 | clear path foul                   |
| 24秒        | shot clock                        |

## 9. Answer Generation

The LLM receives a strict system prompt that requires:

- Answering only from provided rule excerpts
- Citing each claim with `[Basis N]` references
- Responding in the same language as the question
- Returning "I don't know" when evidence is insufficient
- Structured output: answer with inline citations, followed by a basis list

## 10. Ingestion Quality Review

The review script (`scripts/review_rulebook.py`) checks:

- All 14 expected rules are present
- No duplicate rule/part/section combinations
- No abnormally short (<45 chars) or long (>6000 chars) chunks
- No page footer noise leaked into text
- No "Comments on the Rules" appendix leakage
- All official-source chunks have clickable source links
- No unexpected characters in text

The review must pass with zero blocking issues before embeddings are generated (enforced via `--require-review-clean`).

## 11. API Endpoints

| Method | Path                | Description                        |
|--------|---------------------|------------------------------------|
| GET    | `/`                 | Serves the single-page web UI      |
| GET    | `/healthz`          | Health check                       |
| GET    | `/api/system`       | Returns system status and config   |
| POST   | `/api/query`        | Non-streaming question answering   |
| POST   | `/api/query/stream` | Streaming question answering (SSE) |

## 12. Frontend

A single-page vanilla HTML/CSS/JS interface:

- Search bar with animated transitions
- Streaming answer display with thinking state
- Inline `[Basis N]` citation chips with hover tooltips showing source excerpts
- Citation cards with links to official NBA rule pages
- Responsive layout, reduced-motion support

## 13. Deployment

The worker is deployed via Wrangler. The rule index JSON is bundled as a static asset under `public/data/rule_index.json`. The `sync:index` script copies the generated index from `data/` to `public/data/` before deployment.

Environment variables required at runtime:

- `OPENAI_API_KEY` — enables embedding and chat completion
- `OPENAI_EMBEDDING_MODEL` — defaults to `text-embedding-3-small`
- `OPENAI_CHAT_MODEL` — defaults to `gpt-5.4`
- `QUERY_TOP_K` — number of retrieval results, defaults to `4`
