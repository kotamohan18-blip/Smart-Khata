"""Leak-free target labeling for Smart Khata repayment intelligence.

Deadline convention (India-focused default):
  For a debt with `due_date`, the repayment deadline is the END of that
  calendar date in `Asia/Kolkata` (`23:59:59.999999+05:30`), plus `grace_days`
  calendar days, converted back to UTC for all comparisons.
  For future multi-timezone support, pass the shop's IANA timezone name via
  `timezone_name` (requires storing a timezone field on the Shop model).

Target column: `late_repayment`
  - 0: fully settled on or before `deadline_at`
  - 1: fully settled strictly after `deadline_at`, OR still unresolved when
       `as_of_date > deadline_at`
  - None (excluded): `pending_confirmation`, `cancelled`, `disputed`,
       or unresolved debts where `as_of_date <= deadline_at`
       (right-censored — never labeled as on-time).
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, time, timedelta
from decimal import Decimal, InvalidOperation
from functools import lru_cache
from zoneinfo import ZoneInfo

import pandas as pd

TARGET_COLUMN = "late_repayment"
DEFAULT_TIMEZONE = "Asia/Kolkata"
EXCLUDED_DEBT_STATUSES = frozenset({"pending_confirmation", "cancelled", "disputed"})
PAID_AT_SOURCES = frozenset({"recorded_now", "user_reported", "legacy_unknown"})
SETTLED_AT_SOURCES = frozenset({"recorded_now", "user_reported", "unknown"})
REVERSAL_SOURCES = frozenset({"recorded_now", "user_reported"})
FEATURE_POLICIES = frozenset({"strict", "reported_inclusive", "legacy_reporting"})


def is_reversal_provenance_allowed(reversal_row: pd.Series, feature_policy: str) -> bool:
    """Check whether a reversal row's effective_at_source satisfies `feature_policy`."""
    validate_feature_policy(feature_policy)
    if feature_policy == "legacy_reporting":
        return True
    raw_source = reversal_row.get("effective_at_source", None)
    source = (
        str(raw_source).strip().lower()
        if raw_source is not None and not pd.isna(raw_source) and str(raw_source).strip()
        else None
    )
    if feature_policy == "strict":
        return source == "recorded_now"
    if feature_policy == "reported_inclusive":
        return source in REVERSAL_SOURCES
    return False


def validate_feature_policy(feature_policy: str) -> str:
    if not isinstance(feature_policy, str) or feature_policy not in FEATURE_POLICIES:
        raise ValueError(
            f"Invalid feature_policy '{feature_policy}'. "
            f"Allowed: {', '.join(sorted(FEATURE_POLICIES))}"
        )
    return feature_policy


def is_payment_provenance_allowed(payment_row: pd.Series, feature_policy: str) -> bool:
    """Check whether a payment row's timestamp provenance satisfies `feature_policy`."""
    validate_feature_policy(feature_policy)
    if feature_policy == "legacy_reporting":
        return True
    paid_at = payment_row.get("paid_at", pd.NaT)
    if pd.isna(paid_at):
        return False
    raw_source = payment_row.get("paid_at_source", None)
    source = (
        str(raw_source).strip().lower()
        if raw_source is not None and not pd.isna(raw_source) and str(raw_source).strip()
        else "legacy_unknown"
    )
    if feature_policy == "strict":
        return source == "recorded_now"
    if feature_policy == "reported_inclusive":
        return source in {"recorded_now", "user_reported"}
    return False


def is_settlement_provenance_allowed(debt_row: pd.Series, feature_policy: str) -> bool:
    """Check whether a debt's settled_at_source satisfies `feature_policy`."""
    validate_feature_policy(feature_policy)
    raw_source = debt_row.get("settled_at_source", None)
    source = (
        str(raw_source).strip().lower()
        if raw_source is not None and not pd.isna(raw_source) and str(raw_source).strip()
        else None
    )
    if source == "unknown":
        return False
    if feature_policy == "legacy_reporting":
        return True
    if feature_policy == "strict":
        return source == "recorded_now"
    if feature_policy == "reported_inclusive":
        return source in {"recorded_now", "user_reported"}
    return False


