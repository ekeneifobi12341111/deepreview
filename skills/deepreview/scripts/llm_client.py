"""Zero-dependency HTTPS LLM client supporting Anthropic, OpenAI, and Gemini."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any

DEFAULT_MODELS = {
    "anthropic": "claude-sonnet-4-20250514",
    "openai": "gpt-4.1",
    "gemini": "gemini-2.5-pro",
}


def resolve_model_name(provider: str, cli_model: str | None = None, env_var: str = "LLM_MODEL") -> str:
    if cli_model:
        return cli_model
    env_model = os.environ.get(env_var)
    if env_model:
        return env_model
    if provider not in DEFAULT_MODELS:
        raise ValueError(f"Unsupported provider '{provider}'. Use anthropic, openai, or gemini.")
    return DEFAULT_MODELS[provider]


def _http_post_json(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str],
    timeout: int = 180,
) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:800]
        raise RuntimeError(f"LLM API HTTP {exc.code}: {detail}") from exc


def call_llm(
    provider: str,
    model: str,
    system_prompt: str,
    user_prompt: str,
    *,
    api_key: str,
    base_url: str | None = None,
    max_tokens: int = 8192,
) -> str:
    if provider == "anthropic":
        url = (base_url or "https://api.anthropic.com").rstrip("/") + "/v1/messages"
        resp = _http_post_json(
            url,
            {
                "model": model,
                "max_tokens": max_tokens,
                "system": system_prompt,
                "messages": [{"role": "user", "content": user_prompt}],
            },
            {
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
            },
        )
        blocks = resp.get("content", [])
        return "".join(b.get("text", "") for b in blocks if b.get("type") == "text")

    if provider == "openai":
        url = (base_url or "https://api.openai.com/v1").rstrip("/") + "/chat/completions"
        resp = _http_post_json(
            url,
            {
                "model": model,
                "max_tokens": max_tokens,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
            },
            {"Authorization": f"Bearer {api_key}"},
        )
        choices = resp.get("choices", [])
        return choices[0]["message"]["content"] if choices else ""

    if provider == "gemini":
        root = (base_url or "https://generativelanguage.googleapis.com/v1beta").rstrip("/")
        url = f"{root}/models/{model}:generateContent?key={api_key}"
        resp = _http_post_json(
            url,
            {
                "system_instruction": {"parts": [{"text": system_prompt}]},
                "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
                "generationConfig": {"maxOutputTokens": max_tokens},
            },
            {},
        )
        candidates = resp.get("candidates", [])
        if not candidates:
            return ""
        parts = candidates[0].get("content", {}).get("parts", [])
        return "".join(p.get("text", "") for p in parts)

    raise ValueError(f"Unsupported provider '{provider}'. Use anthropic, openai, or gemini.")


def resolve_api_key(provider: str, cli_key: str | None = None) -> str:
    if cli_key:
        return cli_key
    env_map = {
        "anthropic": ("ANTHROPIC_API_KEY", "LLM_API_KEY"),
        "openai": ("OPENAI_API_KEY", "LLM_API_KEY"),
        "gemini": ("GEMINI_API_KEY", "GOOGLE_API_KEY", "LLM_API_KEY"),
    }
    for env_name in env_map.get(provider, ("LLM_API_KEY",)):
        val = os.environ.get(env_name)
        if val:
            return val
    raise RuntimeError(
        f"Missing API key for provider '{provider}'. Set one of {env_map.get(provider)} or pass --api-key."
    )
