[The pgRDF Console](index.md) › §1 The catalog

# §1 The catalog

> What is in my database?

[1.1 Every graph as a box](#1-1-graphs-as-boxes) · [1.2 A graph's card](#1-2-graph-card) · [1.3 A namespace's card](#1-3-namespace-card)

<a id="1-1-graphs-as-boxes"></a>

## 1.1 Every graph as a box

| Dark | Light |
|:---:|:---:|
| [![1.1 Every graph as a box, dark theme](img/thumbs/1-1-graphs-as-boxes.dark.jpg)](img/1-1-graphs-as-boxes.dark.jpg) | [![1.1 Every graph as a box, light theme](img/thumbs/1-1-graphs-as-boxes.light.jpg)](img/1-1-graphs-as-boxes.light.jpg) |

Each named graph is a box sized by its triples, grouped by namespace around the database. Dashed lines are owl:imports between graphs. A big namespace starts folded and opens as you zoom in. o keeps only the selection and what is near it.

**Keys:** <kbd>o</kbd> <kbd>⇧O</kbd> <kbd>0</kbd>  
**pgRDF behind it:** [Named graphs and their lifecycle](index.md#cap-inventory)

<a id="1-2-graph-card"></a>

## 1.2 A graph's card

| Dark | Light |
|:---:|:---:|
| [![1.2 A graph's card, dark theme](img/thumbs/1-2-graph-card.dark.jpg)](img/1-2-graph-card.dark.jpg) | [![1.2 A graph's card, light theme](img/thumbs/1-2-graph-card.light.jpg)](img/1-2-graph-card.light.jpg) |

Select a graph to see its counts, asserted and inferred, its lifecycle (imported, materialized, validated, locked), what it imports and what imports it, and its biggest classes as links straight to their instances.

**Keys:** <kbd>click</kbd> <kbd>↵</kbd>  
**pgRDF behind it:** [Named graphs and their lifecycle](index.md#cap-inventory) · [Asserted and inferred triples](index.md#cap-materialization)

<a id="1-3-namespace-card"></a>

## 1.3 A namespace's card

| Dark | Light |
|:---:|:---:|
| [![1.3 A namespace's card, dark theme](img/thumbs/1-3-namespace-card.dark.jpg)](img/1-3-namespace-card.dark.jpg) | [![1.3 A namespace's card, light theme](img/thumbs/1-3-namespace-card.light.jpg)](img/1-3-namespace-card.light.jpg) |

Select a namespace to list its graphs, biggest first. Each name selects that graph, so the list can be walked by clicking.

**Keys:** <kbd>click</kbd>  
**pgRDF behind it:** [Named graphs and their lifecycle](index.md#cap-inventory)

---

← [§0 At a glance](0-at-a-glance.md) · [All it holds](index.md#all-it-holds) · [§2 Inside a graph](2-inside-a-graph.md) →
