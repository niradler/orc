# Initial CodeQL backlog triage â€” 2026-12-09

Backlog issue: https://github.com/niradler/orc/issues/680. Related setup audit: #677.

## Scope and confidence

Snapshot: **914 open candidates**, all reported against `789493eef7c292cf5c91f66572b9a0cb57436dcb`: **53 critical, 855 high, 6 medium**, across 21 rule families. Counts come from the paginated authenticated GitHub code-scanning API, not a screenshot or first page.

This is a backlog-level triage with targeted source tracing and a reproduced parser defect, **not an exhaustive audit of all 914 data-flow paths**. Severity below is the scanner rating; it is not an exploitability verdict. No critical vulnerability has been confirmed by this review. Remaining candidates stay open; nothing was dismissed or suppressed. Scope is CodeQL, not a new dependency or secret scan.

## What is worth fixing

Effort is estimated engineering time including focused regression coverage, excluding review/CI latency.

| Priority | Finding / evidence | Recommendation | Effort |
| --- | --- | --- | --- |
| P1 | [#23](https://github.com/niradler/orc/security/code-scanning/23), [#24](https://github.com/niradler/orc/security/code-scanning/24): overlapping repeated model suffix alternatives cause excessive regex backtracking. Public `resolveModelPrice` call took ~1,159 ms for a 136-character malformed model on Bun 1.4.4. Caller: chat analytics `addToModelBucket`. | **Fix now.** Use the existing RE2JS linear-time engine with the original suffix grammar, and test rejection speed plus pricing compatibility. Fixed locally: ~0.035 ms for the same input. This confirms a CPU-blocking defect; remote unauthenticated exploitation is not established. | Easy, 1â€“2 h |
| P1 investigation | 651 JS path candidates, including 450 outside test files. High-value boundaries: static assets, skill imports/exports, session files, package/agent services and local/SSH execution paths. Existing skill-file realpath/symlink guards and static-file child checks mean a flagged filesystem call alone is insufficient. | Verify traversal, absolute paths, symlink/junction escapes and project authorization through API/MCP interfaces. Fix demonstrated boundary crossings first. Do not globally constrain intentionally user-selected workspace paths. | 2â€“4 days to review priority boundaries; simple confirmed fixes 2â€“6 h each |
| P2 | 109 storage candidates: **103 in tests**, six outside tests. `api-hosts.ts` really persists saved tokens/custom headers as browser localStorage JSON; URL/id-only writes and folder history are also flagged. | Retaining browser-readable credentials is a real exposure if same-origin script execution/profile access is obtained, not proof of an independent credential theft exploit. Design credential lifecycle/remembering and migration before changing it. Encryption with a key stored in the same browser origin does not resolve the XSS boundary. | Medium, 1â€“3 days; product decision required |
| P2 | [#197â€“199](https://github.com/niradler/orc/security/code-scanning/197) shell-interpolated macOS launchctl paths; [#195](https://github.com/niradler/orc/security/code-scanning/195) nested Windows cmd/PowerShell startup string. | Worth hardening with executable + argv / controlled stdin. Quoting an interpolated path is fragile. No attacker-controlled remote path or end-to-end exploit confirmed here; test spaces, quotes, dollar syntax and platform startup behavior before calling these fixed. | Easyâ€“medium, 2â€“6 h plus macOS/Windows verification |
| P2 investigation | 21 polynomial-regex candidates plus resource/markup conversion cases. Some inputs are already bounded: upload filenames are sliced before processing and passage chunks are bounded. Other paths process imported documents/transcripts. | Measure adversarial input at real interfaces, check upstream size limits, then replace only demonstrated slow parsers. | 1â€“2 days to prioritize; 1â€“4 h per straightforward parser |
| P3 | [#902](https://github.com/niradler/orc/security/code-scanning/902), [#903](https://github.com/niradler/orc/security/code-scanning/903): cryptographic bytes mapped modulo alphabet size. | Bias is real, but predictability/auth bypass is not established. Trace all ID/token consumers before deciding urgency; rejection sampling is a small compatibility-preserving fix if justified. | Easy code change, 1â€“3 h including consumer checks |
| Low priority / verify context | All **35 insecure-randomness** candidates are in test files. Many network/process alerts are configured destinations, harnesses, or the intended command-execution feature. | No blanket behavioral restriction or mass dismissal. Confirm fixture-only use and trust boundary per group before proposing dispositions. | Review, ~0.5â€“1 day for grouped context checks |

## Critical-rated candidates: source-level triage

These groups account for **all 53 critical-rated candidates**. This is source-level prioritization, not 53 successful exploit reproductions.

| Candidate IDs | Count | Assessment and next action |
| --- | ---: | --- |
| 51, 53â€“64, 76â€“78 | 16 | Agent status, CLI/SDK/MCP API calls use environment/configuration-selected servers. Source inspection of representative MCP/rule/agent clients shows configured API bases, not arbitrary server-side request URLs supplied by an unauthenticated caller. Verify redirects, credential forwarding and who may edit configuration; SSRF not confirmed. |
| 65 | 1 | Skill importer builds GitHub API URLs from validated repositories; HTTPS host parsing and `redirect: "error"` are present. No bypass demonstrated. Retain existing validation; add a targeted test only if a gap is reproduced. |
| 73 | 1 | Desktop daemon health reader refuses redirects and uses a timeout. Trace all callers' host selection before final disposition. |
| 52, 66â€“72, 74â€“75, 79â€“85 | 17 | Test fixtures, screenshot/demo scripts and operator-run desktop updater. These are lower priority than server-facing URL sources; inspect invocation/configuration before dismissing individually. |
| 1â€“2 | 2 | Session upload/sync Python clients intentionally target an operator-specified ORC endpoint/upload URL. Upload validates HTTP(S), rejects embedded credentials, bounds payloads and rejects redirects. Sync also rejects redirects. No server-side untrusted URL source demonstrated. |
| 3â€“6 | 4 | Python validation/evaluation tools launch selected binaries with argument arrays. Supplying a local executable is not itself shell injection. Verify provenance of executable and any downstream argument interpretation. |
| 196, 200â€“202 | 4 | Background jobs intentionally execute authorized shell commands; environment overrides are filtered and cwd is validated. Review API/MCP authorization for privilege escalation; do not break the feature by banning shell syntax. |
| 197â€“199 | 3 | macOS launchctl shell strings: worthwhile argv hardening; exploitability depends on path/environment control. |
| 204â€“208 | 5 | Desktop startup/setup, preview-store DPAPI helper, document runtime and release command wrapper. Representative sinks use argv arrays; the DPAPI helper's script is fixed and data is passed separately. Executable provenance/Windows wrappers still need targeted verification. |

## Complete rule-family inventory

All 914 candidates are counted here. Families not reproduced remain candidates.

| Rule | Count | Current disposition / likely fix difficulty |
| --- | ---: | --- |
| js/path-injection | 651 | Priority boundary review; mixed test, configured-path and runtime flows; unknown per-path effort |
| js/clear-text-storage-of-sensitive-data | 109 | Browser credential design review; 103 test occurrences; medium |
| js/insecure-randomness | 35 | Test-only locations; verify use before dismissal; low |
| js/request-forgery | 35 | Trust-boundary review described above; no confirmed SSRF |
| js/polynomial-redos | 21 | Benchmark real bounded/unbounded inputs; usually easy once reproduced |
| py/path-injection | 16 | Local eval/session/document tools; validate source and intended path authority |
| js/command-line-injection | 12 | Separate intentional executable selection from shell interpolation; easyâ€“medium |
| js/incomplete-url-substring-sanitization | 5 | All flagged locations are API tests; verify assertion purpose before dismissal |
| py/command-line-injection | 4 | Local binary/eval runners with argv; no confirmed shell injection |
| js/incomplete-sanitization | 3 | Markdown/terminal conversion: trace final rendering boundary; medium investigation |
| js/bad-tag-filter | 3 | Document/plain-text conversion; HTML-sanitizer requirement not established at these sites |
| js/resource-exhaustion | 3 | Check heading-level/schema bounds before rendering repeated heading prefixes |
| js/unvalidated-dynamic-method-call | 2 | Worker Map callback and transcript reader registry; distinguish trusted callback from prototype/inherited-property input |
| js/incomplete-multi-character-sanitization | 2 | Document comment stripping and release-note text; final sink determines impact |
| js/biased-cryptographic-random | 2 | Actual modulo bias; no token compromise demonstrated; easy if consumer review justifies |
| js/shell-command-constructed-from-input | 2 | Background jobs and configured rule hooks intentionally execute commands; authorization review |
| js/shell-command-injection-from-environment | 2 | One intentional job environment; one Windows startup string worth hardening |
| js/bad-code-sanitization | 2 | Desktop frame JS uses JSON serialization and validated geometry; other occurrence is a test; no escape demonstrated |
| js/redos | 2 | Same reproduced model-price regex; first PR |
| py/full-ssrf | 2 | Operator-selected session API/upload clients; redirects refused; no server-side exploit confirmed |
| js/double-escaping | 1 | Release notes converted to text; verify renderer, do not equate text cleanup with HTML sanitization |

## Delivery and remaining work

- [x] Paginate and classify the initial scan without accepting severity as proof.
- [x] Reproduce model-price regex CPU stall and trace its analytics caller.
- [x] Implement linear-time matching with regression coverage and verify 44,286 short suffix cases against the original matcher.
- [ ] Complete the required PR gate and publish the first draft PR.
- [ ] Review server-facing filesystem boundaries and document concrete reproductions.
- [ ] Decide browser credential retention/migration scope.
- [ ] Verify platform shell-startup hardening and remaining parser candidates.
- [ ] Re-run CodeQL after fixes land; verify actual alert states before claiming resolution.

Targeted validation: four core regression tests (32 assertions), Biome, and 44,286 short suffix compatibility cases passed. Docs build passed with existing syntax-highlighting/chunk-size warnings. Live gate results and the PR link are recorded on the backlog issue. A PR for the first parser fix must **reference**, not close, this broader backlog issue.
