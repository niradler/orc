# Harness adapter for pi + porc

A LoRA adapter, RL-trained from `harness-hub/Qwen3.8-27B-pi-adapted`, so Qwen3.8-27B drives pi + porc's
tool surface well.

## Result

pi 1.7.0 + porc on ORC v0.1.75, 56 ORC-dependent tasks across 15 families, 5 attempts each, thinking off,
temperature 0.8. Baseline is the pi adapter under identical settings.

|                                     | pi adapter | porc fine-tune |
| ----------------------------------- | ---------- | -------------- |
| pass rate                           | 0.671      | **0.807**      |
| tasks where all 5 attempts pass     | 24         | **37**         |
| tasks with mixed results            | 23         | **15**         |
| generated tokens / attempt (median) | 776        | 1,063          |
| share of tool calls that go to ORC  | 0.58       | 0.65           |

Paired over tasks: +0.136, 95% CI [+0.075, +0.200]. Without porc the same tasks go 0.114 → 0.211.

| What improved                               | pi adapter | porc fine-tune |
| ------------------------------------------- | ---------- | -------------- |
| Following a procedure stored in an ORC task | 0.13       | **0.67**       |
| Following a procedure stored in a KB doc    | 0.60       | **0.94**       |
| Following a procedure stored in a skill     | 0.77       | **0.91**       |
| Using a fact from the KB                    | 0.67       | **0.93**       |
| Writing a guard rule                        | 0.60       | **0.80**       |
| Writing a task with the right fields        | 0.70       | 0.80           |
| Applying a stored memory                    | 0.97       | 1.00           |
| Plain coding, no ORC needed                 | 0.80       | 0.80           |

The extra tokens are mostly the ORC lookups behind the gains. Reusing a decision from a past session stayed at 0.20.

Sources: https://huggingface.co/blog/harness-hub/harness-adapters,
https://huggingface.co/harness-hub/Qwen3.8-27B-pi-adapted

## What the reference adapter is

|              |                                                                                                                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Form         | One LoRA per (model, harness), rank 32 on all linear layers (q/k/v/o/gate/up/down), alpha 64                                                                                                   |
| Training     | Online RL inside the unmodified harness: TRL `AsyncGRPOTrainer`, 8 rollouts per task, temperature 0.8, thinking off                                                                            |
| Reward       | Verifier correctness + 0.1 efficiency bonus, `0.1 × (1 − calls / 15)` on correct rollouts                                                                                                      |
| Qwen pi run  | lr 2e-5, up to 50 agent steps and 1800 s per rollout, checkpoint 160 (stopped at 191/1000), 2×B200                                                                                             |
| Data         | Public agent trajectories converted to ATIF and turned into repair / qa / build / extend tasks; hidden tests written by a teacher LLM, kept only when the oracle passes twice and a stub fails |
| Qwen pi data | 750 scale800 tasks interleaved with 300 TermGrade tasks                                                                                                                                        |

Reported gains, pi harness, single attempt, thinking off:

| Benchmark               | Base  | Adapted |
| ----------------------- | ----- | ------- |
| SWE-bench Pro hard (51) | 39.2% | 64.7%   |
| Terminal-Bench 2.1 (86) | 39.5% | 55.8%   |

The adapter also generates about 4.5× fewer tokens and takes under half the turns.

## What changes for porc

- The tool surface is pi's built-ins plus one `orc` meta tool (`search` → `describe` → `invoke`),
  recall hints and an ORC prompt section. The reference adapter never saw custom tools; robustness
  to tool-schema changes is not reported.
- Harbor is already the rollout runner: `harbor/porc_pi.py:PorcPi` produces ATIF trajectories with
  porc loaded, the same format the reference pipeline trains on.
- Reward needs a porc term only if tasks depend on ORC state (memories, skills, project context).
  Plain coding tasks reward correctness alone, which teaches the model to ignore `orc`.

## Recipe

GSPO with LoRA (r 96), continued from the pi adapter on 227 ORC train tasks disjoint from the bench. Stage 1: pass-only reward, lr 5e-6. Stage 2: groups of 6, mean-centred advantages, and a token-efficiency bonus of 0.1 on passing attempts only. The checkpoint was chosen on a dev split.
