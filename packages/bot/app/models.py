from dataclasses import dataclass, field
from typing import TypeAlias, TypedDict

Json: TypeAlias = str | int | float | bool | None | list["Json"] | dict[str, "Json"]


class A2uiBlock(TypedDict):
    """One UI block returned to the chat widget."""

    type: str
    props: dict[str, Json]


@dataclass(frozen=True)
class Principal:
    """Authenticated caller resolved from the customer database."""

    user_id: str
    email: str
    full_name: str
    role: str
    collections: tuple[str, ...]
    clearance: int
    tools: tuple[str, ...]


@dataclass
class Answer:
    """Final bot answer."""

    text: str
    a2ui: list[A2uiBlock] = field(default_factory=list)
    sources: list[dict[str, str]] = field(default_factory=list)
