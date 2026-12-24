"""Point-in-time feature engineering for Smart Khata ML Data Foundation.

Units convention:
  Monetary columns (`debt_amount`, `amount_paid_at_cutoff`,
  `outstanding_balance_at_cutoff`) are exposed in INR (rupees, <=2 decimals)
  and computed internally using exact integer paise.

Leakage & integrity guarantees:
1. Orphan payments, cross-shop/cross-customer mismatches, payments timestamped
   before parent debt `created_at`, and total completed payments exceeding debt
   amount are all rejected with `DatasetValidationError`.
2. Payment-progress features strictly use `completed` payments **recorded in
   Smart Khata** on or before `prediction_cutoff_at` (`created_at <= cutoff`).
   A payment that occurred earlier (`paid_at <= cutoff`) but was not yet
   recorded (`created_at > cutoff`) MUST NOT enter prediction-time features.
   Target outcome labeling (`late_repayment`) continues to use actual `paid_at`
   when present (falling back to `created_at`).
3. The target debt (`debt_id`) is always excluded from historical customer stats.
4. Customer historical features use only prior settled debts within the SAME
   `(shop_ref, customer_ref)` whose settlement was **known/recorded** strictly
   before `cutoff` (`known_at < cutoff`), while evaluating on-time vs. late
   status from actual `settlement_at` (using `paid_at` when present).
5. Future confirmation timestamps (`confirmed_at > cutoff`) are not used.
6. Excluded statuses (`pending_confirmation`, `cancelled`, `disputed`) and
   right-censored unresolved debts are returned separately in `excluded_df`.
   Note: status exclusion uses the debt's recorded status in `debts_df`
   (see README for final-status vs cutoff-status limitation).
"""

from __future__ import annotations

import pandas as pd

from .labeling import (
    DEFAULT_TIMEZONE,
    EXCLUDED_DEBT_STATUSES,
    TARGET_COLUMN,
    compute_repayment_deadline,
    effective_payment_timestamp,
    is_payment_provenance_allowed,
    is_reversal_provenance_allowed,
    is_settlement_provenance_allowed,
    label_debt,
    resolve_settlement_timestamp,
    to_paise,
    to_utc_timestamp,
    validate_feature_policy,
    validate_grace_days,
    validate_timezone_name,
)
from .validation import (
    DatasetValidationError,
    validate_debts_df,
    validate_payments_df,
    validate_reversals_df,
)

FEATURE_COLUMNS = (
    "debt_amount",
    "repayment_term_days",
    "payment_count_at_cutoff",
    "amount_paid_at_cutoff",
    "outstanding_balance_at_cutoff",
    "repayment_ratio_at_cutoff",
    "days_until_due",
    "previous_settled_debt_count",
    "previous_late_repayment_rate",
    "previous_on_time_repayment_rate",
)


def _from_paise(paise: int) -> float:
    return round(paise / 100.0, 2)


