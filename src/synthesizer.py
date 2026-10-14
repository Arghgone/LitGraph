"""Grounded synthesis against llama-server / any OpenAI-compatible local endpoint."""

from __future__ import annotations

import os

from dotenv import load_dotenv
from openai import OpenAI

load_dotenv()


class LitGraphSynthesizer:
    def __init__(self):
        self.client = OpenAI(
            base_url=os.getenv("LM_STUDIO_BASE_URL", "http://127.0.0.1:1234/v1"),
            api_key="llama-server",
            timeout=120.0,
        )
        self.model = os.getenv("PRIMARY_MODEL", "local-model")

    def ping(self) -> bool:
        try:
            self.client.models.list()
            return True
        except Exception:
            return False

    def stream_response(self, payload: dict):
        chunks = []
        for r in payload.get("records") or []:
            c = f"--- [Source: {r['paper_id']} (Page {r['page_no']})] ---\n{r['text']}"
            if r.get("table_markdown"):
                c += f"\n[Table on Page {r['page_no']}]:\n{r['table_markdown']}"
            chunks.append(c)
        context = "\n\n".join(chunks) or "(no retrieved context)"

        try:
            stream = self.client.chat.completions.create(
                model=self.model,
                messages=[
                    {
                        "role": "system",
                        "content": (
                            "Answer using only the provided context. "
                            "Cite sources as [filename.pdf, Page N]. "
                            "If the context is insufficient, say so."
                        ),
                    },
                    {
                        "role": "user",
                        "content": f"CONTEXT:\n{context}\n\nUSER QUESTION:\n{payload.get('query', '')}",
                    },
                ],
                temperature=0.1,
                stream=True,
            )
            for chunk in stream:
                if chunk.choices and chunk.choices[0].delta.content:
                    yield chunk.choices[0].delta.content
        except Exception as exc:
            yield (
                f"\n\n**Local LLM is not reachable** at "
                f"`{os.getenv('LM_STUDIO_BASE_URL', 'http://127.0.0.1:1234/v1')}`.\n\n"
                f"Start `models/start_server.bat` (llama-server) and try again.\n\n"
                f"Retrieved context is shown in Citation Provenance. ({exc})"
            )
