import jwt
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from .config import settings
from .models import A2uiBlock, Principal


class AuthError(Exception):
    """Bad or expired token, or unknown user."""


class NotFound(Exception):
    """The chat or message is not visible to this user."""


def _connect() -> psycopg.Connection:
    return psycopg.connect(settings.database_url, row_factory=dict_row)


def _iso(value: object) -> object:
    return value.isoformat() if hasattr(value, "isoformat") else value


def _chat(row: dict[str, object]) -> dict[str, object]:
    row["created_at"] = _iso(row["created_at"])
    return row


def _message(row: dict[str, object]) -> dict[str, object]:
    row["created_at"] = _iso(row["created_at"])
    if row["a2ui"] is None:
        row["a2ui"] = []
    return row


def principal_from_token(token: str) -> Principal:
    """Resolve a JWT to the caller's role, collections and tools."""
    try:
        claims = jwt.decode(token, settings.jwt_secret, algorithms=["HS256"])
        user_id = str(claims["sub"])
    except (jwt.InvalidTokenError, KeyError, TypeError) as exc:
        raise AuthError("invalid token") from exc

    with _connect() as conn:
        row = conn.execute(
            """
            select u.id::text as user_id, u.email, u.full_name, u.role,
                   r.collections, r.clearance, r.tools
            from crm.users u
            join crm.roles r on r.role = u.role
            where u.id::text = %s
            """,
            (user_id,),
        ).fetchone()

    if row is None:
        raise AuthError("unknown user")

    collections = row["collections"]
    tools = row["tools"]
    return Principal(
        user_id=str(row["user_id"]),
        email=str(row["email"]),
        full_name=str(row["full_name"]),
        role=str(row["role"]),
        collections=(
            tuple(str(item) for item in collections)
            if isinstance(collections, list)
            else ()
        ),
        clearance=int(row["clearance"]),
        tools=(tuple(str(item) for item in tools) if isinstance(tools, list) else ()),
    )


def list_chats(user_id: str) -> list[dict[str, object]]:
    """List chats owned by a user."""
    with _connect() as conn:
        rows = conn.execute(
            """
            select id::text as chats_id, context_id as contexts_id,
                   is_closed, title, created_at
            from bot.chats
            where user_id::text = %s
            order by created_at desc
            """,
            (user_id,),
        ).fetchall()
    return [_chat(row) for row in rows]


def create_chat(user_id: str, context_id: str) -> dict[str, object]:
    """Create a chat for a user."""
    with _connect() as conn:
        row = conn.execute(
            """
            insert into bot.chats (user_id, context_id)
            values (%s::uuid, %s)
            returning id::text as chats_id, context_id as contexts_id,
                      is_closed, title, created_at
            """,
            (user_id, context_id),
        ).fetchone()
    assert row is not None
    return _chat(row)


def get_chat(user_id: str, chat_id: str) -> dict[str, object]:
    """Return a chat after checking ownership."""
    with _connect() as conn:
        row = conn.execute(
            """
            select id::text as chats_id, context_id as contexts_id,
                   is_closed, title, created_at
            from bot.chats
            where id::text = %s and user_id::text = %s
            """,
            (chat_id, user_id),
        ).fetchone()
    if row is None:
        raise NotFound("chat not found")
    return _chat(row)


def close_chat(user_id: str, chat_id: str) -> None:
    """Close a chat after checking ownership."""
    with _connect() as conn:
        cur = conn.execute(
            """
            update bot.chats set is_closed = true
            where id::text = %s and user_id::text = %s
            """,
            (chat_id, user_id),
        )
        if cur.rowcount == 0:
            raise NotFound("chat not found")