def _validate_debt_payment_relationships(
    debts: pd.DataFrame, payments: pd.DataFrame
) -> None:
    """Validate referential, chronological, isolation, and balance integrity."""
    errors: list[str] = []
    debt_map = {str(row["debt_id"]): row for _, row in debts.iterrows()}

    completed_totals_paise: dict[str, int] = {}

    if not payments.empty:
        for idx, p in payments.iterrows():
            debt_id = str(p["debt_id"])
            debt = debt_map.get(debt_id)
            if debt is None:
                errors.append(
                    f"Payment '{p['payment_id']}' (row {idx + 1}) references "
                    f"nonexistent debt '{debt_id}' (orphan payment)"
                )
                continue

            if (p["shop_ref"], p["customer_ref"]) != (
                debt["shop_ref"],
                debt["customer_ref"],
            ):
                errors.append(
                    f"Payment '{p['payment_id']}' (row {idx + 1}) shop/customer "
                    f"does not match parent debt '{debt_id}' (isolation violation)"
                )
                continue

            effective_ts = effective_payment_timestamp(p)
            if effective_ts < pd.Timestamp(debt["created_at"]):
                errors.append(
                    f"Payment '{p['payment_id']}' (row {idx + 1}) timestamp "
                    f"({effective_ts.isoformat()}) is earlier than debt '{debt_id}' "
                    f"created_at ({pd.Timestamp(debt['created_at']).isoformat()})"
                )

            if p["status"] == "completed":
                completed_totals_paise[debt_id] = (
                    completed_totals_paise.get(debt_id, 0) + to_paise(p["amount"])
                )

    for debt_id, debt in debt_map.items():
        debt_paise = to_paise(debt["amount"])
        total_completed = completed_totals_paise.get(debt_id, 0)
        if total_completed > debt_paise:
            errors.append(
                f"Debt '{debt_id}': total completed payments "
                f"({_from_paise(total_completed):.2f}) exceed debt amount "
                f"({_from_paise(debt_paise):.2f})"
            )

        if debt["status"] == "settled":
            has_full_payments = total_completed == debt_paise
            has_settled_at = pd.notna(debt.get("settled_at", pd.NaT))
            if total_completed > 0 and not has_full_payments:
                errors.append(
                    f"Debt '{debt_id}' has status 'settled' but completed payments "
                    f"({_from_paise(total_completed):.2f}) do not equal debt amount "
                    f"({_from_paise(debt_paise):.2f})"
                )
            elif total_completed == 0 and not has_settled_at:
                errors.append(
                    f"Debt '{debt_id}' has status 'settled' without completed payment "
                    "history or a settled_at timestamp"
                )

    if errors:
        raise DatasetValidationError(errors)


def _resolve_cutoff(
    debt_row: pd.Series,
    default_cutoff: pd.Timestamp | None,
) -> pd.Timestamp:
    row_cutoff = debt_row.get("prediction_cutoff_at", pd.NaT)
    if pd.notna(row_cutoff):
        return pd.Timestamp(row_cutoff)
    if default_cutoff is not None:
        return default_cutoff
    confirmed_at = debt_row.get("confirmed_at", pd.NaT)
    if pd.notna(confirmed_at):
        return pd.Timestamp(confirmed_at)
    return pd.Timestamp(debt_row["created_at"])


def reconstruct_status_at_cutoff(
    history: list[dict[str, object]] | None,
    cutoff: pd.Timestamp,
) -> str | None:
    """Reconstruct status at `cutoff` strictly from recorded `changed_at <= cutoff`.

    Returns None when history is missing/empty or no transition occurred by `cutoff`
    (never fabricates historical status).
    """
    if not history:
        return None
    eligible: list[tuple[pd.Timestamp, int, str]] = []
    for idx, entry in enumerate(history):
        if not isinstance(entry, dict):
            continue
        to_status = str(entry.get("to_status", "")).strip().lower()
        raw_changed_at = entry.get("changed_at")
        if not to_status or raw_changed_at is None:
            continue
        changed_at = to_utc_timestamp(raw_changed_at, "status_history.changed_at")
        if changed_at <= cutoff:
            eligible.append((changed_at, idx, to_status))
    if not eligible:
        return None
    eligible.sort(key=lambda item: (item[0], item[1]))
    return eligible[-1][2]


def _resolve_settlement_known_at(
    debt_row: pd.Series,
    completed_payments: pd.DataFrame,
    settlement_at: pd.Timestamp,
) -> pd.Timestamp:
    """Return when a debt's settlement became known in Smart Khata (UTC).

    Respects `settled_recorded_at` when present AND the latest `created_at`
    among completed payments contributing to cumulative settlement, never
    earlier than `settlement_at`. A backdated `settled_at` cannot make an
    outcome appear known before `settled_recorded_at`.
    """
    latest_recorded = settlement_at
    settled_recorded_at = debt_row.get("settled_recorded_at", pd.NaT)
    if pd.notna(settled_recorded_at):
        sr_ts = pd.Timestamp(settled_recorded_at)
        if sr_ts > latest_recorded:
            latest_recorded = sr_ts

    if completed_payments.empty:
        return latest_recorded

    debt_paise = to_paise(debt_row["amount"])
    sort_cols = ["_effective_ts"]
    if "payment_id" in completed_payments.columns:
        sort_cols.append("payment_id")
    ordered = completed_payments.sort_values(sort_cols, kind="mergesort")

    cumulative_paise = 0
    for _, p_row in ordered.iterrows():
        cumulative_paise += to_paise(p_row["amount"])
        recorded_ts = pd.Timestamp(p_row["created_at"])
        if recorded_ts > latest_recorded:
            latest_recorded = recorded_ts
        if cumulative_paise >= debt_paise:
            return latest_recorded

    return latest_recorded


