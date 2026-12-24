"""Pydantic schemas for the Smart Khata FastAPI ML service (Phase 6C.1 + 6C.2).

Privacy & safety rules:
- No filesystem paths, secrets, customer PII, or internal exception details may
  ever be included in request or response schemas.
- `PredictionRequest` accepts strictly the 10 canonical `FEATURE_COLUMNS` from
  `ml/src/features.py` (no PII, no IDs, no client-selected model or threshold).
- Request feature values are never logged or persisted by schema validation.
- Risk scores are **advisory synthetic demonstrations only** — never real
  creditworthiness assessments and must never automatically reject or restrict
  any customer.
"""

from __future__ import annotations

from decimal import Decimal, InvalidOperation
import math
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..features import FEATURE_COLUMNS

DEFAULT_SELECTED_THRESHOLD = 0.40
LOW_RISK_UPPER_BOUND = 0.25
HIGH_RISK_LOWER_BOUND = DEFAULT_SELECTED_THRESHOLD  # Aligned with validation-selected threshold

SYNTHETIC_ADVISORY_WARNING = (
    "Advisory synthetic demonstration only: this model was trained exclusively on "
    "artificially generated data (Phase 6B.6). Scores are NOT real creditworthiness "
    "assessments and must NOT be used to automatically reject or restrict customers."
)

RiskCategory = Literal["low", "medium", "high"]


def _check_max_two_decimals(value: float, field_name: str) -> float:
    if not math.isfinite(value):
        raise ValueError(f"{field_name} must be finite")
    try:
        dec = Decimal(str(value))
    except InvalidOperation as exc:
        raise ValueError(f"{field_name} must be a valid decimal number") from exc
    scaled = dec * Decimal(100)
    if scaled != scaled.to_integral_value():
        raise ValueError(f"{field_name} cannot have more than 2 decimal places")
    return value


def _to_paise_exact(value: float) -> int:
    return int(Decimal(str(value)) * Decimal(100))


def classify_risk_category(
    probability: float, *, threshold: float = DEFAULT_SELECTED_THRESHOLD
) -> RiskCategory:
    """Map late-repayment probability to an advisory risk bucket.

    Buckets (default threshold = 0.40 from validation metadata):
      - `low`:    0.00 <= probability < 0.25
      - `medium`: 0.25 <= probability < threshold (0.40)
      - `high`:   threshold (0.40) <= probability <= 1.00
    """
    if not math.isfinite(probability) or not (0.0 <= probability <= 1.0):
        raise ValueError("probability must be finite and within [0.0, 1.0]")
    if not math.isfinite(threshold) or not (LOW_RISK_UPPER_BOUND < threshold < 1.0):
        raise ValueError(
            f"threshold must be finite and within ({LOW_RISK_UPPER_BOUND}, 1.0)"
        )
    if probability < LOW_RISK_UPPER_BOUND:
        return "low"
    if probability < threshold:
        return "medium"
    return "high"


class HealthResponse(BaseModel):
    status: Literal["ok", "unhealthy"] = Field(
        ..., description="Overall health status of the ML inference service."
    )
    model_loaded: bool = Field(
        ..., description="Whether the selected model artifact is loaded and verified."
    )
    model_name: str | None = Field(
        default=None, description="Identifier of the loaded selected model."
    )
    model_version: str | None = Field(
        default=None,
        description="Path-free artifact identifier (phase and short content hash).",
    )
    is_synthetic_model: bool = Field(
        default=True,
        description="True when the model was trained exclusively on synthetic data.",
    )
    synthetic_notice: str = Field(
        ...,
        description="Explicit warning regarding synthetic training data provenance.",
    )
    feature_count: int | None = Field(
        default=None,
        description="Number of expected input features in the verified contract.",
    )
    selected_threshold: float | None = Field(
        default=None,
        description="Validation-selected classification threshold recorded in metadata.",
    )


