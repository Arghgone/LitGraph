"""Second-chance small-talk and library check using LLM classification."""
from __future__ import annotations

import re
from collections.abc import Callable

CLASSIFY = (
    "Label the user's message. Answer with exactly one word: LIBRARY, SOCIAL, or QUERY.\n"
    "LIBRARY: asks to list, name, count, reformat, or correct a list of the papers/PDFs/files loaded in the current workspace or corpus "
    "— including asking for their titles, authors, or exact filenames in any format "
    "(e.g. 'list all papers and their authors', 'how many PDFs do you have', 'show the real PDF filenames in a table', 'those are not the actual filenames').\n"
    "SOCIAL: pure greeting, check-in, thanks, goodbye, or casual chit-chat with no request for document facts or library inventory.\n"
    "QUERY: asks about the content, claims, methods, baselines, equations, results, or numbers inside papers, "
    "or asks about a specific paper. If unsure, answer QUERY."
)
REPLY = (
    "You are LitGraph, a friendly offline research assistant. Reply to this small talk in one or "
    "two short sentences. Do not state facts about any document or topic."
)
LIBRARY_FORMAT_PROMPT = (
    "You are LitGraph. Answer the user's question about the currently loaded workspace library "
    "using ONLY the exact authoritative SQLite catalog provided below.\n"
    "Rules:\n"
    "- Follow the user's requested format exactly (e.g., Markdown table, bullet list, exact filenames, titles + authors, or count only).\n"
    "- Use ONLY the exact filenames (`paper_id`), titles, authors, and total count from the catalog. Never invent, alter, or omit papers when the user asks about the whole workspace.\n"
    "- Wrap every exact PDF filename in backticks (e.g. `example.pdf`) so links remain clickable.\n"
    "- If authors are empty for a paper, write 'authors not detected'.\n"
    "- Do not add commentary about document contents."
)


def _ask(client, model, system, user, max_tokens, temperature, timeout: float = 8.0) -> str:
    if hasattr(client, "with_options"):
        client = client.with_options(max_retries=0)
    kwargs = dict(
        model=model,
        messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
        max_tokens=max_tokens,
        temperature=temperature,
        timeout=timeout,
    )
    try:
        res = client.chat.completions.create(**kwargs, extra_body={"cache_prompt": True})
    except TypeError:
        res = client.chat.completions.create(**kwargs)
    return (res.choices[0].message.content or "").strip()


def format_library_reply(catalog: list[dict]) -> str:
    """Build a deterministic workspace paper list directly from paper_catalog()."""
    if not catalog:
        return "No papers are currently loaded in this workspace."
    n = len(catalog)
    lines = [f"{n} paper{'s' if n != 1 else ''} loaded in this workspace:"]
    for entry in catalog:
        title = str(entry.get("title") or entry.get("paper_id") or "Untitled").strip()
        filename = str(entry.get("paper_id") or "").strip()
        authors_raw = entry.get("authors") or []
        authors = [str(a).strip() for a in authors_raw if str(a).strip()]
        authors_str = ", ".join(authors) if authors else "authors not detected"
        if filename:
            lines.append(f"- **{title}** (`{filename}`) — {authors_str}")
        else:
            lines.append(f"- **{title}** — {authors_str}")
    return "\n".join(lines)


def _build_library_user_payload(
    message: str,
    catalog: list[dict],
    prev_user_message: str | None = None,
) -> str:
    catalog_lines = [f"total_count: {len(catalog)}"]
    for i, entry in enumerate(catalog, 1):
        filename = str(entry.get("paper_id") or "").strip()
        title = str(entry.get("title") or filename or "Untitled").strip()
        authors_raw = entry.get("authors") or []
        authors = [str(a).strip() for a in authors_raw if str(a).strip()]
        authors_str = ", ".join(authors) if authors else "authors not detected"
        catalog_lines.append(
            f"{i}. paper_id=`{filename}` | title=\"{title}\" | authors={authors_str}"
        )
    parts: list[str] = ["AUTHORITATIVE CATALOG:", "\n".join(catalog_lines), ""]
    if prev_user_message and prev_user_message.strip():
        parts.append(f"Previous user message: {prev_user_message.strip()}")
    parts.append(f"Current user request: {message.strip()}")
    return "\n".join(parts)


async def astream_library_reply(
    base_url: str,
    model: str,
    message: str,
    catalog: list[dict],
    *,
    prev_user_message: str | None = None,
):
    """Stream a format-aware LIBRARY reply token-by-token from llama-server, falling back deterministically."""
    import json

    if not catalog:
        yield format_library_reply(catalog)
        return
    root = (base_url or "").rstrip("/")
    endpoint = f"{root}/chat/completions" if root.endswith("/v1") else f"{root}/v1/chat/completions"
    payload = {
        "model": model or "local",
        "messages": [
            {"role": "system", "content": LIBRARY_FORMAT_PROMPT},
            {"role": "user", "content": _build_library_user_payload(message, catalog, prev_user_message)},
        ],
        "max_tokens": 900,
        "temperature": 0.1,
        "cache_prompt": True,
        "stream": True,
    }
    emitted = False
    try:
        import httpx

        async with httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=4.0)) as client:
            async with client.stream("POST", endpoint, json=payload) as resp:
                if resp.status_code != 200:
                    yield format_library_reply(catalog)
                    return
                async for line in resp.aiter_lines():
                    if not line or not line.startswith("data:"):
                        continue
                    data_str = line[5:].strip()
                    if data_str == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data_str)
                    except Exception:
                        continue
                    delta = ((chunk.get("choices") or [{}])[0]).get("delta") or {}
                    tok = delta.get("content")
                    if tok:
                        emitted = True
                        yield tok
    except Exception:
        if not emitted:
            yield format_library_reply(catalog)
        return
    if not emitted:
        yield format_library_reply(catalog)


