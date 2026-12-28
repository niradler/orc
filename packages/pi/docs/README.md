# porc: install, evaluate, fine-tune

porc is the Pi package that connects Pi to ORC: memories, skills, the knowledge base, tasks, pads, jobs, rules and past
sessions, all reached through one `orc` tool. This page covers using it, measuring it locally with harbor, and the
open-model fine-tune trained for it.

## 1. Install and use

Prerequisites: Pi 1.7+ (Node 22.19+), ORC running (desktop app, or `orc daemon start`; default
`http://127.0.0.1:7700`), and the `orc` executable on `PATH`.

```bash
pi install npm:@orcai/pi      # or, from a checkout: pi install ./packages/pi
```

Start Pi in a repository and run `/orc` to pick the ORC project for the folder. Then just work:

| Say in Pi                                  | What porc does                                              |
| ------------------------------------------ | ----------------------------------------------------------- |
| "remember our services listen on 8473"     | saves an ORC memory every agent can recall                  |
| "save this as our release-notes procedure" | creates an ORC skill                                        |
| "follow our runbook for rotating keys"     | finds and reads the KB doc or skill, then follows it        |
| "put this on the board, high priority"     | creates an ORC task with the priority field set             |
| "schedule a check of open PRs every hour"  | creates an ORC cron job that runs Pi in this folder         |
| "block the agent from running ssh"         | adds an ORC rule; it is enforced on every agent ORC governs |

Recall hints, the project picker, rules enforcement, configuration and flags are in the
[package README](../README.md).

## 2. Evaluate locally with harbor

The ORC capability suite in `harbor/orc-tasks` checks that Pi uses the right ORC capability at the right time: 13
tasks (memory, unasked saves, past sessions, skills, KB, ORC docs, pads, tasks, jobs, rules, Spec integrations, and a
negative control). A trial passes only when the task's verifier passes and `score_orc.py` finds the expected ORC call
in the trajectory.

```bash
cd packages/pi/harbor
python3 run_orc_eval.py --label mine --agents HostPi HostPorcPi --attempts 2
python3 score_orc.py --calls jobs/mine-HostPorcPi
```

`run_orc_eval.py` seeds a KB, runs five "teach" sessions (a convention, a procedure, a lesson in passing, a root
cause, a transcript), runs the tasks in fresh harbor sessions, scores them, and removes everything the round created.
`HostPi` is Pi with porc off; `HostPorcPi` is Pi with porc.

The recorded Pi + Sonnet 5.5 rounds below used 12 tasks × 2 attempts. The current suite has 13 tasks.

| Round                                    | Pi, porc off | Pi + porc |
| ---------------------------------------- | ------------ | --------- |
| v1b (first round with a working harness) | 2/24         | 18/24     |
| v3 (12 tasks; current prompt; porc only) |              | **24/24** |

Round-by-round results, the prompt versions and the fixes are in [optimization-log.md](optimization-log.md).

## 3. Fine-tuned open model

Weights: [niradler/Qwen3.8-27B-pi-porc](https://huggingface.co/niradler/Qwen3.8-27B-pi-porc). Starting from
[harness-hub/Qwen3.8-27B-pi-adapted](https://huggingface.co/harness-hub/Qwen3.8-27B-pi-adapted) (a Qwen3.8-27B LoRA
RL-trained for plain Pi, +25 points on SWE-bench Pro hard and +16 on Terminal-Bench 2.1), a further LoRA was RL-trained
with porc in the loop.

Bench: 56 tasks across 15 families, each a coding or business-app task whose missing piece lives only in ORC (a
convention, a procedure in a skill, KB doc, task or pad, a fact, a past decision) or must be written to ORC (a memory,
skill, task, pad, job or rule), plus 5 plain coding controls. 5 attempts per task, thinking off, temperature 0.8; the
baseline is the pi adapter under identical settings.

|                                     | pi adapter | porc fine-tune |
| ----------------------------------- | ---------- | -------------- |
| pass rate                           | 0.671      | **0.807**      |
| tasks where all 5 attempts pass     | 24         | **37**         |
| tasks with mixed results            | 23         | **15**         |
| generated tokens / attempt (median) | 776        | 1,063          |
| share of tool calls that go to ORC  | 0.58       | 0.65           |

Paired over tasks, 95% CI: +0.136 [+0.075, +0.200] on all 56; +0.067 [−0.008, +0.158] on the 24 test-split tasks
(the final checkpoint was picked on the other 32, though the stage-1 checkpoint it continues from was picked on all
56). Without porc the same tasks go 0.114 → 0.211, so part of the gain is not porc-specific.

| Per family (2–7 tasks each)                 | pi adapter | porc fine-tune |
| ------------------------------------------- | ---------- | -------------- |
| Following a procedure stored in an ORC task | 0.13       | 0.67           |
| Following a procedure stored in a KB doc    | 0.60       | 0.94           |
| Following a procedure stored in a skill     | 0.77       | 0.91           |
| Using a fact from the KB                    | 0.67       | 0.93           |
| Writing a guard rule                        | 0.60       | 0.80           |
| Writing a task with the right fields        | 0.70       | 0.80           |
| Applying a stored memory                    | 0.97       | 1.00           |
| Plain coding, no ORC needed                 | 0.80       | 0.80           |

Reusing a decision from a past session stayed at 0.20.

Recipe: GSPO with LoRA (r 96), continued from the pi adapter on ORC train tasks disjoint from the bench. Stage 1: 207
tasks, pass-only reward, lr 5e-6, 21 steps. Stage 2: 227 tasks, groups of 6, mean-centred advantages, a bonus of
0.1 × (1 − output tokens / 6000) on passing attempts and −0.1 for failing attempts with a turn ≥ 8,000 tokens, 3 steps,
chosen on the dev split.
