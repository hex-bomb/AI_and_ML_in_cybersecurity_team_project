from langchain_openai import ChatOpenAI

from .config import settings


def chat(model: str | None = None, temperature: float | None = None) -> ChatOpenAI:
    """Build a chat client.

    Parameters
    ----------
    model : str | None, optional
        Model id, by default ``settings.llm_model``.
    temperature : float | None, optional
        Sampling temperature, by default ``settings.chat_temperature``.

    Returns
    -------
    ChatOpenAI
        Configured client.
    """
    return ChatOpenAI(
        model=model or settings.llm_model,
        base_url=settings.llm_base_url,
        api_key=settings.llm_api_key,
        temperature=settings.chat_temperature if temperature is None else temperature,
        timeout=180,
        max_retries=1,
        default_headers={"X-Internal-Token": settings.internal_token},
    )
