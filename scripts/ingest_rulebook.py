#!/usr/bin/env python3

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlparse

from pypdf import PdfReader

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_PDF = PROJECT_ROOT / "2023-24-NBA-Season-Official-Playing-Rules.pdf"
DEFAULT_OUT = PROJECT_ROOT / "data" / "rule_index.json"
DEFAULT_MANUAL_FIXES = PROJECT_ROOT / "review" / "manual_fixes.json"
DEFAULT_REVIEW_REPORT = PROJECT_ROOT / "data" / "review_report.json"
DEFAULT_OFFICIAL_ENTRY = "https://official.nba.com/rule-no-1-court-dimensions-equipment/"

RULE_RE = re.compile(r"^RULE NO\.?\s*(\d+)\s*[:\-–—]\s*(.+)$", re.IGNORECASE)
SECTION_RE = re.compile(r"^Section ([IVXLCDM]+)\s*[—\-–](.+)$")
PART_RE = re.compile(r"^([A-Z])\.\s+(.+)$")
PAGE_HEADER_RE = re.compile(r"^-\s*(?:\d\s*)+\-$")
COMMENTS_MARKER_RE = re.compile(r"^COMMENTS\s+ON\s+THE\s+RULES$", re.IGNORECASE)
MULTI_SPACE_RE = re.compile(r"\s+")

VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
BLOCK_TAGS = {"h1", "h2", "h3", "p", "li"}
TARGET_CLASSES = {"col-xs-12", "col-md-9"}

GLOSSARY = {
    "goal tending": "goaltending",
    "coach’s challenge": "coach challenge",
    "coach's challenge": "coach challenge",
    "instant replay": "replay",
    "out-of-bounds": "out of bounds",
    "live/dead ball": "live dead ball",
    "defensive three-second": "defensive three-second violation",
    "offensive three-second": "offensive three-second rule",
}


def load_dotenv(path: Path) -> None:
    if not path.exists():
        return

    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("'\"")
        if key and key not in os.environ:
            os.environ[key] = value


def clean_line(line: str) -> str:
    line = line.replace("\u2019", "'").replace("\u00a0", " ")
    line = line.replace("\u2018", "'").replace("\u201c", '"').replace("\u201d", '"')
    line = line.replace("\u2032", "'").replace("\u2033", '"')
    line = line.strip()
    if not line:
        return ""
    return MULTI_SPACE_RE.sub(" ", line)


def normalize_keyword(text: str) -> str:
    value = text.lower().replace("\u2019", "'")
    for source, target in GLOSSARY.items():
        value = value.replace(source, target)
    value = re.sub(r"[^a-z0-9\s/-]+", " ", value)
    value = MULTI_SPACE_RE.sub(" ", value)
    return value.strip()


def normalize_text(text: str) -> str:
    updated = text
    updated = updated.replace("\u00a0", " ")
    updated = re.sub(r"\b(?:[A-Za-z]\s+){3,}[A-Za-z]\b", lambda m: m.group(0).replace(" ", ""), updated)
    updated = re.sub(r"\b([A-Za-z]+)\s+'s\b", r"\1's", updated)
    updated = re.sub(r"\b([A-Za-z]+)\s+'\b", r"\1'", updated)
    updated = re.sub(r"\s+([,.;:?!)])", r"\1", updated)
    updated = re.sub(r"\(\s+", "(", updated)
    updated = re.sub(r"([A-Za-z])\s*-\s*([A-Za-z])", r"\1-\2", updated)
    updated = MULTI_SPACE_RE.sub(" ", updated)
    return updated.strip()


def build_keywords(rule_title: str, part_title: str, section_title: str, text: str) -> list[str]:
    corpus = f"{rule_title} {part_title} {section_title} {text}"
    normalized_corpus = normalize_keyword(corpus)
    raw = [
        normalize_keyword(rule_title),
        normalize_keyword(part_title),
        normalize_keyword(section_title),
    ]

    for phrase in GLOSSARY.values():
        normalized = normalize_keyword(phrase)
        if normalized and normalized in normalized_corpus:
            raw.append(normalized)

    out = []
    seen = set()
    for item in raw:
        if not item or item in seen:
            continue
        seen.add(item)
        out.append(item)
    return out


def alpha_label(index: int) -> str:
    if index <= 0:
        return ""
    label = []
    value = index
    while value > 0:
        value -= 1
        label.append(chr(ord("a") + (value % 26)))
        value //= 26
    return "".join(reversed(label))


