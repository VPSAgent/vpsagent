#!/usr/bin/env python3
"""
Runs the bootstrap Python unittest suite in parallel across CPU cores.

Zero external dependencies: discovers all `test_*.py` files under `bootstrap/`,
groups tests by TestCase class so `setUpClass`/`tearDownClass` hooks stay intact,
and executes classes across a process pool (largest classes first to avoid a long tail).

    python3 bootstrap/run_tests.py
    python3 bootstrap/run_tests.py -j 4
"""

from __future__ import annotations

import argparse
import concurrent.futures
import io
import os
import sys
import time
import unittest
from pathlib import Path
from typing import Any

BOOTSTRAP_DIR = Path(__file__).resolve().parent


def _discover_classes(start_dir: str, pattern: str) -> tuple[list[tuple[str, int]], list[str]]:
    if start_dir not in sys.path:
        sys.path.insert(0, start_dir)
    loader = unittest.TestLoader()
    suite = loader.discover(start_dir, pattern=pattern)
    if loader.errors:
        return [], list(loader.errors)
    counts: dict[str, int] = {}

    def walk(node: unittest.TestSuite | unittest.TestCase) -> None:
        if isinstance(node, unittest.TestSuite):
            for child in node:
                walk(child)
        else:
            key = f"{node.__class__.__module__}.{node.__class__.__qualname__}"
            counts[key] = counts.get(key, 0) + 1

    walk(suite)
    # Schedule the largest test classes first (LPT) to minimize tail latency.
    return sorted(counts.items(), key=lambda item: (-item[1], item[0])), []


def _run_class(args: tuple[str, str]) -> dict[str, Any]:
    start_dir, class_name = args
    if start_dir not in sys.path:
        sys.path.insert(0, start_dir)
    t0 = time.monotonic()
    loader = unittest.TestLoader()
    suite = loader.loadTestsFromName(class_name)
    stream = io.StringIO()
    runner = unittest.TextTestRunner(stream=stream, verbosity=0)
    result = runner.run(suite)
    elapsed = time.monotonic() - t0
    return {
        "name": class_name,
        "elapsed": elapsed,
        "testsRun": result.testsRun,
        "failures": [(str(t), tb) for t, tb in result.failures],
        "errors": [(str(t), tb) for t, tb in result.errors],
        "skipped": len(result.skipped),
        "expectedFailures": len(result.expectedFailures),
        "unexpectedSuccesses": [str(t) for t in result.unexpectedSuccesses],
        "ok": result.wasSuccessful(),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Run bootstrap Python tests in parallel.")
    parser.add_argument(
        "-j",
        "--jobs",
        type=int,
        default=min(os.cpu_count() or 1, 8),
        help="number of parallel worker processes (default: min(cpu_count, 8))",
    )
    parser.add_argument("-p", "--pattern", default="test_*.py", help="test file glob pattern")
    options = parser.parse_args()

    start_dir = str(BOOTSTRAP_DIR)
    classes, discovery_errors = _discover_classes(start_dir, options.pattern)
    if discovery_errors:
        for err in discovery_errors:
            print("=" * 70, file=sys.stderr)
            print(err, file=sys.stderr)
        print(
            f"FAILED (discovery_errors={len(discovery_errors)})",
            file=sys.stderr,
        )
        return 1
    if not classes:
        print("No tests discovered.", file=sys.stderr)
        return 1

    jobs = max(1, min(options.jobs, len(classes)))
    print(
        f"Running {sum(c for _, c in classes)} Python tests across {len(classes)} classes "
        f"with {jobs} worker(s)...",
        flush=True,
    )

    t_start = time.monotonic()
    total_tests = 0
    total_skipped = 0
    failures: list[tuple[str, str]] = []
    errors: list[tuple[str, str]] = []
    unexpected: list[str] = []

    work = [(start_dir, name) for name, _ in classes]
    with concurrent.futures.ProcessPoolExecutor(max_workers=jobs) as pool:
        for res in pool.map(_run_class, work):
            total_tests += res["testsRun"]
            total_skipped += res["skipped"]
            failures.extend(res["failures"])
            errors.extend(res["errors"])
            unexpected.extend(res["unexpectedSuccesses"])
            status = "OK" if res["ok"] else "FAIL"
            print(
                f"  [{status:4s}] {res['elapsed']:5.2f}s  {res['name']} ({res['testsRun']} tests)",
                flush=True,
            )

    total_elapsed = time.monotonic() - t_start
    for label, items in (("ERROR", errors), ("FAIL", failures)):
        for test_name, tb in items:
            print("=" * 70, file=sys.stderr)
            print(f"{label}: {test_name}", file=sys.stderr)
            print("-" * 70, file=sys.stderr)
            print(tb, file=sys.stderr)
    for test_name in unexpected:
        print(f"UNEXPECTED SUCCESS: {test_name}", file=sys.stderr)

    print("-" * 70, flush=True)
    summary = f"Ran {total_tests} tests in {total_elapsed:.2f}s"
    if total_skipped:
        summary += f" (skipped={total_skipped})"
    print(summary, flush=True)
    if failures or errors or unexpected:
        print(
            f"FAILED (failures={len(failures)}, errors={len(errors)}, unexpected={len(unexpected)})",
            file=sys.stderr,
        )
        return 1
    print("OK", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
