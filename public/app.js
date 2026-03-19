const body = document.body;
const form = document.getElementById("query-form");
const questionInput = document.getElementById("question");
const questionEcho = document.getElementById("question-echo");
const responseCard = document.getElementById("response-card");
const submitButton = document.getElementById("submit-button");

let activeRequestId = 0;
let activeController = null;

function escapeHTML(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function applyInlineMarkdown(text) {
  return text
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/_([^_\n]+)_/g, "<em>$1</em>");
}

function citationSourceLabel(citation) {
  return citation?.source_label || `Rule ${citation?.rule_no || "-"} · Section ${citation?.section_no || "-"}`;
}

function filterCitationsByAnswer(answer, citations) {
  const safeCitations = Array.isArray(citations) ? citations : [];
  if (!safeCitations.length) {
    return [];
  }

  const referenced = new Set();
  for (const match of answer.matchAll(/\[Basis\s+(\d+)\]/g)) {
    referenced.add(String(match[1]));
  }

  if (referenced.size === 0) {
    return [];
  }

  return safeCitations.filter((citation) => referenced.has(String(citation.basis)));
}

function renderMarkdown(text) {
  const escaped = escapeHTML(text || "");
  const blocks = escaped.split(/\n\s*\n/);

  return blocks
    .map((block) => {
      const lines = block
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

      if (!lines.length) {
        return "";
      }

      const allListItems = lines.every((line) => line.startsWith("- "));
      if (allListItems) {
        return `<ul>${lines
          .map((line) => `<li>${applyInlineMarkdown(line.slice(2))}</li>`)
          .join("")}</ul>`;
      }

      return `<p>${lines.map((line) => applyInlineMarkdown(line)).join("<br>")}</p>`;
    })
    .filter(Boolean)
    .join("");
}

function decorateBasisReferences(html, citations) {
  const citationMap = new Map();
  citations.forEach((citation) => {
    citationMap.set(String(citation.basis), citation);
  });

  return html.replace(/\[Basis\s+(\d+)\]/g, (_, basisNumber) => {
    const citation = citationMap.get(String(basisNumber));
    if (!citation) {
      return `[Basis ${basisNumber}]`;
    }

    const href = citation.href ? escapeHTML(citation.href) : "";
    const label = `[Basis ${basisNumber}]`;
    const refLabel = escapeHTML(citationSourceLabel(citation));
    const excerpt = escapeHTML(citation.excerpt || "");
    const chip = href
      ? `<a class="inline-citation__label" href="${href}" target="_blank" rel="noreferrer">${label}</a>`
      : `<span class="inline-citation__label">${label}</span>`;

    return `
      <span class="inline-citation">
        ${chip}
        <span class="inline-citation__tooltip" role="note">
          <strong>${refLabel}</strong>
          <span>${excerpt}</span>
        </span>
      </span>
    `;
  });
}

function renderThinkingState() {
  responseCard.classList.remove("empty");
  responseCard.innerHTML = `
    <div class="thinking-state" role="status" aria-live="polite">
      <span class="thinking-copy">Thinking</span>
      <span class="thinking-dots" aria-hidden="true">
        <span></span>
        <span></span>
        <span></span>
      </span>
    </div>
  `;
}

function renderError(message) {
  responseCard.classList.remove("empty");
  responseCard.innerHTML = `<p class="response-error">${escapeHTML(message)}</p>`;
}

