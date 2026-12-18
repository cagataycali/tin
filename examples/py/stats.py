# Plain Python, called from stats.tin. Nothing in here knows about Tin.
import statistics
from dataclasses import dataclass


@dataclass
class Summary:
    mean: float
    median: float
    stdev: float


def summarize(values: list[float]) -> Summary:
    return Summary(statistics.mean(values), statistics.median(values), statistics.stdev(values))


def parse_csv_row(line: str) -> list[str]:
    import csv
    return next(csv.reader([line]))


def must_be_positive(n: int) -> int:
    if n <= 0:
        raise ValueError(f"{n} is not positive")
    return n * 2


def kinds(x: float, xs: list[float], n: int) -> str:
    return f"{type(x).__name__} {[type(v).__name__ for v in xs]} {type(n).__name__}"
