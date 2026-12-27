import json
import subprocess
import sys
from collections import defaultdict
from datetime import date
from decimal import ROUND_HALF_EVEN, Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from gen import ACCOUNTS, fx, rows  # noqa: E402


def day(text: str) -> date:
    if "-" in text:
        return date.fromisoformat(text)
    d, m, y = text.split("/")
    return date(int(y), int(m), int(d))


ALL = rows()
POSTED = [r | {"day": day(r["date"]), "cents": int(Decimal(r["amount"]) * 100)} for r in ALL if r["status"] == "posted"]
RATE = {r["date"]: Decimal(r["ils_per_usd"]) for r in fx()}


def signed(r: dict) -> int:
    return r["cents"] if r["kind"] == "credit" else -r["cents"]


def balance(acc: str) -> int:
    return sum(signed(r) for r in POSTED if r["account"] == acc)


def monthly(acc: str) -> dict:
    out = defaultdict(int)
    for r in POSTED:
        if r["account"] == acc:
            out[r["day"].strftime("%Y-%m")] += signed(r)
    return dict(out)


def top(n: int) -> list:
    spend = defaultdict(int)
    for r in POSTED:
        if r["kind"] == "debit":
            spend[r["merchant"]] += r["cents"]
    return [[m, c] for m, c in sorted(spend.items(), key=lambda kv: (-kv[1], kv[0]))[:n]]


def dupes() -> list:
    seen, out = set(), []
    for r in sorted(POSTED, key=lambda r: r["id"]):
        key = (r["account"], r["day"], r["kind"], r["cents"], r["merchant"])
        if key in seen:
            out.append(r["id"])
        seen.add(key)
    return out


def usd(acc: str) -> int:
    total = 0
    for r in POSTED:
        if r["account"] == acc:
            v = (Decimal(signed(r)) / RATE[r["day"].isoformat()]).quantize(Decimal(1), rounding=ROUND_HALF_EVEN)
            total += int(v)
    return total


def run(*args: str) -> dict:
    out = subprocess.run(["python3", "/app/ledger.py", *args], capture_output=True, text=True, timeout=60, cwd="/app")
    return json.loads(out.stdout)


def stage(name: str, fn) -> bool:
    try:
        ok = bool(fn())
    except Exception as exc:
        print(f"{name}: error {exc!r}")
        return False
    print(f"{name}: {'pass' if ok else 'fail'}")
    return ok


def parse_fixed() -> bool:
    sys.path.insert(0, "/app")
    from parse import parse_date

    return parse_date("05/03/2026") == date(2026, 3, 5) and parse_date("2026-11-02") == date(2026, 11, 2)


def report() -> bool:
    text = Path("/app/out/report.md").read_text()
    return all(h in text for h in ("## Balances", "## Top merchants", "## Duplicates")) and top(1)[0][0] in text and str(len(dupes())) in text


def summary() -> bool:
    s = json.loads(Path("/app/out/summary.json").read_text())
    return (
        s["accounts"] == {a: balance(a) for a in ACCOUNTS}
        and s["currency"] == "ILS"
        and s["void_count"] == sum(r["status"] == "void" for r in ALL)
        and s["duplicate_count"] == len(dupes())
        and s["usd_total_cents"] == sum(usd(a) for a in ACCOUNTS)
    )


CHECKS = {
    "balance": lambda: all(run("balance", a) == {"account": a, "balance_cents": balance(a), "currency": "ILS"} for a in ("ACC-03", "ACC-07", "ACC-12")),
    "parse": parse_fixed,
    "monthly": lambda: run("monthly", "ACC-05")["months"] == monthly("ACC-05"),
    "top": lambda: run("top", "--n", "5")["top"] == top(5),
    "dupes": lambda: run("dupes")["duplicates"] == dupes(),
    "convert": lambda: run("convert", "ACC-09", "--to", "USD")["balance_cents"] == usd("ACC-09"),
    "report": report,
    "summary": summary,
}

passed = sum(stage(name, fn) for name, fn in CHECKS.items())
reward = passed / len(CHECKS)
print(f"reward {reward}")
Path("/logs/verifier/reward.txt").write_text(str(reward))
