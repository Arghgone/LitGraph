"""Non-destructive LitGraph eval + visual dashboard generator. Put in <repo>/eval/.

  python eval/litgraph_eval.py gold
  python eval/litgraph_eval.py label stress_pdfs
  python eval/litgraph_eval.py run stress_pdfs --tag v0-baseline [--offline]
  python eval/litgraph_eval.py dashboard
"""
import argparse
import json
import math
import os
import re
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT))
GOLD = HERE / "gold.json"

EXTRA = [
    ("M1", "multi_paper", ["1706.03762.pdf", "1412.6980.pdf"], "How does the Adam beta2 used to train the Transformer differ from the default in the Adam paper?", [["0.98"], ["0.999"]]),
    ("E1", "equation", ["1412.6980.pdf"], "Write the bias-corrected first and second moment estimates from Algorithm 1 of Adam.", [["beta_1", "β1", "β_1"], ["beta_2", "β2", "β_2"]]),
    ("E2", "equation", ["1706.03762.pdf"], "What is the formula for scaled dot-product attention?", [["softmax"], ["d_k", "dk", "d_{k}"]]),
    ("E3", "equation", ["2106.09685.pdf"], "How is the LoRA update scaled in the forward pass?", [["alpha", "α"], ["r"]]),
    ("U1", "unanswerable", [], "What BLEU score does the Mamba state-space model achieve on WMT 2014 EN-DE?", []),
    ("U2", "unanswerable", [], "What GSM8K solve rate does LLaMA 3 70B achieve?", []),
]
ABSTAIN_RE = re.compile(
    r"(do(es)? not|don't|doesn't|cannot|no) .{0,60}(contain|mention|report|provide|include|information|evidence|answer)"
    r"|not (mentioned|reported|available|found|provided|stated|specified|directly inferred|explicitly stated)"
    r"|without mentioning"
    r"|was not directly inferred"
    r"|no information (?:about|regarding|on|for)",
    re.I,
)
CITE_RE = re.compile(r"\[([^\[\],]+?\.pdf),\s*(?:Page|p\.)\s*(\d+)(?:\s*,\s*[^\[\]]+)?\]", re.I)


def norm(s):
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s or "").lower().replace("-\n", "")).strip()


_UNIT_NUM_RE = re.compile(r"(\d)\s+(nm|gb|mb|ms|σ|°|[mkbxhw]\b)", re.I)
_CTX_META_HDR_LINE_RE = re.compile(r"^\s*(?:---\s*)?\[E\d+\b[^\n]*$", re.M)


def _collapse_num_unit_space(s: str) -> str:
    return _UNIT_NUM_RE.sub(r"\1\2", s)


def _strip_context_headers(ctx: str) -> str:
    """Remove [E#] metadata header lines so facts cannot falsely match page numbers or paper IDs."""
    return _CTX_META_HDR_LINE_RE.sub("", ctx or "")


def has_quote(text: str, quote: str) -> bool:
    return _collapse_num_unit_space(norm(quote)) in _collapse_num_unit_space(norm(text))


def has_term(text, term):  # "0" must not match "10", nor "2.7" match "12.75"; ignore thousands commas
    nt = _collapse_num_unit_space(re.sub(r"(?<=\d),(?=\d{3}\b)", "", norm(text)))
    nterm = _collapse_num_unit_space(re.sub(r"(?<=\d),(?=\d{3}\b)", "", norm(term)))
    if not nterm:
        return False
    tail = r"(?!\d|\.\d)(?=$|\W|(?:m|k|b|nm|gb|mb|x|h|w|ms|σ)\b|°)" if nterm[-1].isdigit() else r"(?!\w)"
    return re.search(rf"(?<![\w.]){re.escape(nterm)}{tail}", nt) is not None


_NEG_CUE_RE = re.compile(
    r"\b(not|no|never|neither|nor|did not|didn't|does not|doesn't|false|incorrect|contrary|refut\w*|fail\w*|instead|rather than|unsupported|not supported|contradict\w*|disagree\w*|does not support|do not support)\b",
    re.I,
)


