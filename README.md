# NBA Rule Book Query

A RAG-powered question-answering app for the official NBA Rule Book. Ask questions in natural language (English or Chinese) and get grounded answers with citations linking to official rule pages on `official.nba.com`.

Built with Cloudflare Workers, Hono, and OpenAI.

## How It Works

1. **Ingestion** — A Python script scrapes the official NBA rulebook website, parses the HTML into structured chunks (by rule, part, section), and generates vector embeddings via OpenAI.
2. **Retrieval** — At query time, the worker runs hybrid search (keyword + vector similarity) over the pre-built index to find the most relevant rule passages.
3. **Generation** — The top passages are sent to an OpenAI chat model with a strict grounding prompt. The answer streams back with inline `[Basis N]` citations.

## Prerequisites

- Node.js 18+
- Python 3.9+
- An [OpenAI API key](https://platform.openai.com/api-keys)

## Setup

```bash
# Install Node dependencies
npm install

# Install Python dependencies (for ingestion only)
pip install pypdf
```

Create a `.env` file in the project root:

```
OPENAI_API_KEY=sk-...
```

## Ingestion

Build the rule index by scraping the official NBA rulebook:

```bash
# Scrape, chunk, and review (without embeddings)
make review

# Full ingestion with embeddings
make ingest

# Copy index to public assets
npm run sync:index
```

The ingestion script also supports PDF as a fallback source:

```bash
python3 scripts/ingest_rulebook.py --source pdf --pdf path/to/rulebook.pdf
```

## Development

```bash
npm run dev
```

This starts a local Wrangler dev server. Set `OPENAI_API_KEY` in a `.dev.vars` file for local development.

## Deployment

```bash
npm run deploy
```

Configure the following secrets/environment variables in your Cloudflare Worker:

| Variable                | Required | Default                  |
|-------------------------|----------|--------------------------|
| `OPENAI_API_KEY`        | Yes      | —                        |
| `OPENAI_EMBEDDING_MODEL`| No      | `text-embedding-3-small` |
| `OPENAI_CHAT_MODEL`     | No      | `gpt-5.4`               |
| `QUERY_TOP_K`           | No      | `4`                      |

## Project Structure

```
src/                    # Cloudflare Worker source (TypeScript)
  index.ts              # Hono app with API routes
  lib/
    query-service.ts    # Retrieval + generation pipeline
    index-data.ts       # Index loading, search, and scoring
    openai.ts           # OpenAI API client
  site/
    html.ts             # Server-rendered HTML shell
public/                 # Static assets served by Workers
  app.css               # Styles
  app.js                # Client-side JS (SSE streaming, rendering)
  favicon.svg
  data/
    rule_index.json     # Pre-built rule index (generated)
scripts/                # Ingestion tooling (Python)
  ingest_rulebook.py    # Scrape, parse, chunk, embed
  review_rulebook.py    # Quality review checks
  sync-public-index.mjs # Copy index to public/
data/                   # Generated data artifacts
  rule_index.json       # Source index
  review_report.json    # Review results
  review_summary.md     # Human-readable review summary
review/
  manual_fixes.json     # Text corrections applied during ingestion
```

## License

This project is for personal/educational use. The NBA Rule Book content is owned by the NBA.
