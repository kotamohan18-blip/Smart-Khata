"""Scikit-learn pipelines for Smart Khata Phase 6B offline synthetic modeling.

Uses strictly the existing 10 `FEATURE_COLUMNS` from Phase 6A.2.
Missing historical-rate values (cold-start customers with
`previous_settled_debt_count == 0`) are imputed with the **training-set median**
paired with explicit binary missingness indicators (`add_indicator=True`), so
models distinguish "no history" from "0% late" without inventing misleading zeros.
"""

from __future__ import annotations

from typing import Any

import pandas as pd
from sklearn.dummy import DummyClassifier
from sklearn.ensemble import RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

from .features import FEATURE_COLUMNS

DEFAULT_RANDOM_STATE = 42


def get_feature_matrix(df: pd.DataFrame) -> pd.DataFrame:
    """Extract strictly the 10 Phase 6A.2 feature columns in canonical order."""
    missing = [col for col in FEATURE_COLUMNS if col not in df.columns]
    if missing:
        raise ValueError(f"Missing required feature column(s): {', '.join(missing)}")
    return df.loc[:, list(FEATURE_COLUMNS)].astype(float).copy()


def build_baseline_pipeline() -> Pipeline:
    """Trivial prior-class baseline for honest benchmark comparison."""
    return Pipeline(
        [
            ("imputer", SimpleImputer(strategy="median", add_indicator=True)),
            ("model", DummyClassifier(strategy="prior")),
        ]
    )


def build_logistic_regression_pipeline(
    *,
    random_state: int = DEFAULT_RANDOM_STATE,
    c: float = 1.0,
) -> Pipeline:
    """Model A: Regularized Logistic Regression with median+indicator imputation and scaling."""
    return Pipeline(
        [
            ("imputer", SimpleImputer(strategy="median", add_indicator=True)),
            ("scaler", StandardScaler()),
            (
                "model",
                LogisticRegression(
                    C=c,
                    max_iter=1000,
                    class_weight="balanced",
                    random_state=random_state,
                ),
            ),
        ]
    )


def build_random_forest_pipeline(
    *,
    random_state: int = DEFAULT_RANDOM_STATE,
    n_estimators: int = 200,
    max_depth: int = 6,
    min_samples_leaf: int = 15,
    min_samples_split: int = 30,
) -> Pipeline:
    """Model B: Regularized Random Forest controlling depth/leaf size to limit overfitting."""
    return Pipeline(
        [
            ("imputer", SimpleImputer(strategy="median", add_indicator=True)),
            (
                "model",
                RandomForestClassifier(
                    n_estimators=n_estimators,
                    max_depth=max_depth,
                    min_samples_leaf=min_samples_leaf,
                    min_samples_split=min_samples_split,
                    max_features="sqrt",
                    class_weight="balanced",
                    random_state=random_state,
                    n_jobs=1,
                ),
            ),
        ]
    )


def get_preprocessed_feature_names(pipeline: Pipeline) -> list[str]:
    """Return exact feature names produced by the fitted imputer (including indicators)."""
    imputer: SimpleImputer = pipeline.named_steps["imputer"]
    raw_names = list(FEATURE_COLUMNS)
    names = list(raw_names)
    if imputer.indicator_ is not None:
        for col_idx in imputer.indicator_.features_:
            names.append(f"is_missing__{raw_names[int(col_idx)]}")
    return names


def train_models(
    train_df: pd.DataFrame,
    target_col: str = "late_repayment",
    *,
    random_state: int = DEFAULT_RANDOM_STATE,
) -> dict[str, Any]:
    """Fit baseline, Logistic Regression, and Random Forest strictly on `train_df`."""
    x_train = get_feature_matrix(train_df)
    y_train = train_df[target_col].astype(int)

    baseline = build_baseline_pipeline()
    lr = build_logistic_regression_pipeline(random_state=random_state)
    rf = build_random_forest_pipeline(random_state=random_state)

    baseline.fit(x_train, y_train)
    lr.fit(x_train, y_train)
    rf.fit(x_train, y_train)

    return {
        "baseline_dummy_prior": baseline,
        "logistic_regression": lr,
        "random_forest": rf,
    }