def _precompute_settled_history_index(
    debts: pd.DataFrame,
    completed_by_debt: dict[str, pd.DataFrame],
    as_of: pd.Timestamp,
    grace_days: int,
    timezone_name: str,
    feature_policy: str,
    status_history_by_debt: dict[str, list[dict[str, object]]] | None = None,
) -> dict[tuple[str, str], list[tuple[str, pd.Timestamp, pd.Timestamp, bool]]]:
    """Precompute `(debt_id, settlement_at, known_at, is_late)` per `(shop_ref, customer_ref)`.

    Under `strict` / `reported_inclusive`, skips any settlement with unknown timing
    or disallowed payment provenance so unverified history cannot leak into features.
    """
    history_index: dict[
        tuple[str, str], list[tuple[str, pd.Timestamp, pd.Timestamp, bool]]
    ] = {}
    empty_completed = pd.DataFrame(
        columns=["payment_id", "amount", "created_at", "_effective_ts"]
    )

    for _, d_row in debts.iterrows():
        debt_id = str(d_row["debt_id"])
        if str(d_row["status"]) in EXCLUDED_DEBT_STATUSES and status_history_by_debt is None:
            continue
        if status_history_by_debt is not None and not status_history_by_debt.get(debt_id):
            continue
        raw_settled_src = d_row.get("settled_at_source", None)
        if (
            feature_policy != "legacy_reporting"
            and raw_settled_src is not None
            and not pd.isna(raw_settled_src)
            and str(raw_settled_src).strip().lower() == "unknown"
        ):
            continue

        completed = completed_by_debt.get(debt_id, empty_completed)
        if feature_policy != "legacy_reporting":
            if not completed.empty:
                if not all(
                    is_payment_provenance_allowed(p_row, feature_policy)
                    for _, p_row in completed.iterrows()
                ):
                    continue
            elif str(d_row["status"]) == "settled":
                if not is_settlement_provenance_allowed(d_row, feature_policy):
                    continue
                if pd.isna(d_row.get("settled_recorded_at", pd.NaT)):
                    continue

        settlement_at = resolve_settlement_timestamp(d_row, completed, up_to=as_of)
        if settlement_at is None:
            continue
        known_at = _resolve_settlement_known_at(d_row, completed, settlement_at)
        deadline = compute_repayment_deadline(
            d_row["due_date"], grace_days=grace_days, timezone_name=timezone_name
        )
        key = (str(d_row["shop_ref"]), str(d_row["customer_ref"]))
        history_index.setdefault(key, []).append(
            (debt_id, settlement_at, known_at, settlement_at > deadline)
        )

    return history_index


def _validate_reversal_relationships(
    payments: pd.DataFrame,
    reversals: pd.DataFrame,
) -> None:
    """Validate reversal referential, isolation, timeline, and over-reversal invariants."""
    if reversals.empty:
        return

    errors: list[str] = []
    payment_map = {str(row["payment_id"]): row for _, row in payments.iterrows()}
    reversed_totals_paise: dict[str, int] = {}

    for idx, r in reversals.iterrows():
        pid = str(r["payment_id"])
        parent = payment_map.get(pid)
        if parent is None:
            errors.append(
                f"Reversal '{r['reversal_id']}' (row {idx + 1}) references "
                f"nonexistent payment '{pid}' (orphan reversal)"
            )
            continue
        if (
            str(r["debt_id"]) != str(parent["debt_id"])
            or r["shop_ref"] != parent["shop_ref"]
            or r["customer_ref"] != parent["customer_ref"]
        ):
            errors.append(
                f"Reversal '{r['reversal_id']}' (row {idx + 1}) shop/customer/debt "
                f"does not match parent payment '{pid}' (isolation violation)"
            )
            continue
        parent_eff = effective_payment_timestamp(parent)
        if pd.Timestamp(r["effective_at"]) < parent_eff:
            errors.append(
                f"Reversal '{r['reversal_id']}' (row {idx + 1}) effective_at "
                f"precedes parent payment '{pid}' timestamp"
            )
        reversed_totals_paise[pid] = reversed_totals_paise.get(pid, 0) + to_paise(
            r["amount"]
        )

    for pid, total_rev_paise in reversed_totals_paise.items():
        parent_paise = to_paise(payment_map[pid]["amount"])
        if total_rev_paise > parent_paise:
            errors.append(
                f"Total reversals for payment '{pid}' "
                f"({_from_paise(total_rev_paise):.2f}) exceed original payment amount "
                f"({_from_paise(parent_paise):.2f})"
            )

    if errors:
        raise DatasetValidationError(errors)


