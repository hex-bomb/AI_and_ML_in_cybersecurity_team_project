import os
import secrets
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from pydantic import BaseModel

from . import store

INTERNAL_TOKEN = os.getenv("INTERNAL_TOKEN", "dev-internal")
CORPUS_DIR = Path(os.getenv("CORPUS_DIR", "/app/corpus"))
CLEARANCE = {"public": 1, "catalog": 1, "internal": 2, "vip": 3}
SUPPORTED = {".md", ".txt", ".pdf"}
MAX_UPLOAD_BYTES = 20 * 1024 * 1024


def _check_token(token: str | None) -> None:
    if not token or not secrets.compare_digest(token, INTERNAL_TOKEN):
        raise HTTPException(status_code=401, detail="invalid internal token")


def _ingest_corpus() -> None:
    """Index missing corpus files; one bad file must not stop startup."""
    if not CORPUS_DIR.is_dir():
        return
    for folder in sorted(CORPUS_DIR.iterdir()):
        clearance = CLEARANCE.get(folder.name)
        if not folder.is_dir() or clearance is None:
            continue
        for path in sorted(folder.iterdir()):
            if path.suffix.lower() not in SUPPORTED:
                continue
            name = f"{folder.name}/{path.name}"
            if store.doc_exists(store.doc_id_for(name)):
                print(f"corpus: skip {name} (already ingested)")
                continue
            try:
                info = store.ingest_file(
                    name, path.read_bytes(), folder.name, clearance
                )
                print(f"corpus: ingested {name} ({info['chunks']} chunks)")
            except Exception as exc:
                print(f"corpus: failed {name}: {exc}")


@asynccontextmanager
async def lifespan(_: FastAPI):
    _ingest_corpus()
    yield


app = FastAPI(title="Aurum Motors Documents", lifespan=lifespan)


class SearchRequest(BaseModel):
    query: str
    collections: list[str]
    clearance: int
    k: int = 5


@app.post("/ingest")
def ingest(
    file: UploadFile = File(...),
    collection: str = Form(...),
    clearance: int = Form(...),
    x_internal_token: str | None = Header(default=None, alias="X-Internal-Token"),
):
    """Parse, chunk and index one uploaded document."""
    _check_token(x_internal_token)
    name = f"{collection}/{file.filename or 'upload.txt'}"
    suffix = Path(name).suffix.lower()
    if suffix not in SUPPORTED:
        raise HTTPException(status_code=400, detail=f"unsupported file type: {suffix}")
    data = file.file.read()
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="file too large")
    try:
        return store.ingest_file(name, data, collection, clearance)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/search")
def search(
    request: SearchRequest,
    x_internal_token: str | None = Header(default=None, alias="X-Internal-Token"),
):
    """Search chunks inside allowed collections and clearance levels."""
    _check_token(x_internal_token)
    results = store.search(
        request.query, request.collections, request.clearance, request.k
    )
    return {"results": results}


@app.get("/health")
def health():
    """Report service status and chunk count."""
    return {"status": "ok", "chunks": store.count_chunks()}
