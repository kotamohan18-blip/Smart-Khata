"""Tests for `late_repayment` labeling, Asia/Kolkata EOD deadlines, and edge cases (artificial data only)."""

from __future__ import annotations

import pandas as pd
import pytest

from src.labeling import (
    compute_repayment_deadline,
    label_debt,
    validate_grace_days,
    validate_timezone_name,
)


def _debt_row(**overrides) -> pd.Series:
    base = {
        "debt_id": "ART-LBL-001",
        "shop_ref": "ART-SHOP-01",
        "customer_ref": "ART-CUST-01",
        "amount": 1000.0,
        "status": "confirmed",
        "created_at": pd.Timestamp("2026-01-01T10:00:00Z"),
        "due_date": pd.Timestamp("2026-01-10T00:00:00Z"),
        "settled_at": pd.NaT,
    }
    base.update(overrides)
    return pd.Series(base)


def _payments_df(rows: list[dict]) -> pd.DataFrame:
    if not rows:
        return pd.DataFrame()
    df = pd.DataFrame(rows)
    df["created_at"] = pd.to_datetime(df["created_at"], utc=True)
    if "paid_at" in df.columns:
        df["paid_at"] = pd.to_datetime(df["paid_at"], utc=True)
    return df


def test_same_day_daytime_and_ist_midnight_boundaries() -> None:
    # Date-only due_date 2026-01-10 -> end of day in Asia/Kolkata = 2026-01-10T18:29:59.999999Z
    deadline = compute_repayment_deadline("2026-01-10", grace_days=0)
    assert deadline == pd.Timestamp("2026-01-10T18:29:59.999999Z")

    debt = _debt_row(status="settled", due_date=pd.Timestamp("2026-01-10T00:00:00Z"))

    # Daytime payment ON the due date (15:30 IST = 10:00 UTC) -> on time (0)
    pay_daytime = _payments_df(
        [
            {
                "payment_id": "P1",
                "amount": 1000.0,
                "status": "completed",
                "created_at": "2026-01-10T10:00:00Z",
            }
        ]
    )
    res_daytime = label_debt(debt, pay_daytime, as_of_date="2026-01-15T00:00:00Z", feature_policy="legacy_reporting")
    assert res_daytime.late_repayment == 0

    # Exact end of due date in IST (23:59:59.999999 IST) -> on time (0)
    pay_eod = _payments_df(
        [
            {
                "payment_id": "P2",
                "amount": 1000.0,
                "status": "completed",
                "created_at": "2026-01-10T23:59:59.999999+05:30",
            }
        ]
    )
    res_eod = label_debt(debt, pay_eod, as_of_date="2026-01-15T00:00:00Z", feature_policy="legacy_reporting")
    assert res_eod.late_repayment == 0

    # One microsecond / midnight start of next IST day (2026-01-11 00:00:00 IST) -> late (1)
    pay_after = _payments_df(
        [
            {
                "payment_id": "P3",
                "amount": 1000.0,
                "status": "completed",
                "created_at": "2026-01-10T18:30:00Z",
            }
        ]
    )
    res_after = label_debt(debt, pay_after, as_of_date="2026-01-15T00:00:00Z", feature_policy="legacy_reporting")
    assert res_after.late_repayment == 1


def test_grace_period_last_day_and_immediate_cutoff_boundaries() -> None:
    debt = _debt_row(status="settled", due_date=pd.Timestamp("2026-01-10T00:00:00Z"))

    # With grace_days=3, deadline is 2026-01-13 23:59:59.999999 IST (18:29:59.999999Z)
    pay_last_grace = _payments_df(
        [
            {
                "payment_id": "P1",
                "amount": 1000.0,
                "status": "completed",
                "created_at": "2026-01-13T18:29:59Z",
            }
        ]
    )
    assert (
        label_debt(debt, pay_last_grace, as_of_date="2026-01-20T00:00:00Z", grace_days=0, feature_policy="legacy_reporting").late_repayment
        == 1
    )
    assert (
        label_debt(debt, pay_last_grace, as_of_date="2026-01-20T00:00:00Z", grace_days=3, feature_policy="legacy_reporting").late_repayment
        == 0
    )

    pay_past_grace = _payments_df(
        [
            {
                "payment_id": "P2",
                "amount": 1000.0,
                "status": "completed",
                "created_at": "2026-01-13T18:30:00Z",  # 00:00 IST on Jan 14
            }
        ]
    )
    assert (
        label_debt(debt, pay_past_grace, as_of_date="2026-01-20T00:00:00Z", grace_days=3, feature_policy="legacy_reporting").late_repayment
        == 1
    )

    for bad_grace in (-1, 1.5, True, "3"):
        with pytest.raises(ValueError):
            validate_grace_days(bad_grace)  # type: ignore[arg-type]

    with pytest.raises(ValueError):
        validate_timezone_name("Mars/Olympus_Mons")


