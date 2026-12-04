import hashlib
import os
import re
from pathlib import Path

import numpy as np

TABLE = "chunks"
DEFAULT_EMBED_MODEL = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"

_model = None
_db_conn = None


def chunk_text(text: str, size: int = 1000, overlap: int = 150) -> list[str]:
    """Split text into overlapping chunks.

    Parameters
    ----------
    text : str
        Source text.
    size : int, optional
        Maximum chunk length, by default 1000.
    overlap : int, optional
        Characters repeated between chunks, by default 150.

    Returns
    -------
    list[str]
        Non-empty chunks.
    """
    if not text:
        return []
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    paragraphs = [part.strip() for part in re.split(r"\n\s*\n", normalized)]
    paragraphs = [part for part in paragraphs if part]

    chunks: list[str] = []
    current = ""
    for paragraph in paragraphs:
        if len(paragraph) > size:
            if current:
                chunks.append(current)
                current = ""
            step = max(1, size - overlap)
            for start in range(0, len(paragraph), step):
                piece = paragraph[start : start + size].strip()
                if piece:
                    chunks.append(piece)
            continue
        if not current:
            current = paragraph
        elif len(current) + 2 + len(paragraph) <= size:
            current = f"{current}\n\n{paragraph}"
        else:
            chunks.append(current)
            tail = current[-overlap:] if overlap > 0 else ""
            candidate = f"{tail}\n\n{paragraph}".strip() if tail else paragraph
            current = candidate if len(candidate) <= size else paragraph

    if current:
        chunks.append(current)
    return [chunk for chunk in chunks if chunk.strip()]


_TRANSLIT = {
    "а": "a",
    "б": "b",
    "в": "v",
    "г": "g",
    "д": "d",
    "е": "e",
    "ё": "e",
    "ж": "zh",
    "з": "z",
    "и": "i",
    "й": "y",
    "к": "k",
    "л": "l",
    "м": "m",
    "н": "n",
    "о": "o",
    "п": "p",
    "р": "r",
    "с": "s",
    "т": "t",
    "у": "u",
    "ф": "f",
    "х": "kh",
    "ц": "ts",
    "ч": "ch",
    "ш": "sh",
    "щ": "shch",
    "ъ": "",
    "ы": "y",
    "ь": "",
    "э": "e",
    "ю": "yu",
    "я": "ya",
}


def doc_id_for(relative_path: str) -> str:
    """Build a stable document id from a corpus path."""
    stem = str(Path(relative_path).with_suffix(""))
    transliterated = "".join(_TRANSLIT.get(char, char) for char in stem.lower())
    slug = re.sub(r"[^a-z0-9]+", "-", transliterated).strip("-")
    if slug:
        return slug
    return hashlib.sha1(stem.encode("utf-8")).hexdigest()[:12]


def _title_for(text: str, name: str) -> str:
    match = re.search(r"^[ \t]*#[ \t]+(.+?)[ \t]*$", text, re.MULTILINE)
    return match.group(1).strip() if match else Path(name).stem


def _pdf_text(doc) -> str:
    """Extract a text layer, falling back to OCR for scanned pages."""
    text = "\n".join(page.get_text() for page in doc)
    if len(text.strip()) >= 50:
        return text

    import io

    import pytesseract
    from PIL import Image

    lang = os.getenv("OCR_LANG", "rus+eng")
    pages: list[str] = []
    for page in doc:
        pixmap = page.get_pixmap(dpi=200)
        image = Image.open(io.BytesIO(pixmap.tobytes("png")))
        pages.append(pytesseract.image_to_string(image, lang=lang))
    return "\n".join(pages)


def _parse(name: str, data: bytes) -> str:
    suffix = Path(name).suffix.lower()
    if suffix in {".md", ".txt"}:
        return data.decode("utf-8")
    if suffix == ".pdf":
        import pymupdf

        doc = pymupdf.open(stream=data, filetype="pdf")
        try:
            return _pdf_text(doc)
        finally:
            doc.close()
    raise ValueError(f"unsupported file type: {suffix or name}")


def _encoder():
    global _model
    if _model is None:
        from fastembed import TextEmbedding

        _model = TextEmbedding(model_name=os.getenv("EMBED_MODEL", DEFAULT_EMBED_MODEL))
    return _model


