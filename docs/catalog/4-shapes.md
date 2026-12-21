[The pgRDF Console](index.md) › §4 Shapes

# §4 Shapes

> Does my data meet its rules?

[4.1 A shapes graph, layer by layer](#4-1-shacl-panel) · [4.2 The lens](#4-2-lens) · [4.3 What the shapes ask](#4-3-lens-rules)

<a id="4-1-shacl-panel"></a>

## 4.1 A shapes graph, layer by layer

| Dark | Light |
|:---:|:---:|
| [![4.1 A shapes graph, layer by layer, dark theme](img/thumbs/4-1-shacl-panel.dark.jpg)](img/4-1-shacl-panel.dark.jpg) | [![4.1 A shapes graph, layer by layer, light theme](img/thumbs/4-1-shacl-panel.light.jpg)](img/4-1-shacl-panel.light.jpg) |

The SHACL panel reads a shapes graph's constraints layer by layer, lists the data graphs where they apply, and lists the verdicts the engine has recorded against them, failing ones first. It also shows which SHACL features the engine supports.

**pgRDF behind it:** [SHACL shapes](index.md#cap-shacl)

<a id="4-2-lens"></a>

## 4.2 The lens

| Dark | Light |
|:---:|:---:|
| [![4.2 The lens, dark theme](img/thumbs/4-2-lens.dark.jpg)](img/4-2-lens.dark.jpg) | [![4.2 The lens, light theme](img/thumbs/4-2-lens.light.jpg)](img/4-2-lens.light.jpg) |

Turn a shapes graph into a lens and lay it over the data: the classes its shapes target are ringed with a badge per layer, the links they constrain are dashed, and a box's card says what the shapes ask of it. The lens only reads; nothing is validated or written.

**pgRDF behind it:** [SHACL shapes](index.md#cap-shacl)

<a id="4-3-lens-rules"></a>

## 4.3 What the shapes ask

| Dark | Light |
|:---:|:---:|
| [![4.3 What the shapes ask, dark theme](img/thumbs/4-3-lens-rules.dark.jpg)](img/4-3-lens-rules.dark.jpg) | [![4.3 What the shapes ask, light theme](img/thumbs/4-3-lens-rules.light.jpg)](img/4-3-lens-rules.light.jpg) |

On a term, the predicates a shape constrains are marked, and the results of a constrained predicate carry its rule (minCount, datatype and so on), so the rows can be read against it.

**pgRDF behind it:** [SHACL shapes](index.md#cap-shacl)

---

← [§3 Ask](3-ask.md) · [All it holds](index.md#all-it-holds) · [§5 Compare](5-compare.md) →
