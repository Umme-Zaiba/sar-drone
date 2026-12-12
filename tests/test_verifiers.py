import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ground"))
from sar_ground.verifiers import BudgetGuard, RateLimiter, parse_json_answer  # noqa: E402


def test_budget_guard_stops_at_cap_and_persists(tmp_path):
    g = BudgetGuard(tmp_path / "ai.json", budget_inr=1.0, cost_per_call_inr=0.4)
    assert g.try_spend() and g.try_spend()
    assert not g.try_spend()  # 0.8 + 0.4 > 1.0
    again = BudgetGuard(tmp_path / "ai.json", budget_inr=1.0, cost_per_call_inr=0.4)
    assert abs(again.spent() - 0.8) < 1e-9 and not again.try_spend()


def test_rate_limiter_per_minute():
    rl = RateLimiter(per_min=2, per_day=100)
    assert rl.try_acquire() and rl.try_acquire() and not rl.try_acquire()


def test_parse_json_answer_handles_fences_and_prose():
    text = (
        'Sure!\n```json\n{"person_present": true, "rescue_needed": false, '
        '"confidence": 0.8, "description": "man"}\n```'
    )
    out = parse_json_answer(text)
    assert out.pop("assessment")["posture"] == "unknown"  # old-style answer: no state fields
    assert out == {
        "person_present": True,
        "rescue_needed": False,
        "confidence": 0.8,
        "description": "man",
    }
    assert parse_json_answer("no json here") is None