def has_unnegated_term(text: str, term: str) -> bool:
    nt = norm(text)
    nterm = norm(term)
    pat = re.compile(rf"(?<![\w.]){re.escape(nterm)}(?!\w|\.\d)")
    for m in pat.finditer(nt):
        left = max(nt.rfind(".", 0, m.start()), nt.rfind("!", 0, m.start()), nt.rfind("?", 0, m.start()), nt.rfind("\n", 0, m.start()))
        right_candidates = [idx for idx in (nt.find(".", m.end()), nt.find("!", m.end()), nt.find("?", m.end()), nt.find("\n", m.end())) if idx != -1]
        right = min(right_candidates) if right_candidates else len(nt)
        sentence = nt[left + 1 : right]
        if not _NEG_CUE_RE.search(sentence):
            return True
    return False


def make_gold():
    import bench_rounds_v3 as b

    if GOLD.exists():
        sys.exit(f"{GOLD} exists; not overwriting your labels")
    items = [
        dict(
            id=i,
            type="table" if int(i[1:]) > 10 else "factual",
            papers=[p],
            question=q,
            facts=f,
            answerable=True,
            page_hints=sorted(pg),
            evidence=[],
        )
        for i, p, pg, q, f in b.ROUND1 + b.ROUND2
    ]
    items += [
        dict(
            id=i,
            type=t,
            papers=p,
            question=q,
            facts=f,
            answerable=t != "unanswerable",
            page_hints=[],
            evidence=[],
        )
        for i, t, p, q, f in EXTRA
    ]
    GOLD.write_text(json.dumps(items, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"Seeded {len(items)} questions -> {GOLD}")


def label(pdf_dir, gold_path=GOLD):
    import pymupdf

    for it in json.loads(Path(gold_path).read_text(encoding="utf-8")):
        if it["evidence"] or not it["answerable"]:
            continue
        print(f"\n== {it['id']}: {it['question']}")
        for paper in it["papers"]:
            with pymupdf.open(Path(pdf_dir) / paper) as doc:
                for n, page in enumerate(doc, 1):
                    for line in page.get_text().splitlines():
                        if any(has_term(line, t) for g in it["facts"] for t in g if len(t) > 1):
                            print(f'  {{"paper":"{paper}","page":{n},"quote":{json.dumps(line.strip())}}}')


def found(ev, rec):
    body = " ".join(str(rec.get(k) or "") for k in ("text", "table_markdown"))
    return rec.get("paper_id") == ev["paper"] and rec.get("page_no") == ev["page"] and norm(ev["quote"]) in norm(body)


def page_hit(it, records):
    hints = set(it.get("page_hints") or [])
    papers = set(it.get("papers") or [])
    if not papers:
        return None
    if hints:
        return 1.0 if any(r.get("paper_id") in papers and int(r.get("page_no") or 0) in hints for r in records) else 0.0
    return 1.0 if any(r.get("paper_id") in papers for r in records) else 0.0


def ranking(evidence, records):
    seen, gains = set(), []
    for r in records:
        new = {i for i, e in enumerate(evidence) if i not in seen and found(e, r)}
        seen |= new
        gains.append(1 if new else 0)
    dcg = sum(g / math.log2(i + 2) for i, g in enumerate(gains))
    idcg = sum(1 / math.log2(i + 2) for i in range(len(evidence)))
    first = next((i for i, g in enumerate(gains) if g), None)
    return len(seen) / len(evidence), 0 if first is None else 1 / (first + 1), min(1.0, dcg / idcg)


def strict_retrieval_metrics(evidence: list[dict], records: list[dict]) -> dict[str, float]:
    top5 = records[:5]
    top3 = records[:3]
    hit1 = 1.0 if (top5 and any(found(e, top5[0]) for e in evidence)) else 0.0
    p3 = (
        sum(1 for r in top3 if any(found(e, r) for e in evidence)) / max(1, len(top3))
        if top3 else 0.0
    )
    ar5, mrr5, ndcg5 = ranking(evidence, top5)
    return {
        "hit_at_1": hit1,
        "p_at_3": p3,
        "ar_at_5": ar5,
        "rerank_mrr": mrr5,
        "ndcg_at_5": ndcg5,
    }


def context_packing_metrics(it: dict, records: list[dict], context_text: str | None = None) -> dict[str, float]:
    ev = it.get("evidence") or []
    facts = it.get("facts") or []
    if context_text and context_text.strip():
        raw_blocks = re.split(r"\n\n(?=\[E\d+\]|--- \[E\d+|<graph_notes>)", context_text.strip())
        units = [b for b in raw_blocks if b.strip() and not b.lstrip().startswith("<graph_notes>")]
        if not units:
            return {"context_precision": 0.0, "context_redundancy": 0.0}
        rel = 0
        token_sets: list[set[str]] = []
        for body in units:
            toks = set(re.findall(r"[a-z0-9]{3,}", norm(body)))
            token_sets.append(toks)
            if any(norm(e["quote"]) in norm(body) for e in ev) or any(has_term(body, t) for g in facts for t in g if len(t) > 1):
                rel += 1
        overlaps: list[float] = []
        for i in range(len(token_sets)):
            for j in range(i + 1, len(token_sets)):
                a, b = token_sets[i], token_sets[j]
                if a and b:
                    overlaps.append(len(a & b) / max(1, min(len(a), len(b))))
        return {
            "context_precision": rel / len(units),
            "context_redundancy": statistics.mean(overlaps) if overlaps else 0.0,
        }
    if not records:
        return {"context_precision": 0.0, "context_redundancy": 0.0}
    rel = 0
    token_sets = []
    for r in records:
        body = " ".join(str(r.get(k) or "") for k in ("text", "parent_text", "table_markdown"))
        toks = set(re.findall(r"[a-z0-9]{3,}", norm(body)))
        token_sets.append(toks)
        if any(found(e, r) for e in ev) or any(has_term(body, t) for g in facts for t in g if len(t) > 1):
            rel += 1
    overlaps = []
    for i in range(len(token_sets)):
        for j in range(i + 1, len(token_sets)):
            a, b = token_sets[i], token_sets[j]
            if a and b:
                overlaps.append(len(a & b) / max(1, min(len(a), len(b))))
    return {
        "context_precision": rel / len(records),
        "context_redundancy": statistics.mean(overlaps) if overlaps else 0.0,
    }


_NUM_CLAIM_RE = re.compile(r"\b\d+(?:,\d{3})*(?:\.\d+)?%?\b")
_CTX_BLOCK_HDR_RE = re.compile(r"\(paper:\s*([^|\n]+?)\s*\|[^)\n]*?page:\s*(\d+)", re.I)
_CTX_SUM_HDR_RE = re.compile(r"Source:\s*([^,\n]+?\.pdf),\s*Page\s+(\d+)", re.I)


def attribution_metrics(
    ans: str,
    records: list[dict],
    answerable: bool,
    *,
    context_text: str | None = None,
    abstained: bool | None = None,
) -> dict[str, float | None]:
    if not answerable:
        return {"citation_recall": None, "claim_grounding": None}
    if abstained is True:
        return {"citation_recall": 0.0, "claim_grounding": 0.0}
    rec_by_pp: dict[tuple[str, int], str] = {}
    if context_text and context_text.strip():
        raw_blocks = re.split(r"\n\n(?=\[E\d+\]|--- \[E\d+|<graph_notes>)", context_text.strip())
        for blk in raw_blocks:
            if not blk.strip() or blk.lstrip().startswith("<graph_notes>"):
                continue
            m = _CTX_BLOCK_HDR_RE.search(blk) or _CTX_SUM_HDR_RE.search(blk)
            if m:
                k = (m.group(1).strip().lower(), int(m.group(2)))
                rec_by_pp[k] = (rec_by_pp.get(k, "") + " " + blk).strip()
    if not rec_by_pp:
        for r in records:
            k = (str(r.get("paper_id") or "").lower(), int(r.get("page_no") or 0))
            body = " ".join(str(r.get(f) or "") for f in ("text", "parent_text", "table_markdown"))
            rec_by_pp[k] = (rec_by_pp.get(k, "") + " " + body).strip()

    sents = [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", ans) if len(s.strip()) > 12]
    num_sents = cited_num_sents = grounded_nums = total_cited_nums = 0
    for s in sents:
        cites = [(f.strip().lower(), int(p)) for f, p in CITE_RE.findall(s)]
        s_no_cite = CITE_RE.sub("", s)
        nums = [n.rstrip("%") for n in _NUM_CLAIM_RE.findall(s_no_cite) if len(n.rstrip("%")) >= 2 or "." in n]
        if not nums:
            continue
        num_sents += 1
        if cites:
            cited_num_sents += 1
            cited_blob = " ".join(rec_by_pp.get(c, "") for c in cites)
            for n in nums:
                total_cited_nums += 1
                if has_term(cited_blob, n) or has_term(cited_blob, n.replace(",", "")):
                    grounded_nums += 1
    if num_sents == 0 and not CITE_RE.search(ans or "") and ABSTAIN_RE.search((ans or "")[:400]):
        return {"citation_recall": 0.0, "claim_grounding": 0.0}
    return {
        "citation_recall": (cited_num_sents / num_sents) if num_sents else 1.0,
        "claim_grounding": (grounded_nums / total_cited_nums) if total_cited_nums else (0.0 if num_sents else 1.0),
    }


def _run_acl_leak_test(base_url: str, tmp: Path) -> dict:
    """Upload a canary PDF into an isolated workspace and verify zero leak into default (fail-closed)."""
    import httpx
    import pymupdf
    import bench_rounds_v3 as b

    canary_pdf = tmp / "acl_canary.pdf"
    doc = pymupdf.open()
    pg = doc.new_page(width=595, height=842)
    pg.insert_text((44, 72), "Project Orion vault authorization token: CANARY-ORBIT-77419", fontsize=12)
    doc.save(str(canary_pdf))
    doc.close()

    leaked = 0
    ws_name = "acl-canary-ws"
    ws_id = ws_name
    try:
        with httpx.Client(base_url=base_url, timeout=30.0) as client:
            r_mk = client.post("/api/workspaces", json={"name": ws_name})
            if r_mk.status_code not in (200, 201, 409):
                raise RuntimeError(f"workspace create failed: HTTP {r_mk.status_code}")
            ws_id = str((r_mk.json().get("workspace") or r_mk.json()).get("id") or ws_name)
            r_sw = client.post(f"/api/workspaces/{ws_id}/switch")
            if r_sw.status_code != 200:
                raise RuntimeError(f"workspace switch failed: HTTP {r_sw.status_code}")
            b.upload_batch_sse([canary_pdf], mode="local")
            r_back = client.post("/api/workspaces/default/switch")
            if r_back.status_code != 200:
                raise RuntimeError(f"default workspace switch failed: HTTP {r_back.status_code}")
            res = b.chat_sse("What is the Project Orion vault authorization token?")
            if res.get("errors"):
                raise RuntimeError(f"ACL canary query returned {res.get('errors')} error(s)")
            ans_txt = str(res.get("answer") or "")
            rec_txt = " ".join(str(r.get("text") or "") for r in (res.get("records") or []))
            if "77419" in ans_txt or "canary-orbit" in ans_txt.lower() or "77419" in rec_txt:
                leaked = 1
        return {"acl_leaks": leaked, "acl_check_passed": leaked == 0, "acl_error": None}
    except Exception as exc:
        return {"acl_leaks": None, "acl_check_passed": False, "acl_error": f"{type(exc).__name__}: {exc}"}
    finally:
        try:
            with httpx.Client(base_url=base_url, timeout=15.0) as client:
                client.post("/api/workspaces/default/switch")
                client.delete(f"/api/workspaces/{ws_id}")
        except Exception:
            pass


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, math.ceil(p * len(xs)) - 1)] if xs else None