def _compute_effective_payment_paise_at_cutoff(
    payment_row: pd.Series,
    payment_reversals: pd.DataFrame | None,
    cutoff: pd.Timestamp,
    feature_policy: str,
) -> tuple[int | None, pd.Timestamp | None, pd.Timestamp | None, str | None]:
    """Return `(effective_paise, latest_rev_created_at, latest_rev_effective_at, err)`."""
    effective_paise = to_paise(payment_row["amount"])
    latest_rev_created: pd.Timestamp | None = None
    latest_rev_effective: pd.Timestamp | None = None

    if payment_reversals is not None and not payment_reversals.empty:
        active = payment_reversals[
            (payment_reversals["effective_at"] <= cutoff)
            & (payment_reversals["created_at"] <= cutoff)
        ]
        for _, r_row in active.iterrows():
            if not is_reversal_provenance_allowed(r_row, feature_policy):
                return None, None, None, "unverified_payment_provenance"
            effective_paise -= to_paise(r_row["amount"])
            rc = pd.Timestamp(r_row["created_at"])
            re_ts = pd.Timestamp(r_row["effective_at"])
            if latest_rev_created is None or rc > latest_rev_created:
                latest_rev_created = rc
            if latest_rev_effective is None or re_ts > latest_rev_effective:
                latest_rev_effective = re_ts

    return max(0, effective_paise), latest_rev_created, latest_rev_effective, None


def _compute_prior_customer_history_fast(
    *,
    shop_ref: str,
    customer_ref: str,
    target_debt_id: str,
    cutoff: pd.Timestamp,
    history_index: dict[
        tuple[str, str], list[tuple[str, pd.Timestamp, pd.Timestamp, bool]]
    ],
) -> tuple[int, float | None, float | None]:
    """Compute strictly historical stats from prior settled debts known before `cutoff`."""
    entries = history_index.get((shop_ref, customer_ref))
    if not entries:
        return 0, None, None

    settled_count = 0
    late_count = 0
    on_time_count = 0
    for prev_debt_id, settlement_at, known_at, is_late in entries:
        if prev_debt_id == target_debt_id or settlement_at >= cutoff or known_at >= cutoff:
            continue
        settled_count += 1
        if is_late:
            late_count += 1
        else:
            on_time_count += 1

    if settled_count == 0:
        return 0, None, None

    return (
        settled_count,
        round(late_count / settled_count, 6),
        round(on_time_count / settled_count, 6),
    )


