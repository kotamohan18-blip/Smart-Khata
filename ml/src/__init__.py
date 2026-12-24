"""Smart Khata ML Data Foundation (Phase 6A).

Offline CSV validation, leak-free target labeling, and point-in-time
feature engineering. This package never connects to MongoDB.
"""

from .features import FEATURE_COLUMNS, build_feature_dataset
from .labeling import (
    DEFAULT_TIMEZONE,
    EXCLUDED_DEBT_STATUSES,
    TARGET_COLUMN,
    DebtLabelResult,
    compute_repayment_deadline,
    label_debt,
    parse_inr_to_paise,
    validate_grace_days,
    validate_timezone_name,
)
from .validation import (
    ALLOWED_DEBT_COLUMNS,
    ALLOWED_PAYMENT_COLUMNS,
    ALLOWED_TRAINING_COLUMNS,
    DEBT_STATUSES,
    PAYMENT_METHODS,
    PAYMENT_STATUSES,
    DatasetValidationError,
    load_and_validate_debts_csv,
    load_and_validate_payments_csv,
    load_and_validate_training_dataset_csv,
    validate_debts_df,
    validate_payments_df,
    validate_training_dataset_df,
)

__all__ = [
    "ALLOWED_DEBT_COLUMNS",
    "ALLOWED_PAYMENT_COLUMNS",
    "ALLOWED_TRAINING_COLUMNS",
    "DEBT_STATUSES",
    "DEFAULT_TIMEZONE",
    "EXCLUDED_DEBT_STATUSES",
    "FEATURE_COLUMNS",
    "PAYMENT_METHODS",
    "PAYMENT_STATUSES",
    "TARGET_COLUMN",
    "DatasetValidationError",
    "DebtLabelResult",
    "build_feature_dataset",
    "compute_repayment_deadline",
    "label_debt",
    "load_and_validate_debts_csv",
    "load_and_validate_payments_csv",
    "load_and_validate_training_dataset_csv",
    "parse_inr_to_paise",
    "validate_debts_df",
    "validate_grace_days",
    "validate_payments_df",
    "validate_timezone_name",
    "validate_training_dataset_df",
]
