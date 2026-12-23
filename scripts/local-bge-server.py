#!/usr/bin/env python3
"""
Minimal local OpenAI-compatible /v1/embeddings HTTP server backed by BAAI/bge-small-zh-v1.5 (ONNX CPU).
Used to run zero-cost end-to-end dual-path (BM25 + Embedding) campus simulations with Node.js engine.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("eval_retrieval_embedding", ROOT / "scripts" / "eval-retrieval-embedding.py")
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MOD
SPEC.loader.exec_module(MOD)


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
    vocab_path, onnx_path = MOD.ensure_model_files()
    embedder = MOD.BgeOnnxEmbedder(vocab_path, onnx_path)
    # Warm up ONNX session once
    _ = embedder.encode(["热身"])

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            if self.path == "/health":
                body = json.dumps({"status": "ok", "model": "BAAI/bge-small-zh-v1.5"}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            if not self.path.rstrip("/").endswith("/embeddings"):
                self.send_response(404)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            payload = json.loads(raw.decode("utf-8"))
            inp = payload.get("input", [])
            texts = [inp] if isinstance(inp, str) else list(inp)
            vecs = embedder.encode(texts)
            resp = {
                "object": "list",
                "model": payload.get("model", "BAAI/bge-small-zh-v1.5"),
                "data": [
                    {"object": "embedding", "index": i, "embedding": vecs[i].tolist()}
                    for i in range(len(texts))
                ],
            }
            body = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"LOCAL_BGE_READY http://127.0.0.1:{port}/v1", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
