import json
import re
from typing import TypedDict, cast

from .config import settings
from .models import A2uiBlock, Json


class CatalogComponent(TypedDict):
    """One component entry from the catalog."""

    type: str
    description: str
    props: dict[str, str]
    required: list[str]


class Catalog(TypedDict):
    """A2UI catalog file."""

    version: int
    description: str
    components: list[CatalogComponent]


CATALOG: Catalog = json.loads(settings.a2ui_catalog.read_text())
BY_TYPE: dict[str, CatalogComponent] = {
    component["type"]: component for component in CATALOG["components"]
}

_HTTPS = re.compile(r"^https://aurum\.example/", re.I)


def _safe_image(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    if value.startswith("/") and not value.startswith("//"):
        return value
    if value.startswith("https://aurum.example/"):
        return value
    return None


def _safe_link(value: object) -> bool:
    return isinstance(value, str) and bool(
        _HTTPS.match(value) or (value.startswith("/") and not value.startswith("//"))
    )


def _clean(kind: str, props: dict[str, Json]) -> dict[str, Json]:
    props = dict(props)
    if kind == "carCard":
        image = _safe_image(props.get("image_url"))
        if image is None:
            props.pop("image_url", None)
        else:
            props["image_url"] = image
    if kind == "carGrid":
        cars = props.get("cars")
        if isinstance(cars, list):
            props["cars"] = [
                _clean("carCard", cast(dict[str, Json], car))
                for car in cars
                if isinstance(car, dict)
            ]
    if kind == "sources":
        items = props.get("items")
        if isinstance(items, list):
            props["items"] = [
                item
                for item in items
                if isinstance(item, dict) and _safe_link(item.get("url"))
            ]
    return props


def prompt() -> str:
    """Render the catalog for the generation prompt."""
    return json.dumps(CATALOG["components"], ensure_ascii=False, indent=1)


def validate(blocks: object) -> list[A2uiBlock]:
    """Keep known blocks with required props and safe URLs."""
    if not isinstance(blocks, list):
        return []
    clean: list[A2uiBlock] = []
    for block in blocks:
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        spec = BY_TYPE.get(kind) if isinstance(kind, str) else None
        props = block.get("props")
        if not spec or not isinstance(props, dict):
            continue
        if all(key in props for key in spec["required"]):
            clean.append(
                {
                    "type": str(kind),
                    "props": _clean(str(kind), cast(dict[str, Json], props)),
                }
            )
    return clean