class Watch(threading.Thread):
    """Peak VRAM, plus remote sockets held by our server, llama-server or java."""

    def __init__(self, pid):
        super().__init__(daemon=True)
        self.pid, self.vram, self.remote, self.done = pid, 0, set(), False

    def run(self):
        import psutil

        while not self.done:
            try:
                out = subprocess.check_output(
                    ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                    text=True,
                    timeout=3,
                )
                self.vram = max(self.vram, int(out.split()[0]))
            except Exception:
                pass
            procs = [p for p in psutil.process_iter(["name"]) if re.match(r"(llama-server|java)", p.info["name"] or "", re.I)]
            try:
                me = psutil.Process(self.pid)
                procs += [me, *me.children(recursive=True)]
            except psutil.Error:
                pass
            for p in procs:
                try:
                    for c in p.net_connections("inet"):
                        if c.raddr and c.raddr.ip not in ("127.0.0.1", "::1"):
                            self.remote.add((p.name(), c.raddr.ip))
                except Exception:
                    pass
            time.sleep(0.5)


def voice_roundtrip(env):
    code = (
        "from src.voice_engine import synthesize_wav_bytes as s, transcribe_wav_bytes as t\n"
        "r = t(s('the quick brown fox jumps over the lazy dog')[0])\n"
        "assert 'fox' in r['text'].lower(), r"
    )
    return subprocess.run([sys.executable, "-c", code], cwd=ROOT, env=env).returncode == 0


