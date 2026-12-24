"""Strict CSV validation, allowlists, and PII guardrails for Smart Khata ML.

Units convention:
  External CSV/DataFrame monetary amounts are in **INR (rupees)** with at most
  two decimal places (never silently rounded). Internal arithmetic uses exact
  integer **paise** (`1 INR = 100 paise`).

This module has zero database dependencies and never connects to MongoDB.
"""

from __future__ import annotations

from decimal import Decimal, InvalidOperation
import math
import re
from pathlib import Path
from typing import Iterable

import pandas as pd

DEBT_STATUSES = frozenset(
    {
        "pending_confirmation",
        "confirmed",
        "disputed",
        "settled",
        "cancelled",
    }
)
PAYMENT_METHODS = frozenset({"cash", "upi", "bank_transfer", "other"})
PAYMENT_STATUSES = frozenset({"completed", "reversed"})
PAID_AT_SOURCES = frozenset({"recorded_now", "user_reported", "legacy_unknown"})
SETTLED_AT_SOURCES = frozenset({"recorded_now", "user_reported", "unknown"})
REVERSAL_SOURCES = frozenset({"recorded_now", "user_reported"})

REQUIRED_REVERSAL_COLUMNS = (
    "reversal_id",
    "payment_id",
    "debt_id",
    "shop_ref",
    "customer_ref",
    "amount",
    "effective_at",
    "effective_at_source",
    "created_at",
)
ALLOWED_REVERSAL_COLUMNS = frozenset(REQUIRED_REVERSAL_COLUMNS)

REQUIRED_DEBT_COLUMNS = (
    "debt_id",
    "shop_ref",
    "customer_ref",
    "amount",
    "status",
    "created_at",
    "due_date",
)
OPTIONAL_DEBT_DATETIME_COLUMNS = (
    "confirmed_at",
    "settled_at",
    "settled_recorded_at",
    "prediction_cutoff_at",
)
OPTIONAL_DEBT_COLUMNS = (
    *OPTIONAL_DEBT_DATETIME_COLUMNS,
    "settled_at_source",
)
ALLOWED_DEBT_COLUMNS = frozenset(REQUIRED_DEBT_COLUMNS) | frozenset(
    OPTIONAL_DEBT_COLUMNS
)

REQUIRED_PAYMENT_COLUMNS = (
    "payment_id",
    "debt_id",
    "shop_ref",
    "customer_ref",
    "amount",
    "payment_method",
    "status",
    "created_at",
)
OPTIONAL_PAYMENT_COLUMNS = ("paid_at", "paid_at_source")
ALLOWED_PAYMENT_COLUMNS = frozenset(REQUIRED_PAYMENT_COLUMNS) | frozenset(
    OPTIONAL_PAYMENT_COLUMNS
)

