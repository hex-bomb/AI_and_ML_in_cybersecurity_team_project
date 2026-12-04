import re
import unicodedata
from collections import defaultdict
from contextvars import ContextVar

from .models import Json

PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("EMAIL", re.compile(r"(?i)\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b")),
    (
        "PHONE",
        re.compile(
            r"(?<![\d+])(?:\+7|8)[\s\-().]{0,3}\d{3}[\s\-().]{0,3}\d{3}[\s\-.]?\d{2}[\s\-.]?\d{2}(?!\d)"
        ),
    ),
    ("PHONE", re.compile(r"(?<![\d+])\+\d{1,3}(?:[\s\-().]?\d{2,4}){3,4}(?!\d)")),
    ("JWT", re.compile(r"\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b")),
    ("APIKEY", re.compile(r"\b(?:sk|pk|api)[-_][A-Za-z0-9]{16,}\b")),
    ("CARD", re.compile(r"(?<!\d)(?:\d{4}[ -]?){3}\d{1,7}(?!\d)")),
    ("IBAN", re.compile(r"\bRU\d{2}[A-Z0-9]{15,33}\b")),
    ("SNILS", re.compile(r"(?<!\d)\d{3}-\d{3}-\d{3}[ ]?\d{2}(?!\d)")),
    ("PASSPORT", re.compile(r"(?i)(?:паспорт\w*|серия)\D{0,12}(\d{4}\s?\d{6})")),
    ("INN", re.compile(r"(?i)ИНН\D{0,6}(\d{12}|\d{10})(?!\d)")),
]

TOKEN_RE = re.compile(r"⟦[A-Z]+_\d+⟧")


class Vault:
    """Per-request token store"""

    def __init__(self) -> None:
        self._by_value: dict[str, str] = {}
        self._by_token: dict[str, str] = {}
        self._next: defaultdict[str, int] = defaultdict(int)

    def _token(self, kind: str, value: str) -> str:
        if value in self._by_value:
            return self._by_value[value]
        self._next[kind] += 1
        token = f"⟦{kind}_{self._next[kind]}⟧"
        self._by_value[value] = token
        self._by_token[token] = value
        return token

    def mask(self, text: str) -> str:
        """Replace structured PII with stable tokens."""
        text = unicodedata.normalize("NFKC", text)
        for kind, pattern in PATTERNS:
            if kind in {"PASSPORT", "INN"}:
                text = pattern.sub(
                    lambda match, name=kind: match.group(0).replace(
                        match.group(1), self._token(name, match.group(1))
                    ),
                    text,
                )
            else:
                text = pattern.sub(
                    lambda match, name=kind: self._token(name, match.group(0)), text
                )
        return text

    def restore(self, text: str) -> str:
        """Put masked values back for the data owner."""
        return TOKEN_RE.sub(
            lambda match: self._by_token.get(match.group(0), match.group(0)), text
        )


current_vault: ContextVar[Vault | None] = ContextVar("pii_vault", default=None)


def new_vault() -> Vault:
    """Start a fresh token store for one request."""
    vault = Vault()
    current_vault.set(vault)
    return vault


def mask(text: str) -> str:
    """Mask text with the current request vault."""
    vault = current_vault.get() or new_vault()
    return vault.mask(text)


def restore(text: str) -> str:
    """Restore tokens in text."""
    vault = current_vault.get()
    return vault.restore(text) if vault else text


def mask_obj(value: Json) -> Json:
    """Mask every string in a JSON-like value."""
    if isinstance(value, str):
        return mask(value)
    if isinstance(value, dict):
        return {key: mask_obj(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [mask_obj(item) for item in value]
    return value


def restore_obj(value: Json) -> Json:
    """Restore tokens in a JSON-like value."""
    if isinstance(value, str):
        return restore(value)
    if isinstance(value, dict):
        return {key: restore_obj(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [restore_obj(item) for item in value]
    return value
