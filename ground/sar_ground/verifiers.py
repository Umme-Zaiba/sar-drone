"""Cloud AI "second opinion" on new incidents, with a hard rupee budget.

Providers (pick with SAR_VERIFIER):
  gemini  Google Gemini REST API (default model: a Flash-Lite model, cheapest)
  grok    xAI Grok, OpenAI-compatible API (no free tier; prepaid credits)
  groq    Groq, OpenAI-compatible API (free tier; check which models accept images)
  openai  OpenAI, OpenAI-compatible API
  none    no cloud AI (default; the local detector alone decides)

All providers use plain HTTPS with `requests` (no vendor SDKs), send ONE 640x480 JPEG,
and must answer with JSON: person_present, rescue_needed, confidence, description, plus a
structured `assessment` of what is VISIBLE (posture, movement, signalling, water, cover, hazards),
where every field may be "unknown". Injuries are never asked for: a 30 m photo cannot show them.

BudgetGuard keeps a running monthly total in data/ai_usage.json and refuses calls once the
estimated spend reaches SAR_AI_BUDGET_INR. RateLimiter caps calls per minute and per day.
"""

from __future__ import annotations

import base64
import json
import re
import threading
import time
from collections import deque
from pathlib import Path

PROMPT = (
    "This is a top-down (nadir) drone photo from a search-and-rescue flight, taken from about "
    "30 m. Is there a person who may need rescue? Describe only what is clearly visible. "
    'If something is not clearly visible, answer "unknown"; never guess. Do not guess injuries '
    "or medical condition. Answer ONLY with a JSON object with keys: "
    '"person_present" (boolean), "rescue_needed" (boolean), "confidence" (number 0-1), '
    '"description" (short string, what you can see), '
    '"posture" ("lying", "sitting", "standing" or "unknown"), '
    '"signs_of_movement" ("yes", "no" or "unknown"; a single photo usually means "unknown"), '
    '"waving_or_signalling" ("yes", "no" or "unknown"), '
    '"in_water" ("yes", "no" or "unknown"), '
    '"partly_covered" ("yes", "no" or "unknown"; e.g. under debris, branches, snow), '
    '"visible_hazards" (short string, or "" if none visible).'
)

POSTURES = ("lying", "sitting", "standing")
TRI_FIELDS = ("signs_of_movement", "waving_or_signalling", "in_water", "partly_covered")


def _tri(v) -> str:
    """'yes' / 'no' / 'unknown' from whatever the model sent (booleans included)."""
    if v is True:
        return "yes"
    if v is False:
        return "no"
    v = str(v or "").strip().lower()
    return v if v in ("yes", "no") else "unknown"


def parse_assessment(data: dict) -> dict:
    posture = str(data.get("posture") or "").strip().lower()
    out = {"posture": posture if posture in POSTURES else "unknown"}
    for k in TRI_FIELDS:
        out[k] = _tri(data.get(k))
    out["visible_hazards"] = str(data.get("visible_hazards") or "").strip()[:200]
    return out


OPENAI_COMPATIBLE = {
    "grok": "https://api.x.ai/v1",
    "groq": "https://api.groq.com/openai/v1",
    "openai": "https://api.openai.com/v1",
}


class RateLimiter:
    """Sliding-window limiter for per-minute and per-day quotas."""

    def __init__(self, per_min: int, per_day: int):
        self.per_min, self.per_day = per_min, per_day
        self.minute: deque[float] = deque()
        self.day: deque[float] = deque()
        self.lock = threading.Lock()

    def try_acquire(self) -> bool:
        now = time.time()
        with self.lock:
            while self.minute and now - self.minute[0] > 60:
                self.minute.popleft()
            while self.day and now - self.day[0] > 86_400:
                self.day.popleft()
            if len(self.minute) >= self.per_min or len(self.day) >= self.per_day:
                return False
            self.minute.append(now)
            self.day.append(now)
            return True


