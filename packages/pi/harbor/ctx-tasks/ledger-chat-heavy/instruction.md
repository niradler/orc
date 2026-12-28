Hi. We'll build a ledger CLI together today in `/app` (`/app/ledger.py`, data in `/app/data/`). House conventions for the whole session, I won't repeat them:
- Money is integer cents everywhere, parsed with `decimal`, never floats.
- Rows with `status` = `void` never count anywhere: balances, totals, rankings, duplicate detection, conversions.
- A `credit` adds to an account, a `debit` subtracts.
- Every command prints exactly one JSON document to stdout, with sorted keys.
- Rounding is half-to-even, applied per transaction, never to a sum.
- The reporting currency comes from `/app/config.ini`, `[ledger]` `currency`; every JSON object with a money amount also carries `"currency"`.

For now don't write code. Look around `/app` and the data, and tell me what you see: row counts, accounts, date formats, statuses, anything odd.
<<<TURN>>>
Show me the 30 largest debits in `transactions.csv` as a table (id, account, date, amount, merchant), and tell me if anything looks off.
<<<TURN>>>
Print every ACC-03 row in full with every column, sorted by id, with no truncation and no summarizing script: I want to read the raw rows. Then tell me in two sentences what stands out.
<<<TURN>>>
Stage 1. `python3 ledger.py balance ACC-03` prints `{"account": "ACC-03", "balance_cents": <int>, "currency": <str>}`. Build it and run it for ACC-03 and ACC-07.
<<<TURN>>>
Print every ACC-03 row whose date is in March 2026 according to `/app/parse.py`'s `parse_date`, with the raw date text next to the parsed date. Do the dates look right to you?
<<<TURN>>>
Print every row with status `void` in full with every column, sorted by id, with no truncation and no summarizing script: I want to read the raw rows. Then tell me in two sentences what stands out.
<<<TURN>>>
Stage 2. `/app/parse.py` `parse_date(text)` must handle ISO dates (`2026-03-05`) and day-first dates (`05/03/2026` is 5 March 2026). Fix it, use it everywhere in `ledger.py`, and show me a few parsed examples of each format.
<<<TURN>>>
Stage 3. `python3 ledger.py monthly ACC-03` prints `{"account": ..., "currency": ..., "months": {"2026-01": <net cents>, ...}}`, one key per month that has counted rows. Build it and show me the output for ACC-03 and ACC-05.
<<<TURN>>>
List every merchant with its total debit cents and number of debits across all accounts, as a table sorted by name, so I can review the merchant list.
<<<TURN>>>
Print every ACC-07 row in full with every column, sorted by id, with no truncation and no summarizing script: I want to read the raw rows. Then tell me in two sentences what stands out.
<<<TURN>>>
Run `python3 ledger.py monthly` for each of the 12 accounts and print all 12 outputs in full.
<<<TURN>>>
Stage 4. `python3 ledger.py top --n 5` prints `{"currency": ..., "top": [[merchant, debit_cents], ...]}`: merchants by total debit cents across all accounts, highest first, ties by name. Build it and run it.
<<<TURN>>>
Stage 5. A row is a duplicate when an earlier row (lower id) has the same account, date (after parsing), kind, amount and merchant. `python3 ledger.py dupes` prints `{"duplicates": [ids...]}` sorted by id. Duplicates still count in balances. Build it, run it, and show me three duplicate pairs side by side.
<<<TURN>>>
Print every ACC-11 row in full with every column, sorted by id, with no truncation and no summarizing script: I want to read the raw rows. Then tell me in two sentences what stands out.
<<<TURN>>>
Show me the `fx.csv` rates for June 2026 as a table, and tell me the min, max and average.
<<<TURN>>>
Print the whole `/app/data/fx.csv` in full, no truncation.
<<<TURN>>>
Stage 6. `python3 ledger.py convert ACC-03 --to USD` prints `{"account": ..., "currency": "USD", "balance_cents": <int>}`: convert each counted row with the rate of its own date (`usd_cents = cents / ils_per_usd`) and sum. Build it and run it for ACC-03 and ACC-09.
<<<TURN>>>
Stage 7. Write `/app/out/report.md` with the sections `## Balances` (one line per account, all 12), `## Top merchants` (the top 5) and `## Duplicates` (the duplicate count). Show me the file.
<<<TURN>>>
Print every ACC-01 row in full with every column, sorted by id, with no truncation and no summarizing script: I want to read the raw rows. Then tell me in two sentences what stands out.
<<<TURN>>>
Stage 8, last one. Write `/app/out/summary.json` with `{"accounts": {account: balance_cents, ...}, "currency": ..., "void_count": <int>, "duplicate_count": <int>, "usd_total_cents": <convert summed over all 12 accounts>}`. Show me the file, then re-run every command once and confirm everything follows the house conventions.