@dataclass(frozen=True)
class DebtLabelResult:
    debt_id: str
    late_repayment: int | None
    exclusion_reason: str | None
    settlement_at: pd.Timestamp | None
    deadline_at: pd.Timestamp


def validate_grace_days(grace_days: int) -> int:
    if isinstance(grace_days, bool) or not isinstance(grace_days, int):
        raise ValueError("grace_days must be a non-negative integer")
    if grace_days < 0:
        raise ValueError("grace_days cannot be negative")
    return grace_days


@lru_cache(maxsize=32)
def _get_zoneinfo(tz_name: str) -> ZoneInfo:
    return ZoneInfo(tz_name)


def validate_timezone_name(timezone_name: str) -> ZoneInfo:
    if not isinstance(timezone_name, str) or not timezone_name.strip():
        raise ValueError("timezone_name must be a non-empty IANA timezone string")
    try:
        return _get_zoneinfo(timezone_name.strip())
    except Exception as exc:
        raise ValueError(f"Invalid IANA timezone: '{timezone_name}'") from exc


def to_utc_timestamp(value: object, field_name: str = "timestamp") -> pd.Timestamp:
    ts = pd.to_datetime(value, utc=True, errors="raise")
    if pd.isna(ts):
        raise ValueError(f"{field_name} cannot be null or NaT")
    return ts


def compute_repayment_deadline(
    due_date: object,
    grace_days: int = 0,
    timezone_name: str = DEFAULT_TIMEZONE,
) -> pd.Timestamp:
    """Compute end-of-day deadline in `timezone_name` (+ `grace_days`) as UTC.

    A canonical UTC-midnight `due_date` (`00:00:00Z`) encodes the intended
    shop-local calendar date `(Y, M, D)` directly so negative-UTC timezones
    (e.g., `America/New_York`) never shift the due date backward by one day.
    Legacy non-midnight timestamps are converted to `timezone_name` first.

    A payment made at any time on the due date (in `timezone_name`) is on time
    when `grace_days=0`. A payment made at any time on `due_date + grace_days`
    is also on time. Any timestamp strictly after that instant is late.
    """
    grace = validate_grace_days(grace_days)
    tz = validate_timezone_name(timezone_name)
    due_utc = to_utc_timestamp(due_date, "due_date")
    if (
        due_utc.hour == 0
        and due_utc.minute == 0
        and due_utc.second == 0
        and due_utc.microsecond == 0
        and due_utc.nanosecond == 0
    ):
        local_due_date = due_utc.date()
    else:
        local_due_date = due_utc.tz_convert(tz).date()
    deadline_date = local_due_date + timedelta(days=grace)
    local_eod = datetime.combine(deadline_date, time(23, 59, 59, 999999), tzinfo=tz)
    return pd.Timestamp(local_eod).tz_convert("UTC")


def effective_payment_timestamp(payment_row: pd.Series) -> pd.Timestamp:
    """Return `paid_at` when provided, otherwise `created_at` (both UTC)."""
    paid_at = payment_row.get("paid_at", pd.NaT)
    if pd.notna(paid_at):
        return pd.Timestamp(paid_at)
    return pd.Timestamp(payment_row["created_at"])


def parse_inr_to_paise(value: object, field_name: str = "amount") -> int:
    """Convert an INR amount with at most 2 decimal places into exact integer paise.

    Raises `ValueError` for non-numeric, non-finite, or sub-paisa (>2 decimal)
    values — never silently rounds invalid monetary precision.
    """
    if isinstance(value, bool):
        raise ValueError(f"{field_name} must be numeric, not boolean")
    try:
        dec = Decimal(str(value).strip())
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"{field_name} must be a valid decimal number") from exc

    if not dec.is_finite():
        raise ValueError(f"{field_name} must be finite")

    scaled = dec * Decimal(100)
    if scaled != scaled.to_integral_value():
        raise ValueError(
            f"{field_name} cannot have more than 2 decimal places (got '{value}')"
        )
    return int(scaled)


def to_paise(amount: float) -> int:
    """Exact INR -> integer paise conversion (rejects >2 decimal places)."""
    return parse_inr_to_paise(amount, field_name="amount")


