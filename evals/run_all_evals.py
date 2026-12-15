from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

SUITES = [
    ("Backend & MCP Tests", "services/backend/tests"),
    ("Prompt-Injection Security Bench", "evals/injection-bench"),
    ("Slide Verbatim & Chart WER Bench", "evals/slide-bench"),
    ("Watcher Interrupt Policy Replay", "evals/watcher-replay"),
]


def main() -> int:
    print("# Virtuable Agentic — Evaluation Scorecard\n")
    print("| Suite | Status |")
    print("| :--- | :--- |")
    failed = 0

    for label, path in SUITES:
        res = subprocess.run(
            [sys.executable, "-m", "pytest", str(ROOT / path), "-q"],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
        )
        summary = (res.stdout.strip().splitlines() or ["no output"])[-1]
        status = f"PASS ({summary})" if res.returncode == 0 else f"FAIL ({summary})"
        print(f"| {label} | {status} |")
        if res.returncode != 0:
            failed += 1
            print(res.stdout)
            print(res.stderr)

    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