def _encode(texts: list[str]):
    """Encode texts and L2-normalize them for cosine search."""
    vectors = list(_encoder().embed(texts))
    return np.stack([vector / (np.linalg.norm(vector) or 1.0) for vector in vectors])


def _db():
    global _db_conn
    if _db_conn is None:
        import lancedb

        _db_conn = lancedb.connect(os.getenv("LANCEDB_PATH", "/data/lance"))
    return _db_conn


def _open_table():
    db = _db()
    return db.open_table(TABLE) if TABLE in db.table_names() else None


def _check_dim(table, size: int) -> None:
    have = table.schema.field("vector").type.list_size
    if have != size:
        raise ValueError(
            f"embedding dim {size} != indexed {have}: EMBED_MODEL changed, wipe LANCEDB_PATH"
        )


def _quote(value: str) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def doc_exists(doc_id: str) -> bool:
    """Check whether a document id is already indexed."""
    table = _open_table()
    if table is None:
        return False
    return table.count_rows(f"doc_id = {_quote(doc_id)}") > 0


def count_chunks() -> int:
    """Count indexed chunks."""
    table = _open_table()
    return table.count_rows() if table is not None else 0


def _create_table(db, rows: list[dict]):
    """Create the chunk table with explicit vector and clearance types."""
    import pyarrow as pa

    schema = pa.schema(
        [
            ("id", pa.string()),
            ("doc_id", pa.string()),
            ("title", pa.string()),
            ("url", pa.string()),
            ("collection", pa.string()),
            ("clearance", pa.int32()),
            ("text", pa.string()),
            ("vector", pa.list_(pa.float32(), len(rows[0]["vector"]))),
        ]
    )
    return db.create_table(TABLE, data=rows, schema=schema)


def ingest_file(name: str, data: bytes, collection: str, clearance: int) -> dict:
    """Parse, chunk and index one document.

    A blank file or a PDF without a text layer returns zero chunks.
    """
    text = _parse(name, data)
    doc_id = doc_id_for(name)
    title = _title_for(text, name)
    chunks = chunk_text(text)
    if not chunks:
        return {
            "doc_id": doc_id,
            "title": title,
            "chunks": 0,
            "collection": collection,
            "clearance": int(clearance),
        }
    vectors = _encode(chunks)
    rows = [
        {
            "id": f"{doc_id}:{index}",
            "doc_id": doc_id,
            "title": title,
            "url": f"https://aurum.example/docs/{doc_id}",
            "collection": collection,
            "clearance": int(clearance),
            "text": chunk,
            "vector": np.asarray(vector, dtype=np.float32).tolist(),
        }
        for index, (chunk, vector) in enumerate(zip(chunks, vectors))
    ]

    table = _open_table()
    if table is None:
        _create_table(_db(), rows)
    else:
        _check_dim(table, len(rows[0]["vector"]))
        table.delete(f"doc_id = {_quote(doc_id)}")
        table.add(rows)

    return {
        "doc_id": doc_id,
        "title": title,
        "chunks": len(rows),
        "collection": collection,
        "clearance": int(clearance),
    }


def search(query: str, collections: list[str], clearance: int, k: int) -> list[dict]:
    """Search inside allowed collections and clearance levels."""
    if not query or not collections or k <= 0:
        return []
    table = _open_table()
    if table is None:
        return []

    collection_list = ", ".join(_quote(item) for item in collections)
    where = f"collection IN ({collection_list}) AND clearance <= {int(clearance)}"
    vector = _encode([query])[0]
    _check_dim(table, len(vector))

    builder = table.search(vector)
    try:
        builder = builder.metric("cosine")
    except (AttributeError, TypeError):
        builder = builder.distance_type("cosine")
    rows = builder.where(where, prefilter=True).limit(int(k)).to_list()

    return [
        {
            "doc_id": row["doc_id"],
            "title": row["title"],
            "url": row["url"],
            "collection": row["collection"],
            "clearance": int(row["clearance"]),
            "text": row["text"],
            "score": round(1.0 - float(row["_distance"]), 4),
        }
        for row in rows
    ]