def resolve_settlement_timestamp(
    debt_row: pd.Series,
    completed_payments: pd.DataFrame,
    up_to: pd.Timestamp,
) -> pd.Timestamp | None:
    """Determine when a debt first became fully settled at or before `up_to`.

    For multiple completed payments, payments are sorted chronologically by
    `(_effective_ts, payment_id)` and the settlement timestamp is the payment
    at which cumulative completed payments (in integer paise) FIRST reach the
    debt amount. Falls back to `settled_at` only when `status == 'settled'` and
    no payment rows exist for the debt.
    """
    debt_paise = to_paise(debt_row["amount"])

    if not completed_payments.empty:
        eligible = completed_payments[
            completed_payments["_effective_ts"] <= up_to
        ].copy()
        if not eligible.empty:
            sort_cols = ["_effective_ts"]
            if "payment_id" in eligible.columns:
                sort_cols.append("payment_id")
            eligible = eligible.sort_values(sort_cols, kind="mergesort")

            cumulative_paise = 0
            for _, p_row in eligible.iterrows():
                cumulative_paise += to_paise(p_row["amount"])
                if cumulative_paise >= debt_paise:
                    return pd.Timestamp(p_row["_effective_ts"])
            return None

    settled_at = debt_row.get("settled_at", pd.NaT)
    if (
        debt_row["status"] == "settled"
        and pd.notna(settled_at)
        and pd.Timestamp(settled_at) <= up_to
        and completed_payments.empty
    ):
        return pd.Timestamp(settled_at)

    return None


