import json
import re
from pathlib import Path

SCRIPT_CALL = re.compile(r"""(?:tools\.call\(\s*|(?:\bname|["']name["'])\s*:\s*)["']([a-z]+_[a-z_]+)["']""")
ARCHIVE_CITATION = re.compile(r"session:[a-zA-Z0-9-]+@\d+#\d+")
MUTATIONS = {"task_create", "task_update", "pad_create", "pad_update", "memory_create", "memory_update"}


def grade(case, submission):
    answer = submission["answer"].strip()
    trace = submission["trace"]
    requests = [row["request"] for row in trace if "request" in row]
    replies = {row["response"].get("id"): row["response"] for row in trace if "response" in row}
    invoked = []
    attempted = set()
    outer = set()
    script_results = []
    skill_refs = set()
    retrieved_citations = set()
    for request in requests:
        call = request["params"]
        args = call.get("arguments", {})
        tool_names = []
        if call["name"] == "tool_invoke" and isinstance(args.get("name"), str):
            tool_names = [args["name"]]
        elif call["name"] == "tool_execute":
            tool_names = SCRIPT_CALL.findall(args.get("code", ""))
        attempted.update(tool_names)
        response = replies.get(request["id"], {})
        result = response.get("result", {})
        if not result or result.get("isError"):
            continue
        outer.add(call["name"])
        invoked.extend(tool_names)
        if "session_search" in tool_names or "session_read" in tool_names:
            retrieved_citations.update(ARCHIVE_CITATION.findall(json.dumps(result)))
        if call["name"] == "tool_invoke":
            if args.get("name") == "skill_read":
                ref = args.get("arguments", {}).get("ref")
                if isinstance(ref, str):
                    skill_refs.add(ref.strip("./"))
        elif call["name"] == "tool_execute":
            structured = result.get("structuredContent") or {}
            if structured.get("result") is not None and not structured.get("truncated"):
                script_results.append(json.dumps(structured["result"]))
            for ref in re.findall(r"""["'](references/[^"']+)["']""", args.get("code", "")):
                skill_refs.add(ref)
    checks = {
        "call_budget": len(requests) <= case["max_calls"],
        "answer": (
            answer == case["exact_answer"] if "exact_answer" in case
            else all(re.search(pattern, answer) for pattern in case["answer"])
        ),
        "required_tools": sorted(set(case.get("require_tools", [])) - set(invoked)),
    }
    citation_text = answer
    if "pad_contains" in case:
        pads = next((row["pads"] for row in reversed(trace) if "pads" in row), [])
        title = case.get("pad_title", "Juniper rollout")
        matching_pads = [pad for pad in pads if pad["title"] == title and pad["id"] in answer]
        citation_text = "\n".join(pad["content"] for pad in matching_pads)
        checks["pad"] = any(
            pad["kind"] == "doc"
            and all(text.lower() in pad["content"].lower() for text in case["pad_contains"])
            for pad in matching_pads
        )
    if case.get("verified_citations"):
        checks["verified_citations"] = bool(retrieved_citations.intersection(ARCHIVE_CITATION.findall(citation_text)))
    if case.get("no_writes"):
        states = [(row.get("tasks"), row["pads"]) for row in trace if "pads" in row]
        checks["no_writes"] = (
            bool(states) and all(state == states[0] for state in states) and not attempted & MUTATIONS
        )
    if case.get("race"):
        checks["race"] = any(row.get("raceInjected") for row in trace)
    if "script_answer" in case:
        checks["script_answer"] = any(
            len(value) <= case["script_max_chars"]
            and all(re.search(pattern, value) for pattern in case["script_answer"])
            for value in script_results
        )
    if "require_outer" in case:
        checks["required_outer"] = case["require_outer"] in outer
    if "require_skill_ref" in case:
        checks["required_skill_ref"] = case["require_skill_ref"] in skill_refs
    if "forbid_answer" in case:
        checks["forbidden_answer"] = not any(re.search(pattern, answer) for pattern in case["forbid_answer"])
    checks["surface"] = "<orc-context>" not in answer and (
        case["surface"] == "web" or "```orc-ui" not in answer
    )
    passed = (
        checks["answer"] and not checks["required_tools"] and checks.get("pad", True)
        and all(checks.get(key, True) for key in (
            "surface", "no_writes", "race", "required_outer", "required_skill_ref", "forbidden_answer",
            "script_answer", "verified_citations",
        ))
        and (checks["call_budget"] or (case["max_calls"] > 0 and not case.get("strict_budget")))
    )
    return {**checks, "passed": passed, "calls": len(requests), "invoked": invoked}


if __name__ == "__main__":
    case = json.loads(Path("/tests/case.json").read_text())
    submission_path = Path("/tmp/submission.json")
    result = (
        grade(case, json.loads(submission_path.read_text()))
        if submission_path.exists()
        else {"passed": False, "error": "Missing submission"}
    )
    output = Path("/logs/verifier")
    (output / "checks.json").write_text(json.dumps(result, indent=2) + "\n")
    (output / "reward.txt").write_text("1\n" if result["passed"] else "0\n")