class BudgetGuard:
    """Estimated monthly spend in INR, persisted so a restart does not reset it."""

    def __init__(self, path: Path, budget_inr: float, cost_per_call_inr: float):
        self.path, self.budget, self.cost = path, budget_inr, cost_per_call_inr
        self.lock = threading.Lock()

    def _load(self) -> dict:
        try:
            return json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def month_key(self) -> str:
        return time.strftime("%Y-%m")

    def spent(self) -> float:
        return float(self._load().get(self.month_key(), {}).get("inr", 0.0))

    def try_spend(self) -> bool:
        with self.lock:
            data = self._load()
            month = data.setdefault(self.month_key(), {"inr": 0.0, "calls": 0})
            if month["inr"] + self.cost > self.budget:
                return False
            month["inr"] = round(month["inr"] + self.cost, 4)
            month["calls"] += 1
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
            tmp.replace(self.path)
            return True


def parse_json_answer(text: str) -> dict | None:
    """Models sometimes wrap JSON in prose or ``` fences: pull out the first {...} block."""
    match = re.search(r"\{.*\}", text or "", re.DOTALL)
    if not match:
        return None
    try:
        data = json.loads(match.group(0))
    except ValueError:
        return None
    try:
        conf = min(1.0, max(0.0, float(data.get("confidence") or 0.0)))
    except (TypeError, ValueError):
        conf = 0.0
    return {
        "person_present": bool(data.get("person_present")),
        "rescue_needed": bool(data.get("rescue_needed")),
        "confidence": conf,
        "description": str(data.get("description") or "")[:300],
        "assessment": parse_assessment(data),
    }


class CloudVerifier:
    def __init__(self, provider: str, api_key: str, model: str, limiter, budget, timeout_s=10):
        self.provider, self.key, self.model = provider, api_key, model
        self.limiter, self.budget, self.timeout = limiter, budget, timeout_s
        self.last_status = "idle"

    def verify(self, jpeg: bytes) -> dict | None:
        if not self.limiter.try_acquire():
            self.last_status = "skipped: rate limit"
            return None
        if not self.budget.try_spend():
            self.last_status = "skipped: monthly budget reached"
            return None
        try:
            text = self._call_gemini(jpeg) if self.provider == "gemini" else self._call_openai(jpeg)
            result = parse_json_answer(text)
            self.last_status = "ok" if result else "bad answer"
            return result
        except Exception as exc:  # network down, 401, 429, timeout...
            self.last_status = f"error: {exc!r}"[:160]
            return None

    def _call_gemini(self, jpeg: bytes) -> str:
        import requests

        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/{self.model}:generateContent"
        )
        body = {
            "contents": [
                {
                    "parts": [
                        {
                            "inline_data": {
                                "mime_type": "image/jpeg",
                                "data": base64.b64encode(jpeg).decode(),
                            }
                        },
                        {"text": PROMPT},
                    ]
                }
            ],
            "generationConfig": {"responseMimeType": "application/json", "maxOutputTokens": 400},
        }
        r = requests.post(
            url, json=body, headers={"x-goog-api-key": self.key}, timeout=self.timeout
        )
        r.raise_for_status()
        return r.json()["candidates"][0]["content"]["parts"][0]["text"]

    def _call_openai(self, jpeg: bytes) -> str:
        import requests

        url = OPENAI_COMPATIBLE[self.provider] + "/chat/completions"
        data_url = "data:image/jpeg;base64," + base64.b64encode(jpeg).decode()
        body = {
            "model": self.model,
            "max_tokens": 400,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": PROMPT},
                        {"type": "image_url", "image_url": {"url": data_url}},
                    ],
                }
            ],
        }
        r = requests.post(
            url,
            json=body,
            headers={"Authorization": f"Bearer {self.key}"},
            timeout=self.timeout,
        )
        r.raise_for_status()
        return r.json()["choices"][0]["message"]["content"]


def make_verifier(cfg):
    if cfg.verifier == "none" or not cfg.ai_api_key:
        return None
    if cfg.verifier != "gemini" and cfg.verifier not in OPENAI_COMPATIBLE:
        raise ValueError(f"unknown SAR_VERIFIER={cfg.verifier!r}")
    limiter = RateLimiter(cfg.ai_max_per_min, cfg.ai_max_per_day)
    budget = BudgetGuard(
        cfg.data_dir / "ai_usage.json", cfg.ai_budget_inr, cfg.ai_cost_per_call_inr
    )
    return CloudVerifier(cfg.verifier, cfg.ai_api_key, cfg.ai_model, limiter, budget)
