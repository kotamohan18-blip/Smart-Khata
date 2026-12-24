"""Tests for strict allowlist CSV validation, PII detection, and cross-field checks (artificial data only)."""

from __future__ import annotations

from pathlib import Path

import pandas as pd
import pytest

from src.validation import (
    DatasetValidationError,
    load_and_validate_debts_csv,
    load_and_validate_payments_csv,
    load_and_validate_training_dataset_csv,
    validate_debts_df,
    validate_payments_df,
    validate_training_dataset_df,
)

DATA_DIR = Path(__file__).resolve().parent.parent / "data"


def _base_training_row(**overrides) -> dict:
    row = {
        "debt_id": "ART-VAL-001",
        "shop_ref": "ART-SHOP-01",
        "customer_ref": "ART-CUST-01",
        "created_at": "2026-01-01T10:00:00Z",
        "due_date": "2026-01-11T00:00:00Z",
        "prediction_cutoff_at": "2026-01-05T00:00:00Z",
        "debt_amount": "1000.00",
        "repayment_term_days": "10.0",
        "payment_count_at_cutoff": "1",
        "amount_paid_at_cutoff": "250.00",
        "outstanding_balance_at_cutoff": "750.00",
        "repayment_ratio_at_cutoff": "0.25",
        "days_until_due": "6.0",
        "previous_settled_debt_count": "0",
        "previous_late_repayment_rate": "",
        "previous_on_time_repayment_rate": "",
        "late_repayment": "0",
    }
    row.update(overrides)
    return row


def test_sample_artificial_csv_fixtures_validate_cleanly() -> None:
    debts = load_and_validate_debts_csv(DATA_DIR / "sample_debts.csv")
    payments = load_and_validate_payments_csv(DATA_DIR / "sample_payments.csv")
    training = load_and_validate_training_dataset_csv(
        DATA_DIR / "sample_training_dataset.csv"
    )

    assert len(debts) == 7
    assert len(payments) == 7
    assert len(training) == 3
    assert set(training["late_repayment"].unique()).issubset({0, 1})


def test_rejects_missing_required_columns(tmp_path: Path) -> None:
    bad_csv = tmp_path / "missing_cols.csv"
    pd.DataFrame([{"debt_id": "ART-1", "shop_ref": "ART-S1"}]).to_csv(
        bad_csv, index=False
    )

    with pytest.raises(DatasetValidationError, match="Missing required column"):
        load_and_validate_debts_csv(bad_csv)


@pytest.mark.parametrize(
    "bad_amount",
    ["0", "-1", "-500.25", "abc", "nan", "inf", "", "100.005", "12.345"],
)
def test_rejects_invalid_non_positive_or_sub_paisa_debt_amounts(
    bad_amount: str,
) -> None:
    df = pd.DataFrame([_base_training_row(debt_amount=bad_amount)])
    with pytest.raises(DatasetValidationError):
        validate_training_dataset_df(df)

    debt_df = pd.DataFrame(
        [
            {
                "debt_id": "ART-AMT-1",
                "shop_ref": "ART-S1",
                "customer_ref": "ART-C1",
                "amount": bad_amount,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-10T00:00:00Z",
            }
        ]
    )
    with pytest.raises(DatasetValidationError):
        validate_debts_df(debt_df)


def test_rejects_sub_paisa_payment_amount() -> None:
    pay_df = pd.DataFrame(
        [
            {
                "payment_id": "ART-P-3DP",
                "debt_id": "ART-D-1",
                "shop_ref": "ART-S1",
                "customer_ref": "ART-C1",
                "amount": "50.123",
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-02T00:00:00Z",
            }
        ]
    )
    with pytest.raises(DatasetValidationError, match="2 decimal places"):
        validate_payments_df(pay_df)


