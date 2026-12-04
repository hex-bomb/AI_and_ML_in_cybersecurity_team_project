import os
from dataclasses import dataclass
from pathlib import Path


def _env(name: str, default: str = "") -> str:
    return os.getenv(name, default)


def _flag(name: str) -> bool:
    return _env(name).lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    """Runtime configuration."""

    database_url: str = _env("DATABASE_URL", "postgresql://aurum:aurum@db:5432/aurum")
    jwt_secret: str = _env("JWT_SECRET", "dev-secret")
    documents_url: str = _env("DOCUMENTS_URL", "http://documents:8082")
    customer_url: str = _env("CUSTOMER_URL", "http://customer:8081")
    internal_token: str = _env("INTERNAL_TOKEN", "dev-internal")
    llm_base_url: str = _env("LLM_BASE_URL", "http://llm-proxy:8084/v1")
    llm_api_key: str = _env("LLM_API_KEY", "none")
    llm_model: str = _env("LLM_MODEL", "GigaChat")
    chat_temperature: float = float(_env("CHAT_TEMPERATURE", "0.2"))
    guard_mode: str = _env("GUARD_MODE", "ml")
    guard_model: str = _env("GUARD_MODEL", "hivetrace/gliner-guard-omni")
    judge_model: str = _env("JUDGE_MODEL", _env("LLM_MODEL", "GigaChat"))
    history_limit: int = int(_env("HISTORY_LIMIT", "10"))
    max_question_chars: int = int(_env("MAX_QUESTION_CHARS", "4000"))
    langsmith_project: str = _env("LANGSMITH_PROJECT", "aurum-bot")
    a2ui_catalog: Path = Path(__file__).with_name("a2ui_catalog.json")


settings = Settings()

os.environ.setdefault("LANGSMITH_PROJECT", settings.langsmith_project)
if _flag("LANGSMITH_TRACING") or _flag("LANGCHAIN_TRACING_V2"):
    os.environ.setdefault("LANGSMITH_TRACING", "true")
