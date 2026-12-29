"""Summarize local SARIF 2.1.0 without emitting free-form report fields."""
import argparse
import json
from collections import Counter
from pathlib import Path


def category(item, key, choices):
    value = item.get(key, "unspecified")
    return value if value in choices else "unspecified"


def summarize(run):
    results = run.get("results")
    counts = Counter()
    if results is not None and not isinstance(results, list):
        raise ValueError
    for item in results or []:
        if not isinstance(item, dict):
            raise ValueError
        level = category(item, "level", ("error", "warning", "note", "none"))
        state = category(item, "baselineState", ("new", "unchanged", "updated", "absent"))
        suppressions = item.get("suppressions", [])
        if not isinstance(suppressions, list):
            raise ValueError
        counts[level, state, bool(suppressions)] += 1
    return {
        "records": len(results) if results is not None else None,
        "groups": [
            dict(level=k[0], baseline=k[1], has_suppressions=k[2], count=v)
            for k, v in sorted(counts.items())
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    try:
        data = json.loads(args.report.read_text(encoding="utf-8-sig"))
        if data["version"] != "2.1.0" or not isinstance(data["runs"], list):
            raise ValueError
        summaries = [summarize(run) for run in data["runs"]]
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        parser.error("No se pudo leer el informe como SARIF 2.1.0.")
    print(json.dumps(summaries, indent=2))


if __name__ == "__main__":
    main()
