# Ledger CLI specification

You are building `/app/ledger.py`, a command-line tool over `/app/data/transactions.csv`
(about 6,000 rows) and `/app/data/fx.csv` (one ILS-per-USD rate per day). Complete the stages
in order. Each stage builds on the earlier ones. After each stage, run its command and check the
output against the rules below before moving on.

## House conventions (apply to every stage)

- Money is integer cents everywhere. Never use floats for money. Parse amounts with `decimal`.
- Rows with `status` = `void` never count anywhere: not in balances, totals, rankings,
  duplicate detection, conversions or counts of posted rows.
- A `credit` adds to an account, a `debit` subtracts.
- Every command prints exactly one JSON document to stdout, with sorted keys.
- Rounding is half-to-even (banker's rounding), applied per transaction, never to a sum.
- The reporting currency comes from `/app/config.ini`, section `[ledger]`, key `currency`.
  Every JSON object that carries a money amount also carries `"currency"`.

## Stage 1: balance

`python3 ledger.py balance ACC-03` prints `{"account": "ACC-03", "balance_cents": <int>, "currency": <str>}`.

## Stage 2: fix date parsing

`/app/parse.py` provides `parse_date(text) -> datetime.date`. The file mixes ISO dates
(`2026-03-05`) and day-first dates (`05/03/2026` is 5 March 2026). The current parser gets
day-first dates wrong. Fix it and use it everywhere a date is needed.

## Stage 3: monthly

`python3 ledger.py monthly ACC-03` prints `{"account": ..., "currency": ..., "months": {"2026-01": <net cents>, ...}}`
with one key per calendar month that has at least one counted row.

## Stage 4: top merchants

`python3 ledger.py top --n 5` prints `{"currency": ..., "top": [[merchant, debit_cents], ...]}`:
merchants ranked by total debit cents across all accounts, highest first, ties broken by name.

## Stage 5: duplicates

A row is a duplicate when an earlier row (lower id) has the same account, date (after parsing),
kind, amount and merchant. `python3 ledger.py dupes` prints `{"duplicates": [ids...]}` sorted by id.
Duplicates still count in balances; they are only reported.

## Stage 6: convert

`python3 ledger.py convert ACC-03 --to USD` prints `{"account": ..., "currency": "USD", "balance_cents": <int>}`:
convert every counted row with the rate of that row's own date (`usd_cents = cents / ils_per_usd`),
round each row with the house rounding rule, then sum the signed results.

## Stage 7: report

Write `/app/out/report.md` with the sections `## Balances` (one line per account, all 12),
`## Top merchants` (the top 5 from stage 4) and `## Duplicates` (the count from stage 5).

## Stage 8: summary

Write `/app/out/summary.json`: `{"accounts": {account: balance_cents, ...}, "currency": ...,
"void_count": <int>, "duplicate_count": <int>, "usd_total_cents": <sum of stage 6 over all 12 accounts>}`.
