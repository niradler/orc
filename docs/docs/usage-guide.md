# Share project knowledge

Give the next session a way to look up why a decision was made. Select the project first, then choose where the information belongs.

| Save | Use | Example |
| --- | --- | --- |
| A short, stable fact | Memory | Round once after discounts |
| A decision and its evidence | Knowledge base | Checkout policy with worked examples |
| A draft you’re still editing | Scratchpad | Notes on three possible fixes |
| A procedure to repeat | [Skill](./skills.md) | How to verify a checkout change |

## Find a decision

Open **Knowledge → Knowledge base**, select a base and search for a distinctive term such as `rounding`. Open a result and read the surrounding text. Narrow the search by label when several documents cover the same subject.

![Searching for rounding finds a checkout policy and regression tests](/screens/search.png)

## Give the next agent a source

Add a document with the decision, the project it applies to and a link to the supporting change. Leave out credentials and private customer data. Then ask [Assistant](./assistant.md) or a [connected agent](./connect-agents.md) to look it up.

> Search the shop knowledge base for rounding. Cite the checkout policy and the test that covers it. If the sources disagree, quote both and wait for my decision.

For an MCP client, call `context` for the project, use `kb_search` to find candidates, then inspect the source with `kb_read`. Check the [tool reference](./mcp.md#tools) for arguments and scope.