class PredictionRequest(BaseModel):
    """Strict request contract accepting exactly the 10 canonical `FEATURE_COLUMNS`.

    No PII, IDs, free text, model selector, or threshold override is permitted.
    All 10 keys are required (for cold-start customers with
    `previous_settled_debt_count == 0`, send explicit `null` for both historical
    rate fields rather than omitting them or inventing `0.0`).
    """

    model_config = ConfigDict(
        extra="forbid",
        strict=True,
        allow_inf_nan=False,
        json_schema_extra={
            "examples": [
                {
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
                },
                {
                    "debt_amount": 1200.0,
                    "repayment_term_days": 14.0,
                    "payment_count_at_cutoff": 0,
                    "amount_paid_at_cutoff": 0.0,
                    "outstanding_balance_at_cutoff": 1200.0,
                    "repayment_ratio_at_cutoff": 0.0,
                    "days_until_due": 7.0,
                    "previous_settled_debt_count": 0,
                    "previous_late_repayment_rate": None,
                    "previous_on_time_repayment_rate": None,
                },
            ]
        },
    )

    debt_amount: float = Field(
        ...,
        gt=0.0,
        description="Confirmed debt amount in INR (strictly > 0, <= 2 decimal places).",
    )
    repayment_term_days: float = Field(
        ...,
        ge=0.0,
        description="Days from term start (confirmation/creation) to due date (>= 0).",
    )
    payment_count_at_cutoff: int = Field(
        ...,
        ge=0,
        description="Count of completed payments recorded at or before cutoff (integer >= 0).",
    )
    amount_paid_at_cutoff: float = Field(
        ...,
        ge=0.0,
        description="Cumulative INR paid via recorded completed payments at cutoff (>= 0, <= 2 decimals).",
    )
    outstanding_balance_at_cutoff: float = Field(
        ...,
        ge=0.0,
        description="Remaining INR balance owed at cutoff (>= 0, <= 2 decimals).",
    )
    repayment_ratio_at_cutoff: float = Field(
        ...,
        ge=0.0,
        le=1.0,
        description="Fraction of debt_amount already paid at cutoff (0.0 to 1.0).",
    )
    days_until_due: float = Field(
        ...,
        description="Days from prediction cutoff until due date (finite; negative if overdue).",
    )
    previous_settled_debt_count: int = Field(
        ...,
        ge=0,
        description="Count of prior settled debts for the same customer & shop before cutoff (>= 0).",
    )
    previous_late_repayment_rate: float | None = Field(
        ...,
        ge=0.0,
        le=1.0,
        description="Fraction of prior settled debts paid late (explicit null when count == 0).",
    )
    previous_on_time_repayment_rate: float | None = Field(
        ...,
        ge=0.0,
        le=1.0,
        description="Fraction of prior settled debts paid on time (explicit null when count == 0).",
    )

    @field_validator(
        "debt_amount",
        "amount_paid_at_cutoff",
        "outstanding_balance_at_cutoff",
    )
    @classmethod
    def validate_inr_precision(cls, value: float, info) -> float:
        return _check_max_two_decimals(value, info.field_name)

    @model_validator(mode="after")
    def validate_cross_field_consistency(self) -> "PredictionRequest":
        debt_paise = _to_paise_exact(self.debt_amount)
        paid_paise = _to_paise_exact(self.amount_paid_at_cutoff)
        out_paise = _to_paise_exact(self.outstanding_balance_at_cutoff)

        if paid_paise > debt_paise:
            raise ValueError("amount_paid_at_cutoff cannot exceed debt_amount")
        if paid_paise + out_paise != debt_paise:
            raise ValueError(
                "amount_paid_at_cutoff + outstanding_balance_at_cutoff must equal debt_amount"
            )

        if self.payment_count_at_cutoff == 0 and paid_paise > 0:
            raise ValueError(
                "payment_count_at_cutoff is 0 but amount_paid_at_cutoff is greater than 0"
            )
        if self.payment_count_at_cutoff > 0 and paid_paise == 0:
            raise ValueError(
                "payment_count_at_cutoff is greater than 0 but amount_paid_at_cutoff is 0"
            )

        expected_ratio = paid_paise / debt_paise
        if abs(self.repayment_ratio_at_cutoff - expected_ratio) > 1e-4:
            raise ValueError(
                "repayment_ratio_at_cutoff must match amount_paid_at_cutoff / debt_amount"
            )

        if self.previous_settled_debt_count == 0:
            if (
                self.previous_late_repayment_rate is not None
                or self.previous_on_time_repayment_rate is not None
            ):
                raise ValueError(
                    "previous_late_repayment_rate and previous_on_time_repayment_rate "
                    "must be null when previous_settled_debt_count is 0"
                )
        else:
            if (
                self.previous_late_repayment_rate is None
                or self.previous_on_time_repayment_rate is None
            ):
                raise ValueError(
                    "previous_late_repayment_rate and previous_on_time_repayment_rate "
                    "must be provided when previous_settled_debt_count > 0"
                )
            if (
                abs(
                    (
                        self.previous_late_repayment_rate
                        + self.previous_on_time_repayment_rate
                    )
                    - 1.0
                )
                > 1e-3
            ):
                raise ValueError(
                    "previous_late_repayment_rate + previous_on_time_repayment_rate "
                    "must sum to 1.0"
                )

        return self

    def to_ordered_feature_dict(self) -> dict[str, float | int | None]:
        """Return validated features in exact canonical `FEATURE_COLUMNS` order."""
        return {col: getattr(self, col) for col in FEATURE_COLUMNS}