def load_manual_fixes(path: Path) -> dict:
    if not path.exists():
        return {"global_replacements": [], "chunk_replacements": {}}
    return json.loads(path.read_text(encoding="utf-8"))


def apply_replacements(text: str, replacements: list[dict]) -> str:
    updated = text
    for item in replacements:
        find = item.get("find", "")
        replace = item.get("replace", "")
        if not find:
            continue
        updated = updated.replace(find, replace)
    return updated


def fetch_url(url: str) -> str:
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (nba-rule-book-ingest)",
            "Accept": "text/html,application/xhtml+xml",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        raise RuntimeError(f"Fetch failed for {url}: {exc.code} {body}") from exc
    except urllib.error.URLError as exc:
        try:
            completed = subprocess.run(
                [
                    "curl",
                    "-fsSL",
                    "-A",
                    "Mozilla/5.0 (nba-rule-book-ingest)",
                    "--http1.1",
                    url,
                ],
                check=True,
                capture_output=True,
                text=True,
            )
        except (FileNotFoundError, subprocess.CalledProcessError):
            raise RuntimeError(f"Fetch failed for {url}: {exc}") from exc
        return completed.stdout


class RuleMenuParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.in_menu = False
        self.menu_depth = 0
        self.in_anchor = False
        self.anchor_href = ""
        self.anchor_parts: list[str] = []
        self.items: list[tuple[str, str]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = dict(attrs)
        if tag == "ul" and attr_map.get("id") == "menu-rule-book-menu":
            self.in_menu = True
            self.menu_depth = 1
            return

        if not self.in_menu:
            return

        if tag == "ul":
            self.menu_depth += 1
            return

        if tag == "a":
            self.in_anchor = True
            self.anchor_href = attr_map.get("href", "") or ""
            self.anchor_parts = []

    def handle_data(self, data: str) -> None:
        if self.in_anchor:
            self.anchor_parts.append(data)

    def handle_endtag(self, tag: str) -> None:
        if not self.in_menu:
            return

        if tag == "a" and self.in_anchor:
            text = clean_line("".join(self.anchor_parts))
            if text and self.anchor_href:
                self.items.append((text, self.anchor_href))
            self.in_anchor = False
            self.anchor_href = ""
            self.anchor_parts = []
            return

        if tag == "ul":
            self.menu_depth -= 1
            if self.menu_depth == 0:
                self.in_menu = False


class RuleContentParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.in_target = False
        self.target_depth = 0
        self.skip_depth = 0
        self.list_depth = 0
        self.pending_anchor = ""
        self.block_stack: list[dict] = []
        self.blocks: list[dict] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = dict(attrs)
        class_tokens = set((attr_map.get("class") or "").split())

        if not self.in_target:
            if tag == "div" and TARGET_CLASSES.issubset(class_tokens):
                self.in_target = True
                self.target_depth = 1
            return

        if tag not in VOID_TAGS:
            self.target_depth += 1

        if tag in {"script", "style"}:
            self.skip_depth += 1
            return

        if self.skip_depth > 0:
            return

        if tag in {"ol", "ul"}:
            self.list_depth += 1
            return

        anchor = clean_line(attr_map.get("id") or "")
        if anchor and tag in {"div", "h1", "h2", "h3", "p"}:
            self.pending_anchor = anchor

        if tag in BLOCK_TAGS:
            block_anchor = anchor or self.pending_anchor
            if block_anchor:
                self.pending_anchor = ""
            self.block_stack.append(
                {
                    "tag": tag,
                    "anchor": block_anchor,
                    "list_depth": self.list_depth if tag == "li" else 0,
                    "parts": [],
                }
            )

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if not self.in_target or self.skip_depth > 0:
            return
        if tag == "div":
            anchor = clean_line(dict(attrs).get("id") or "")
            if anchor:
                self.pending_anchor = anchor

    def handle_data(self, data: str) -> None:
        if not self.in_target or self.skip_depth > 0 or not self.block_stack:
            return
        self.block_stack[-1]["parts"].append(data)

    def handle_endtag(self, tag: str) -> None:
        if not self.in_target:
            return

        if tag in {"script", "style"} and self.skip_depth > 0:
            self.skip_depth -= 1

        if self.skip_depth == 0 and tag in BLOCK_TAGS and self.block_stack and self.block_stack[-1]["tag"] == tag:
            block = self.block_stack.pop()
            text = normalize_text(" ".join(block["parts"]))
            if text and not self._is_noise(text):
                self.blocks.append(
                    {
                        "tag": tag,
                        "anchor": block["anchor"],
                        "list_depth": block["list_depth"],
                        "text": text,
                    }
                )

        if tag not in VOID_TAGS:
            self.target_depth -= 1
            if self.target_depth == 0:
                self.in_target = False

        if tag in {"ol", "ul"} and self.list_depth > 0:
            self.list_depth -= 1

    @staticmethod
    def _is_noise(text: str) -> bool:
        if text in {"Search..", "SEARCH"}:
            return True
        if text.startswith("Rulebook Home >"):
            return True
        return False


def discover_rule_urls(entry_url: str) -> list[str]:
    parser = RuleMenuParser()
    parser.feed(fetch_url(entry_url))

    urls = []
    seen = set()
    for _label, href in parser.items:
        absolute_url = urljoin(entry_url, href)
        parsed = urlparse(absolute_url)
        if parsed.netloc != "official.nba.com":
            continue
        if not parsed.path.startswith("/rule-no-"):
            continue
        if absolute_url in seen:
            continue
        seen.add(absolute_url)
        urls.append(absolute_url)

    if not urls:
        raise RuntimeError("No official NBA rule URLs were discovered from the rulebook menu.")
    return urls


def extract_rule_blocks(rule_url: str) -> tuple[str, str, list[dict]]:
    parser = RuleContentParser()
    parser.feed(fetch_url(rule_url))

    if not parser.blocks:
        raise RuntimeError(f"No content blocks were extracted from {rule_url}")

    for block in parser.blocks:
        if block["tag"] != "h1":
            continue
        match = RULE_RE.match(block["text"])
        if match:
            return match.group(1), clean_line(match.group(2)), parser.blocks

    raise RuntimeError(f"Could not locate the rule title heading in {rule_url}")


def build_official_chunks(entry_url: str, manual_fixes: dict) -> list[dict]:
    chunks = []

    for rule_url in discover_rule_urls(entry_url):
        rule_no, rule_title, blocks = extract_rule_blocks(rule_url)

        current_rule_part = ""
        current_part_title = ""
        current_section_no = ""
        current_section_title = ""
        current_section_anchor = ""
        current_blocks: list[dict] = []

        def emit_chunk(text_parts: list[str], subsection_no: str) -> None:
            if not text_parts:
                return

            text = normalize_text(" ".join(text_parts))
            if len(text) < 40:
                return

            chunk_id = f"rule-{rule_no}"
            if current_rule_part:
                chunk_id += f"-part-{current_rule_part.lower()}"
            chunk_id += f"-section-{current_section_no.lower()}"
            if subsection_no:
                chunk_id += f"-sub-{subsection_no}"
            chunk_id += f"-{len(chunks) + 1}"

            text = apply_replacements(text, manual_fixes.get("global_replacements", []))
            text = apply_replacements(text, manual_fixes.get("chunk_replacements", {}).get(chunk_id, []))
            text = normalize_text(text)

            chunks.append(
                {
                    "id": chunk_id,
                    "rule_no": rule_no,
                    "rule_title": rule_title,
                    "rule_part": current_rule_part,
                    "part_title": current_part_title,
                    "section_no": current_section_no,
                    "section_title": current_section_title,
                    "subsection_no": subsection_no,
                    "page_start": 0,
                    "page_end": 0,
                    "source_url": rule_url,
                    "source_anchor": current_section_anchor,
                    "source_href": f"{rule_url}#{current_section_anchor}" if current_section_anchor else rule_url,
                    "keywords": build_keywords(rule_title, current_part_title, current_section_title, text),
                    "text": text,
                }
            )

        def flush_chunk() -> None:
            nonlocal current_blocks
            if not current_section_no or not current_blocks:
                current_blocks = []
                return

            has_top_level_list = any(block["tag"] == "li" and block.get("list_depth") == 1 for block in current_blocks)
            if not has_top_level_list:
                emit_chunk([block["text"] for block in current_blocks], "")
                current_blocks = []
                return

            intro_parts: list[str] = []
            current_parts: list[str] = []
            current_subsection_no = ""
            subsection_index = 0

            for block in current_blocks:
                is_top_level_item = block["tag"] == "li" and block.get("list_depth") == 1
                if is_top_level_item:
                    if current_parts:
                        emit_chunk(current_parts, current_subsection_no)
                    subsection_index += 1
                    current_subsection_no = alpha_label(subsection_index)
                    current_parts = intro_parts[:] + [block["text"]]
                    continue

                if current_parts:
                    current_parts.append(block["text"])
                else:
                    intro_parts.append(block["text"])

            if current_parts:
                emit_chunk(current_parts, current_subsection_no)
            elif intro_parts:
                emit_chunk(intro_parts, "")

            current_blocks = []

        for block in blocks:
            text = block["text"]
            if RULE_RE.match(text):
                continue

            part_match = PART_RE.match(text)
            if part_match and not text.startswith("Section "):
                flush_chunk()
                current_rule_part = part_match.group(1)
                current_part_title = clean_line(part_match.group(2))
                current_section_no = ""
                current_section_title = ""
                current_section_anchor = ""
                continue

            section_match = SECTION_RE.match(text)
            if section_match:
                flush_chunk()
                current_section_no = section_match.group(1)
                current_section_title = clean_line(section_match.group(2))
                current_section_anchor = block.get("anchor", "")
                continue

            if not current_section_no:
                continue

            current_blocks.append(block)

        flush_chunk()

    return chunks


def extract_page_text(page) -> str:
    try:
        text = page.extract_text(extraction_mode="layout") or ""
    except TypeError:
        text = page.extract_text() or ""
    return text


def chunk_pdf(pdf_path: Path, manual_fixes: dict) -> list[dict]:
    reader = PdfReader(str(pdf_path))
    chunks = []

    current_rule_no = ""
    current_rule_title = ""
    current_rule_part = ""
    current_part_title = ""
    current_section_no = ""
    current_section_title = ""
    current_page_start = 0
    current_page_end = 0
    current_lines: list[str] = []

    def flush_chunk() -> None:
        nonlocal current_section_no, current_lines
        if not current_section_no or not current_lines:
            current_lines = []
            return

        text = " ".join(current_lines)
        text = normalize_text(text)
        if len(text) < 40:
            current_lines = []
            return

        chunk_id = f"rule-{current_rule_no}"
        if current_rule_part:
            chunk_id += f"-part-{current_rule_part.lower()}"
        chunk_id += f"-section-{current_section_no.lower()}-{len(chunks) + 1}"

        text = apply_replacements(text, manual_fixes.get("global_replacements", []))
        text = apply_replacements(text, manual_fixes.get("chunk_replacements", {}).get(chunk_id, []))
        text = normalize_text(text)

        chunks.append(
            {
                "id": chunk_id,
                "rule_no": current_rule_no,
                "rule_title": current_rule_title,
                "rule_part": current_rule_part,
                "part_title": current_part_title,
                "section_no": current_section_no,
                "section_title": current_section_title,
                "subsection_no": "",
                "page_start": current_page_start,
                "page_end": current_page_end,
                "source_url": "",
                "source_anchor": "",
                "source_href": "",
                "keywords": build_keywords(current_rule_title, current_part_title, current_section_title, text),
                "text": text,
            }
        )
        current_lines = []

    for page_number, page in enumerate(reader.pages, start=1):
        text = extract_page_text(page)
        for raw_line in text.splitlines():
            line = clean_line(raw_line)
            if not line:
                continue
            if line == "Official Rules" or PAGE_HEADER_RE.match(line):
                continue
            if COMMENTS_MARKER_RE.match(line):
                flush_chunk()
                return chunks

            rule_match = RULE_RE.match(line)
            if rule_match:
                flush_chunk()
                current_rule_no = rule_match.group(1)
                current_rule_title = clean_line(rule_match.group(2))
                current_rule_part = ""
                current_part_title = ""
                current_section_no = ""
                current_section_title = ""
                current_page_start = 0
                current_page_end = 0
                continue

            part_match = PART_RE.match(line)
            if part_match and current_rule_no and not line.startswith("Section "):
                flush_chunk()
                current_rule_part = part_match.group(1)
                current_part_title = clean_line(part_match.group(2))
                current_section_no = ""
                current_section_title = ""
                current_page_start = 0
                current_page_end = 0
                continue

            section_match = SECTION_RE.match(line)
            if section_match:
                flush_chunk()
                current_section_no = section_match.group(1)
                current_section_title = clean_line(section_match.group(2))
                current_page_start = page_number
                current_page_end = page_number
                continue

            if current_section_no:
                current_lines.append(line)
                current_page_end = page_number

    flush_chunk()
    return chunks


def embed_texts(api_key: str, model: str, texts: list[str]) -> list[list[float]]:
    if not texts:
        return []

    payload = json.dumps(
        {
            "model": model,
            "input": texts,
            "encoding_format": "float",
        }
    ).encode("utf-8")

    request = urllib.request.Request(
        "https://api.openai.com/v1/embeddings",
        data=payload,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
    )

    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            raw = response.read()
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        raise RuntimeError(f"OpenAI embeddings request failed: {exc.code} {body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"OpenAI embeddings request failed: {exc}") from exc

    parsed = json.loads(raw)
    items = parsed.get("data", [])
    return [item["embedding"] for item in items]


def attach_embeddings(chunks: list[dict], api_key: str, model: str, batch_size: int) -> None:
    texts = [chunk["text"] for chunk in chunks]
    for start in range(0, len(texts), batch_size):
        batch = texts[start:start + batch_size]
        embeddings = embed_texts(api_key, model, batch)
        for offset, embedding in enumerate(embeddings):
            chunks[start + offset]["embedding"] = embedding


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Ingest the NBA Rule Book into a local JSON index.")
    parser.add_argument("--source", choices=["official", "pdf"], default="official", help="Source used to build the index")
    parser.add_argument("--official-entry", default=DEFAULT_OFFICIAL_ENTRY, help="Entry URL for the official NBA rulebook navigation")
    parser.add_argument("--pdf", default=str(DEFAULT_PDF), help="Path to the NBA Rule Book PDF")
    parser.add_argument("--out", default=str(DEFAULT_OUT), help="Output path for the generated index JSON")
    parser.add_argument("--manual-fixes", default=str(DEFAULT_MANUAL_FIXES), help="Path to the manual fix configuration JSON")
    parser.add_argument("--review-report", default=str(DEFAULT_REVIEW_REPORT), help="Path to the generated review report JSON")
    parser.add_argument("--embedding-model", default=os.getenv("OPENAI_EMBEDDING_MODEL", "text-embedding-3-small"))
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--skip-embeddings", action="store_true", help="Build the rule index without OpenAI embeddings")
    parser.add_argument("--require-review-clean", action="store_true", help="Refuse to generate embeddings unless the review report exists and has zero blocking issues")
    return parser.parse_args()


def main() -> int:
    load_dotenv(PROJECT_ROOT / ".env")
    args = parse_args()

    out_path = Path(args.out)
    manual_fixes_path = Path(args.manual_fixes)
    review_report_path = Path(args.review_report)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    manual_fixes = load_manual_fixes(manual_fixes_path)

    if args.source == "official":
        source_reference = args.official_entry
        chunks = build_official_chunks(args.official_entry, manual_fixes)
    else:
        pdf_path = Path(args.pdf)
        if not pdf_path.exists():
            print(f"PDF not found: {pdf_path}", file=sys.stderr)
            return 1
        source_reference = str(pdf_path)
        chunks = chunk_pdf(pdf_path, manual_fixes)

    if not chunks:
        print("No chunks were extracted from the source.", file=sys.stderr)
        return 1

    if not args.skip_embeddings:
        if args.require_review_clean:
            if not review_report_path.exists():
                print("Review report not found. Run review before generating embeddings.", file=sys.stderr)
                return 1
            review_report = json.loads(review_report_path.read_text(encoding="utf-8"))
            if review_report.get("blocking_issue_count", 0) > 0:
                print("Review report contains blocking issues. Fix them before generating embeddings.", file=sys.stderr)
                return 1
        api_key = os.getenv("OPENAI_API_KEY", "").strip()
        if not api_key:
            print("OPENAI_API_KEY is required unless --skip-embeddings is used.", file=sys.stderr)
            return 1
        attach_embeddings(chunks, api_key, args.embedding_model, args.batch_size)

    payload = {
        "source_pdf": source_reference,
        "source_type": args.source,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "manual_fixes_path": str(manual_fixes_path),
        "embedding_model": "" if args.skip_embeddings else args.embedding_model,
        "chunk_count": len(chunks),
        "chunks": chunks,
    }

    out_path.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")
    print(f"Wrote {len(chunks)} chunks to {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