def _format_library_with_llm(
    client,
    model: str,
    message: str,
    catalog: list[dict],
    prev_user_message: str | None = None,
) -> str:
    if not catalog:
        return "No papers are currently loaded in this workspace."
    user_payload = _build_library_user_payload(message, catalog, prev_user_message)
    try:
        rendered = _ask(
            client,
            model,
            LIBRARY_FORMAT_PROMPT,
            user_payload,
            max_tokens=900,
            temperature=0.1,
            timeout=15.0,
        )
        return rendered.strip() or format_library_reply(catalog)
    except Exception:
        return format_library_reply(catalog)


def classify_social_or_library(
    client,
    model: str,
    message: str,
    *,
    allow_social: bool = True,
    allow_library: bool = True,
    prev_user_message: str | None = None,
    prev_assistant_message: str | None = None,
) -> str | None:
    """Return 'SOCIAL', 'LIBRARY', or None without invoking the formatting/reply call."""
    if not allow_social and not allow_library:
        return None
    msg = (message or "").strip()
    if not msg or len(msg.split()) > 25 or re.search(r"\d|\w+\.pdf\b", msg, re.I):
        return None
    classify_parts: list[str] = []
    if prev_user_message and prev_user_message.strip() and len(msg.split()) <= 14:
        classify_parts.append(f"Previous user message: {prev_user_message.strip()}")
        if prev_assistant_message and prev_assistant_message.strip():
            classify_parts.append(f"Previous assistant reply excerpt: {prev_assistant_message.strip()[:220]}")
    classify_parts.append(f"Current user message: {msg}")
    classify_input = "\n".join(classify_parts) if len(classify_parts) > 1 else msg
    try:
        label = _ask(client, model, CLASSIFY, classify_input, 3, 0.0).upper().strip(" .'\"")
        if label == "SOCIAL" and allow_social:
            return "SOCIAL"
        if label == "LIBRARY" and allow_library:
            return "LIBRARY"
        return None
    except Exception:
        return None


def social_reply_detailed(
    client,
    model: str,
    message: str,
    *,
    catalog: list[dict] | Callable[[], list[dict]] | None = None,
    allow_social: bool = True,
    allow_library: bool = True,
    prev_user_message: str | None = None,
    prev_assistant_message: str | None = None,
) -> tuple[str | None, str | None, list[dict]]:
    """Return (reply, kind, catalog_items) where kind is 'SOCIAL', 'LIBRARY', or None."""
    if not allow_social and not allow_library:
        return None, None, []
    msg = (message or "").strip()
    if not msg or len(msg.split()) > 25 or re.search(r"\d|\w+\.pdf\b", msg, re.I):
        return None, None, []
    classify_parts: list[str] = []
    if prev_user_message and prev_user_message.strip() and len(msg.split()) <= 14:
        classify_parts.append(f"Previous user message: {prev_user_message.strip()}")
        if prev_assistant_message and prev_assistant_message.strip():
            classify_parts.append(f"Previous assistant reply excerpt: {prev_assistant_message.strip()[:220]}")
    classify_parts.append(f"Current user message: {msg}")
    classify_input = "\n".join(classify_parts) if len(classify_parts) > 1 else msg
    try:
        label = _ask(client, model, CLASSIFY, classify_input, 3, 0.0).upper().strip(" .'\"")
        if label == "SOCIAL" and allow_social:
            reply = _ask(client, model, REPLY, msg, 80, 0.6) or None
            return (reply, "SOCIAL", []) if reply else (None, None, [])
        if label == "LIBRARY" and allow_library:
            items = list(catalog() if callable(catalog) else (catalog or []))
            if not items:
                return format_library_reply(items), "LIBRARY", items
            rendered = _format_library_with_llm(client, model, msg, items, prev_user_message)
            return rendered, "LIBRARY", items
        return None, None, []
    except Exception:
        return None, None, []


def social_reply(
    client,
    model: str,
    message: str,
    *,
    catalog: list[dict] | Callable[[], list[dict]] | None = None,
    allow_social: bool = True,
    allow_library: bool = True,
    prev_user_message: str | None = None,
    prev_assistant_message: str | None = None,
) -> str | None:
    """Return a reply for pure small talk (when allow_social) or library inventory (when allow_library), else None."""
    reply, _kind, _items = social_reply_detailed(
        client,
        model,
        message,
        catalog=catalog,
        allow_social=allow_social,
        allow_library=allow_library,
        prev_user_message=prev_user_message,
        prev_assistant_message=prev_assistant_message,
    )
    return reply