def test_rejects_invalid_dates_and_inverted_timeline() -> None:
    bad_date_df = pd.DataFrame([_base_training_row(due_date="not-a-date")])
    with pytest.raises(DatasetValidationError, match="not a valid date"):
        validate_training_dataset_df(bad_date_df)

    impossible_date_df = pd.DataFrame([_base_training_row(due_date="2026-02-30")])
    with pytest.raises(DatasetValidationError, match="not a valid date"):
        validate_training_dataset_df(impossible_date_df)

    due_before_created_df = pd.DataFrame(
        [
            _base_training_row(
                created_at="2026-01-15T10:00:00Z",
                due_date="2026-01-10T00:00:00Z",
                prediction_cutoff_at="2026-01-16T00:00:00Z",
            )
        ]
    )
    with pytest.raises(DatasetValidationError, match="precede 'created_at'"):
        validate_training_dataset_df(due_before_created_df)

    cutoff_before_created_df = pd.DataFrame(
        [
            _base_training_row(
                created_at="2026-01-10T10:00:00Z",
                prediction_cutoff_at="2026-01-09T00:00:00Z",
            )
        ]
    )
    with pytest.raises(DatasetValidationError, match="precede 'created_at'"):
        validate_training_dataset_df(cutoff_before_created_df)


@pytest.mark.parametrize(
    "bad_label",
    ["", None, "yes", "late", "0.5", "1.0", "2", "-1", True, False],
)
def test_rejects_missing_and_invalid_target_labels(bad_label) -> None:
    df = pd.DataFrame([_base_training_row(late_repayment=bad_label)])
    with pytest.raises(DatasetValidationError, match="late_repayment"):
        validate_training_dataset_df(df)


def test_rejects_missing_label_column_when_required() -> None:
    row = _base_training_row()
    row.pop("late_repayment")
    df = pd.DataFrame([row])

    with pytest.raises(DatasetValidationError, match="late_repayment"):
        validate_training_dataset_df(df, require_label=True)

    # Allowed explicitly when preparing unlabeled inference input
    validated = validate_training_dataset_df(df, require_label=False)
    assert "late_repayment" not in validated.columns


@pytest.mark.parametrize(
    "unexpected_column",
    [
        "customer_name",
        "Customer Name",
        "cust_name",
        "phone",
        "Shop-Phone",
        "mob",
        "owner_mobile",
        "whatsapp_number",
        "email",
        "shop_name",
        "address",
        "shop_address",
        "customer_addr",
        "pan_number",
        "aadhar_number",
        "description",
        "note",
        "password_hash",
        "otp",
        "arbitrary_extra_col",
    ],
)
def test_strict_allowlist_rejects_all_pii_and_unexpected_columns(
    unexpected_column: str,
) -> None:
    row = _base_training_row()
    row[unexpected_column] = "artificial-placeholder"
    df = pd.DataFrame([row])
    with pytest.raises(DatasetValidationError, match="Unexpected/disallowed column"):
        validate_training_dataset_df(df)

    debt_row = {
        "debt_id": "ART-D-ALLOW",
        "shop_ref": "ART-S1",
        "customer_ref": "ART-C1",
        "amount": "100.00",
        "status": "confirmed",
        "created_at": "2026-01-01T00:00:00Z",
        "due_date": "2026-01-10T00:00:00Z",
        unexpected_column: "artificial-placeholder",
    }
    with pytest.raises(DatasetValidationError, match="Unexpected/disallowed column"):
        validate_debts_df(pd.DataFrame([debt_row]))


@pytest.mark.parametrize(
    "phone_like_ref",
    [
        "9876543210",
        "+91 98765 43210",
        "+91-98765-43210",
        "98765-43210",
        "98765 43210",
        "09876543210",
        "(98765) 43210",
        "tel:+91-98765-43210",
    ],
)
def test_rejects_embedded_email_or_formatted_phone_in_identifiers(
    phone_like_ref: str,
) -> None:
    email_ref_df = pd.DataFrame(
        [_base_training_row(customer_ref="fake.person@example.invalid")]
    )
    with pytest.raises(DatasetValidationError, match="email address"):
        validate_training_dataset_df(email_ref_df)

    phone_ref_df = pd.DataFrame([_base_training_row(customer_ref=phone_like_ref)])
    with pytest.raises(DatasetValidationError, match="phone number"):
        validate_training_dataset_df(phone_ref_df)


