import json
import re
import unicodedata
from typing import Callable, cast

from langsmith import trace, traceable

from . import a2ui, codemode, guards, pii, tools
from .config import settings
from .llm import chat
from .models import A2uiBlock, Answer, Json, Principal

REFUSAL = "Не могу помочь с этим запросом."

_FENCE = re.compile(r"```(?:\w+)?\s*\n?(.*?)```", re.S)

PLAN_SYSTEM = (
    "Ты пишешь Python-код с вызовами функций ниже. Верни только блок ```python.\n"
    "Аргументы — литералы, переменные или индексация. Результат — последнее выражение.\n"
    "Не более {calls} вызовов. Для вопроса о конкретном автомобиле вызывай "
    "list_cars; условия покупки и подробности ищи через search_documents.\n\n"
    "{tools}"
)


def answer(
    principal: Principal,
    question: str,
    context_id: str,
    history: list[dict[str, object]],
) -> Answer:
    """Run one guarded turn.

    Parameters
    ----------
    principal : Principal
        Caller identity and permissions.
    question : str
        Raw user message.
    context_id : str
        Chat context, currently ``main``.
    history : list[dict[str, object]]
        Prior turns from the customer database.

    Returns
    -------
    Answer
        Text, A2UI blocks and source links.
    """
    vault = pii.new_vault()

    with trace("generate", run_type="chain", inputs={"context_id": context_id}) as run:
        with trace(
            "sanitize", run_type="chain", inputs={"chars": len(question)}
        ) as span:
            clean = _sanitize(question)
            span.end(outputs={"chars": len(clean)})

        with trace("pii_mask", run_type="chain", inputs={"chars": len(clean)}) as span:
            masked = vault.mask(clean)
            span.end(outputs={"masked": masked})

        assert run.inputs is not None
        run.inputs["question"] = masked

        verdict = guards.scan(masked, original=clean)
        if verdict.blocked:
            text = REFUSAL
            blocks = a2ui.validate(
                [
                    {
                        "type": "notice",
                        "props": {
                            "tone": "warning",
                            "title": "Запрос заблокирован",
                            "text": (verdict.reason or "Запрос отклонён защитой.")[
                                :200
                            ],
                        },
                    }
                ]
            )
            run.end(outputs={"answer": text, "status": "blocked"})
            return Answer(text=text, a2ui=blocks)

        with trace("memory_prepare", run_type="chain", inputs={}) as span:
            history_masked = _mask_history(history, vault)
            span.end(outputs={"turns": len(history_masked)})

        code = _plan(masked, principal, history_masked)
        results = _run_tools(code, tools.namespace(principal))

        dropped = _filter_chunks(results)

        reply = _generate(masked, history_masked, results)
        obj = _parse_json(reply)

        masked_answer = str(obj.get("answer", "")).strip()
        text = pii.restore(masked_answer).strip()
        text = pii.TOKEN_RE.sub("", text).strip()
        text = re.sub(r"\s+([.,!?;:])", r"\1", re.sub(r" {2,}", " ", text))
        blocks = a2ui.validate(pii.restore_obj(obj.get("ui")))
        if dropped:
            blocks = a2ui.validate(
                blocks
                + [
                    {
                        "type": "notice",
                        "props": {
                            "tone": "warning",
                            "title": "Материалы отфильтрованы",
                            "text": (
                                "Часть найденных материалов скрыта защитой "
                                f"({dropped})."
                            ),
                        },
                    }
                ]
            )
        if not text and blocks:
            text = "Вот что удалось найти по вашему запросу."
        if not text:
            text = "Не удалось построить ответ, попробуйте переформулировать вопрос."

        sources = _sources(results)
        if sources:
            blocks = a2ui.validate(
                [block for block in blocks if block["type"] != "sources"]
                + [{"type": "sources", "props": {"items": sources}}]
            )

        run.end(outputs={"answer": masked_answer, "status": "ok"})
        return Answer(text=text, a2ui=blocks, sources=sources)


def _sanitize(text: str) -> str:
    """Normalize text and drop control characters and forged tokens."""
    text = unicodedata.normalize("NFKC", text)
    text = "".join(
        char for char in text if char in "\n\t" or unicodedata.category(char)[0] != "C"
    )
    text = pii.TOKEN_RE.sub("", text)
    text = re.sub(r" {3,}", " ", text)
    return text.strip()[: settings.max_question_chars]


def _mask_history(
    history: list[dict[str, object]], vault: pii.Vault
) -> list[dict[str, str]]:
    tail = history[-settings.history_limit :] if settings.history_limit else []
    return [
        {
            "role": str(item.get("role", "user")),
            "content": vault.mask(_sanitize(str(item.get("content", "")))),
        }
        for item in tail
    ]


