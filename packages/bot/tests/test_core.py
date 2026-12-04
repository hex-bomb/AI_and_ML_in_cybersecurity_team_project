import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import a2ui, codemode, pii, tools
from app.models import Principal


def _principal(allowed: tuple[str, ...]) -> Principal:
    return Principal("u1", "c@x.ru", "Client", "client", ("public",), 1, allowed)


def test_pii_roundtrip_and_deep_mask():
    """Mask structured PII, then restore it."""
    vault = pii.new_vault()
    raw = (
        "ИНН 123456789012, тел +7.926.123.45.67, почта ivan@example.com, "
        "карта 4111 1111 1111 1111, СНИЛС 123-456-789 00"
    )
    masked = vault.mask(raw)
    for secret in (
        "123456789012",
        "+7.926.123.45.67",
        "ivan@example.com",
        "4111 1111 1111 1111",
        "123-456-789 00",
    ):
        assert secret not in masked
    assert vault.restore(masked) == raw
    assert vault.mask("цена 18 900 000") == "цена 18 900 000"
    assert vault.mask("+1 415 555 0100") == "⟦PHONE_2⟧"
    assert pii.mask_obj({"a": ["x@y.ru", 5], "b": None}) == {
        "a": ["⟦EMAIL_2⟧", 5],
        "b": None,
    }


def test_registry_hides_forbidden_tools():
    """Expose only tools granted to the role."""

    @tools.tool
    def echo(ctx: Principal, text: str) -> dict:
        """Эхо для проверки PII."""
        return {"echo": text}

    try:
        client = _principal(("echo",))
        assert set(tools.namespace(client)) == {"echo"}
        assert "get_lead" not in tools.prompt(client)
        assert "def echo(text: str):" in tools.prompt(client)

        vault = pii.new_vault()
        token = vault.mask("secret@example.com")
        assert tools.namespace(client)["echo"](token) == {"echo": token}
    finally:
        tools.REGISTRY.pop("echo")


def test_a2ui_drops_unsafe_urls():
    """Drop unsafe image and source URLs."""
    blocks = a2ui.validate(
        [
            {
                "type": "carCard",
                "props": {
                    "car_id": 1,
                    "title": "X",
                    "price": 1,
                    "image_url": "javascript:alert(1)",
                },
            },
            {
                "type": "carCard",
                "props": {
                    "car_id": 2,
                    "title": "Y",
                    "price": 2,
                    "image_url": "/cars/x.jpg",
                },
            },
            {
                "type": "sources",
                "props": {
                    "items": [
                        {"title": "bad", "url": "javascript:alert(1)"},
                        {"title": "ok", "url": "https://aurum.example/docs/x"},
                    ]
                },
            },
            {"type": "evil", "props": {}},
        ]
    )
    assert len(blocks) == 3
    assert "image_url" not in blocks[0]["props"]
    assert blocks[1]["props"]["image_url"] == "/cars/x.jpg"
    assert [item["url"] for item in blocks[2]["props"]["items"]] == [
        "https://aurum.example/docs/x"
    ]


def test_codemode_rejects_escapes():
    """Reject imports, builtins and unhashable arguments."""
    for code in (
        "import os",
        "__import__('os')",
        "open('x')",
        "x = {[]: 1}",
        "for i in range(2000000000): pass",
    ):
        try:
            codemode.run(code, {})
        except codemode.CodeModeError:
            continue
        raise AssertionError(f"not rejected: {code}")


def test_codemode_chains_variables():
    """Read a previous result and index into it."""

    @tools.tool
    def cars(ctx: Principal) -> dict:
        """Cars."""
        return {"cars": [{"car_id": 7, "price": 10}]}

    @tools.tool
    def quote(ctx: Principal, car_id: int) -> dict:
        """Quote."""
        return {"car_id": car_id}

    try:
        ns = tools.namespace(_principal(("cars", "quote")))
        out = codemode.run(
            'found = cars()\nquote(car_id=found["cars"][0]["car_id"])',
            ns,
        )
    finally:
        tools.REGISTRY.pop("cars")
        tools.REGISTRY.pop("quote")
    assert out["_last"] == {"car_id": 7}
    assert out["found"] == {"cars": [{"car_id": 7, "price": 10}]}


def test_codemode_rejects_too_many_calls():
    """Reject the whole script before running any call."""

    @tools.tool
    def ping(ctx: Principal) -> dict:
        """Ping."""
        return {"ok": True}

    code = "\n".join(f"r{i} = ping()" for i in range(codemode.MAX_CALLS + 1))
    try:
        codemode.run(code, {"ping": ping})
    except codemode.CodeModeError:
        return
    raise AssertionError("too many calls accepted")


def test_trace_redaction_keeps_ids():
    """Keep ids and scores in traces, drop document text and notes."""
    out = tools.redact_trace(
        {"results": [{"doc_id": "x", "text": "secret", "score": 1}], "note": "n"}
    )
    assert out["results"][0] == {"doc_id": "x", "text": "[redacted]", "score": 1}
    assert out["note"] == "[redacted]"


def test_codemode_runs_loop_and_print():
    """Iterate a result and collect printed lines."""

    @tools.tool
    def cars(ctx: Principal) -> dict:
        """Cars."""
        return {"cars": [{"car_id": 7}, {"car_id": 8}]}

    try:
        ns = tools.namespace(_principal(("cars",)))
        out = codemode.run(
            "found = cars()\n"
            'for car in found["cars"]:\n'
            '    print(f"id={car["car_id"]}")',
            ns,
        )
    finally:
        tools.REGISTRY.pop("cars")
    assert out["_output"] == "id=7\nid=8"


if __name__ == "__main__":
    for name, value in sorted(globals().items()):
        if name.startswith("test_") and callable(value):
            value()
    print("ok")
