"""Telegram alerts (free). Sent only for NEW incidents, not for every frame of the same person."""

from __future__ import annotations

import threading


class TelegramAlerter:
    def __init__(self, token: str, chat_id: str):
        self.token, self.chat_id = token, chat_id

    def send(self, incident: dict, jpeg: bytes) -> None:
        threading.Thread(target=self._send, args=(incident, jpeg), daemon=True).start()

    def _send(self, inc: dict, jpeg: bytes) -> None:
        import requests

        maps = f"https://maps.google.com/?q={inc['lat']:.6f},{inc['lon']:.6f}"
        caption = (
            f"SAR ALERT #{inc['id']}\nConfidence {inc['best_confidence']:.2f}"
            f"{' (Gemini verified)' if inc.get('verified') else ''}\n"
            f"{inc.get('description') or ''}\n{maps}"
        )
        try:
            requests.post(
                f"https://api.telegram.org/bot{self.token}/sendPhoto",
                data={"chat_id": self.chat_id, "caption": caption},
                files={"photo": ("hit.jpg", jpeg, "image/jpeg")},
                timeout=15,
            ).raise_for_status()
        except Exception as exc:
            print(f"[telegram] failed: {exc!r}")


def make_alerter(cfg):
    return (
        TelegramAlerter(cfg.telegram_token, cfg.telegram_chat_id)
        if cfg.telegram_token and cfg.telegram_chat_id
        else None
    )
