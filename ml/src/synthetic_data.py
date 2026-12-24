"""Reproducible synthetic dataset generator for offline Phase 6B experimentation.

IMPORTANT:
- Generates 100% ARTIFICIAL retail-credit debt and payment records.
- Never accesses MongoDB or real Smart Khata customer/shop data.
- Contains NO PII (only synthetic IDs like `SYN-SHOP-001`, `SYN-CUST-0001`).
- Latent simulation parameters (customer archetype, hidden propensity) are NEVER
  written to output CSVs or passed as model features.
- Synthetic relationships DO NOT represent real Smart Khata customer behavior.
"""

from __future__ import annotations

from datetime import timedelta
import math
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .features import build_feature_dataset
from .labeling import DEFAULT_TIMEZONE
from .validation import (
    load_and_validate_debts_csv,
    load_and_validate_payments_csv,
    validate_training_dataset_df,
)

DEFAULT_SEED = 42
DEFAULT_NUM_SHOPS = 20
DEFAULT_CUSTOMERS_PER_SHOP = 9
DEFAULT_AS_OF_DATE = "2026-08-31T23:59:59Z"
DEFAULT_OUTPUT_DIR = Path(__file__).resolve().parent.parent / "data" / "synthetic"

_SIMULATION_START = pd.Timestamp("2025-01-01T00:00:00Z")
_SIMULATION_END = pd.Timestamp("2026-06-30T23:59:59Z")
_PAYMENT_METHODS = ("cash", "upi", "bank_transfer", "other")
_METHOD_PROBS = (0.45, 0.40, 0.10, 0.05)
_TERM_CHOICES = (7, 10, 14, 15, 21, 30, 45, 60)

# Hidden behavioral archetypes (used strictly inside simulator, never exported).
_ARCHETYPES: tuple[dict[str, Any], ...] = (
    {"name": "reliable", "weight": 0.42, "base_logit": -1.75, "advance_prob": 0.68},
    {"name": "moderate", "weight": 0.33, "base_logit": -0.25, "advance_prob": 0.40},
    {"name": "delayed", "weight": 0.25, "base_logit": 1.15, "advance_prob": 0.18},
)


def _sigmoid(x: float) -> float:
    return 1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, x))))


def _to_inr(paise: int) -> float:
    return round(paise / 100.0, 2)