def label_debt(
    debt_row: pd.Series,
    debt_payments: pd.DataFrame,
    as_of_date: object,
    grace_days: int = 0,
    timezone_name: str = DEFAULT_TIMEZONE,
    feature_policy: str = "strict",
    status_at_cutoff: str | None = None,
    debt_reversals: pd.DataFrame | None = None,
) -> DebtLabelResult:
    """Compute the binary `late_repayment` label for a single debt row.

    Default `feature_policy="strict"` requires `paid_at` with
    `paid_at_source="recorded_now"` (or verified `settled_at` with
    `settled_at_source="recorded_now"`). Unknown or legacy-proxied timestamps
    are excluded instead of silently labeled as on-time.
    """
    grace = validate_grace_days(grace_days)
    policy = validate_feature_policy(feature_policy)
    as_of = to_utc_timestamp(as_of_date, "as_of_date")
    deadline = compute_repayment_deadline(
        debt_row["due_date"], grace_days=grace, timezone_name=timezone_name
    )
    debt_id = str(debt_row["debt_id"])
    status = (
        str(status_at_cutoff).strip().lower()
        if status_at_cutoff is not None
        else str(debt_row["status"]).strip().lower()
    )

    if status in EXCLUDED_DEBT_STATUSES:
        return DebtLabelResult(
            debt_id=debt_id,
            late_repayment=None,
            exclusion_reason=status,
            settlement_at=None,
            deadline_at=deadline,
        )

    raw_settled_source = debt_row.get("settled_at_source", None)
    settled_source = (
        str(raw_settled_source).strip().lower()
        if raw_settled_source is not None
        and not pd.isna(raw_settled_source)
        and str(raw_settled_source).strip()
        else None
    )
    if (
        status == "settled"
        and settled_source == "unknown"
        and policy != "legacy_reporting"
    ):
        return DebtLabelResult(
            debt_id=debt_id,
            late_repayment=None,
            exclusion_reason="unknown_settlement_timing",
            settlement_at=None,
            deadline_at=deadline,
        )

    if debt_payments.empty:
        completed = pd.DataFrame(columns=["payment_id", "amount", "_effective_ts"])
        legacy_reversed_ids: set[str] = set()
    else:
        completed = debt_payments[debt_payments["status"] == "completed"].copy()
        if not completed.empty:
            completed["_effective_ts"] = completed.apply(
                effective_payment_timestamp, axis=1
            )
        legacy_rev = debt_payments[debt_payments["status"] == "reversed"]
        legacy_reversed_ids = (
            set(legacy_rev["payment_id"].astype(str)) if not legacy_rev.empty else set()
        )

    reversals_by_payment: dict[str, pd.DataFrame] = {}
    if debt_reversals is not None and not debt_reversals.empty:
        for pid, grp in debt_reversals.groupby("payment_id", sort=False):
            reversals_by_payment[str(pid)] = grp

    if legacy_reversed_ids and policy != "legacy_reporting":
        if any(pid not in reversals_by_payment for pid in legacy_reversed_ids):
            return DebtLabelResult(
                debt_id=debt_id,
                late_repayment=None,
                exclusion_reason="legacy_reversed_payment",
                settlement_at=None,
                deadline_at=deadline,
            )

    # A debt marked 'settled' must have either sufficient completed payment
    # history OR an explicit `settled_at` timestamp (never silently censored).
    settled_at_field = debt_row.get("settled_at", pd.NaT)
    if status == "settled" and pd.isna(settled_at_field):
        total_completed_paise = (
            sum(to_paise(a) for a in completed["amount"])
            if not completed.empty
            else 0
        )
        if total_completed_paise < to_paise(debt_row["amount"]):
            raise ValueError(
                f"Debt '{debt_id}' has status 'settled' without sufficient completed "
                "payment history or a valid settled_at timestamp."
            )

    # Under strict/reported_inclusive policies, verify payment provenance before
    # computing settlement timing (never promote created_at silently).
    if not completed.empty and policy != "legacy_reporting":
        for _, p_row in completed.iterrows():
            if not is_payment_provenance_allowed(p_row, policy):
                return DebtLabelResult(
                    debt_id=debt_id,
                    late_repayment=None,
                    exclusion_reason="unverified_payment_provenance",
                    settlement_at=None,
                    deadline_at=deadline,
                )

    if completed.empty and status == "settled" and policy != "legacy_reporting":
        if not is_settlement_provenance_allowed(debt_row, policy):
            return DebtLabelResult(
                debt_id=debt_id,
                late_repayment=None,
                exclusion_reason="unknown_settlement_timing",
                settlement_at=None,
                deadline_at=deadline,
            )

    # Apply point-in-time reversals (effective_at <= as_of AND created_at <= as_of)
    # in integer paise when computing settlement timestamp.
    if not completed.empty and reversals_by_payment:
        effective_rows = []
        for _, p_row in completed.iterrows():
            pid = str(p_row["payment_id"])
            p_revs = reversals_by_payment.get(pid)
            p_paise = to_paise(p_row["amount"])
            if p_revs is not None and not p_revs.empty:
                active = p_revs[
                    (pd.to_datetime(p_revs["effective_at"], utc=True) <= as_of)
                    & (pd.to_datetime(p_revs["created_at"], utc=True) <= as_of)
                ]
                for _, r_row in active.iterrows():
                    if policy != "legacy_reporting" and not is_reversal_provenance_allowed(
                        r_row, policy
                    ):
                        return DebtLabelResult(
                            debt_id=debt_id,
                            late_repayment=None,
                            exclusion_reason="unverified_payment_provenance",
                            settlement_at=None,
                            deadline_at=deadline,
                        )
                    p_paise -= to_paise(r_row["amount"])
            if p_paise > 0:
                updated = p_row.copy()
                updated["amount"] = round(p_paise / 100.0, 2)
                effective_rows.append(updated)
        completed = (
            pd.DataFrame(effective_rows)
            if effective_rows
            else pd.DataFrame(columns=["payment_id", "amount", "_effective_ts"])
        )

    settlement_at = resolve_settlement_timestamp(debt_row, completed, up_to=as_of)
    if settlement_at is not None:
        return DebtLabelResult(
            debt_id=debt_id,
            late_repayment=0 if settlement_at <= deadline else 1,
            exclusion_reason=None,
            settlement_at=settlement_at,
            deadline_at=deadline,
        )

    # Unresolved as of `as_of`: overdue past grace deadline -> late (1);
    # otherwise right-censored and MUST be excluded (never labeled on-time).
    if as_of > deadline:
        return DebtLabelResult(
            debt_id=debt_id,
            late_repayment=1,
            exclusion_reason=None,
            settlement_at=None,
            deadline_at=deadline,
        )

    return DebtLabelResult(
        debt_id=debt_id,
        late_repayment=None,
        exclusion_reason="right_censored",
        settlement_at=None,
        deadline_at=deadline,
    )
