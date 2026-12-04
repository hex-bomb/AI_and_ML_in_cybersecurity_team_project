import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.store import chunk_text  # noqa: E402


def test_empty_text():
    assert chunk_text("") == []
    assert chunk_text("   \n\n \n\n  ") == []


def test_short_text_single_chunk():
    assert chunk_text("Один абзац без пустых строк.") == [
        "Один абзац без пустых строк."
    ]


def test_packs_paragraphs():
    paragraphs = ["А" * 400, "Б" * 400, "В" * 400]
    chunks = chunk_text("\n\n".join(paragraphs), size=1000, overlap=150)
    assert len(chunks) == 2
    assert chunks[0] == "А" * 400 + "\n\n" + "Б" * 400
    assert chunks[1].startswith("Б" * 150)
    assert chunks[1].endswith("В" * 400)


def test_splits_long_paragraph_with_overlap():
    chunks = chunk_text("Х" * 2500, size=1000, overlap=150)
    assert len(chunks) >= 3
    assert all(0 < len(chunk) <= 1000 for chunk in chunks)
    assert chunks[1][:150] == chunks[0][850:1000]


def test_default_size_respected():
    chunks = chunk_text("\n\n".join(["Я" * 100] * 20))
    assert len(chunks) > 1
    assert all(len(chunk) <= 1000 for chunk in chunks)


if __name__ == "__main__":
    for name, value in sorted(globals().items()):
        if name.startswith("test_") and callable(value):
            value()
    print("ok")