REQUIRED_TRAINING_COLUMNS = (
    "debt_id",
    "shop_ref",
    "customer_ref",
    "created_at",
    "due_date",
    "prediction_cutoff_at",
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
TARGET_COLUMN = "late_repayment"
ALLOWED_TRAINING_COLUMNS = frozenset(REQUIRED_TRAINING_COLUMNS) | frozenset(
    {TARGET_COLUMN}
)

_OBJECT_ID_HEX_REGEX = re.compile(r"^[a-fA-F0-9]{24}$")
_EMAIL_PATTERN = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")
_RAW_INDIAN_MOBILE_PATTERN = re.compile(r"(?<!\d)(?:(?:\+?91|0))?[6-9]\d{9}(?!\d)")
_STRICT_BINARY_PATTERN = re.compile(r"^[01]$")


class DatasetValidationError(ValueError):
    """Raised when an input CSV or DataFrame fails schema, type, or PII checks."""

    def __init__(self, errors: list[str] | str):
        self.errors = [errors] if isinstance(errors, str) else list(errors)
        super().__init__("; ".join(self.errors))


def _normalize_column_name(col: object) -> str:
    return re.sub(r"[\s\-]+", "_", str(col).strip().lower())


def _is_missing(value: object) -> bool:
    if value is None:
        return True
    if isinstance(value, str):
        return value.strip() == ""
    try:
        return bool(pd.isna(value))
    except (TypeError, ValueError):
        return False


def _read_csv_strict(csv_path: str | Path) -> pd.DataFrame:
    path = Path(csv_path)
    if not path.is_file():
        raise DatasetValidationError(f"CSV file not found: {path}")
    if path.suffix.lower() != ".csv":
        raise DatasetValidationError(f"Expected a .csv file, got: {path.name}")

    try:
        df = pd.read_csv(path, dtype=str, keep_default_na=True)
    except pd.errors.EmptyDataError as exc:
        raise DatasetValidationError("CSV file is empty") from exc
    except Exception as exc:
        raise DatasetValidationError(f"Failed to read CSV file: {exc}") from exc

    if df.empty:
        raise DatasetValidationError("CSV file contains no data rows")

    df.columns = [_normalize_column_name(c) for c in df.columns]
    return df


def _check_allowed_columns(
    columns: Iterable[object], allowed: frozenset[str], dataset_name: str
) -> list[str]:
    """Reject any unexpected column using a strict allowlist (prevents PII leaks)."""
    unexpected = sorted(
        {
            _normalize_column_name(col)
            for col in columns
            if _normalize_column_name(col) not in allowed
        }
    )
    if unexpected:
        return [
            f"Unexpected/disallowed column(s) in {dataset_name}: "
            f"{', '.join(unexpected)}. Only allowlisted non-PII columns are accepted."
        ]
    return []


def _check_required_columns(
    df: pd.DataFrame, required: Iterable[str]
) -> list[str]:
    missing = [col for col in required if col not in df.columns]
    if missing:
        return [f"Missing required column(s): {', '.join(missing)}"]
    return []


def _looks_like_phone_number(text: str) -> bool:
    """Detect Indian mobile numbers even when formatted with spaces, hyphens, or +91.

    Valid 24-hex MongoDB ObjectIds are explicitly exempted so hex strings that
    happen to contain 10 consecutive digits are never falsely rejected.
    """
    if _OBJECT_ID_HEX_REGEX.match(text):
        return False

    if _RAW_INDIAN_MOBILE_PATTERN.search(text):
        return True

    # Strip common phone formatting characters and inspect again.
    compact = re.sub(r"[\s\-\(\)\.\+]+", "", text)
    if re.fullmatch(r"(?:91|0)?[6-9]\d{9}", compact):
        return True
    if _RAW_INDIAN_MOBILE_PATTERN.search(compact):
        # Avoid flagging alphanumeric IDs whose non-phone digits happen to match
        if re.search(r"(?:91|0)?[6-9]\d{9}", text) is not None:
            return True
        # Catch formatted phones embedded in strings such as "tel:+91-98765-43210"
        digits_groups = re.findall(r"(?:\+?91[\s\-\.]?)?[6-9][\d\s\-\.\(\)]{8,14}\d", text)
        for group in digits_groups:
            group_digits = re.sub(r"\D+", "", group)
            if re.fullmatch(r"(?:91|0)?[6-9]\d{9}", group_digits):
                return True
    return False


def _check_identifier_values(
    df: pd.DataFrame,
    id_columns: Iterable[str],
    unique_col: str | None = None,
) -> list[str]:
    errors: list[str] = []
    for col in id_columns:
        if col not in df.columns:
            continue
        series = df[col]
        for idx, value in series.items():
            if _is_missing(value):
                errors.append(f"Row {idx + 1}: '{col}' is required and cannot be empty")
                continue
            text = str(value).strip()
            if _EMAIL_PATTERN.search(text):
                errors.append(
                    f"Row {idx + 1}: '{col}' appears to contain an email address (PII rejected)"
                )
            elif _looks_like_phone_number(text):
                errors.append(
                    f"Row {idx + 1}: '{col}' appears to contain a phone number (PII rejected)"
                )

    if unique_col and unique_col in df.columns:
        cleaned = df[unique_col].dropna().astype(str).str.strip()
        dupes = sorted(cleaned[cleaned.duplicated()].unique().tolist())
        if dupes:
            errors.append(
                f"Duplicate value(s) in '{unique_col}': {', '.join(dupes[:5])}"
            )
    return errors


def _parse_numeric_column(
    df: pd.DataFrame,
    col: str,
    *,
    allow_null: bool = False,
    strictly_positive: bool = False,
    min_value: float | None = None,
    max_value: float | None = None,
    integer_only: bool = False,
    max_decimals: int | None = None,
    errors: list[str],
) -> pd.Series:
    parsed_values: list[float] = []
    for idx, raw in df[col].items():
        if _is_missing(raw):
            if allow_null:
                parsed_values.append(float("nan"))
            else:
                errors.append(f"Row {idx + 1}: '{col}' is missing")
                parsed_values.append(float("nan"))
            continue

        if isinstance(raw, bool):
            errors.append(f"Row {idx + 1}: '{col}' must be numeric, not boolean")
            parsed_values.append(float("nan"))
            continue

        raw_str = str(raw).strip()
        try:
            dec = Decimal(raw_str)
            num = float(dec)
        except (InvalidOperation, TypeError, ValueError):
            errors.append(f"Row {idx + 1}: '{col}' must be numeric, got '{raw}'")
            parsed_values.append(float("nan"))
            continue

        if not dec.is_finite() or not math.isfinite(num):
            errors.append(f"Row {idx + 1}: '{col}' must be finite, got '{raw}'")
            parsed_values.append(float("nan"))
            continue

        if max_decimals is not None:
            scaled = dec * (Decimal(10) ** max_decimals)
            if scaled != scaled.to_integral_value():
                errors.append(
                    f"Row {idx + 1}: '{col}' cannot have more than {max_decimals} "
                    f"decimal places (got '{raw}')"
                )

        if strictly_positive and dec <= 0:
            errors.append(f"Row {idx + 1}: '{col}' must be > 0, got {raw}")
        if min_value is not None and num < min_value:
            errors.append(f"Row {idx + 1}: '{col}' must be >= {min_value}, got {raw}")
        if max_value is not None and num > max_value:
            errors.append(f"Row {idx + 1}: '{col}' must be <= {max_value}, got {raw}")
        if integer_only and dec != dec.to_integral_value():
            errors.append(f"Row {idx + 1}: '{col}' must be an integer, got {raw}")

        parsed_values.append(num)

    series = pd.Series(parsed_values, index=df.index, dtype="float64")
    if integer_only and not allow_null and not series.isna().any():
        return series.astype("int64")
    return series


def _parse_datetime_column(
    df: pd.DataFrame,
    col: str,
    *,
    allow_null: bool = False,
    errors: list[str],
) -> pd.Series:
    parsed: list[pd.Timestamp] = []
    for idx, raw in df[col].items():
        if _is_missing(raw):
            if allow_null:
                parsed.append(pd.NaT)
            else:
                errors.append(f"Row {idx + 1}: '{col}' is missing")
                parsed.append(pd.NaT)
            continue

        try:
            ts = pd.to_datetime(str(raw).strip(), utc=True, errors="raise")
            if pd.isna(ts):
                raise ValueError("parsed to NaT")
            parsed.append(ts)
        except Exception:
            errors.append(
                f"Row {idx + 1}: '{col}' is not a valid date/timestamp ('{raw}')"
            )
            parsed.append(pd.NaT)

    return pd.Series(parsed, index=df.index, dtype="datetime64[ns, UTC]")


def _parse_enum_column(
    df: pd.DataFrame,
    col: str,
    allowed: frozenset[str],
    errors: list[str],
    *,
    allow_null: bool = False,
) -> pd.Series:
    cleaned: list[str | None] = []
    for idx, raw in df[col].items():
        if _is_missing(raw):
            if allow_null:
                cleaned.append(None)
            else:
                errors.append(f"Row {idx + 1}: '{col}' is missing")
                cleaned.append("")
            continue
        val = str(raw).strip().lower()
        if val not in allowed:
            errors.append(
                f"Row {idx + 1}: invalid '{col}' value '{raw}' "
                f"(allowed: {', '.join(sorted(allowed))})"
            )
        cleaned.append(val)
    return pd.Series(cleaned, index=df.index, dtype="object")


def _parse_binary_label_column(
    df: pd.DataFrame,
    col: str,
    errors: list[str],
) -> pd.Series:
    values: list[int | None] = []
    for idx, raw in df[col].items():
        if _is_missing(raw):
            errors.append(
                f"Row {idx + 1}: target label '{col}' is missing (must be 0 or 1)"
            )
            values.append(None)
            continue
        if isinstance(raw, bool):
            errors.append(
                f"Row {idx + 1}: target label '{col}' must be integer 0 or 1, not boolean"
            )
            values.append(None)
            continue
        if isinstance(raw, int) and raw in (0, 1):
            values.append(raw)
            continue
        text = str(raw).strip()
        if _STRICT_BINARY_PATTERN.match(text):
            values.append(int(text))
            continue
        errors.append(
            f"Row {idx + 1}: invalid target label '{col}' value '{raw}' (must be 0 or 1)"
        )
        values.append(None)

    if any(v is None for v in values):
        return pd.Series(values, index=df.index, dtype="object")
    return pd.Series(values, index=df.index, dtype="int64")


def _to_paise_exact(value: float) -> int:
    return int(Decimal(str(value)) * Decimal(100))


def validate_debts_df(raw_df: pd.DataFrame) -> pd.DataFrame:
    """Validate and normalize a debts DataFrame using a strict column allowlist."""
    df = raw_df.copy()
    df.columns = [_normalize_column_name(c) for c in df.columns]
    df = df.reset_index(drop=True)

    errors: list[str] = []
    errors.extend(
        _check_allowed_columns(df.columns, ALLOWED_DEBT_COLUMNS, "debts dataset")
    )
    errors.extend(_check_required_columns(df, REQUIRED_DEBT_COLUMNS))
    if errors:
        raise DatasetValidationError(errors)

    errors.extend(
        _check_identifier_values(
            df, ("debt_id", "shop_ref", "customer_ref"), unique_col="debt_id"
        )
    )

    out = pd.DataFrame(index=df.index)
    out["debt_id"] = df["debt_id"].astype(str).str.strip()
    out["shop_ref"] = df["shop_ref"].astype(str).str.strip()
    out["customer_ref"] = df["customer_ref"].astype(str).str.strip()
    out["amount"] = _parse_numeric_column(
        df,
        "amount",
        strictly_positive=True,
        max_decimals=2,
        errors=errors,
    )
    out["status"] = _parse_enum_column(df, "status", DEBT_STATUSES, errors)
    out["created_at"] = _parse_datetime_column(df, "created_at", errors=errors)
    out["due_date"] = _parse_datetime_column(df, "due_date", errors=errors)

    for opt_col in OPTIONAL_DEBT_DATETIME_COLUMNS:
        if opt_col in df.columns:
            out[opt_col] = _parse_datetime_column(
                df, opt_col, allow_null=True, errors=errors
            )
        else:
            out[opt_col] = pd.Series(
                [pd.NaT] * len(df), index=df.index, dtype="datetime64[ns, UTC]"
            )

    if "settled_at_source" in df.columns:
        out["settled_at_source"] = _parse_enum_column(
            df, "settled_at_source", SETTLED_AT_SOURCES, errors, allow_null=True
        )
    else:
        out["settled_at_source"] = pd.Series([None] * len(df), index=df.index, dtype="object")

    if not errors:
        for idx, row in out.iterrows():
            if row["due_date"].date() < row["created_at"].date():
                errors.append(
                    f"Row {idx + 1}: 'due_date' ({row['due_date'].date()}) cannot be "
                    f"before 'created_at' date ({row['created_at'].date()})"
                )
            if pd.notna(row["confirmed_at"]) and row["confirmed_at"] < row["created_at"]:
                errors.append(
                    f"Row {idx + 1}: 'confirmed_at' cannot be earlier than 'created_at'"
                )
            if pd.notna(row["settled_at"]) and row["settled_at"] < row["created_at"]:
                errors.append(
                    f"Row {idx + 1}: 'settled_at' cannot be earlier than 'created_at'"
                )
            if (
                pd.notna(row["prediction_cutoff_at"])
                and row["prediction_cutoff_at"] < row["created_at"]
            ):
                errors.append(
                    f"Row {idx + 1}: 'prediction_cutoff_at' cannot be earlier than 'created_at'"
                )

    if errors:
        raise DatasetValidationError(errors)

    return out


def validate_payments_df(raw_df: pd.DataFrame) -> pd.DataFrame:
    """Validate and normalize a payments DataFrame using a strict column allowlist."""
    df = raw_df.copy()
    df.columns = [_normalize_column_name(c) for c in df.columns]
    df = df.reset_index(drop=True)

    errors: list[str] = []
    errors.extend(
        _check_allowed_columns(df.columns, ALLOWED_PAYMENT_COLUMNS, "payments dataset")
    )
    errors.extend(_check_required_columns(df, REQUIRED_PAYMENT_COLUMNS))
    if errors:
        raise DatasetValidationError(errors)

    errors.extend(
        _check_identifier_values(
            df,
            ("payment_id", "debt_id", "shop_ref", "customer_ref"),
            unique_col="payment_id",
        )
    )

    out = pd.DataFrame(index=df.index)
    out["payment_id"] = df["payment_id"].astype(str).str.strip()
    out["debt_id"] = df["debt_id"].astype(str).str.strip()
    out["shop_ref"] = df["shop_ref"].astype(str).str.strip()
    out["customer_ref"] = df["customer_ref"].astype(str).str.strip()
    out["amount"] = _parse_numeric_column(
        df,
        "amount",
        strictly_positive=True,
        max_decimals=2,
        errors=errors,
    )
    out["payment_method"] = _parse_enum_column(
        df, "payment_method", PAYMENT_METHODS, errors
    )
    out["status"] = _parse_enum_column(df, "status", PAYMENT_STATUSES, errors)
    out["created_at"] = _parse_datetime_column(df, "created_at", errors=errors)

    if "paid_at" in df.columns:
        out["paid_at"] = _parse_datetime_column(
            df, "paid_at", allow_null=True, errors=errors
        )
    else:
        out["paid_at"] = pd.Series(
            [pd.NaT] * len(df), index=df.index, dtype="datetime64[ns, UTC]"
        )

    if "paid_at_source" in df.columns:
        out["paid_at_source"] = _parse_enum_column(
            df, "paid_at_source", PAID_AT_SOURCES, errors, allow_null=True
        )
    else:
        out["paid_at_source"] = pd.Series(
            [None] * len(df), index=df.index, dtype="object"
        )

    if errors:
        raise DatasetValidationError(errors)

    return out


def validate_training_dataset_df(
    raw_df: pd.DataFrame, *, require_label: bool = True
) -> pd.DataFrame:
    """Validate a structured repayment training dataset with strict allowlist and cross-checks.

    Monetary columns (`debt_amount`, `amount_paid_at_cutoff`,
    `outstanding_balance_at_cutoff`) are in INR with at most 2 decimal places.
    """
    df = raw_df.copy()
    df.columns = [_normalize_column_name(c) for c in df.columns]
    df = df.reset_index(drop=True)

    errors: list[str] = []
    allowed = (
        ALLOWED_TRAINING_COLUMNS
        if (require_label or TARGET_COLUMN in df.columns)
        else frozenset(REQUIRED_TRAINING_COLUMNS)
    )
    errors.extend(
        _check_allowed_columns(df.columns, allowed, "training dataset")
    )
    required = list(REQUIRED_TRAINING_COLUMNS)
    if require_label:
        required.append(TARGET_COLUMN)
    errors.extend(_check_required_columns(df, required))
    if errors:
        raise DatasetValidationError(errors)

    errors.extend(
        _check_identifier_values(
            df, ("debt_id", "shop_ref", "customer_ref"), unique_col="debt_id"
        )
    )

    out = pd.DataFrame(index=df.index)
    out["debt_id"] = df["debt_id"].astype(str).str.strip()
    out["shop_ref"] = df["shop_ref"].astype(str).str.strip()
    out["customer_ref"] = df["customer_ref"].astype(str).str.strip()

    out["created_at"] = _parse_datetime_column(df, "created_at", errors=errors)
    out["due_date"] = _parse_datetime_column(df, "due_date", errors=errors)
    out["prediction_cutoff_at"] = _parse_datetime_column(
        df, "prediction_cutoff_at", errors=errors
    )

    out["debt_amount"] = _parse_numeric_column(
        df,
        "debt_amount",
        strictly_positive=True,
        max_decimals=2,
        errors=errors,
    )
    out["repayment_term_days"] = _parse_numeric_column(
        df, "repayment_term_days", min_value=0.0, errors=errors
    )
    out["payment_count_at_cutoff"] = _parse_numeric_column(
        df,
        "payment_count_at_cutoff",
        min_value=0,
        integer_only=True,
        errors=errors,
    )
    out["amount_paid_at_cutoff"] = _parse_numeric_column(
        df,
        "amount_paid_at_cutoff",
        min_value=0.0,
        max_decimals=2,
        errors=errors,
    )
    out["outstanding_balance_at_cutoff"] = _parse_numeric_column(
        df,
        "outstanding_balance_at_cutoff",
        min_value=0.0,
        max_decimals=2,
        errors=errors,
    )
    out["repayment_ratio_at_cutoff"] = _parse_numeric_column(
        df,
        "repayment_ratio_at_cutoff",
        min_value=0.0,
        max_value=1.0,
        errors=errors,
    )
    out["days_until_due"] = _parse_numeric_column(df, "days_until_due", errors=errors)
    out["previous_settled_debt_count"] = _parse_numeric_column(
        df,
        "previous_settled_debt_count",
        min_value=0,
        integer_only=True,
        errors=errors,
    )
    out["previous_late_repayment_rate"] = _parse_numeric_column(
        df,
        "previous_late_repayment_rate",
        allow_null=True,
        min_value=0.0,
        max_value=1.0,
        errors=errors,
    )
    out["previous_on_time_repayment_rate"] = _parse_numeric_column(
        df,
        "previous_on_time_repayment_rate",
        allow_null=True,
        min_value=0.0,
        max_value=1.0,
        errors=errors,
    )

    if require_label or TARGET_COLUMN in df.columns:
        out[TARGET_COLUMN] = _parse_binary_label_column(
            df, TARGET_COLUMN, errors=errors
        )

    if not errors:
        for idx, row in out.iterrows():
            if row["due_date"].date() < row["created_at"].date():
                errors.append(
                    f"Row {idx + 1}: 'due_date' cannot precede 'created_at' date"
                )
            if row["prediction_cutoff_at"] < row["created_at"]:
                errors.append(
                    f"Row {idx + 1}: 'prediction_cutoff_at' cannot precede 'created_at'"
                )

            debt_paise = _to_paise_exact(row["debt_amount"])
            paid_paise = _to_paise_exact(row["amount_paid_at_cutoff"])
            out_paise = _to_paise_exact(row["outstanding_balance_at_cutoff"])

            if paid_paise > debt_paise:
                errors.append(
                    f"Row {idx + 1}: amount_paid_at_cutoff ({row['amount_paid_at_cutoff']:.2f}) "
                    f"cannot exceed debt_amount ({row['debt_amount']:.2f})"
                )
            if paid_paise + out_paise != debt_paise:
                errors.append(
                    f"Row {idx + 1}: amount_paid_at_cutoff + outstanding_balance_at_cutoff "
                    f"({(paid_paise + out_paise) / 100:.2f}) does not equal "
                    f"debt_amount ({debt_paise / 100:.2f})"
                )

            pay_count = int(row["payment_count_at_cutoff"])
            if pay_count == 0 and paid_paise > 0:
                errors.append(
                    f"Row {idx + 1}: payment_count_at_cutoff is 0 but amount_paid_at_cutoff is > 0"
                )
            if pay_count > 0 and paid_paise == 0:
                errors.append(
                    f"Row {idx + 1}: payment_count_at_cutoff is > 0 but amount_paid_at_cutoff is 0"
                )

            expected_ratio = paid_paise / debt_paise
            if abs(float(row["repayment_ratio_at_cutoff"]) - expected_ratio) > 1e-4:
                errors.append(
                    f"Row {idx + 1}: repayment_ratio_at_cutoff ({row['repayment_ratio_at_cutoff']}) "
                    f"does not match amount_paid_at_cutoff / debt_amount ({expected_ratio:.6f})"
                )

            expected_days_until_due = (
                row["due_date"] - row["prediction_cutoff_at"]
            ).total_seconds() / 86400.0
            if abs(float(row["days_until_due"]) - expected_days_until_due) > 1e-3:
                errors.append(
                    f"Row {idx + 1}: days_until_due ({row['days_until_due']}) does not match "
                    f"due_date - prediction_cutoff_at ({expected_days_until_due:.4f})"
                )

            prev_count = int(row["previous_settled_debt_count"])
            late_r = row["previous_late_repayment_rate"]
            on_time_r = row["previous_on_time_repayment_rate"]
            if prev_count == 0:
                if pd.notna(late_r) or pd.notna(on_time_r):
                    errors.append(
                        f"Row {idx + 1}: historical rates must be null/missing when "
                        "previous_settled_debt_count is 0"
                    )
            else:
                if pd.isna(late_r) or pd.isna(on_time_r):
                    errors.append(
                        f"Row {idx + 1}: historical rates must be populated when "
                        "previous_settled_debt_count > 0"
                    )
                elif abs((float(late_r) + float(on_time_r)) - 1.0) > 1e-3:
                    errors.append(
                        f"Row {idx + 1}: previous_late_repayment_rate + "
                        f"previous_on_time_repayment_rate must sum to 1.0"
                    )

    if errors:
        raise DatasetValidationError(errors)

    return out


def load_and_validate_debts_csv(csv_path: str | Path) -> pd.DataFrame:
    """Load a debts CSV file from disk and validate it strictly."""
    return validate_debts_df(_read_csv_strict(csv_path))


def load_and_validate_payments_csv(csv_path: str | Path) -> pd.DataFrame:
    """Load a payments CSV file from disk and validate it strictly."""
    return validate_payments_df(_read_csv_strict(csv_path))


def load_and_validate_training_dataset_csv(
    csv_path: str | Path, *, require_label: bool = True
) -> pd.DataFrame:
    """Load and validate a structured repayment training dataset CSV file."""
    return validate_training_dataset_df(
        _read_csv_strict(csv_path), require_label=require_label
    )


def validate_reversals_df(raw_df: pd.DataFrame) -> pd.DataFrame:
    """Validate and normalize append-only payment reversal records (zero PII)."""
    df = raw_df.copy()
    df.columns = [_normalize_column_name(c) for c in df.columns]
    df = df.reset_index(drop=True)

    errors: list[str] = []
    errors.extend(
        _check_allowed_columns(df.columns, ALLOWED_REVERSAL_COLUMNS, "reversals dataset")
    )
    errors.extend(_check_required_columns(df, REQUIRED_REVERSAL_COLUMNS))
    if errors:
        raise DatasetValidationError(errors)

    errors.extend(
        _check_identifier_values(
            df,
            ("reversal_id", "payment_id", "debt_id", "shop_ref", "customer_ref"),
            unique_col="reversal_id",
        )
    )

    out = pd.DataFrame(index=df.index)
    out["reversal_id"] = df["reversal_id"].astype(str).str.strip()
    out["payment_id"] = df["payment_id"].astype(str).str.strip()
    out["debt_id"] = df["debt_id"].astype(str).str.strip()
    out["shop_ref"] = df["shop_ref"].astype(str).str.strip()
    out["customer_ref"] = df["customer_ref"].astype(str).str.strip()
    out["amount"] = _parse_numeric_column(
        df,
        "amount",
        strictly_positive=True,
        max_decimals=2,
        errors=errors,
    )
    out["effective_at"] = _parse_datetime_column(df, "effective_at", errors=errors)
    out["effective_at_source"] = _parse_enum_column(
        df, "effective_at_source", REVERSAL_SOURCES, errors
    )
    out["created_at"] = _parse_datetime_column(df, "created_at", errors=errors)

    if errors:
        raise DatasetValidationError(errors)

    return out
