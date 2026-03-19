export function renderHomePage(): string {
  const title = "NBA Rulebook AI Query";
  const description = "Ask the NBA Rulebook in natural language and get grounded answers with official rule citations.";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title>
    <meta name="description" content="${description}">
    <meta name="theme-color" content="#ffffff">
    <meta property="og:title" content="${title}">
    <meta property="og:description" content="${description}">
    <meta property="og:type" content="website">
    <meta property="og:image" content="/favicon.svg">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${title}">
    <meta name="twitter:description" content="${description}">
    <link rel="icon" type="image/svg+xml" href="/favicon.svg">
    <link rel="stylesheet" href="/app.css">
  </head>
  <body>
    <main class="app-shell">
      <section class="hero" aria-labelledby="hero-title">
        <p class="hero-kicker">Ask the NBA Rulebook</p>
        <h1 id="hero-title" class="hero-title">What's the call?</h1>
      </section>

      <section class="results-shell" aria-label="Rulebook response">
        <header class="results-header">
          <p class="results-label">Question</p>
          <p id="question-echo" class="question-echo"></p>
        </header>

        <section id="response-card" class="response-card empty" aria-live="polite">
          <p class="response-placeholder">Ask about a rule to see the answer and official basis.</p>
        </section>
      </section>

      <form id="query-form" class="composer" novalidate>
        <span class="composer-leading" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none" role="presentation">
            <path d="M8 3.25V12.75M3.25 8H12.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          </svg>
        </span>

        <label class="sr-only" for="question">Ask the NBA Rulebook</label>
        <input
          id="question"
          name="question"
          type="text"
          autocomplete="off"
          placeholder="Ask about a rule, e.g., 'What constitutes a clear path foul?'"
        >

        <button id="submit-button" class="composer-submit" type="submit" aria-label="Send question">
          <svg viewBox="0 0 18 18" fill="none" role="presentation">
            <path d="M9 13.75V4.25M9 4.25L5.5 7.75M9 4.25L12.5 7.75" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </form>
    </main>

    <script src="/app.js" defer></script>
  </body>
</html>`;
}