def generate_synthetic_ledgers(
    *,
    seed: int = DEFAULT_SEED,
    num_shops: int = DEFAULT_NUM_SHOPS,
    customers_per_shop: int = DEFAULT_CUSTOMERS_PER_SHOP,
    as_of_date: str = DEFAULT_AS_OF_DATE,
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Generate artificial `debts` and `payments` DataFrames matching Phase 6A.2 schemas."""
    rng = np.random.default_rng(seed)
    as_of = pd.Timestamp(as_of_date)
    if as_of.tzinfo is None:
        as_of = as_of.tz_localize("UTC")

    arch_weights = np.array([a["weight"] for a in _ARCHETYPES], dtype=float)
    arch_weights /= arch_weights.sum()

    debt_rows: list[dict[str, Any]] = []
    payment_rows: list[dict[str, Any]] = []
    debt_seq = 0
    pay_seq = 0
    cust_seq = 0

    for shop_idx in range(1, num_shops + 1):
        shop_ref = f"SYN-SHOP-{shop_idx:03d}"

        for _ in range(customers_per_shop):
            cust_seq += 1
            customer_ref = f"SYN-CUST-{cust_seq:04d}"
            arch = _ARCHETYPES[int(rng.choice(len(_ARCHETYPES), p=arch_weights))]
            # Mild unobserved customer heterogeneity within archetype
            cust_propensity = arch["base_logit"] + float(rng.normal(0.0, 0.35))

            # Each customer takes 6 to 14 chronological credit transactions over 18 months
            num_debts = int(rng.integers(6, 15))
            cursor = _SIMULATION_START + timedelta(
                days=int(rng.integers(0, 60)),
                hours=int(rng.integers(8, 19)),
            )

            # Track realized past lateness internally only for realistic longitudinal correlation
            past_settled = 0
            past_late = 0

            for _d in range(num_debts):
                if cursor > _SIMULATION_END:
                    break

                debt_seq += 1
                debt_id = f"SYN-DEBT-{debt_seq:05d}"

                # Realistic retail credit size in INR (200 to 25,000), exact to whole rupees
                raw_amount = float(np.exp(rng.normal(7.6, 0.85)))
                amount_rupees = float(
                    max(200, min(25000, round(raw_amount / 10.0) * 10))
                )
                amount_paise = int(round(amount_rupees * 100))

                term_days = int(rng.choice(_TERM_CHOICES))
                created_at = cursor
                due_date_day = (created_at + timedelta(days=term_days)).normalize()
                # Date-only midnight UTC representation matching Smart Khata MongoDB storage
                due_date = due_date_day.tz_convert("UTC")

                confirm_lag_hours = float(rng.uniform(0.1, 8.0))
                confirmed_at = created_at + timedelta(hours=confirm_lag_hours)

                # Prediction cutoff sits mid-term (25%–60% of term elapsed)
                cutoff_frac = float(rng.uniform(0.25, 0.60))
                prediction_cutoff_at = confirmed_at + timedelta(
                    seconds=max(
                        3600.0,
                        (due_date - confirmed_at).total_seconds() * cutoff_frac,
                    )
                )
                if prediction_cutoff_at > due_date - timedelta(hours=6):
                    prediction_cutoff_at = max(
                        created_at + timedelta(minutes=30),
                        due_date - timedelta(hours=6),
                    )
                if prediction_cutoff_at > as_of:
                    break

                # Assign small realistic rates of excluded statuses
                status_draw = float(rng.random())
                if status_draw < 0.03:
                    debt_rows.append(
                        {
                            "debt_id": debt_id,
                            "shop_ref": shop_ref,
                            "customer_ref": customer_ref,
                            "amount": f"{amount_rupees:.2f}",
                            "status": "pending_confirmation",
                            "created_at": created_at.isoformat(),
                            "confirmed_at": "",
                            "due_date": due_date.date().isoformat(),
                            "settled_at": "",
                            "prediction_cutoff_at": prediction_cutoff_at.isoformat(),
                        }
                    )
                    cursor += timedelta(days=int(rng.integers(14, 40)))
                    continue

                if status_draw < 0.055:
                    debt_rows.append(
                        {
                            "debt_id": debt_id,
                            "shop_ref": shop_ref,
                            "customer_ref": customer_ref,
                            "amount": f"{amount_rupees:.2f}",
                            "status": "cancelled",
                            "created_at": created_at.isoformat(),
                            "confirmed_at": "",
                            "due_date": due_date.date().isoformat(),
                            "settled_at": "",
                            "prediction_cutoff_at": prediction_cutoff_at.isoformat(),
                        }
                    )
                    cursor += timedelta(days=int(rng.integers(14, 40)))
                    continue

                if status_draw < 0.08:
                    debt_rows.append(
                        {
                            "debt_id": debt_id,
                            "shop_ref": shop_ref,
                            "customer_ref": customer_ref,
                            "amount": f"{amount_rupees:.2f}",
                            "status": "disputed",
                            "created_at": created_at.isoformat(),
                            "confirmed_at": confirmed_at.isoformat(),
                            "due_date": due_date.date().isoformat(),
                            "settled_at": "",
                            "prediction_cutoff_at": prediction_cutoff_at.isoformat(),
                        }
                    )
                    cursor += timedelta(days=int(rng.integers(18, 45)))
                    continue

                # Determine whether customer makes advance partial payment(s) before cutoff
                paid_paise_so_far = 0
                num_early_payments = 0
                if float(rng.random()) < arch["advance_prob"]:
                    num_early_payments = 1 if float(rng.random()) < 0.72 else 2
                    target_early_frac = float(rng.uniform(0.15, 0.70))
                    total_early_paise = int(
                        round((amount_paise * target_early_frac) / 100.0) * 100
                    )
                    total_early_paise = max(
                        100, min(amount_paise - 100, total_early_paise)
                    )
                    if num_early_payments == 1:
                        splits = [total_early_paise]
                    else:
                        first = int(round(total_early_paise * float(rng.uniform(0.35, 0.65)) / 100.0) * 100)
                        first = max(100, min(total_early_paise - 100, first))
                        splits = [first, total_early_paise - first]

                    span_secs = max(
                        60.0, (prediction_cutoff_at - confirmed_at).total_seconds()
                    )
                    early_offsets = sorted(
                        float(rng.uniform(0.10, 0.95)) * span_secs
                        for _ in range(len(splits))
                    )
                    for offset_s, pay_paise in zip(early_offsets, splits):
                        pay_seq += 1
                        paid_at = confirmed_at + timedelta(seconds=offset_s)
                        entry_lag_hrs = float(rng.uniform(0.0, 6.0))
                        entry_at = min(as_of, paid_at + timedelta(hours=entry_lag_hrs))
                        payment_rows.append(
                            {
                                "payment_id": f"SYN-PAY-{pay_seq:06d}",
                                "debt_id": debt_id,
                                "shop_ref": shop_ref,
                                "customer_ref": customer_ref,
                                "amount": f"{_to_inr(pay_paise):.2f}",
                                "payment_method": str(
                                    rng.choice(_PAYMENT_METHODS, p=_METHOD_PROBS)
                                ),
                                "status": "completed",
                                "created_at": entry_at.isoformat(),
                                "paid_at": paid_at.isoformat(),
                            }
                        )
                        paid_paise_so_far += pay_paise

                # Occasional reversed payment (must never count toward balances)
                if float(rng.random()) < 0.04 and paid_paise_so_far < amount_paise:
                    pay_seq += 1
                    rev_ts = confirmed_at + timedelta(
                        seconds=max(
                            60.0,
                            (prediction_cutoff_at - confirmed_at).total_seconds()
                            * float(rng.uniform(0.15, 0.85)),
                        )
                    )
                    rev_paise = max(
                        100, min(amount_paise - paid_paise_so_far, int(round(amount_paise * 0.2 / 100.0) * 100))
                    )
                    payment_rows.append(
                        {
                            "payment_id": f"SYN-PAY-{pay_seq:06d}",
                            "debt_id": debt_id,
                            "shop_ref": shop_ref,
                            "customer_ref": customer_ref,
                            "amount": f"{_to_inr(rev_paise):.2f}",
                            "payment_method": str(
                                rng.choice(_PAYMENT_METHODS, p=_METHOD_PROBS)
                            ),
                            "status": "reversed",
                            "created_at": rev_ts.isoformat(),
                            "paid_at": rev_ts.isoformat(),
                        }
                    )

                # Compute latent probability of late repayment (with realistic noise)
                early_ratio = paid_paise_so_far / amount_paise
                log_amt = math.log(amount_rupees / 2000.0)
                hist_late_effect = (
                    ((past_late / past_settled) - 0.35) * 1.45
                    if past_settled > 0
                    else 0.0
                )
                term_effect = -0.015 * (term_days - 20.0)
                logit = (
                    cust_propensity
                    + 0.48 * log_amt
                    - 1.85 * early_ratio
                    + term_effect
                    + hist_late_effect
                    + float(rng.normal(0.0, 0.55))
                )
                is_late = float(rng.random()) < _sigmoid(logit)

                remaining_paise = amount_paise - paid_paise_so_far
                # End of due date in Asia/Kolkata (UTC)
                ist_deadline_utc = (due_date + timedelta(hours=18, minutes=29, seconds=59))

                if not is_late:
                    # Settle between prediction_cutoff_at and end of due_date IST
                    min_ts = prediction_cutoff_at + timedelta(hours=1)
                    max_ts = max(min_ts + timedelta(minutes=1), ist_deadline_utc - timedelta(minutes=5))
                    if min_ts > ist_deadline_utc:
                        is_late = True
                    else:
                        settle_ts = min_ts + timedelta(
                            seconds=float(rng.uniform(0.0, (max_ts - min_ts).total_seconds()))
                        )
                        if settle_ts <= as_of:
                            pay_seq += 1
                            entry_ts = min(
                                as_of,
                                settle_ts + timedelta(hours=float(rng.uniform(0.0, 4.0))),
                            )
                            payment_rows.append(
                                {
                                    "payment_id": f"SYN-PAY-{pay_seq:06d}",
                                    "debt_id": debt_id,
                                    "shop_ref": shop_ref,
                                    "customer_ref": customer_ref,
                                    "amount": f"{_to_inr(remaining_paise):.2f}",
                                    "payment_method": str(
                                        rng.choice(_PAYMENT_METHODS, p=_METHOD_PROBS)
                                    ),
                                    "status": "completed",
                                    "created_at": entry_ts.isoformat(),
                                    "paid_at": settle_ts.isoformat(),
                                }
                            )
                            debt_status = "settled"
                            settled_at_str = settle_ts.isoformat()
                            past_settled += 1
                        else:
                            debt_status = "confirmed"
                            settled_at_str = ""
                if is_late:
                    # Either settled late (82%) or still overdue unresolved (18%)
                    if float(rng.random()) < 0.82:
                        days_late = float(rng.uniform(1.0, 28.0))
                        settle_ts = ist_deadline_utc + timedelta(days=days_late)
                        if settle_ts <= as_of:
                            pay_seq += 1
                            entry_ts = min(
                                as_of,
                                settle_ts + timedelta(hours=float(rng.uniform(0.0, 4.0))),
                            )
                            payment_rows.append(
                                {
                                    "payment_id": f"SYN-PAY-{pay_seq:06d}",
                                    "debt_id": debt_id,
                                    "shop_ref": shop_ref,
                                    "customer_ref": customer_ref,
                                    "amount": f"{_to_inr(remaining_paise):.2f}",
                                    "payment_method": str(
                                        rng.choice(_PAYMENT_METHODS, p=_METHOD_PROBS)
                                    ),
                                    "status": "completed",
                                    "created_at": entry_ts.isoformat(),
                                    "paid_at": settle_ts.isoformat(),
                                }
                            )
                            debt_status = "settled"
                            settled_at_str = settle_ts.isoformat()
                            past_settled += 1
                            past_late += 1
                        else:
                            debt_status = "confirmed"
                            settled_at_str = ""
                    else:
                        debt_status = "confirmed"
                        settled_at_str = ""

                debt_rows.append(
                    {
                        "debt_id": debt_id,
                        "shop_ref": shop_ref,
                        "customer_ref": customer_ref,
                        "amount": f"{amount_rupees:.2f}",
                        "status": debt_status,
                        "created_at": created_at.isoformat(),
                        "confirmed_at": confirmed_at.isoformat(),
                        "due_date": due_date.date().isoformat(),
                        "settled_at": settled_at_str,
                        "prediction_cutoff_at": prediction_cutoff_at.isoformat(),
                    }
                )

                # Advance cursor so debts unfold chronologically per customer
                cursor += timedelta(
                    days=int(rng.integers(max(12, int(term_days * 0.7)), max(25, term_days + 22))),
                    hours=int(rng.integers(0, 10)),
                )

    debts_df = pd.DataFrame(debt_rows).sort_values(
        ["created_at", "debt_id"], kind="mergesort"
    ).reset_index(drop=True)
    payments_df = pd.DataFrame(payment_rows).sort_values(
        ["created_at", "payment_id"], kind="mergesort"
    ).reset_index(drop=True)
    return debts_df, payments_df


def generate_and_save_synthetic_dataset(
    output_dir: str | Path = DEFAULT_OUTPUT_DIR,
    *,
    seed: int = DEFAULT_SEED,
    num_shops: int = DEFAULT_NUM_SHOPS,
    customers_per_shop: int = DEFAULT_CUSTOMERS_PER_SHOP,
    as_of_date: str = DEFAULT_AS_OF_DATE,
    grace_days: int = 0,
    timezone_name: str = DEFAULT_TIMEZONE,
) -> dict[str, Any]:
    """Generate synthetic ledgers, save CSVs, and build validated training dataset via Phase 6A.2."""
    out_path = Path(output_dir)
    out_path.mkdir(parents=True, exist_ok=True)

    debts_raw, payments_raw = generate_synthetic_ledgers(
        seed=seed,
        num_shops=num_shops,
        customers_per_shop=customers_per_shop,
        as_of_date=as_of_date,
    )

    debts_csv = out_path / "synthetic_debts.csv"
    payments_csv = out_path / "synthetic_payments.csv"
    training_csv = out_path / "synthetic_training_dataset.csv"

    debts_raw.to_csv(debts_csv, index=False)
    payments_raw.to_csv(payments_csv, index=False)

    # Run strictly through Phase 6A.2 CSV loaders, feature pipeline, and training validator.
    debts_valid = load_and_validate_debts_csv(debts_csv)
    payments_valid = load_and_validate_payments_csv(payments_csv)
    features_df, excluded_df = build_feature_dataset(
        debts_valid,
        payments_valid,
        as_of_date=as_of_date,
        grace_days=grace_days,
        timezone_name=timezone_name,
        include_labels=True,
        # Preserve Phase 6B synthetic dataset reproducibility without altering
        # existing CSVs/artifacts; real-world pipelines use strict provenance.
        feature_policy="legacy_reporting",
    )
    validated_training = validate_training_dataset_df(features_df, require_label=True)
    validated_training.to_csv(training_csv, index=False)

    exclusion_counts = (
        excluded_df["exclusion_reason"].value_counts().to_dict()
        if not excluded_df.empty
        else {}
    )
    class_counts = (
        validated_training["late_repayment"].value_counts().sort_index().to_dict()
    )

    return {
        "synthetic": True,
        "seed": seed,
        "as_of_date": as_of_date,
        "grace_days": grace_days,
        "timezone_name": timezone_name,
        "files": {
            "debts_csv": str(debts_csv),
            "payments_csv": str(payments_csv),
            "training_csv": str(training_csv),
        },
        "total_debts_generated": int(len(debts_raw)),
        "total_payments_generated": int(len(payments_raw)),
        "labeled_rows": int(len(validated_training)),
        "excluded_rows": int(len(excluded_df)),
        "exclusion_counts": {str(k): int(v) for k, v in exclusion_counts.items()},
        "class_counts": {str(k): int(v) for k, v in class_counts.items()},
        "positive_rate_late": round(
            float(validated_training["late_repayment"].mean()), 4
        ),
        "distinct_shops": int(validated_training["shop_ref"].nunique()),
        "distinct_customers": int(validated_training["customer_ref"].nunique()),
    }