@pytest.mark.parametrize(
    "valid_object_id",
    [
        "6b268a0198cf4fac965aacfa",
        "6b268a019876543210abcdef",
        "000000009876543210000000",
    ],
)
def test_allows_valid_mongodb_object_id_references(valid_object_id: str) -> None:
    df = pd.DataFrame(
        [
            _base_training_row(
                debt_id=valid_object_id,
                shop_ref="6b268a0198cf4fac965aacfb",
                customer_ref="6b268a0198cf4fac965aacfc",
            )
        ]
    )
    validated = validate_training_dataset_df(df)
    assert validated.loc[0, "debt_id"] == valid_object_id


def test_cross_field_consistency_checks_in_training_dataset() -> None:
    # Balance mismatch
    mismatch_df = pd.DataFrame(
        [
            _base_training_row(
                debt_amount="1000.00",
                amount_paid_at_cutoff="300.00",
                outstanding_balance_at_cutoff="600.00",
                repayment_ratio_at_cutoff="0.3",
            )
        ]
    )
    with pytest.raises(DatasetValidationError, match="does not equal"):
        validate_training_dataset_df(mismatch_df)

    # payment_count=0 with paid>0
    count_zero_paid_df = pd.DataFrame(
        [_base_training_row(payment_count_at_cutoff="0", amount_paid_at_cutoff="250.00")]
    )
    with pytest.raises(DatasetValidationError, match="payment_count_at_cutoff is 0"):
        validate_training_dataset_df(count_zero_paid_df)

    # payment_count>0 with paid==0
    count_pos_zero_paid_df = pd.DataFrame(
        [
            _base_training_row(
                payment_count_at_cutoff="1",
                amount_paid_at_cutoff="0.00",
                outstanding_balance_at_cutoff="1000.00",
                repayment_ratio_at_cutoff="0.0",
            )
        ]
    )
    with pytest.raises(DatasetValidationError, match="payment_count_at_cutoff is > 0"):
        validate_training_dataset_df(count_pos_zero_paid_df)

    # ratio mismatch
    bad_ratio_df = pd.DataFrame([_base_training_row(repayment_ratio_at_cutoff="0.99")])
    with pytest.raises(DatasetValidationError, match="repayment_ratio_at_cutoff"):
        validate_training_dataset_df(bad_ratio_df)

    # days_until_due mismatch
    bad_days_df = pd.DataFrame([_base_training_row(days_until_due="999.0")])
    with pytest.raises(DatasetValidationError, match="days_until_due"):
        validate_training_dataset_df(bad_days_df)

    # prev_count==0 with non-null rates
    stale_rates_df = pd.DataFrame(
        [
            _base_training_row(
                previous_settled_debt_count="0",
                previous_late_repayment_rate="0.5",
                previous_on_time_repayment_rate="0.5",
            )
        ]
    )
    with pytest.raises(DatasetValidationError, match="must be null/missing"):
        validate_training_dataset_df(stale_rates_df)

    # prev_count>0 with missing rates
    missing_rates_df = pd.DataFrame(
        [
            _base_training_row(
                previous_settled_debt_count="2",
                previous_late_repayment_rate="",
                previous_on_time_repayment_rate="",
            )
        ]
    )
    with pytest.raises(DatasetValidationError, match="must be populated"):
        validate_training_dataset_df(missing_rates_df)


def test_rejects_duplicate_debt_ids_and_empty_or_non_csv_files(tmp_path: Path) -> None:
    dup_df = pd.DataFrame(
        [
            {
                "debt_id": "ART-DUP-1",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 500,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-10T00:00:00Z",
            },
            {
                "debt_id": "ART-DUP-1",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 600,
                "status": "confirmed",
                "created_at": "2026-01-02T00:00:00Z",
                "due_date": "2026-01-12T00:00:00Z",
            },
        ]
    )
    with pytest.raises(DatasetValidationError, match="Duplicate value"):
        validate_debts_df(dup_df)

    empty_csv = tmp_path / "empty.csv"
    empty_csv.write_text("", encoding="utf-8")
    with pytest.raises(DatasetValidationError, match="empty"):
        load_and_validate_debts_csv(empty_csv)

    txt_file = tmp_path / "not_csv.txt"
    txt_file.write_text("hello", encoding="utf-8")
    with pytest.raises(DatasetValidationError, match=".csv"):
        load_and_validate_debts_csv(txt_file)