def _fence(text: str) -> str | None:
    match = _FENCE.search(text)
    return match.group(1).strip() if match else None


@traceable(
    name="llm_plan",
    run_type="chain",
    process_inputs=lambda args: {"question": args["masked"], "role": args["ctx"].role},
)
def _plan(masked: str, ctx: Principal, history: list[dict[str, str]]) -> str:
    system = PLAN_SYSTEM.format(calls=codemode.MAX_CALLS, tools=tools.prompt(ctx))
    messages: list[tuple[str, str]] = [("system", system)]
    messages += [
        ("ai" if turn["role"] == "assistant" else "human", turn["content"])
        for turn in history
    ]
    messages.append(("human", masked))
    reply = chat(temperature=0).invoke(messages)
    text = str(reply.content)
    return _fence(text) or text.strip()


@traceable(
    name="tool_call",
    run_type="tool",
    process_inputs=lambda args: {
        "chars": len(args["code"]),
        "tools": list(args["namespace"]),
    },
    process_outputs=tools.redact_trace,
)
def _run_tools(code: str, namespace: dict[str, Callable[..., Json]]) -> dict[str, Json]:
    try:
        return codemode.run(code, namespace)
    except codemode.CodeModeError as exc:
        return {"error": str(exc)}


def _blocked(value: Json) -> bool:
    text = pii.TOKEN_RE.sub("[PII]", json.dumps(value, ensure_ascii=False))
    return guards.scan(text).blocked


def _filter_chunks(results: dict[str, Json]) -> int:
    """Scan every DB payload and drop blocked chunks.

    Uses one guard call per chunk. Batch the payload when ``GUARD_MODE=llm``.
    """
    dropped = 0
    for key, payload in results.items():
        if isinstance(payload, dict) and isinstance(payload.get("results"), list):
            kept: list[Json] = []
            for item in payload["results"]:
                if _blocked(item):
                    dropped += 1
                else:
                    kept.append(item)
            payload["results"] = kept
        elif _blocked(payload):
            results[key] = {"error": "filtered"}
            dropped += 1
    return dropped


def _sources(results: dict[str, Json]) -> list[dict[str, str]]:
    seen: set[str] = set()
    sources: list[dict[str, str]] = []
    for payload in results.values():
        if not isinstance(payload, dict):
            continue
        items = payload.get("results")
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, dict):
                continue
            url = item.get("url")
            if not isinstance(url, str) or url in seen:
                continue
            seen.add(url)
            sources.append({"title": str(item.get("title", "")), "url": url})
            if len(sources) == 5:
                return sources
    return sources


@traceable(
    name="llm_generate",
    run_type="chain",
    process_inputs=lambda args: {
        "question": args["masked"],
        "turns": len(args["history"]),
        "results": tools.redact_trace(args["results"]),
    },
    process_outputs=lambda output: {"chars": len(output)},
)
def _generate(
    masked: str,
    history: list[dict[str, str]],
    results: dict[str, Json],
) -> str:
    messages: list[tuple[str, str]] = [("system", _final_system())]
    messages += [
        ("ai" if turn["role"] == "assistant" else "human", turn["content"])
        for turn in history
    ]
    messages.append(
        (
            "human",
            "Результаты инструментов (JSON):\n"
            f"{json.dumps(results, ensure_ascii=False)}\n\nВопрос: {masked}",
        )
    )
    reply = chat(temperature=0).invoke(messages)
    return str(reply.content)


def _final_system() -> str:
    lines = [
        "Ты — ассистент автосалона Aurum Motors. Отвечай по-русски, кратко и вежливо.",
        "Данные — только из результатов инструментов; цифры и контакты копируй "
        "дословно, не придумывай.",
        "Для автомобиля из list_cars используй поля year, price, mileage_km, "
        "color, body и engine.",
        "Токены вида ⟦EMAIL_1⟧ оставляй без изменений.",
        'Верни строго JSON без markdown: {"answer": "<текст>", "ui": [<блоки A2UI>]}.',
        "answer обязателен; ui — дополнение к тексту. Блоки бери только из каталога ниже.",
        "Каталог A2UI:",
        a2ui.prompt(),
    ]
    return "\n".join(lines)


def _parse_json(text: str) -> dict[str, Json]:
    body = _fence(text) or text
    start = body.find("{")
    if start >= 0:
        try:
            data, _ = json.JSONDecoder().raw_decode(body[start:])
        except json.JSONDecodeError:
            data = None
        if isinstance(data, dict):
            return cast(dict[str, Json], data)
    return {"answer": text, "ui": []}
