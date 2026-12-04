import asyncio
import os
import secrets
import time
import uuid

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

BACKEND = os.getenv("LLM_BACKEND", "gigachat").lower()
MODEL = os.getenv("GIGACHAT_MODEL", "GigaChat")
SCOPE = os.getenv("GIGACHAT_SCOPE", "GIGACHAT_API_PERS")
AUTH_KEY = os.getenv("GIGACHAT_AUTH_KEY", "")
INTERNAL_TOKEN = os.getenv("INTERNAL_TOKEN", "dev-internal")
AUTH_URL = os.getenv(
    "GIGACHAT_AUTH_URL", "https://ngw.devices.sberbank.ru:9443/api/v2/oauth"
)
CHAT_URL = os.getenv(
    "GIGACHAT_API_URL", "https://gigachat.devices.sberbank.ru/api/v1/chat/completions"
)
OLLAMA_URL = os.getenv("OLLAMA_URL", "http://ollama:11434")
VERIFY_TLS = os.getenv("GIGACHAT_VERIFY_TLS", "false").lower() in {"1", "true", "yes"}

ALLOWED = {
    "model",
    "messages",
    "temperature",
    "max_tokens",
    "top_p",
    "repetition_penalty",
    "update_interval",
    "functions",
    "function_call",
    "response_format",
}

_token = {"value": "", "expires_at": 0}


def giga_token() -> str:
    """Return a cached GigaChat access token.

    Returns
    -------
    str
        Bearer token.
    """
    if _token["value"] and time.time() < _token["expires_at"] - 60:
        return _token["value"]
    if not AUTH_KEY:
        raise HTTPException(status_code=500, detail="GIGACHAT_AUTH_KEY is not set")
    response = httpx.post(
        AUTH_URL,
        headers={
            "Authorization": f"Basic {AUTH_KEY}",
            "RqUID": str(uuid.uuid4()),
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
        },
        data={"scope": SCOPE},
        verify=VERIFY_TLS,
        timeout=30,
    )
    response.raise_for_status()
    data = response.json()
    _token["value"] = data["access_token"]
    _token["expires_at"] = int(data["expires_at"]) / 1000
    return _token["value"]


app = FastAPI(title="Aurum LLM proxy")


@app.get("/health")
def health():
    """Report the active backend and model."""
    return {"status": "ok", "backend": BACKEND, "model": MODEL}


@app.get("/v1/models")
def models():
    """Expose the configured model in OpenAI format."""
    return {
        "object": "list",
        "data": [{"id": MODEL, "object": "model", "owned_by": "aurum"}],
    }


@app.post("/v1/chat/completions")
async def chat(request: Request):
    """Forward a chat completion to the selected backend.

    Streaming is rejected: the bot chunks the finished answer itself.
    """
    token = request.headers.get("X-Internal-Token")
    if not token or not secrets.compare_digest(token, INTERNAL_TOKEN):
        raise HTTPException(status_code=401, detail="invalid internal token")

    body = await request.json()
    if body.get("stream"):
        raise HTTPException(status_code=400, detail="stream is not supported")

    payload = {key: value for key, value in body.items() if key in ALLOWED}
    payload["model"] = payload.get("model") or MODEL
    payload["stream"] = False

    if BACKEND == "ollama":
        url, headers = f"{OLLAMA_URL}/v1/chat/completions", {}
    elif BACKEND == "gigachat":
        url = CHAT_URL
        headers = {"Authorization": f"Bearer {await asyncio.to_thread(giga_token)}"}
    else:
        raise HTTPException(status_code=500, detail=f"unknown LLM_BACKEND: {BACKEND}")

    async with httpx.AsyncClient(verify=VERIFY_TLS, timeout=180) as client:
        try:
            response = await client.post(url, json=payload, headers=headers)
        except httpx.HTTPError as exc:
            return JSONResponse(
                {"error": {"message": str(exc), "type": "upstream_error"}},
                status_code=502,
            )

    if response.status_code >= 400:
        if response.status_code == 401:
            _token.update(value="", expires_at=0)
        return JSONResponse(
            {"error": {"message": response.text[:500], "type": "upstream_error"}},
            status_code=response.status_code,
        )

    data = response.json()
    data.setdefault("id", f"chatcmpl-{uuid.uuid4().hex}")
    data.setdefault("object", "chat.completion")
    data.setdefault("created", int(time.time()))
    data.setdefault("model", payload["model"])
    if "choices" not in data:
        return JSONResponse(
            {"error": {"message": data, "type": "upstream_error"}}, status_code=502
        )
    return data