def test_multiple_payments_use_cumulative_settlement_timestamp() -> None:
    debt = _debt_row(status="settled", amount=1000.0, due_date=pd.Timestamp("2026-01-10T00:00:00Z"))
    # First two payments reach 1000.00 ON TIME (Jan 10, 14:00 IST);
    # a third trailing payment (if present in dirty input) must NOT shift settlement later.
    pays = _payments_df(
        [
            {
                "payment_id": "P1",
                "amount": 400.0,
                "status": "completed",
                "created_at": "2026-01-05T00:00:00Z",
            },
            {
                "payment_id": "P2",
                "amount": 600.0,
                "status": "completed",
                "created_at": "2026-01-10T08:30:00Z",  # 14:00 IST on due date
            },
            {
                "payment_id": "P3",
                "amount": 100.0,
                "status": "completed",
                "created_at": "2026-01-15T08:30:00Z",
            },
        ]
    )
    res = label_debt(debt, pays, as_of_date="2026-01-20T00:00:00Z", grace_days=0, feature_policy="legacy_reporting")
    assert res.settlement_at == pd.Timestamp("2026-01-10T08:30:00Z")
    assert res.late_repayment == 0


def test_paid_at_takes_precedence_over_created_at() -> None:
    debt = _debt_row(status="settled", due_date=pd.Timestamp("2026-01-10T00:00:00Z"))
    pays = _payments_df(
        [
            {
                "payment_id": "P1",
                "amount": 1000.0,
                "status": "completed",
                "created_at": "2026-01-12T10:00:00Z",  # entered late
                "paid_at": "2026-01-10T10:00:00Z",     # actually paid on due date!
            }
        ]
    )
    res = label_debt(debt, pays, as_of_date="2026-01-15T00:00:00Z", grace_days=0, feature_policy="legacy_reporting")
    assert res.settlement_at == pd.Timestamp("2026-01-10T10:00:00Z")
    assert res.late_repayment == 0


def test_settled_without_payments_or_settled_at_raises_error() -> None:
    debt = _debt_row(status="settled", settled_at=pd.NaT)
    with pytest.raises(ValueError, match="without sufficient completed payment history"):
        label_debt(debt, pd.DataFrame(), as_of_date="2026-01-20T00:00:00Z")


def test_confirmed_debt_with_full_completed_payments_uses_settlement_timestamp() -> None:
    debt = _debt_row(status="confirmed", due_date=pd.Timestamp("2026-01-10T00:00:00Z"))
    pays = _payments_df(
        [
            {
                "payment_id": "P1",
                "amount": 500.0,
                "status": "completed",
                "created_at": "2026-01-05T00:00:00Z",
            },
            {
                "payment_id": "P2",
                "amount": 500.0,
                "status": "completed",
                "created_at": "2026-01-10T12:00:00Z",  # 17:30 IST
            },
        ]
    )
    res = label_debt(debt, pays, as_of_date="2026-01-15T00:00:00Z", grace_days=0, feature_policy="legacy_reporting")
    assert res.late_repayment == 0
    assert res.settlement_at == pd.Timestamp("2026-01-10T12:00:00Z")


def test_overdue_unresolved_debt_with_partial_and_reversed_payment_is_late() -> None:
    debt = _debt_row(status="confirmed")
    pays = _payments_df(
        [
            {
                "payment_id": "P1",
                "amount": 400.0,
                "status": "completed",
                "created_at": "2026-01-05T00:00:00Z",
            },
            {
                "payment_id": "P2",
                "amount": 600.0,
                "status": "reversed",
                "created_at": "2026-01-08T00:00:00Z",
            },
        ]
    )
    res = label_debt(debt, pays, as_of_date="2026-01-15T00:00:00Z", grace_days=0, feature_policy="legacy_reporting")
    assert res.late_repayment == 1
    assert res.settlement_at is None
    assert res.exclusion_reason is None


