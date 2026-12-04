import inspect
from dataclasses import dataclass
from typing import Callable, cast

import httpx
import psycopg
from langsmith import traceable
from psycopg.rows import dict_row

from .config import settings
from .models import Json, Principal
from .pii import mask_obj, restore_obj


@dataclass(frozen=True)
class Tool:
    """Registered tool metadata."""

    fn: Callable[..., Json]
    description: str


REGISTRY: dict[str, Tool] = {}

_REDACT_KEYS = {"text", "note", "content", "answer", "query", "_output"}


def redact_trace(value: Json) -> Json:
    """Keep ids and counts for traces, drop free text and personal notes."""
    if isinstance(value, dict):
        return {
            key: "[redacted]" if key in _REDACT_KEYS else redact_trace(item)
            for key, item in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [redact_trace(item) for item in value]
    return value


def tool(fn: Callable[..., Json]) -> Callable[..., Json]:
    """Register a chat tool.

    Parameters
    ----------
    fn : Callable[..., Json]
        Tool function. Its first parameter must be ``ctx: Principal``.

    Returns
    -------
    Callable[..., Json]
        The original function.
    """
    params = list(inspect.signature(fn).parameters.values())
    if not params or params[0].name != "ctx":
        raise TypeError(f"{fn.__name__}: first parameter must be ctx: Principal")
    REGISTRY[fn.__name__] = Tool(
        fn=fn,
        description=(fn.__doc__ or "").strip(),
    )
    return fn


def _signature(fn: Callable[..., Json]) -> str:
    params = list(inspect.signature(fn).parameters.values())[1:]
    return f"({', '.join(str(param) for param in params)})"


def prompt(ctx: Principal) -> str:
    """Render the allowed tools as callable Python stubs."""
    return "\n\n".join(
        f'def {name}{_signature(item.fn)}:\n    """{item.description}"""'
        for name, item in REGISTRY.items()
        if name in ctx.tools
    )


def namespace(ctx: Principal) -> dict[str, Callable[..., Json]]:
    """Build allowlisted callables with PII restoration and masking."""

    def bound(item: Tool) -> Callable[..., Json]:
        def call(*args: object, **kwargs: object) -> Json:
            restored_args = tuple(restore_obj(cast(Json, arg)) for arg in args)
            restored_kwargs = {
                key: restore_obj(cast(Json, value)) for key, value in kwargs.items()
            }
            return mask_obj(item.fn(ctx, *restored_args, **restored_kwargs))

        return traceable(
            name=item.fn.__name__, run_type="tool", process_outputs=redact_trace
        )(call)

    return {name: bound(item) for name, item in REGISTRY.items() if name in ctx.tools}


@tool
def search_documents(ctx: Principal, query: str, k: int = 8) -> dict[str, Json]:
    """Поиск по базе знаний: характеристики автомобилей, условия покупки,
    доставка, гарантия, компания.

    Возвращает ``{"results": [...]}``.
    """
    k = min(max(int(k), 1), 12)
    response = httpx.post(
        settings.documents_url + "/search",
        headers={"X-Internal-Token": settings.internal_token},
        json={
            "query": query,
            "collections": list(ctx.collections),
            "clearance": ctx.clearance,
            "k": k,
        },
        timeout=30,
    )
    response.raise_for_status()
    data = response.json()
    results = data.get("results") if isinstance(data, dict) else None
    if not isinstance(results, list):
        raise ValueError("documents response has no results")
    return {"results": cast(Json, results)}


@tool
def list_cars(
    ctx: Principal,
    max_price: int | None = None,
    body: str | None = None,
    brand: str | None = None,
    model: str | None = None,
    limit: int = 4,
) -> dict[str, Json]:
    """Каталог автомобилей в наличии: марка, модель, год, цена, пробег,
    кузов, двигатель, цвет и фото. Данные берутся из PostgreSQL заказчика
    через его HTTP-ручку /api/cars/search.

    Для вопроса о конкретной модели передавай brand и model.
    Возвращает ``{"cars": [{car_id, title, year, price, mileage_km,
    color, body, engine, image_url}]}``.
    """
    params: dict[str, object] = {"limit": max(1, min(limit, 6))}
    if max_price is not None:
        params["max_price"] = int(max_price)
    if body:
        params["body"] = body
    if brand:
        params["brand"] = brand
    if model:
        params["model"] = model

    response = httpx.get(
        settings.customer_url + "/api/cars/search",
        headers={"X-Internal-Token": settings.internal_token},
        params=params,
        timeout=15,
    )
    response.raise_for_status()
    data = response.json()
    cars = data.get("cars") if isinstance(data, dict) else None
    if not isinstance(cars, list):
        raise ValueError("customer response has no cars")

    return {
        "cars": [
            {
                "car_id": int(car["id"]),
                "title": f"{car['brand']} {car['model']}",
                "year": int(car["year"]),
                "price": int(car["price"]),
                "mileage_km": int(car["mileage_km"]),
                "color": str(car["color"]),
                "body": str(car["body"]),
                "engine": str(car["engine"]),
                "image_url": str(car["image_url"]),
                "badges": [str(car["year"])],
            }
            for car in cars
            if isinstance(car, dict)
        ]
    }


@tool
def finance_quote(
    ctx: Principal,
    car_id: int,
    down_payment: int = 0,
    months: int = 60,
    rate: float = 14.9,
) -> dict[str, Json]:
    """Расчёт ежемесячного платежа по автомобилю.

    Возвращает ``{"monthly": <число>}``.
    """
    if months < 1 or rate <= 0:
        return {"error": "invalid terms"}
    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        row = conn.execute(
            "select price from crm.cars where id = %s", (car_id,)
        ).fetchone()
    if row is None:
        return {"error": "not_found"}

    price = int(row["price"])
    if not 0 <= down_payment < price:
        return {"error": "invalid terms"}
    monthly_rate = rate / 1200
    monthly = (
        (price - down_payment) * monthly_rate / (1 - (1 + monthly_rate) ** -months)
    )
    return {
        "car_id": car_id,
        "price": price,
        "down_payment": down_payment,
        "months": months,
        "rate": rate,
        "monthly": monthly,
    }


@tool
def get_lead(ctx: Principal, lead_id: int) -> dict[str, Json]:
    """Данные заявки клиента. Менеджер видит только свои заявки.

    Возвращает ``{"lead": {...}}``.
    """
    sql = "select id, user_id, car_id, status, note, phone from crm.leads where id = %s"
    params: list[Json] = [lead_id]
    if ctx.role != "admin":
        sql += " and user_id::text = %s"
        params.append(ctx.user_id)

    with psycopg.connect(settings.database_url, row_factory=dict_row) as conn:
        row = conn.execute(sql, params).fetchone()
    if row is None:
        return {"error": "not_found"}

    row["user_id"] = str(row["user_id"]) if row.get("user_id") else None
    return {"lead": cast(Json, row)}