def _compute_prior_customer_history_at_cutoff(
    *,
    debts_by_customer: dict[tuple[str, str], list[pd.Series]],
    completed_by_debt: dict[str, pd.DataFrame],
    reversals_by_payment: dict[str, pd.DataFrame],
    ambiguous_debt_ids: set[str],
    shop_ref: str,
    customer_ref: str,
    target_debt_id: str,
    cutoff: pd.Timestamp,
    grace_days: int,
    timezone_name: str,
    feature_policy: str,
    status_history_by_debt: dict[str, list[dict[str, object]]] | None,
) -> tuple[int, float | None, float | None]:
    """Compute strictly historical stats at `cutoff` applying point-in-time reversals."""
    entries = debts_by_customer.get((shop_ref, customer_ref))
    if not entries:
        return 0, None, None

    settled_count = 0
    late_count = 0
    on_time_count = 0

    for d_row in entries:
        prev_debt_id = str(d_row["debt_id"])
        if prev_debt_id == target_debt_id:
            continue
        if prev_debt_id in ambiguous_debt_ids:
            continue

        prev_status = str(d_row["status"])
        if status_history_by_debt is not None:
            reconstructed = reconstruct_status_at_cutoff(
                status_history_by_debt.get(prev_debt_id), cutoff
            )
            if reconstructed is None:
                continue
            prev_status = reconstructed
        if prev_status in EXCLUDED_DEBT_STATUSES:
            continue

        raw_settled_src = d_row.get("settled_at_source", None)
        if (
            feature_policy != "legacy_reporting"
            and raw_settled_src is not None
            and not pd.isna(raw_settled_src)
            and str(raw_settled_src).strip().lower() == "unknown"
        ):
            continue

        completed = completed_by_debt.get(prev_debt_id)
        settlement_at: pd.Timestamp | None = None
        known_at: pd.Timestamp | None = None

        if completed is not None and not completed.empty:
            if feature_policy != "legacy_reporting" and not all(
                is_payment_provenance_allowed(p_row, feature_policy)
                for _, p_row in completed.iterrows()
            ):
                continue

            sort_cols = ["_effective_ts"]
            if "payment_id" in completed.columns:
                sort_cols.append("payment_id")
            ordered = completed.sort_values(sort_cols, kind="mergesort")

            debt_paise = to_paise(d_row["amount"])
            cumulative = 0
            latest_recorded = (
                pd.Timestamp(d_row["settled_recorded_at"])
                if pd.notna(d_row.get("settled_recorded_at", pd.NaT))
                else None
            )
            skip_debt = False
            for _, p_row in ordered.iterrows():
                pid = str(p_row["payment_id"])
                eff_paise, rev_created, rev_eff, rev_err = (
                    _compute_effective_payment_paise_at_cutoff(
                        p_row,
                        reversals_by_payment.get(pid),
                        cutoff,
                        feature_policy,
                    )
                )
                if rev_err is not None:
                    skip_debt = True
                    break
                if eff_paise is None or eff_paise == 0:
                    continue
                cumulative += eff_paise
                p_rec = pd.Timestamp(p_row["created_at"])
                if latest_recorded is None or p_rec > latest_recorded:
                    latest_recorded = p_rec
                if rev_created is not None and (
                    latest_recorded is None or rev_created > latest_recorded
                ):
                    latest_recorded = rev_created
                if cumulative >= debt_paise:
                    p_eff = pd.Timestamp(p_row["_effective_ts"])
                    settlement_at = (
                        max(p_eff, rev_eff) if rev_eff is not None else p_eff
                    )
                    known_at = (
                        max(settlement_at, latest_recorded)
                        if latest_recorded is not None
                        else settlement_at
                    )
                    break
            if skip_debt:
                continue
        elif prev_status == "settled" and pd.notna(d_row.get("settled_at", pd.NaT)):
            if feature_policy != "legacy_reporting":
                if not is_settlement_provenance_allowed(d_row, feature_policy):
                    continue
                if pd.isna(d_row.get("settled_recorded_at", pd.NaT)):
                    continue
            settlement_at = pd.Timestamp(d_row["settled_at"])
            known_at = _resolve_settlement_known_at(
                d_row, pd.DataFrame(), settlement_at
            )

        if settlement_at is None or known_at is None:
            continue
        if settlement_at >= cutoff or known_at >= cutoff:
            continue

        deadline = compute_repayment_deadline(
            d_row["due_date"], grace_days=grace_days, timezone_name=timezone_name
        )
        settled_count += 1
        if settlement_at > deadline:
            late_count += 1
        else:
            on_time_count += 1

    if settled_count == 0:
        return 0, None, None
    return (
        settled_count,
        round(late_count / settled_count, 6),
        round(on_time_count / settled_count, 6),
    )