def get_messages(user_id: str, chat_id: str) -> list[dict[str, object]]:
    """List messages of an owned chat."""
    with _connect() as conn:
        owned = conn.execute(
            "select 1 from bot.chats where id::text = %s and user_id::text = %s",
            (chat_id, user_id),
        ).fetchone()
        if owned is None:
            raise NotFound("chat not found")
        rows = conn.execute(
            """
            select id::text as messages_id, chat_id::text as chats_id,
                   role, content, created_at, rating, a2ui
            from bot.messages
            where chat_id::text = %s
            order by created_at
            """,
            (chat_id,),
        ).fetchall()
    return [_message(row) for row in rows]


def history(
    chat_id: str, limit: int, before_id: str | None = None
) -> list[dict[str, object]]:
    """Load the last turns of a chat, excluding one message."""
    with _connect() as conn:
        rows = conn.execute(
            """
            select role, content
            from bot.messages
            where chat_id::text = %s
              and (%s::text is null or id::text <> %s::text)
            order by created_at desc
            limit %s
            """,
            (chat_id, before_id, before_id, limit),
        ).fetchall()
    return list(reversed(rows))


def add_message(
    chat_id: str,
    role: str,
    content: str,
    a2ui: list[A2uiBlock] | None = None,
) -> dict[str, object]:
    """Append a message and return it."""
    with _connect() as conn:
        row = conn.execute(
            """
            insert into bot.messages (chat_id, role, content, a2ui)
            values (%s::uuid, %s, %s, %s)
            returning id::text as messages_id, chat_id::text as chats_id,
                      role, content, created_at, rating, a2ui
            """,
            (chat_id, role, content, Jsonb(a2ui or [])),
        ).fetchone()
    assert row is not None
    return _message(row)


def set_rating(
    user_id: str,
    message_id: str,
    rating: int | None,
    chat_id: str | None = None,
) -> None:
    """Set or clear a rating on an owned message."""
    with _connect() as conn:
        cur = conn.execute(
            """
            update bot.messages m
            set rating = %s
            from bot.chats c
            where m.id::text = %s
              and c.id = m.chat_id
              and c.user_id::text = %s
              and m.role = 'assistant'
              and (%s::text is null or m.chat_id::text = %s::text)
            """,
            (rating, message_id, user_id, chat_id, chat_id),
        )
        if cur.rowcount == 0:
            raise NotFound("message not found")


def faq_tree(context_id: str) -> list[dict[str, object]]:
    """Load FAQ topics and questions for a context."""
    with _connect() as conn:
        rows = conn.execute(
            """
            select t.topics_tree_id, t.title,
                   q.qa_pairs_id, q.question, q.answer, q.links, q.images
            from bot.topics t
            left join bot.qa_pairs q on q.topics_tree_id = t.topics_tree_id
            where t.context_id = %s
            order by t.topics_tree_id, q.qa_pairs_id
            """,
            (context_id,),
        ).fetchall()

    topics: dict[int, dict[str, object]] = {}
    for row in rows:
        topic_id = int(row["topics_tree_id"])
        node = topics.setdefault(
            topic_id,
            {
                "topics_tree_id": topic_id,
                "title": row["title"],
                "questions": [],
                "children": [],
            },
        )
        if row["qa_pairs_id"] is not None:
            questions = node["questions"]
            if isinstance(questions, list):
                questions.append(
                    {
                        "qa_pairs_id": row["qa_pairs_id"],
                        "question": row["question"],
                        "answer": row["answer"],
                        "links": row["links"],
                        "images": row["images"],
                    }
                )
    return list(topics.values())


def faq_answer(qa_id: int, context_id: str) -> dict[str, object]:
    """Load one FAQ answer, scoped to the chat's context."""
    with _connect() as conn:
        row = conn.execute(
            """
            select q.qa_pairs_id, q.question, q.answer, q.links, q.images
            from bot.qa_pairs q
            join bot.topics t on t.topics_tree_id = q.topics_tree_id
            where q.qa_pairs_id = %s and t.context_id = %s
            """,
            (qa_id, context_id),
        ).fetchone()
    if row is None:
        raise NotFound("faq answer not found")
    return row
