"""Tests for Phase 6D.2 internal service authentication (`X-Internal-ML-Key`)."""

from __future__ import annotations

import hmac
import logging

from fastapi.testclient import TestClient
import pytest

from src.api.main import INTERNAL_API_KEY_HEADER, create_app

TEST_SECRET = "phase-6d2-isolated-test-secret-value-98765"
AUTH_HEADERS = {INTERNAL_API_KEY_HEADER: TEST_SECRET}


def _valid_payload() -> dict:
    return {
        "debt_amount": 2500.0,
        "repayment_term_days": 20.0,
        "payment_count_at_cutoff": 1,
        "amount_paid_at_cutoff": 500.0,
        "outstanding_balance_at_cutoff": 2000.0,
        "repayment_ratio_at_cutoff": 0.2,
        "days_until_due": 10.0,
        "previous_settled_debt_count": 3,
        "previous_late_repayment_rate": 0.666667,
        "previous_on_time_repayment_rate": 0.333333,
    }


def test_predict_rejects_missing_auth_header_before_validation() -> None:
    app = create_app(internal_api_key=TEST_SECRET)
    with TestClient(app) as client:
        # Even with an invalid body, auth failure returns 401 before 422 schema probing
        res = client.post("/predict", json={"debt_amount": -1})

    assert res.status_code == 401
    assert res.json() == {"detail": "Authentication required."}
    assert TEST_SECRET not in res.text


def test_predict_rejects_invalid_secret_with_generic_403() -> None:
    app = create_app(internal_api_key=TEST_SECRET)
    bad_secret = "wrong-secret-attempt-value"
    with TestClient(app) as client:
        res = client.post(
            "/predict",
            json=_valid_payload(),
            headers={INTERNAL_API_KEY_HEADER: bad_secret},
        )

    assert res.status_code == 403
    assert res.json() == {"detail": "Invalid authentication credentials."}
    assert TEST_SECRET not in res.text
    assert bad_secret not in res.text


def test_predict_succeeds_with_correct_secret_and_env_var(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = create_app(internal_api_key=TEST_SECRET)
    with TestClient(app) as client:
        res = client.post("/predict", json=_valid_payload(), headers=AUTH_HEADERS)
    assert res.status_code == 200
    assert res.json()["model_name"] == "logistic_regression"

    monkeypatch.setenv("ML_INTERNAL_API_KEY", TEST_SECRET)
    env_app = create_app()
    with TestClient(env_app) as client:
        res_env = client.post("/predict", json=_valid_payload(), headers=AUTH_HEADERS)
    assert res_env.status_code == 200


@pytest.mark.parametrize("empty_key", ["", "   ", "\t\n"])
def test_predict_fails_closed_when_server_secret_is_missing_or_empty(
    empty_key: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("ML_INTERNAL_API_KEY", raising=False)
    app_unset = create_app()
    with TestClient(app_unset) as client:
        r_unset = client.post("/predict", json=_valid_payload(), headers=AUTH_HEADERS)
    assert r_unset.status_code == 503
    assert "not configured" in r_unset.json()["detail"].lower()

    app_empty = create_app(internal_api_key=empty_key)
    with TestClient(app_empty) as client:
        r_empty = client.post("/predict", json=_valid_payload(), headers=AUTH_HEADERS)
    assert r_empty.status_code == 503


def test_predict_rejects_malformed_and_duplicate_auth_headers() -> None:
    app = create_app(internal_api_key=TEST_SECRET)
    with TestClient(app) as client:
        # Empty header
        assert (
            client.post(
                "/predict",
                json=_valid_payload(),
                headers={INTERNAL_API_KEY_HEADER: ""},
            ).status_code
            == 401
        )
        # Leading/trailing whitespace around valid secret
        assert (
            client.post(
                "/predict",
                json=_valid_payload(),
                headers={INTERNAL_API_KEY_HEADER: f" {TEST_SECRET} "},
            ).status_code
            == 401
        )
        # Duplicate header values (ambiguous)
        assert (
            client.post(
                "/predict",
                json=_valid_payload(),
                headers=[
                    (INTERNAL_API_KEY_HEADER, TEST_SECRET),
                    (INTERNAL_API_KEY_HEADER, TEST_SECRET),
                ],
            ).status_code
            == 401
        )


def test_validation_still_runs_after_successful_auth() -> None:
    app = create_app(internal_api_key=TEST_SECRET)
    with TestClient(app) as client:
        res = client.post(
            "/predict",
            json={"debt_amount": -100, "customer_name": "Nope"},
            headers=AUTH_HEADERS,
        )
    assert res.status_code == 422
    assert "Nope" not in res.text


def test_health_remains_accessible_without_auth_and_leaks_no_secret() -> None:
    app = create_app(internal_api_key=TEST_SECRET)
    with TestClient(app) as client:
        res = client.get("/health")
    assert res.status_code == 200
    assert res.json()["status"] == "ok"
    assert TEST_SECRET not in res.text
    assert "ML_INTERNAL_API_KEY" not in res.text


def test_uses_constant_time_compare_digest_and_never_logs_secret(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    called = {"count": 0}
    real_compare = hmac.compare_digest

    def spy_compare(a, b):
        called["count"] += 1
        return real_compare(a, b)

    monkeypatch.setattr(hmac, "compare_digest", spy_compare)
    app = create_app(internal_api_key=TEST_SECRET)
    wrong_key = "attempted-secret-never-log-me"

    with caplog.at_level(logging.DEBUG):
        with TestClient(app) as client:
            r_ok = client.post("/predict", json=_valid_payload(), headers=AUTH_HEADERS)
            r_bad = client.post(
                "/predict",
                json=_valid_payload(),
                headers={INTERNAL_API_KEY_HEADER: wrong_key},
            )

    assert r_ok.status_code == 200
    assert r_bad.status_code == 403
    assert called["count"] == 2
    assert TEST_SECRET not in caplog.text
    assert wrong_key not in caplog.text