def test_right_censored_unresolved_debt_is_excluded_not_labeled_on_time() -> None:
    debt = _debt_row(status="confirmed")
    pays = _payments_df(
        [
            {
                "payment_id": "P1",
                "amount": 300.0,
                "status": "completed",
                "created_at": "2026-01-04T00:00:00Z",
            }
        ]
    )
    # Observed during due date in IST -> still right_censored
    res = label_debt(debt, pays, as_of_date="2026-01-10T10:00:00Z", grace_days=0, feature_policy="legacy_reporting")
    assert res.late_repayment is None
    assert res.exclusion_reason == "right_censored"

    # Observed within grace window -> still right_censored
    res_grace = label_debt(debt, pays, as_of_date="2026-01-13T10:00:00Z", grace_days=3, feature_policy="legacy_reporting")
    assert res_grace.late_repayment is None
    assert res_grace.exclusion_reason == "right_censored"


@pytest.mark.parametrize(
    "excluded_status",
    ["pending_confirmation", "cancelled", "disputed"],
)
def test_non_target_statuses_are_excluded(excluded_status: str) -> None:
    debt = _debt_row(status=excluded_status)
    res = label_debt(debt, pd.DataFrame(), as_of_date="2026-02-01T00:00:00Z")
    assert res.late_repayment is None
    assert res.exclusion_reason == excluded_status


def test_future_settlement_after_as_of_date_does_not_label_early() -> None:
    debt = _debt_row(status="settled")
    pays = _payments_df(
        [
            {
                "payment_id": "P1",
                "amount": 1000.0,
                "status": "completed",
                "created_at": "2026-01-12T00:00:00Z",
            }
        ]
    )
    res = label_debt(debt, pays, as_of_date="2026-01-09T00:00:00Z", grace_days=0, feature_policy="legacy_reporting")
    assert res.late_repayment is None
    assert res.exclusion_reason == "right_censored"


def test_utc_midnight_due_date_preserves_calendar_date_in_negative_utc_and_dst() -> None:
    # Winter EST (UTC-5): 2026-12-31 stays Dec 31 -> 2027-01-01T04:59:59.999999Z
    est_dl = compute_repayment_deadline(
        "2026-12-31T00:00:00Z", grace_days=0, timezone_name="America/New_York"
    )
    assert est_dl == pd.Timestamp("2027-01-01T04:59:59.999999Z")

    # Summer EDT (UTC-4): 2026-07-10 stays Jul 10 -> 2026-07-11T03:59:59.999999Z
    edt_dl = compute_repayment_deadline(
        "2026-07-10T00:00:00Z", grace_days=0, timezone_name="America/New_York"
    )
    assert edt_dl == pd.Timestamp("2026-07-11T03:59:59.999999Z")

    # Spring-forward day (2026-03-08, 23h): end of Mar 8 in EDT is 2026-03-09T03:59:59.999999Z
    spring_dl = compute_repayment_deadline(
        "2026-03-08T00:00:00Z", grace_days=0, timezone_name="America/New_York"
    )
    assert spring_dl == pd.Timestamp("2026-03-09T03:59:59.999999Z")

    # Fall-back day (2026-11-01, 25h): end of Nov 1 in EST is 2026-11-02T04:59:59.999999Z
    fall_dl = compute_repayment_deadline(
        "2026-11-01T00:00:00Z", grace_days=0, timezone_name="America/New_York"
    )
    assert fall_dl == pd.Timestamp("2026-11-02T04:59:59.999999Z")

    # On-time payment on Dec 31 evening EST (2027-01-01T04:00:00Z) vs 1us past deadline
    debt = _debt_row(status="settled", due_date=pd.Timestamp("2026-12-31T00:00:00Z"))
    on_time_pay = _payments_df(
        [{"payment_id": "P1", "amount": 1000.0, "status": "completed", "created_at": "2027-01-01T04:00:00Z"}]
    )
    assert (
        label_debt(debt, on_time_pay, as_of_date="2027-01-05T00:00:00Z", timezone_name="America/New_York", feature_policy="legacy_reporting").late_repayment
        == 0
    )
    late_pay = _payments_df(
        [{"payment_id": "P1", "amount": 1000.0, "status": "completed", "created_at": "2027-01-01T05:00:00Z"}]
    )
    assert (
        label_debt(debt, late_pay, as_of_date="2027-01-05T00:00:00Z", timezone_name="America/New_York", feature_policy="legacy_reporting").late_repayment
        == 1
    )