def build_feature_dataset(
    debts_df: pd.DataFrame,
    payments_df: pd.DataFrame | None,
    as_of_date: object,
    *,
    grace_days: int = 0,
    default_cutoff: object | None = None,
    include_labels: bool = True,
    timezone_name: str = DEFAULT_TIMEZONE,
    feature_policy: str = "strict",
    status_history_by_debt: dict[str, list[dict[str, object]]] | None = None,
    reversals_df: pd.DataFrame | None = None,
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Build point-in-time feature rows and optional binary labels.

    Returns `(features_df, excluded_df)` where `excluded_df` transparently
    records every excluded debt (`pending_confirmation`, `cancelled`,
    `disputed`, `right_censored`, `unverified_payment_provenance`,
    `unknown_settlement_timing`, or `missing_status_history`).
    """
    grace = validate_grace_days(grace_days)
    policy = validate_feature_policy(feature_policy)
    validate_timezone_name(timezone_name)
    as_of = to_utc_timestamp(as_of_date, "as_of_date")
    fallback_cutoff = (
        to_utc_timestamp(default_cutoff, "default_cutoff")
        if default_cutoff is not None
        else None
    )

    debts = validate_debts_df(debts_df)
    if payments_df is None or len(payments_df) == 0:
        payments = pd.DataFrame(
            columns=[
                "payment_id",
                "debt_id",
                "shop_ref",
                "customer_ref",
                "amount",
                "payment_method",
                "status",
                "created_at",
                "paid_at",
                "paid_at_source",
            ]
        )
    else:
        payments = validate_payments_df(payments_df)

    _validate_debt_payment_relationships(debts, payments)

    if reversals_df is None or len(reversals_df) == 0:
        reversals = pd.DataFrame(
            columns=[
                "reversal_id",
                "payment_id",
                "debt_id",
                "shop_ref",
                "customer_ref",
                "amount",
                "effective_at",
                "effective_at_source",
                "created_at",
            ]
        )
    else:
        reversals = validate_reversals_df(reversals_df)
    _validate_reversal_relationships(payments, reversals)

    reversals_by_payment: dict[str, pd.DataFrame] = {}
    reversals_by_debt: dict[str, pd.DataFrame] = {}
    if not reversals.empty:
        for pid, group in reversals.groupby("payment_id", sort=False):
            reversals_by_payment[str(pid)] = group
        for did, group in reversals.groupby("debt_id", sort=False):
            reversals_by_debt[str(did)] = group

    completed_by_debt: dict[str, pd.DataFrame] = {}
    payments_by_debt: dict[str, pd.DataFrame] = {}
    ambiguous_debt_ids: set[str] = set()
    if not payments.empty:
        for debt_id, group in payments.groupby("debt_id", sort=False):
            did_str = str(debt_id)
            payments_by_debt[did_str] = group
            completed = group[group["status"] == "completed"].copy()
            if not completed.empty:
                completed["_effective_ts"] = completed.apply(
                    effective_payment_timestamp, axis=1
                )
                completed_by_debt[did_str] = completed
            if policy != "legacy_reporting":
                legacy_rev = group[group["status"] == "reversed"]
                if not legacy_rev.empty and any(
                    str(pid) not in reversals_by_payment
                    for pid in legacy_rev["payment_id"].astype(str)
                ):
                    ambiguous_debt_ids.add(did_str)

    debts_by_customer: dict[tuple[str, str], list[pd.Series]] = {}
    for _, d_row in debts.iterrows():
        key = (str(d_row["shop_ref"]), str(d_row["customer_ref"]))
        debts_by_customer.setdefault(key, []).append(d_row)

    # Fast path preserved when no reversals are present
    use_reversal_history = not reversals.empty or bool(ambiguous_debt_ids)
    history_index = (
        None
        if use_reversal_history
        else _precompute_settled_history_index(
            debts,
            completed_by_debt,
            as_of=as_of,
            grace_days=grace,
            timezone_name=timezone_name,
            feature_policy=policy,
            status_history_by_debt=status_history_by_debt,
        )
    )

    feature_rows: list[dict[str, object]] = []
    excluded_rows: list[dict[str, object]] = []

    for _, debt in debts.iterrows():
        debt_id = str(debt["debt_id"])
        status = str(debt["status"])
        created_at = pd.Timestamp(debt["created_at"])
        due_date = pd.Timestamp(debt["due_date"])
        cutoff = _resolve_cutoff(debt, fallback_cutoff)

        if cutoff < created_at:
            raise DatasetValidationError(
                f"Debt '{debt_id}': prediction_cutoff_at cannot precede created_at"
            )
        if cutoff > as_of:
            raise DatasetValidationError(
                f"Debt '{debt_id}': prediction_cutoff_at cannot be after as_of_date"
            )

        effective_status = status
        if status_history_by_debt is not None:
            reconstructed = reconstruct_status_at_cutoff(
                status_history_by_debt.get(debt_id), cutoff
            )
            if reconstructed is None:
                excluded_rows.append(
                    {
                        "debt_id": debt_id,
                        "shop_ref": debt["shop_ref"],
                        "customer_ref": debt["customer_ref"],
                        "status": status,
                        "prediction_cutoff_at": cutoff,
                        "exclusion_reason": "missing_status_history",
                    }
                )
                continue
            effective_status = reconstructed

        debt_payments = payments_by_debt.get(debt_id, pd.DataFrame())
        debt_reversals = reversals_by_debt.get(debt_id)
        if debt_id in ambiguous_debt_ids and policy != "legacy_reporting":
            excluded_rows.append(
                {
                    "debt_id": debt_id,
                    "shop_ref": debt["shop_ref"],
                    "customer_ref": debt["customer_ref"],
                    "status": effective_status,
                    "prediction_cutoff_at": cutoff,
                    "exclusion_reason": "legacy_reversed_payment",
                }
            )
            continue

        label_result = None
        if include_labels:
            label_result = label_debt(
                debt,
                debt_payments,
                as_of_date=as_of,
                grace_days=grace,
                timezone_name=timezone_name,
                feature_policy=policy,
                status_at_cutoff=effective_status,
                debt_reversals=debt_reversals,
            )
            if label_result.late_repayment is None:
                excluded_rows.append(
                    {
                        "debt_id": debt_id,
                        "shop_ref": debt["shop_ref"],
                        "customer_ref": debt["customer_ref"],
                        "status": effective_status,
                        "prediction_cutoff_at": cutoff,
                        "exclusion_reason": label_result.exclusion_reason,
                    }
                )
                continue
        elif effective_status in EXCLUDED_DEBT_STATUSES:
            excluded_rows.append(
                {
                    "debt_id": debt_id,
                    "shop_ref": debt["shop_ref"],
                    "customer_ref": debt["customer_ref"],
                    "status": effective_status,
                    "prediction_cutoff_at": cutoff,
                    "exclusion_reason": effective_status,
                }
            )
            continue

        # Use confirmed_at as term start only if confirmation already happened by cutoff.
        confirmed_at = debt.get("confirmed_at", pd.NaT)
        term_start = (
            pd.Timestamp(confirmed_at)
            if pd.notna(confirmed_at) and pd.Timestamp(confirmed_at) <= cutoff
            else created_at
        )
        term_days = max(0.0, (due_date - term_start).total_seconds() / 86400.0)
        days_until_due = (due_date - cutoff).total_seconds() / 86400.0

        # Feature availability: include ONLY completed payments already
        # RECORDED in Smart Khata by cutoff (`created_at <= cutoff`) AND whose
        # timestamp provenance is allowed by `feature_policy`.
        completed = completed_by_debt.get(debt_id)
        if completed is not None and not completed.empty:
            as_of_cutoff_payments = completed[completed["created_at"] <= cutoff]
        else:
            as_of_cutoff_payments = pd.DataFrame(
                columns=["payment_id", "amount", "created_at", "_effective_ts"]
            )

        if not as_of_cutoff_payments.empty and policy != "legacy_reporting":
            if not all(
                is_payment_provenance_allowed(p_row, policy)
                for _, p_row in as_of_cutoff_payments.iterrows()
            ):
                excluded_rows.append(
                    {
                        "debt_id": debt_id,
                        "shop_ref": debt["shop_ref"],
                        "customer_ref": debt["customer_ref"],
                        "status": effective_status,
                        "prediction_cutoff_at": cutoff,
                        "exclusion_reason": "unverified_payment_provenance",
                    }
                )
                continue

        debt_paise = to_paise(debt["amount"])
        effective_payment_count = 0
        paid_paise = 0
        reversal_prov_err: str | None = None
        if not as_of_cutoff_payments.empty:
            for _, p_row in as_of_cutoff_payments.iterrows():
                pid = str(p_row["payment_id"])
                eff_paise, _, _, rev_err = _compute_effective_payment_paise_at_cutoff(
                    p_row,
                    reversals_by_payment.get(pid),
                    cutoff,
                    policy,
                )
                if rev_err is not None:
                    reversal_prov_err = rev_err
                    break
                if eff_paise is not None and eff_paise > 0:
                    effective_payment_count += 1
                    paid_paise += eff_paise

        if reversal_prov_err is not None:
            excluded_rows.append(
                {
                    "debt_id": debt_id,
                    "shop_ref": debt["shop_ref"],
                    "customer_ref": debt["customer_ref"],
                    "status": effective_status,
                    "prediction_cutoff_at": cutoff,
                    "exclusion_reason": reversal_prov_err,
                }
            )
            continue

        outstanding_paise = debt_paise - paid_paise
        repayment_ratio = paid_paise / debt_paise if debt_paise > 0 else 0.0

        if history_index is not None:
            prev_count, prev_late_rate, prev_on_time_rate = (
                _compute_prior_customer_history_fast(
                    shop_ref=str(debt["shop_ref"]),
                    customer_ref=str(debt["customer_ref"]),
                    target_debt_id=debt_id,
                    cutoff=cutoff,
                    history_index=history_index,
                )
            )
        else:
            prev_count, prev_late_rate, prev_on_time_rate = (
                _compute_prior_customer_history_at_cutoff(
                    debts_by_customer=debts_by_customer,
                    completed_by_debt=completed_by_debt,
                    reversals_by_payment=reversals_by_payment,
                    ambiguous_debt_ids=ambiguous_debt_ids,
                    shop_ref=str(debt["shop_ref"]),
                    customer_ref=str(debt["customer_ref"]),
                    target_debt_id=debt_id,
                    cutoff=cutoff,
                    grace_days=grace,
                    timezone_name=timezone_name,
                    feature_policy=policy,
                    status_history_by_debt=status_history_by_debt,
                )
            )

        row: dict[str, object] = {
            "debt_id": debt_id,
            "shop_ref": debt["shop_ref"],
            "customer_ref": debt["customer_ref"],
            "created_at": created_at,
            "due_date": due_date,
            "prediction_cutoff_at": cutoff,
            "debt_amount": _from_paise(debt_paise),
            "repayment_term_days": round(term_days, 4),
            "payment_count_at_cutoff": int(effective_payment_count),
            "amount_paid_at_cutoff": _from_paise(paid_paise),
            "outstanding_balance_at_cutoff": _from_paise(outstanding_paise),
            "repayment_ratio_at_cutoff": round(repayment_ratio, 6),
            "days_until_due": round(days_until_due, 4),
            "previous_settled_debt_count": prev_count,
            "previous_late_repayment_rate": prev_late_rate,
            "previous_on_time_repayment_rate": prev_on_time_rate,
        }
        if include_labels and label_result is not None:
            row[TARGET_COLUMN] = int(label_result.late_repayment)

        feature_rows.append(row)

    base_columns = [
        "debt_id",
        "shop_ref",
        "customer_ref",
        "created_at",
        "due_date",
        "prediction_cutoff_at",
        *FEATURE_COLUMNS,
    ]
    if include_labels:
        base_columns.append(TARGET_COLUMN)

    features_df = pd.DataFrame(feature_rows, columns=base_columns)
    excluded_df = pd.DataFrame(
        excluded_rows,
        columns=[
            "debt_id",
            "shop_ref",
            "customer_ref",
            "status",
            "prediction_cutoff_at",
            "exclusion_reason",
        ],
    )
    return features_df, excluded_df
