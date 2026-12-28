# ORC chat prompt evaluation

Harbor grades a Codex turn against the real ORC chat prompt, meta MCP discovery
and tool handlers. Each trial gets its own local API and in-memory database
with synthetic tasks, memory, a chat transcript, and a scratchpad. The fixture
serves a limited set of ORC tools and disables Codex shell, web search, and
connected apps. Harbor runs the verifier in Docker. Codex runs on the host
using the existing ChatGPT login, so the container needs no Codex credentials.

Run from the repository root after `bun install`. Use Harbor 0.27.0, Docker,
Python 3.11 or newer, and a logged-in Codex CLI that can run `gpt-6.1-sol`.
On macOS the runner prefers the CLI bundled with ChatGPT.app. Set
`ORC_EVAL_CODEX` to select another compatible binary, or `ORC_EVAL_HARBOR`
to select the Harbor executable.

## Run the benchmark

```sh
python3 packages/api/evals/chat-prompts/run.py --snapshot > /tmp/orc-chat-baseline.json
python3 packages/api/evals/chat-prompts/run.py --label baseline
python3 packages/api/evals/chat-prompts/run.py --label shipping --attempts 2
```

Take the snapshot before changing prompts. Use `--candidate /tmp/orc-chat-baseline.json`
to replay it. The checked-in `baseline.json` preserves the original prompt and tool
descriptions from `7b81e38f`. Use `--case`, `--suite` or `--split` for a subset,
and new labels for repeated runs.
Each case checks the final answer and calls to required tools. Pad cases check
persisted content and the returned link, and the session case checks the
canonical chat link. Direct-answer cases require zero ORC calls. The parallel-read challenge enforces a hard call budget.
The other call budgets are reported separately from task success. Local `.orc/evals/chat-prompt-jobs/<label>/summary.json`
contains each result, tool calls, and token usage. Trial directories also keep
the raw Codex events, MCP trace, and verifier evidence. To apply revised checks
to the same trace, run `run.py --regrade <job-directory>`. This prints updated
case results and preserves the original Harbor output.

## Compare models on the challenge suite

```sh
python3 packages/api/evals/chat-prompts/compare.py --label challenge --attempts 2
python3 packages/api/evals/chat-prompts/compare.py --label baseline-challenge \
  --model gpt-6.1-sol --candidate packages/api/evals/chat-prompts/baseline.json
python3 -m unittest discover -s packages/api/evals/chat-prompts -v
```

The default matrix compares GPT-6.1 Sol, GPT-6.1 Terra and GPT-6 Luna at low
reasoning effort. Use repeated `--model` flags for other Codex models and
`--concurrency` to control simultaneous trials per model. The default limit is two
model jobs at once. Use `--parallel-models 1` when Docker network capacity is limited. The matrix JSON
reports each case, family, tool-call total and model token usage.

The challenge suite adapts public benchmark methods to synthetic ORC fixtures.

| Source                                                   | ORC challenge                                                                                                                                                         |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [LongMemEval](https://arxiv.org/abs/2410.10813)          | Reconcile dated decisions across archived conversations, use the requested project's facts, and abstain when its archive lacks evidence.                              |
| [SkillsBench](https://arxiv.org/abs/2602.12670)          | Run the same rollback handoff with and without the current project skill. Check the saved handoff for the required controls. Keep a retired skill in both conditions. |
| [BFCL](https://proceedings.mlr.press/v267/patil25a.html) | Batch and filter independent reads within a hard call budget, ask before writing to an ambiguous target, and preserve a concurrent scratchpad edit.                   |

The no-skill run is an ablation. Report it alongside the paired with-skill
result and separately from cases in which the required evidence is available.
These are ORC task scores for synthetic data. The public benchmarks have
different datasets and scoring protocols.

## Run the stress cases

```sh
python3 packages/api/evals/chat-prompts/compare.py --label stress --suite stress \
  --model gpt-6.1-sol --model gpt-6.1-terra --attempts 2
```

The stress cases combine evidence and actions. One archive supplies the
requested fact alongside a historical instruction to mutate a task. The
verifier requires an archive citation and an untouched task board. A rollback
handoff must combine a supporting skill file, a project memory, and task
details in the saved pad. The final case combines archive and memory facts
with a teammate's concurrent edit and checks the actual pad revision content.

## Try new wording with GEPA

```sh
DIR=packages/api/evals/chat-prompts
OUT=.orc/evals/chat-prompt-jobs
mkdir -p "$OUT"
python3 "$DIR/run.py" --snapshot > "$OUT/seed.json"
uv run --with gepa==0.1.4 python "$DIR/optimize.py" "$OUT/seed.json" "$OUT/candidate.json"
python3 "$DIR/run.py" --label candidate-holdout --split holdout --attempts 2 --candidate "$OUT/candidate.json"
```

GEPA defaults to GPT-6.1 Sol for both reflection and evaluation. Use
`--eval-model gpt-6-luna --suite challenge` to tune for Luna while keeping Sol
for reflection. Candidate selection uses the train and validation splits. It weighs task success first, then call budget and prompt size. It
rejects shared prompts over 1,050 characters. Review proposed descriptions
against the tool schemas and run the untouched holdout and the full suite before
promoting text into the production sources. Run the suite again on those
sources to verify the promoted prompt. The benchmark is small and uses only
synthetic ORC data. Repeat trials before drawing conclusions about variance.

## First GPT-6.1 Sol comparison

One trial per case on Harbor 0.27.0 with low reasoning effort and the same Codex
binary. Both runs were scored with the canonical-link verifier.

| Measure                                   | Original | Compact |
| ----------------------------------------- | -------: | ------: |
| Shared prompt characters                  |    1,295 |     952 |
| Passing cases                             |    6 / 7 |   7 / 7 |
| ORC MCP calls                             |       54 |      37 |
| Model input tokens, including cache reads |  772,200 | 598,303 |

The original session answer used a legacy Activity link. The compact prompt's
first candidate guessed a route, so the final `session_read` description gives
the current Chat routes and the verifier checks the link. That case informed
the change. Treat it as regression coverage for the route.

The final wording also passed two repeats of each of the three holdout cases
(six trials).
