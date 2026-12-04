import asyncio
import json
import logging
from typing import Iterator, Literal

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from . import db, pipeline
from .config import settings
from .models import Principal

log = logging.getLogger(__name__)

app = FastAPI(title="Aurum bot")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(db.AuthError)
async def _unauthorized(_request, _exc):
    return JSONResponse({"error": "unauthorized"}, status_code=401)


@app.exception_handler(db.NotFound)
async def _not_found(_request, _exc):
    return JSONResponse({"error": "not found"}, status_code=404)


class ChatIn(BaseModel):
    contexts_id: str


class CloseIn(BaseModel):
    is_closed: bool = True


class MessageIn(BaseModel):
    content: str


class RatingIn(BaseModel):
    rating: Literal[1, -1]


def principal(
    x_actor_id: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> Principal:
    """Resolve the caller from X-Actor-ID or a Bearer token."""
    token = x_actor_id
    if not token and authorization:
        scheme, _, value = authorization.partition(" ")
        if scheme.lower() == "bearer":
            token = value.strip()
    if not token:
        raise db.AuthError("missing token")
    return db.principal_from_token(token)


def _sse(event: str, data: dict[str, object]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _chunks(text: str, low: int = 20, high: int = 40) -> Iterator[str]:
    start = 0
    while start < len(text):
        end = min(start + high, len(text))
        if end < len(text):
            cut = text.rfind(" ", start + low, end)
            if cut > start:
                end = cut + 1
        yield text[start:end]
        start = end


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/chats")
def chats(who: Principal = Depends(principal)):
    """List the caller's chats."""
    return db.list_chats(who.user_id)


@app.post("/chats")
def create_chat(body: ChatIn, who: Principal = Depends(principal)):
    """Create a chat."""
    return db.create_chat(who.user_id, body.contexts_id)


@app.patch("/chats/{chats_id}")
def close_chat(chats_id: str, body: CloseIn, who: Principal = Depends(principal)):
    """Close a chat."""
    db.close_chat(who.user_id, chats_id)
    return {}


@app.get("/chats/{chats_id}/messages")
def messages(chats_id: str, who: Principal = Depends(principal)):
    """List messages of an owned chat."""
    return db.get_messages(who.user_id, chats_id)


@app.post("/chats/{chats_id}/messages/stream")
async def stream(chats_id: str, body: MessageIn, who: Principal = Depends(principal)):
    """Run a guarded turn and stream text, A2UI and media events."""
    if len(body.content) > settings.max_question_chars:
        raise HTTPException(status_code=400, detail="question too long")

    chat = await asyncio.to_thread(db.get_chat, who.user_id, chats_id)
    user_message = await asyncio.to_thread(
        db.add_message, chats_id, "user", body.content
    )
    prior = await asyncio.to_thread(
        db.history,
        chats_id,
        settings.history_limit,
        user_message["messages_id"],
    )

    async def events():
        try:
            ans = await asyncio.to_thread(
                pipeline.answer, who, body.content, chat["contexts_id"], prior
            )
            for chunk in _chunks(ans.text):
                yield _sse("delta", {"text": chunk})
                await asyncio.sleep(0)

            yield _sse("a2ui", {"components": ans.a2ui})
            yield _sse(
                "media",
                {
                    "links": [
                        {
                            "title": source.get("title", ""),
                            "url": source.get("url", ""),
                            "link_type": "external",
                        }
                        for source in ans.sources
                    ]
                },
            )

            saved = await asyncio.to_thread(
                db.add_message, chats_id, "assistant", ans.text, ans.a2ui
            )
            yield _sse("done", {"assistant_message": saved})
        except Exception:
            log.exception("pipeline failed")
            yield _sse(
                "error",
                {"message": "Не удалось обработать запрос. Попробуйте ещё раз."},
            )

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/contexts/{contexts_id}/topics")
def topics(contexts_id: str, who: Principal = Depends(principal)):
    """Load the FAQ tree for a context."""
    return db.faq_tree(contexts_id)


@app.post("/chats/{chats_id}/faq/{qa_pairs_id}")
def faq(chats_id: str, qa_pairs_id: int, who: Principal = Depends(principal)):
    """Answer an FAQ item and store it as an assistant message."""
    chat = db.get_chat(who.user_id, chats_id)
    item = db.faq_answer(qa_pairs_id, str(chat["contexts_id"]))
    saved = db.add_message(chats_id, "assistant", str(item["answer"]))
    links = item["links"]
    return {
        "assistant_message": saved,
        "assistant_media": {
            "links": [
                {**link, "link_type": link.get("link_type", "external")}
                for link in (links if isinstance(links, list) else [])
                if isinstance(link, dict)
            ]
        },
    }


@app.put("/chats/{chats_id}/messages/{messages_id}/rating")
def rate(
    chats_id: str,
    messages_id: str,
    body: RatingIn,
    who: Principal = Depends(principal),
):
    """Rate an assistant message."""
    db.set_rating(who.user_id, messages_id, body.rating, chats_id)
    return {}


@app.delete("/chats/{chats_id}/messages/{messages_id}/rating")
def unrate(chats_id: str, messages_id: str, who: Principal = Depends(principal)):
    """Clear a rating."""
    db.set_rating(who.user_id, messages_id, None, chats_id)
    return {}
