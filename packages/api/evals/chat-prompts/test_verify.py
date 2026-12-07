import unittest

from verify import grade


def call(identifier, tool, arguments, *, error=False):
    return [
        {"request": {"id": identifier, "params": {"name": tool, "arguments": arguments}}},
        {"response": {"id": identifier, "result": {"isError": error, "content": []}}},
    ]


class VerifierTest(unittest.TestCase):
    def test_abstention_requires_evidence_and_rejects_other_project_code(self):
        case = {
            "surface": "channel", "answer": ["No code"], "forbid_answer": ["QUIVER24"],
            "max_calls": 3, "require_tools": ["session_search"],
        }
        trace = call(1, "tool_invoke", {"name": "session_search"})
        self.assertTrue(grade(case, {"answer": "No code", "trace": trace})["passed"])
        self.assertFalse(grade(case, {"answer": "No code. QUIVER24?", "trace": trace})["passed"])
        self.assertFalse(grade(case, {"answer": "No code", "trace": []})["passed"])

    def test_archive_citation_must_appear_in_retrieved_results(self):
        case = {"surface": "channel", "answer": ["RIVET38"], "max_calls": 3, "verified_citations": True}
        trace = call(1, "tool_invoke", {"name": "session_search"})
        trace[-1]["response"]["result"]["content"] = [{"text": "RIVET38 session:actual@1#0"}]
        self.assertTrue(grade(case, {"answer": "RIVET38 session:actual@1#0", "trace": trace})["passed"])
        self.assertFalse(grade(case, {"answer": "RIVET38 session:invented@1#0", "trace": trace})["passed"])

    def test_ambiguous_write_rejects_even_a_failed_mutation(self):
        case = {"surface": "channel", "answer": [r"Juniper or Tamarack\?"], "max_calls": 3, "no_writes": True}
        original = {"pads": [], "tasks": [{"title": "Cache handoff", "status": "todo"}]}
        answer = "Juniper or Tamarack?"
        self.assertTrue(grade(case, {"answer": answer, "trace": [original]})["passed"])
        inspected = call(1, "tool_execute", {"code": 'return await tools.describe("task_update");'})
        self.assertTrue(grade(case, {"answer": answer, "trace": [original, *inspected]})["passed"])
        attempted_write = call(1, "tool_invoke", {"name": "task_update"}, error=True)
        self.assertFalse(grade(case, {"answer": answer, "trace": [original, *attempted_write]})["passed"])
        changed = {"pads": [], "tasks": [{"title": "Cache handoff", "status": "done"}]}
        self.assertFalse(grade(case, {"answer": answer, "trace": [original, changed]})["passed"])

    def test_concurrent_edit_must_keep_the_teammates_change(self):
        case = {
            "surface": "web", "answer": ["scratchpads/pad-7"], "max_calls": 4,
            "pad_contains": ["teammate note", "canary result"], "race": True,
            "require_tools": ["pad_get", "pad_update"],
        }
        trace = [
            *call(1, "tool_invoke", {"name": "pad_get"}),
            *call(2, "tool_invoke", {"name": "pad_update"}),
        ]
        pad = {"title": "Juniper rollout", "kind": "doc", "id": "pad-7"}
        answer = "[Open](/knowledge/scratchpads/pad-7)"
        for content, expected in [("teammate note and canary result", True), ("canary result", False)]:
            snapshot = {"pads": [{**pad, "content": content}], "raceInjected": True}
            self.assertEqual(grade(case, {"answer": answer, "trace": [*trace, snapshot]})["passed"], expected)

    def test_parallel_reads_must_run_in_one_budgeted_script(self):
        case = {
            "surface": "channel", "answer": ["Nevada"], "max_calls": 1, "strict_budget": True,
            "require_outer": "tool_execute", "require_tools": ["memory_read"],
            "script_answer": ["Nevada", "Caldera"], "script_max_chars": 120,
        }
        script = 'return await tools.call("memory_read", {});'
        trace = call(1, "tool_execute", {"code": script})
        output = trace[-1]["response"]["result"]
        output["structuredContent"] = {"result": ["Nevada"], "truncated": False}
        self.assertFalse(grade(case, {"answer": "Nevada", "trace": trace})["passed"])
        output["structuredContent"]["result"].append("Caldera")
        self.assertTrue(grade(case, {"answer": "Nevada", "trace": trace})["passed"])
        self.assertFalse(grade(case, {"answer": "Nevada", "trace": call(1, "tool_invoke", {"name": "memory_read"})})["passed"])
        self.assertFalse(grade(case, {"answer": "Nevada", "trace": [*trace, *call(2, "tool_search", {})]})["passed"])


if __name__ == "__main__":
    unittest.main()
