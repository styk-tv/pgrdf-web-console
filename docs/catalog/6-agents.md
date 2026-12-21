[The pgRDF Console](index.md) › §6 Agents

# §6 Agents

> Who uses my database through MCP?

[6.1 The MCP panel](#6-1-mcp-panel) · [6.2 An agent's card](#6-2-agent-card)

<a id="6-1-mcp-panel"></a>

## 6.1 The MCP panel

| Dark | Light |
|:---:|:---:|
| [![6.1 The MCP panel, dark theme](img/thumbs/6-1-mcp-panel.dark.jpg)](img/6-1-mcp-panel.dark.jpg) | [![6.1 The MCP panel, light theme](img/thumbs/6-1-mcp-panel.light.jpg)](img/6-1-mcp-panel.light.jpg) |

The console serves pgRDF's tools to agents over MCP. The panel switches /mcp on and off while the console runs, gives the line to register it, and lists the agents that connect: client name and version, protocol, first and last seen, and calls per tool.

**pgRDF behind it:** [pgRDF's tools over MCP](index.md#cap-mcp)

<a id="6-2-agent-card"></a>

## 6.2 An agent's card

| Dark | Light |
|:---:|:---:|
| [![6.2 An agent's card, dark theme](img/thumbs/6-2-agent-card.dark.jpg)](img/6-2-agent-card.dark.jpg) | [![6.2 An agent's card, light theme](img/thumbs/6-2-agent-card.light.jpg)](img/6-2-agent-card.light.jpg) |

Click an agent and its card says everything the console knows about it: its name and what that name rests on (it said so in clientInfo, or only its User-Agent, or only its address), the protocol revision, where it called from, its login when logins are on, first and last seen, requests, in flight, refused, cancelled and faults, and its calls per tool.

**pgRDF behind it:** [pgRDF's tools over MCP](index.md#cap-mcp)

---

← [§5 Compare](5-compare.md) · [All it holds](index.md#all-it-holds) · [§7 Getting around](7-getting-around.md) →
