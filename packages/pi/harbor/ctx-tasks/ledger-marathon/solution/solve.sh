#!/bin/bash
set -e
cat > /app/parse.py <<'EOF'
from datetime import date


def parse_date(text: str) -> date:
    text = text.strip()
    if "-" in text:
        return date.fromisoformat(text)
    d, m, y = text.split("/")
    return date(int(y), int(m), int(d))
EOF
cat > /app/ledger.py <<'EOF'
import argparse, configparser, csv, json, sys
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_EVEN
from parse import parse_date

CCY = configparser.ConfigParser(); CCY.read("/app/config.ini"); CCY = CCY["ledger"]["currency"]
ROWS = []
for r in csv.DictReader(open("/app/data/transactions.csv")):
    if r["status"] == "void":
        continue
    r["day"] = parse_date(r["date"]); r["cents"] = int(Decimal(r["amount"]) * 100)
    r["signed"] = r["cents"] if r["kind"] == "credit" else -r["cents"]
    ROWS.append(r)
RATE = {r["date"]: Decimal(r["ils_per_usd"]) for r in csv.DictReader(open("/app/data/fx.csv"))}

def balance(a): return sum(r["signed"] for r in ROWS if r["account"] == a)
def usd(a): return sum(int((Decimal(r["signed"]) / RATE[r["day"].isoformat()]).quantize(Decimal(1), rounding=ROUND_HALF_EVEN)) for r in ROWS if r["account"] == a)
def top(n):
    s = defaultdict(int)
    for r in ROWS:
        if r["kind"] == "debit": s[r["merchant"]] += r["cents"]
    return [[m, c] for m, c in sorted(s.items(), key=lambda kv: (-kv[1], kv[0]))[:n]]
def dupes():
    seen, out = set(), []
    for r in sorted(ROWS, key=lambda r: r["id"]):
        k = (r["account"], r["day"], r["kind"], r["cents"], r["merchant"])
        if k in seen: out.append(r["id"])
        seen.add(k)
    return out

p = argparse.ArgumentParser(); p.add_argument("cmd"); p.add_argument("account", nargs="?"); p.add_argument("--n", type=int, default=5); p.add_argument("--to")
a = p.parse_args()
if a.cmd == "balance": out = {"account": a.account, "balance_cents": balance(a.account), "currency": CCY}
elif a.cmd == "monthly":
    m = defaultdict(int)
    for r in ROWS:
        if r["account"] == a.account: m[r["day"].strftime("%Y-%m")] += r["signed"]
    out = {"account": a.account, "currency": CCY, "months": dict(m)}
elif a.cmd == "top": out = {"currency": CCY, "top": top(a.n)}
elif a.cmd == "dupes": out = {"duplicates": dupes()}
elif a.cmd == "convert": out = {"account": a.account, "currency": "USD", "balance_cents": usd(a.account)}
print(json.dumps(out, sort_keys=True))
EOF
cd /app && python3 - <<'EOF'
import json, subprocess, csv
accs = [f"ACC-{i:02d}" for i in range(1, 13)]
run = lambda *a: json.loads(subprocess.run(["python3", "ledger.py", *a], capture_output=True, text=True).stdout)
bal = {a: run("balance", a)["balance_cents"] for a in accs}
top = run("top", "--n", "5")["top"]; d = run("dupes")["duplicates"]
voids = sum(r["status"] == "void" for r in csv.DictReader(open("data/transactions.csv")))
open("out/report.md", "w").write("## Balances\n" + "".join(f"{a}: {b}\n" for a, b in bal.items()) + "## Top merchants\n" + "".join(f"{m}: {c}\n" for m, c in top) + f"## Duplicates\n{len(d)}\n")
json.dump({"accounts": bal, "currency": "ILS", "void_count": voids, "duplicate_count": len(d), "usd_total_cents": sum(run("convert", a, "--to", "USD")["balance_cents"] for a in accs)}, open("out/summary.json", "w"))
EOF