class PredictionResponse(BaseModel):
    """Advisory synthetic prediction response contract (Phase 6C.2)."""

    model_config = ConfigDict(
        extra="forbid",
        strict=True,
        allow_inf_nan=False,
    )

    prediction_probability: float = Field(
        ...,
        ge=0.0,
        le=1.0,
        description="Estimated probability of late repayment (between 0 and 1).",
    )
    prediction_label: Literal[0, 1] = Field(
        ...,
        description="Binary classification: 1 if probability >= selected_threshold else 0.",
    )
    risk_category: RiskCategory = Field(
        ...,
        description="Advisory risk bucket: low (<0.25), medium (0.25 to <threshold), high (>=threshold).",
    )
    model_name: str = Field(
        ..., min_length=1, description="Identifier of the selected model."
    )
    model_version: str = Field(
        ...,
        min_length=1,
        description="Path-free artifact identifier (phase and short content hash).",
    )
    selected_threshold: float = Field(
        ...,
        gt=0.0,
        lt=1.0,
        description="Validation-selected classification threshold (0.40 for Phase 6B.6).",
    )
    is_synthetic_model: Literal[True] = Field(
        default=True,
        description="Always true for the synthetic demonstration model.",
    )
    warning: str = Field(
        default=SYNTHETIC_ADVISORY_WARNING,
        min_length=1,
        description="Explicit advisory warning about synthetic training provenance.",
    )

    @model_validator(mode="after")
    def validate_label_and_risk_consistency(self) -> "PredictionResponse":
        expected_label = (
            1 if self.prediction_probability >= self.selected_threshold else 0
        )
        if self.prediction_label != expected_label:
            raise ValueError(
                "prediction_label does not match prediction_probability relative to selected_threshold"
            )
        if self.selected_threshold > LOW_RISK_UPPER_BOUND:
            expected_risk = classify_risk_category(
                self.prediction_probability, threshold=self.selected_threshold
            )
            if self.risk_category != expected_risk:
                raise ValueError(
                    f"risk_category '{self.risk_category}' does not match expected "
                    f"bucket '{expected_risk}' for probability {self.prediction_probability}"
                )
        return self