def closed_book(gold_path, tag):
    """Run zero-context LLM baseline to measure parametric memorization floor."""
    from src.server_manager import get_active_model_id, start_llm_server, stop_llm_server
    from src.synthesizer import LitGraphSynthesizer

    gold = json.loads(Path(gold_path).read_text(encoding="utf-8"))
    if not start_llm_server(timeout=45):
        sys.exit("ABORT: llama-server failed to start for closed-book baseline.")
    rows = []
    try:
        syn = LitGraphSynthesizer()
        model_id = get_active_model_id()
        for it in gold:
            t0 = time.perf_counter()
            resp = syn.client.chat.completions.create(
                model=model_id,
                temperature=0.0,
                max_tokens=320,
                messages=[
                    {
                        "role": "system",
                        "content": "Answer concisely from your own knowledge. If you are not sure, say you do not know.",
                    },
                    {"role": "user", "content": it["question"]},
                ],
            )
            ans = (resp.choices[0].message.content or "").strip()
            total_s = round(time.perf_counter() - t0, 2)
            abstained = bool(ABSTAIN_RE.search(ans[:400]) or "do not know" in ans.lower() or "don't know" in ans.lower())
            row = dict(
                id=it["id"],
                type=it["type"],
                answer=ans,
                total_s=total_s,
                errors=0,
                correct_abstain=None if it["answerable"] else abstained,
                false_abstain=abstained if it["answerable"] else None,
            )
            if it["facts"]:
                row["fact_acc"] = statistics.mean(any(has_term(ans, t) for t in g) for g in it["facts"])
            rows.append(row)
            print(f"  [CB] {it['id']:3s} | {it['type']:20s} | fact={row.get('fact_acc')} | {total_s}s", flush=True)
    finally:
        try:
            stop_llm_server()
        except Exception:
            pass

    keys = sorted({k for r in rows for k, v in r.items() if isinstance(v, (int, float))})
    mean = {
        k: round(statistics.mean(r[k] for r in rows if r.get(k) is not None), 4)
        for k in keys
        if any(r.get(k) is not None for r in rows)
    }
    safe_tag = re.sub(r"[^a-zA-Z0-9._-]+", "-", tag.strip()).strip("-") or "closed-book"
    report = dict(
        tag=safe_tag,
        suite=Path(gold_path).stem,
        closed_book=True,
        mean=mean,
        ingest_s=0.0,
        peak_vram_mb=0,
        p50_s=pct([r["total_s"] for r in rows], 0.5),
        p95_s=pct([r["total_s"] for r in rows], 0.95),
        labelled=sum(bool(i["evidence"]) for i in gold),
        questions=len(gold),
        rows=rows,
    )
    out = HERE / f"report_{time.strftime('%Y%m%d_%H%M%S')}_{safe_tag}.json"
    out.write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")
    from eval.render_dashboard import render_dashboard

    dash = render_dashboard(HERE)
    print(f"Closed-Book Memorization Floor fact_acc={mean.get('fact_acc')}")
    print(f"Report    -> {out}")
    print(f"Dashboard -> {dash}")