function renderAnswerAndCitations(answer, citations) {
  const safeCitations = Array.isArray(citations) ? citations : [];
  const visibleCitations = filterCitationsByAnswer(answer, safeCitations);
  const answerHTML = answer && answer.trim()
    ? decorateBasisReferences(renderMarkdown(answer), safeCitations)
    : "";

  responseCard.classList.remove("empty");
  responseCard.innerHTML = `
    ${
      answerHTML
        ? `<div class="answer-copy markdown-body">${answerHTML}</div>`
        : `
          <div class="thinking-state" role="status" aria-live="polite">
            <span class="thinking-copy">Thinking</span>
            <span class="thinking-dots" aria-hidden="true">
              <span></span>
              <span></span>
              <span></span>
            </span>
          </div>
        `
    }
    ${
      visibleCitations.length
        ? `
          <h2 class="response-section-title">Official Basis</h2>
          <div class="citation-list">
            ${visibleCitations
              .map((citation) => `
                <article class="citation-card">
                  <h3>
                    <span class="basis-badge">Basis ${escapeHTML(String(citation.basis || "-"))}</span>
                    ${escapeHTML(citation.title || "Citation")}
                  </h3>
                  <p class="citation-meta">
                    ${escapeHTML(citationSourceLabel(citation))}
                    ${
                      citation.href
                        ? ` · <a href="${escapeHTML(citation.href)}" target="_blank" rel="noreferrer">Open Official Rule</a>`
                        : ""
                    }
                  </p>
                  <p>${escapeHTML(citation.excerpt || "")}</p>
                </article>
              `)
              .join("")}
          </div>
        `
        : ""
    }
  `;
}

function setSearchingState(isSearching) {
  body.classList.toggle("is-searching", isSearching);
}

function setLoadingState(isLoading) {
  body.classList.toggle("is-loading", isLoading);
}

function setResponseState(hasResponse) {
  body.classList.toggle("has-response", hasResponse);
}

function processSSEBlock(block, state) {
  if (!block.trim()) {
    return;
  }

  let eventName = "message";
  const dataLines = [];

  block.split("\n").forEach((line) => {
    if (line.startsWith("event: ")) {
      eventName = line.slice(7).trim();
      return;
    }
    if (line.startsWith("data: ")) {
      dataLines.push(line.slice(6));
    }
  });

  let payload = null;
  if (dataLines.length) {
    payload = JSON.parse(dataLines.join("\n"));
  }

  switch (eventName) {
    case "citations":
      state.citations = Array.isArray(payload) ? payload : [];
      renderAnswerAndCitations(state.answer, state.citations);
      if (state.citations.length) {
        setResponseState(true);
      }
      break;
    case "delta":
      state.answer += payload?.text || "";
      renderAnswerAndCitations(state.answer, state.citations);
      if (state.answer.trim()) {
        setResponseState(true);
      }
      break;
    case "error":
      renderError(payload?.message || "The query failed.");
      state.hasError = true;
      setResponseState(true);
      setLoadingState(false);
      break;
    case "done":
      state.done = true;
      setLoadingState(false);
      if (state.answer.trim() || state.citations.length) {
        setResponseState(true);
      }
      break;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const question = questionInput.value.trim();
  if (!question) {
    questionInput.focus();
    return;
  }

  if (activeController) {
    activeController.abort();
  }

  activeRequestId += 1;
  const requestId = activeRequestId;
  const controller = new AbortController();
  activeController = controller;

  questionEcho.textContent = question;
  questionInput.value = "";
  setSearchingState(true);
  setLoadingState(true);
  setResponseState(false);
  renderThinkingState();

  submitButton.disabled = true;

  try {
    const response = await fetch("/api/query/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      signal: controller.signal,
      body: JSON.stringify({ question })
    });

    if (requestId !== activeRequestId) {
      return;
    }

    if (!response.ok) {
      const message = await response.text();
      throw new Error(message || "The query failed.");
    }

    if (!response.body) {
      throw new Error("Streaming response body is not available.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state = {
      answer: "",
      citations: [],
      done: false,
      hasError: false
    };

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
        if (requestId !== activeRequestId) {
          return;
        }
        processSSEBlock(block, state);
        separatorIndex = buffer.indexOf("\n\n");
      }
    }

    if (buffer.trim()) {
      if (requestId !== activeRequestId) {
        return;
      }
      processSSEBlock(buffer, state);
    }

    if (requestId !== activeRequestId) {
      return;
    }

    if (!state.answer.trim() && !state.citations.length && !state.hasError) {
      renderError("No streamed answer was returned.");
      setResponseState(true);
    }
  } catch (error) {
    if (requestId !== activeRequestId) {
      return;
    }

    if (error.name === "AbortError") {
      return;
    }

    renderError(error.message || "The query failed.");
    setResponseState(true);
    setLoadingState(false);
  } finally {
    if (requestId === activeRequestId) {
      submitButton.disabled = false;
      activeController = null;
    }
  }
});
