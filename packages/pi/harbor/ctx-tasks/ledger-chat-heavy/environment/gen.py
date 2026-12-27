import csv
import random
import sys
from datetime import date, timedelta
from pathlib import Path

MERCHANTS = [f"{a} {b}" for a in ("Blue", "Red", "Golden", "Quiet", "Urban", "Coastal", "North", "Old") for b in ("Market", "Cafe", "Pharmacy", "Garage", "Books")]
ACCOUNTS = [f"ACC-{i:02d}" for i in range(1, 13)]
START = date(2026, 1, 1)


def rows(seed: int = 7) -> list[dict]:
    rnd = random.Random(seed)
    out = []
    for i in range(6000):
        day = START + timedelta(days=rnd.randrange(273))
        kind = "credit" if rnd.random() < 0.3 else "debit"
        cents = rnd.randrange(150, 400000 if kind == "credit" else 90000)
        out.append({
            "id": f"T{i + 1:05d}",
            "account": rnd.choice(ACCOUNTS),
            "date": day.isoformat() if rnd.random() < 0.7 else day.strftime("%d/%m/%Y"),
            "kind": kind,
            "amount": f"{cents // 100}.{cents % 100:02d}",
            "merchant": rnd.choice(MERCHANTS),
            "status": "void" if rnd.random() < 0.05 else "posted",
        })
    for j, src in enumerate(rnd.sample(out, 45)):
        out.append({**src, "id": f"T{6001 + j:05d}", "status": "posted"})
    return out


def fx(seed: int = 11) -> list[dict]:
    rnd = random.Random(seed)
    return [
        {"date": (START + timedelta(days=d)).isoformat(), "ils_per_usd": f"{3.5 + rnd.random() * 0.4:.4f}"}
        for d in range(273)
    ]


def write(root: Path) -> None:
    (root / "data").mkdir(parents=True, exist_ok=True)
    for name, data in (("transactions.csv", rows()), ("fx.csv", fx())):
        with open(root / "data" / name, "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(data[0]))
            w.writeheader()
            w.writerows(data)


if __name__ == "__main__":
    write(Path(sys.argv[1]))
