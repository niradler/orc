# Harness adapter for pi + porc (research, not started)

Idea: train a LoRA adapter so an open model drives pi + porc's tool surface well, the way
`harness-hub/Qwen3.8-27B-pi-adapted` does for plain pi.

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

## Plan when we pick it up

1. Finish the Sonnet 5.5 harbor baseline (pi vs PorcPi) in `optimization-log.md`; that sets the
   target.
2. Build ORC-dependent tasks with the `create-task` and `rewardkit` skills: a fix that needs a
   saved memory, a convention only an ORC skill documents.
3. Collect PorcPi trajectories on an open model served by vLLM (`api: openai-completions`, as the
   reference requires), filter with atif-scan.
4. GRPO LoRA with the reference recipe via TRL `examples/async_grpo_harbor`; evaluate on the
   held-out tasks with paired pass@1.
