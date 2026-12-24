"""Strict chronological train / validation / test splitting with label-maturity purge.

Ensures:
- Strictly chronological ordering by `prediction_cutoff_at` (tie-broken by
  `created_at`, `debt_id`).
- No future record enters training or validation relative to later splits.
- No `debt_id` appears across multiple splits.
- When `outcome_known_at_map` is provided (Phase 6B.6):
  - Training rows must satisfy `outcome_known_at <= val_start_cutoff`.
  - Validation rows must satisfy `outcome_known_at <= test_start_cutoff`.
  - Test rows must satisfy `outcome_known_at <= evaluation_as_of_date` (when provided).
- Every split contains both target classes (`0` and `1`), raising a clear
  `ValueError` otherwise instead of silently weakening temporal rules.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import pandas as pd

from .labeling import (
    DEFAULT_TIMEZONE,
    TARGET_COLUMN,
    compute_repayment_deadline,
    effective_payment_timestamp,
    resolve_settlement_timestamp,
    to_paise,
    to_utc_timestamp,
)


@dataclass(frozen=True)
class TimeSplitResult:
    train_df: pd.DataFrame
    val_df: pd.DataFrame
    test_df: pd.DataFrame
    summary: dict[str, Any]


def compute_outcome_known_at_map(
    debts_df: pd.DataFrame,
    payments_df: pd.DataFrame | None,
    as_of_date: object,
    *,
    grace_days: int = 0,
    timezone_name: str = DEFAULT_TIMEZONE,
) -> dict[str, pd.Timestamp]:
    """Compute the earliest UTC timestamp at which each debt's final outcome is known.

    - Settled debt: `max(settlement_at, latest contributing payment created_at)`
      (both actually settled AND recorded in Smart Khata).
    - Unresolved overdue debt: `deadline_at` (end of `due_date + grace_days` in
      `timezone_name`, converted to UTC).
    """
    as_of = to_utc_timestamp(as_of_date, "as_of_date")
    comp_by_debt: dict[str, pd.DataFrame] = {}
    if payments_df is not None and not payments_df.empty:
        completed = payments_df[payments_df["status"] == "completed"].copy()
        if not completed.empty:
            completed["created_at"] = pd.to_datetime(completed["created_at"], utc=True)
            completed["_effective_ts"] = completed.apply(
                effective_payment_timestamp, axis=1
            )
            for did, grp in completed.groupby("debt_id", sort=False):
                comp_by_debt[str(did)] = grp

    empty_comp = pd.DataFrame(
        columns=["payment_id", "amount", "created_at", "_effective_ts"]
    )
    known_map: dict[str, pd.Timestamp] = {}

    for _, debt in debts_df.iterrows():
        did = str(debt["debt_id"])
        d_comp = comp_by_debt.get(did, empty_comp)
        deadline = compute_repayment_deadline(
            debt["due_date"], grace_days=grace_days, timezone_name=timezone_name
        )
        settlement_at = resolve_settlement_timestamp(debt, d_comp, up_to=as_of)
        if settlement_at is not None:
            latest_recorded = settlement_at
            settled_recorded_at = debt.get("settled_recorded_at", pd.NaT)
            if pd.notna(settled_recorded_at):
                sr_ts = pd.Timestamp(settled_recorded_at)
                if sr_ts > latest_recorded:
                    latest_recorded = sr_ts
            if not d_comp.empty:
                sort_cols = ["_effective_ts"]
                if "payment_id" in d_comp.columns:
                    sort_cols.append("payment_id")
                ordered = d_comp.sort_values(sort_cols, kind="mergesort")
                debt_paise = to_paise(debt["amount"])
                cumulative = 0
                for _, p_row in ordered.iterrows():
                    cumulative += to_paise(p_row["amount"])
                    rec = pd.Timestamp(p_row["created_at"])
                    if rec > latest_recorded:
                        latest_recorded = rec
                    if cumulative >= debt_paise:
                        break
            known_map[did] = latest_recorded
        else:
            known_map[did] = deadline

    return known_map


def _split_stats(
    df: pd.DataFrame,
    target_col: str,
    known_map: dict[str, pd.Timestamp] | None = None,
) -> dict[str, Any]:
    counts = df[target_col].value_counts().sort_index().to_dict()
    n = len(df)
    pos = int(counts.get(1, 0))
    neg = int(counts.get(0, 0))
    max_known = None
    if known_map is not None and n > 0:
        max_known = max(known_map[str(did)] for did in df["debt_id"]).isoformat()
    return {
        "count": int(n),
        "class_0_on_time": neg,
        "class_1_late": pos,
        "late_rate": round(pos / n, 4) if n > 0 else None,
        "min_cutoff_at": pd.Timestamp(df["prediction_cutoff_at"].min()).isoformat()
        if n > 0
        else None,
        "max_cutoff_at": pd.Timestamp(df["prediction_cutoff_at"].max()).isoformat()
        if n > 0
        else None,
        "max_outcome_known_at": max_known,
        "distinct_customers": int(df["customer_ref"].nunique())
        if "customer_ref" in df.columns
        else None,
        "distinct_shops": int(df["shop_ref"].nunique())
        if "shop_ref" in df.columns
        else None,
    }


def chronological_train_val_test_split(
    df: pd.DataFrame,
    *,
    train_frac: float = 0.60,
    val_frac: float = 0.20,
    target_col: str = TARGET_COLUMN,
    outcome_known_at_map: dict[str, pd.Timestamp] | None = None,
    evaluation_as_of_date: object | None = None,
) -> TimeSplitResult:
    """Split a validated repayment dataset chronologically with optional label-maturity purging."""
    if train_frac <= 0 or val_frac <= 0 or (train_frac + val_frac) >= 1.0:
        raise ValueError(
            "train_frac and val_frac must be positive and sum to strictly less than 1.0"
        )
    if df.empty or len(df) < 12:
        raise ValueError(
            f"Dataset too small ({len(df)} rows) for a reliable chronological 3-way split"
        )
    for col in ("debt_id", "prediction_cutoff_at", "created_at", target_col):
        if col not in df.columns:
            raise ValueError(f"Missing required column for chronological split: '{col}'")

    ordered = df.copy()
    ordered["prediction_cutoff_at"] = pd.to_datetime(
        ordered["prediction_cutoff_at"], utc=True
    )
    ordered["created_at"] = pd.to_datetime(ordered["created_at"], utc=True)
    ordered = ordered.sort_values(
        ["prediction_cutoff_at", "created_at", "debt_id"], kind="mergesort"
    ).reset_index(drop=True)

    if ordered["debt_id"].duplicated().any():
        raise ValueError("Duplicate debt_id detected before chronological splitting")

    n = len(ordered)
    train_end = int(round(n * train_frac))
    val_end = int(round(n * (train_frac + val_frac)))

    while (
        train_end < val_end - 1
        and ordered.loc[train_end - 1, "prediction_cutoff_at"]
        == ordered.loc[train_end, "prediction_cutoff_at"]
    ):
        train_end += 1
    while (
        val_end < n - 1
        and ordered.loc[val_end - 1, "prediction_cutoff_at"]
        == ordered.loc[val_end, "prediction_cutoff_at"]
    ):
        val_end += 1

    raw_train = ordered.iloc[:train_end].copy().reset_index(drop=True)
    raw_val = ordered.iloc[train_end:val_end].copy().reset_index(drop=True)
    raw_test = ordered.iloc[val_end:].copy().reset_index(drop=True)

    if raw_train.empty or raw_val.empty or raw_test.empty:
        raise ValueError(
            "Chronological split produced an empty split; adjust dataset size or fractions"
        )

    raw_split_stats = {
        "train": _split_stats(raw_train, target_col, outcome_known_at_map),
        "validation": _split_stats(raw_val, target_col, outcome_known_at_map),
        "test": _split_stats(raw_test, target_col, outcome_known_at_map),
    }

    purged_counts = {
        "train_purged": 0,
        "validation_purged": 0,
        "test_purged": 0,
        "total_purged": 0,
    }
    purged_ids: dict[str, list[str]] = {
        "train": [],
        "validation": [],
        "test": [],
    }

    eval_as_of = (
        to_utc_timestamp(evaluation_as_of_date, "evaluation_as_of_date")
        if evaluation_as_of_date is not None
        else None
    )

    train_mature_ok = None
    val_mature_ok = None
    test_mature_ok = None

    if outcome_known_at_map is not None:
        missing_ids = [
            str(did)
            for did in ordered["debt_id"]
            if str(did) not in outcome_known_at_map
        ]
        if missing_ids:
            raise ValueError(
                f"outcome_known_at_map is missing {len(missing_ids)} debt_id(s), "
                f"e.g. '{missing_ids[0]}'"
            )

        val_start_cutoff = raw_val["prediction_cutoff_at"].min()
        test_start_cutoff = raw_test["prediction_cutoff_at"].min()

        train_mask = raw_train["debt_id"].map(
            lambda did: outcome_known_at_map[str(did)] <= val_start_cutoff
        )
        val_mask = raw_val["debt_id"].map(
            lambda did: outcome_known_at_map[str(did)] <= test_start_cutoff
        )
        if eval_as_of is not None:
            test_mask = raw_test["debt_id"].map(
                lambda did: outcome_known_at_map[str(did)] <= eval_as_of
            )
        else:
            test_mask = pd.Series([True] * len(raw_test), index=raw_test.index)

        purged_ids["train"] = raw_train.loc[~train_mask, "debt_id"].astype(str).tolist()
        purged_ids["validation"] = raw_val.loc[~val_mask, "debt_id"].astype(str).tolist()
        purged_ids["test"] = raw_test.loc[~test_mask, "debt_id"].astype(str).tolist()

        train_df = raw_train.loc[train_mask].copy().reset_index(drop=True)
        val_df = raw_val.loc[val_mask].copy().reset_index(drop=True)
        test_df = raw_test.loc[test_mask].copy().reset_index(drop=True)

        purged_counts = {
            "train_purged": len(purged_ids["train"]),
            "validation_purged": len(purged_ids["validation"]),
            "test_purged": len(purged_ids["test"]),
            "total_purged": (
                len(purged_ids["train"])
                + len(purged_ids["validation"])
                + len(purged_ids["test"])
            ),
        }

        if train_df.empty or val_df.empty or test_df.empty:
            raise ValueError(
                "Label-maturity purging produced an empty split. "
                "Do not weaken temporal rules; supply a wider date range."
            )

        train_mature_ok = bool(
            all(outcome_known_at_map[str(d)] <= val_df["prediction_cutoff_at"].min() for d in train_df["debt_id"])
        )
        val_mature_ok = bool(
            all(outcome_known_at_map[str(d)] <= test_df["prediction_cutoff_at"].min() for d in val_df["debt_id"])
        )
        test_mature_ok = (
            bool(all(outcome_known_at_map[str(d)] <= eval_as_of for d in test_df["debt_id"]))
            if eval_as_of is not None
            else None
        )
    else:
        train_df, val_df, test_df = raw_train, raw_val, raw_test

    # Hard verification: zero debt overlap across splits
    ids_train = set(train_df["debt_id"])
    ids_val = set(val_df["debt_id"])
    ids_test = set(test_df["debt_id"])
    if (ids_train & ids_val) or (ids_train & ids_test) or (ids_val & ids_test):
        raise ValueError("Split integrity failure: same debt_id appears in multiple splits")

    # Hard verification: chronological monotonicity
    if train_df["prediction_cutoff_at"].max() > val_df["prediction_cutoff_at"].min():
        raise ValueError("Chronological integrity failure: train cutoff exceeds val cutoff")
    if val_df["prediction_cutoff_at"].max() > test_df["prediction_cutoff_at"].min():
        raise ValueError("Chronological integrity failure: val cutoff exceeds test cutoff")

    # Hard verification: both classes represented in each retained split
    for name, part in (("train", train_df), ("validation", val_df), ("test", test_df)):
        classes = set(part[target_col].unique().tolist())
        if not {0, 1}.issubset(classes):
            raise ValueError(
                f"Chronological {name} split does not contain both classes (found: {sorted(classes)}). "
                "Generate more balanced data or review the date range rather than weakening temporal rules."
            )

    summary: dict[str, Any] = {
        "strategy": (
            "chronological_by_prediction_cutoff_at_with_label_maturity_purge"
            if outcome_known_at_map is not None
            else "chronological_by_prediction_cutoff_at"
        ),
        "total_rows_before_purge": int(n),
        "total_rows": int(len(train_df) + len(val_df) + len(test_df)),
        "target_fractions": {
            "train": train_frac,
            "validation": val_frac,
            "test": round(1.0 - train_frac - val_frac, 4),
        },
        "raw_splits": raw_split_stats,
        "purged_counts": purged_counts,
        "splits": {
            "train": _split_stats(train_df, target_col, outcome_known_at_map),
            "validation": _split_stats(val_df, target_col, outcome_known_at_map),
            "test": _split_stats(test_df, target_col, outcome_known_at_map),
        },
        "integrity_checks": {
            "disjoint_debt_ids": True,
            "train_max_le_val_min_cutoff": bool(
                train_df["prediction_cutoff_at"].max()
                <= val_df["prediction_cutoff_at"].min()
            ),
            "val_max_le_test_min_cutoff": bool(
                val_df["prediction_cutoff_at"].max()
                <= test_df["prediction_cutoff_at"].min()
            ),
            "all_splits_have_both_classes": True,
            "train_labels_mature_by_val_start": train_mature_ok,
            "val_labels_mature_by_test_start": val_mature_ok,
            "test_labels_mature_by_as_of": test_mature_ok,
        },
    }

    if "customer_ref" in ordered.columns:
        c_train = set(train_df["customer_ref"])
        c_val = set(val_df["customer_ref"])
        c_test = set(test_df["customer_ref"])
        summary["customer_overlap_note"] = {
            "train_and_val_shared_customers": len(c_train & c_val),
            "train_and_test_shared_customers": len(c_train & c_test),
            "unseen_customers_in_test": len(c_test - c_train - c_val),
            "interpretation": (
                "Longitudinal retail-credit customers naturally recur across time periods; "
                "this measures future-debt prediction for mostly existing customers."
            ),
        }

    return TimeSplitResult(
        train_df=train_df, val_df=val_df, test_df=test_df, summary=summary
    )
