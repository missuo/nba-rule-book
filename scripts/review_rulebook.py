#!/usr/bin/env python3

import argparse
import json
import re
from collections import Counter, defaultdict
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_INDEX = PROJECT_ROOT / "data" / "rule_index.json"
DEFAULT_REPORT = PROJECT_ROOT / "data" / "review_report.json"
DEFAULT_SUMMARY = PROJECT_ROOT / "data" / "review_summary.md"

EXPECTED_RULES = list(range(1, 15))
PAGE_FOOTER_RE = re.compile(r"-\s*(?:\d\s*)+-")
COMMENTS_RE = re.compile(r"COMMENTS\s+ON\s+THE\s+RULES\s+I\.", re.IGNORECASE)
PUNCT_SPACE_RE = re.compile(r"\s+[,.;:?!)]")
WEIRD_CHAR_RE = re.compile(r"[^\x09\x0A\x0D\x20-\x7E\u2013\u2014\u2019\u2018\u201c\u201d\u00bd\u00bc\u00be]")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Review the cleaned NBA Rule Book index before embeddings.")
    parser.add_argument("--index", default=str(DEFAULT_INDEX), help="Path to the cleaned rule index JSON")
    parser.add_argument("--report", default=str(DEFAULT_REPORT), help="Output path for the review report JSON")
    parser.add_argument("--summary", default=str(DEFAULT_SUMMARY), help="Output path for the review summary Markdown")
    return parser.parse_args()


def make_issue(severity: str, code: str, chunk_id: str, message: str, sample: str = "") -> dict:
    return {
        "severity": severity,
        "code": code,
        "chunk_id": chunk_id,
        "message": message,
        "sample": sample,
    }


def review_index(payload: dict) -> dict:
    chunks = payload.get("chunks", [])
    issues = []

    seen_keys = set()
    rules_found = sorted({int(chunk["rule_no"]) for chunk in chunks if str(chunk.get("rule_no", "")).isdigit()})
    missing_rules = [rule for rule in EXPECTED_RULES if rule not in rules_found]
    if missing_rules:
        issues.append(
            make_issue(
                "blocking",
                "missing_rules",
                "",
                f"Missing expected rules: {missing_rules}",
            )
        )

    for chunk in chunks:
        unique_key = (
            chunk.get("rule_no", ""),
            chunk.get("rule_part", ""),
            chunk.get("section_no", ""),
            chunk.get("subsection_no", ""),
            chunk.get("section_title", ""),
        )
        if unique_key in seen_keys:
            issues.append(
                make_issue(
                    "blocking",
                    "duplicate_section_key",
                    chunk.get("id", ""),
                    "Duplicate rule/part/section/title combination detected.",
                )
            )
        else:
            seen_keys.add(unique_key)

        text = chunk.get("text", "")
        chunk_id = chunk.get("id", "")

        if len(text) < 45:
            issues.append(make_issue("warning", "short_chunk", chunk_id, "Chunk text is unusually short.", text[:120]))
        if len(text) > 6000:
            issues.append(make_issue("warning", "long_chunk", chunk_id, "Chunk text is unusually long.", text[:120]))

        if COMMENTS_RE.search(text):
            issues.append(make_issue("blocking", "comments_leakage", chunk_id, "Comments appendix leaked into rule text.", text[:200]))
        if PAGE_FOOTER_RE.search(text):
            issues.append(make_issue("warning", "page_footer_noise", chunk_id, "Page footer text was not fully removed.", PAGE_FOOTER_RE.search(text).group(0)))
        if PUNCT_SPACE_RE.search(text):
            issues.append(make_issue("warning", "punctuation_spacing", chunk_id, "Found a space before punctuation.", PUNCT_SPACE_RE.search(text).group(0)))
        if WEIRD_CHAR_RE.search(text):
            issues.append(make_issue("warning", "weird_character", chunk_id, "Unexpected character found in text.", WEIRD_CHAR_RE.search(text).group(0)))
        if payload.get("source_type") == "official" and not chunk.get("source_href"):
            issues.append(make_issue("blocking", "missing_source_href", chunk_id, "Official-source chunk is missing a clickable source link."))

    counts = Counter(issue["severity"] for issue in issues)
    by_code = Counter(issue["code"] for issue in issues)
    rules_with_parts = defaultdict(set)
    for chunk in chunks:
        if chunk.get("rule_part"):
            rules_with_parts[chunk["rule_no"]].add(chunk["rule_part"])

    return {
        "source_pdf": payload.get("source_pdf", ""),
        "source_type": payload.get("source_type", ""),
        "chunk_count": len(chunks),
        "rules_found": rules_found,
        "rules_with_parts": {
            rule: sorted(parts)
            for rule, parts in sorted(
                rules_with_parts.items(),
                key=lambda item: (0, int(item[0])) if str(item[0]).isdigit() else (1, str(item[0])),
            )
        },
        "blocking_issue_count": counts.get("blocking", 0),
        "warning_issue_count": counts.get("warning", 0),
        "issue_code_counts": dict(by_code),
        "issues": issues,
    }


def render_summary(report: dict) -> str:
    lines = [
        "# Rule Book Review Summary",
        "",
        f"- Source type: {report.get('source_type', '') or 'unknown'}",
        f"- Chunks reviewed: {report['chunk_count']}",
        f"- Blocking issues: {report['blocking_issue_count']}",
        f"- Warnings: {report['warning_issue_count']}",
        f"- Rules found: {', '.join(str(rule) for rule in report['rules_found'])}",
        "",
        "## Rule Parts",
        "",
    ]

    if report["rules_with_parts"]:
        for rule, parts in report["rules_with_parts"].items():
            lines.append(f"- Rule {rule}: parts {', '.join(parts)}")
    else:
        lines.append("- None")

    lines.extend([
        "",
        "## Issues",
        "",
    ])

    if not report["issues"]:
        lines.append("- No issues detected.")
    else:
        for issue in report["issues"]:
            chunk_ref = issue["chunk_id"] or "global"
            sample = f" Sample: `{issue['sample']}`" if issue.get("sample") else ""
            lines.append(f"- [{issue['severity']}] {issue['code']} at {chunk_ref}: {issue['message']}{sample}")

    return "\n".join(lines) + "\n"


def main() -> int:
    args = parse_args()
    index_path = Path(args.index)
    report_path = Path(args.report)
    summary_path = Path(args.summary)

    payload = json.loads(index_path.read_text(encoding="utf-8"))
    report = review_index(payload)

    report_path.parent.mkdir(parents=True, exist_ok=True)
    summary_path.parent.mkdir(parents=True, exist_ok=True)

    report_path.write_text(json.dumps(report, ensure_ascii=True, indent=2), encoding="utf-8")
    summary_path.write_text(render_summary(report), encoding="utf-8")

    print(f"Wrote review report to {report_path}")
    print(f"Wrote review summary to {summary_path}")
    print(f"Blocking issues: {report['blocking_issue_count']}")
    print(f"Warnings: {report['warning_issue_count']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
