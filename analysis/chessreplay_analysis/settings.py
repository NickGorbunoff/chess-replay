import math
from collections.abc import Mapping
from dataclasses import dataclass, fields

from .pgn import InputError


@dataclass(frozen=True)
class AnalysisSettings:
    depth: int = 12
    time_seconds: float = 0.25
    timeout_seconds: float = 5.0
    threshold_cp: int = 150
    max_positions: int = 100
    threads: int = 1
    hash_mb: int = 16


def read_settings(values: Mapping[str, object]) -> AnalysisSettings:
    defaults = AnalysisSettings()
    unknown = values.keys() - {field.name for field in fields(defaults)}
    if unknown:
        raise InputError(f"Unknown analysis setting: {min(unknown)}")

    def integer(name: str, default: int, maximum: int) -> int:
        value = values.get(name, default)
        if type(value) is not int or not 1 <= value <= maximum:
            raise InputError(f"{name} must be an integer from 1 to {maximum}")
        return value

    def seconds(name: str, default: float, maximum: float) -> float:
        value = values.get(name, default)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise InputError(f"{name} must be a number in (0, {maximum}]")
        if not 0 < value <= maximum or not math.isfinite(value):
            raise InputError(f"{name} must be a number in (0, {maximum}]")
        return float(value)

    return AnalysisSettings(
        depth=integer("depth", defaults.depth, 50),
        time_seconds=seconds("time_seconds", defaults.time_seconds, 60),
        timeout_seconds=seconds("timeout_seconds", defaults.timeout_seconds, 60),
        threshold_cp=integer("threshold_cp", defaults.threshold_cp, 10_000),
        max_positions=integer("max_positions", defaults.max_positions, 1_000),
        threads=integer("threads", defaults.threads, 16),
        hash_mb=integer("hash_mb", defaults.hash_mb, 1_024),
    )