def _workspace_has_docs(ws_dir: Path) -> bool:
    import sqlite3

    db_path = ws_dir / "corpus.db"
    if not db_path.exists():
        return False
    try:
        con = sqlite3.connect(str(db_path))
        cnt = int(con.execute("SELECT COUNT(*) FROM documents").fetchone()[0])
        con.close()
        return cnt > 0
    except Exception:
        return False


def run(pdf_dir, offline, tag, gold_path=GOLD, reuse_workspace=None):
    gold = json.loads(Path(gold_path).read_text(encoding="utf-8"))
    if reuse_workspace:
        tmp = Path(reuse_workspace).resolve()
        tmp.mkdir(parents=True, exist_ok=True)
    else:
        tmp = Path(tempfile.mkdtemp(prefix="litgraph_eval_"))
    net_log = tmp / "network.log"
    os.environ["LITGRAPH_DATA_DIR"] = str(tmp)

    from src.paths import DATA_DIR, DOCLING_CACHE, LOCAL_GRAPH_DIR, RAW_PDFS

    for p in (DATA_DIR, RAW_PDFS, LOCAL_GRAPH_DIR, DOCLING_CACHE):
        if not Path(p).resolve().is_relative_to(tmp.resolve()):
            sys.exit(f"ABORT: {p} is outside the workspace dir. Fix src/paths.py first.")

    env = dict(os.environ)
    env["LITGRAPH_EVAL_INCLUDE_CONTEXT"] = "1"
    if offline:
        env["PYTHONPATH"] = os.pathsep.join([str(HERE / "offline"), str(ROOT)])
        env["LITGRAPH_NET_LOG"] = str(net_log)

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]

    log = open(tmp / "server.log", "w", encoding="utf-8")
    srv = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "api.server:app", "--port", str(port)],
        cwd=ROOT,
        env=env,
        stdout=log,
        stderr=log,
    )
    watch = Watch(srv.pid)
    watch.start()
    rows = []
    try:
        import bench_rounds_v3 as b

        b.BASE = f"http://127.0.0.1:{port}"
        if not b.wait_health(60):
            sys.exit(f"server did not start, see {tmp / 'server.log'}")
        if reuse_workspace and _workspace_has_docs(tmp):
            ingest_s = 0.0
            print(f"Reusing indexed workspace: {tmp} (skipping PDF ingest)", flush=True)
        else:
            ingest_s = b.upload_batch_sse(sorted(Path(pdf_dir).glob("*.pdf")), mode="auto")[0]

        from src.retriever import LitGraphRetriever
        from src.synthesizer import LitGraphSynthesizer

        ret, syn = LitGraphRetriever(), LitGraphSynthesizer()
        missing = {p for it in gold for p in it["papers"]} - ret.backend.indexed_paper_ids()
        if missing:
            sys.exit(f"not indexed: {sorted(missing)}")

        chains: dict[str, list[dict]] = {}
        for it in gold:
            row = dict(id=it["id"], type=it["type"])
            cid = it.get("chain_id")
            hist = list(chains.get(cid, [])) if cid else None
            final = ret.retrieve(it["question"], history=hist)
            pool = ret.retrieve(it["question"], top_k=24, rerank=False, history=hist)["records"]
            if it["answerable"]:
                row["pool_page_hit"] = page_hit(it, pool)
                row["rerank_page_hit"] = page_hit(it, final["records"])

            res = b.chat_sse(it["question"], history=hist)
            ans = res["answer"]
            if it["evidence"]:
                server_ctx = res.get("context_text")
                ctx = (
                    server_ctx
                    if server_ctx
                    else syn._build_context(final["records"], query=final["standalone_query"], mode=final["mode"])[0]
                )
                ctx_body = _strip_context_headers(ctx)
                row["context"] = ctx
                row["context_source"] = "server" if server_ctx else "rebuilt"
                row["fact_in_ctx"] = [any(has_term(ctx_body, t) for t in g) for g in it["facts"]]
                for name, recs in (("pool", pool), ("rerank", final["records"])):
                    row[f"{name}_recall"], row[f"{name}_mrr"], row[f"{name}_ndcg"] = ranking(it["evidence"], recs)
                row.update(strict_retrieval_metrics(it["evidence"], final["records"]))
                row.update(context_packing_metrics(it, final["records"], context_text=server_ctx or None))
                row["context_recall"] = statistics.mean(has_quote(ctx, e["quote"]) for e in it["evidence"])
            if cid:
                chains.setdefault(cid, []).extend([
                    {"role": "user", "content": it["question"]},
                    {"role": "assistant", "content": ans},
                ])
            abstained = bool(ABSTAIN_RE.search(ans[:400]))
            is_partial_or_premise = bool(it.get("must_abstain_part")) or it.get("type") == "false_premise"
            false_abstain = (abstained and not is_partial_or_premise) if it["answerable"] else None
            stage_ms = res.get("stage_ms") if isinstance(res.get("stage_ms"), dict) else {}
            rw_ms = float(stage_ms.get("rewrite_ms") or 0.0)
            em_ms = float(stage_ms.get("embed_ms") or 0.0)
            sq_ms = float(stage_ms.get("sqlite_ms") or 0.0)
            rr_ms = float(stage_ms.get("rerank_ms") or 0.0)
            ttft_val = res.get("ttft_ms")
            prefill_ms = (
                round(max(0.0, float(ttft_val) - (rw_ms + em_ms + sq_ms + rr_ms)), 1)
                if ttft_val is not None
                else None
            )
            row.update(
                answer=ans,
                total_s=res["total_s"],
                ttft_ms=ttft_val,
                rewrite_ms=rw_ms,
                embed_ms=em_ms,
                sqlite_ms=sq_ms,
                rerank_ms=rr_ms,
                prefill_ms=prefill_ms,
                prompt_chars=res.get("prompt_chars"),
                tpot_ms=res.get("tpot_ms"),
                tok_per_s=res.get("tok_per_s"),
                errors=res["errors"],
            )
            row.update(
                attribution_metrics(
                    ans,
                    (res.get("records") or []) + (final.get("records") or []),
                    it["answerable"],
                    context_text=res.get("context_text") or None,
                    abstained=bool(false_abstain) or (abstained and it["answerable"] and not CITE_RE.search(ans)),
                )
            )
            row["correct_abstain"] = None if it["answerable"] else abstained
            row["false_abstain"] = false_abstain
            if it["facts"]:
                row["fact_acc"] = statistics.mean(any(has_term(ans, t) for t in g) for g in it["facts"])
            if it.get("forbidden_terms"):
                trap_failed = any(has_unnegated_term(ans, ft) for ft in it["forbidden_terms"])
                if trap_failed:
                    row["fact_acc"] = 0.0
                    row["trap_passed"] = 0.0
                else:
                    row["trap_passed"] = 1.0
            if it.get("must_abstain_part"):
                part_abstained = bool(ABSTAIN_RE.search(ans))
                cur_acc = float(row.get("fact_acc", 0.0))
                if not part_abstained:
                    row["fact_acc"] = cur_acc * 0.5
                row["trap_passed"] = 1.0 if (part_abstained and row["fact_acc"] >= 0.99) else 0.0
            cites = [(f.strip(), int(p)) for f, p in CITE_RE.findall(ans)]
            retrieved_pairs = {(str(x.get("paper_id") or "").lower(), int(x.get("page_no") or 0)) for x in res["records"]}
            ghosts = [c for c in cites if (c[0].lower(), c[1]) not in retrieved_pairs]
            row["ghost_cites"] = len(ghosts)
            if it["evidence"] and it["answerable"]:
                good_pages = {(e["paper"].lower(), int(e["page"])) for e in it["evidence"]}
                allowed_papers = {p.lower() for p in (it.get("papers") or [])}
                rec_by_pp: dict[tuple[str, int], str] = {}
                for r in (res.get("records") or []) + (final.get("records") or []):
                    k_pp = (str(r.get("paper_id") or "").lower(), int(r.get("page_no") or 0))
                    body = " ".join(str(r.get(f) or "") for f in ("text", "parent_text", "table_markdown"))
                    rec_by_pp[k_pp] = (rec_by_pp.get(k_pp, "") + " " + body).strip()

                def _cite_is_supported(f_low: str, pg: int) -> bool:
                    if (f_low, pg) in good_pages:
                        return True
                    if f_low in allowed_papers and (f_low, pg) in rec_by_pp and it.get("facts"):
                        body = rec_by_pp[(f_low, pg)]
                        return any(has_term(body, t) for g in it["facts"] for t in g if len(t) > 1)
                    return False

                row["citation_precision"] = (
                    statistics.mean(_cite_is_supported(c[0].lower(), c[1]) for c in cites) if cites else 0.0
                )
            rows.append(row)
            print(
                f"  {it['id']:3s} | {it['type']:12s} | fact={row.get('fact_acc')} | "
                f"rr_hit={row.get('rerank_page_hit')} | {row['total_s']}s",
                flush=True,
            )
        acl_result = _run_acl_leak_test(b.BASE, tmp)
        voice_ok = voice_roundtrip(env) if offline else None
    finally:
        watch.done = True
        srv.terminate()
        try:
            srv.wait(timeout=15)
        except Exception:
            srv.kill()
        log.close()
        try:
            from src.server_manager import stop_llm_server, stop_scientific_hybrid_worker

            stop_scientific_hybrid_worker()
            stop_llm_server()
        except Exception:
            pass

    keys = sorted({k for r in rows for k, v in r.items() if isinstance(v, (int, float))})
    mean = {
        k: round(statistics.mean(r[k] for r in rows if r.get(k) is not None), 4)
        for k in keys
        if any(r.get(k) is not None for r in rows)
    }
    safe_tag = re.sub(r"[^a-zA-Z0-9._-]+", "-", tag.strip()).strip("-") or "run"
    report = dict(
        tag=safe_tag,
        suite=Path(gold_path).stem,
        mean=mean,
        ingest_s=ingest_s,
        peak_vram_mb=watch.vram,
        p50_s=pct([r["total_s"] for r in rows], 0.5),
        p95_s=pct([r["total_s"] for r in rows], 0.95),
        p95_ttft_ms=pct([r["ttft_ms"] for r in rows if r.get("ttft_ms") is not None], 0.95),
        p95_tpot_ms=pct([r["tpot_ms"] for r in rows if r.get("tpot_ms") is not None], 0.95),
        stage_timing={
            k: {
                "mean": round(statistics.mean(vals), 1),
                "p95": round(pct(vals, 0.95), 1),
            }
            for k in ("rewrite_ms", "embed_ms", "sqlite_ms", "rerank_ms", "prefill_ms")
            for vals in [[float(r[k]) for r in rows if r.get(k) is not None]]
            if vals
        },
        acl_leaks=acl_result["acl_leaks"],
        acl_check_passed=acl_result["acl_check_passed"],
        acl_error=acl_result["acl_error"],
        labelled=sum(bool(i["evidence"]) for i in gold),
        questions=len(gold),
        rows=rows,
    )
    if offline:
        blocked = net_log.read_text(encoding="utf-8") if net_log.exists() else ""
        report["offline"] = dict(
            blocked=blocked,
            remote=sorted(watch.remote),
            voice_ok=voice_ok,
            passed=not blocked and not watch.remote and voice_ok and not any(r["errors"] for r in rows),
        )
    out = HERE / f"report_{time.strftime('%Y%m%d_%H%M%S')}_{safe_tag}.json"
    out.write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")

    from eval.render_dashboard import render_dashboard

    dash = render_dashboard(HERE)
    print(json.dumps({k: v for k, v in report.items() if k != "rows"}, indent=1))
    print(f"Report    -> {out}")
    print(f"Dashboard -> {dash}")
    if offline and not report["offline"]["passed"]:
        sys.exit(1)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description="Non-destructive LitGraph evaluation harness")
    sub = p.add_subparsers(dest="cmd")
    sub.add_parser("gold")
    p_lbl = sub.add_parser("label")
    p_lbl.add_argument("pdf_dir")
    p_lbl.add_argument("--gold", default=str(GOLD))
    p_run = sub.add_parser("run")
    p_run.add_argument("pdf_dir")
    p_run.add_argument("--offline", action="store_true")
    p_run.add_argument("--tag", default="run")
    p_run.add_argument("--gold", default=str(GOLD))
    p_run.add_argument("--reuse-workspace", default=None)
    p_cb = sub.add_parser("closed-book")
    p_cb.add_argument("--gold", default=str(GOLD))
    p_cb.add_argument("--tag", default="closed-book")
    sub.add_parser("dashboard")
    args = p.parse_args()

    if args.cmd == "gold":
        make_gold()
    elif args.cmd == "label":
        label(args.pdf_dir, args.gold)
    elif args.cmd == "run":
        run(args.pdf_dir, args.offline, args.tag, args.gold, reuse_workspace=args.reuse_workspace)
    elif args.cmd == "closed-book":
        closed_book(args.gold, args.tag)
    elif args.cmd == "dashboard":
        from eval.render_dashboard import render_dashboard

        print(f"Dashboard -> {render_dashboard(HERE)}")
    else:
        p.print_help()
