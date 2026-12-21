[The pgRDF Console](index.md) › §2 Inside a graph

# §2 Inside a graph

> What does this graph hold?

[2.1 The class map](#2-1-class-map) · [2.2 The two lists](#2-2-two-lists) · [2.3 A class's instances, page by page](#2-3-instances) · [2.4 A term and its links](#2-4-term) · [2.5 Choose which predicates to draw](#2-5-predicate-flags)

<a id="2-1-class-map"></a>

## 2.1 The class map

| Dark | Light |
|:---:|:---:|
| [![2.1 The class map, dark theme](img/thumbs/2-1-class-map.dark.jpg)](img/2-1-class-map.dark.jpg) | [![2.1 The class map, light theme](img/thumbs/2-1-class-map.light.jpg)](img/2-1-class-map.light.jpg) |

↵ on a graph opens its class map: every class that has instances, with the links between them drawn at right angles around the boxes. Selecting a class lights its neighbours and quiets the rest; its card gives its own words (label, definition, comment).

**Keys:** <kbd>↵</kbd> <kbd>⌫</kbd> <kbd>Tab</kbd> <kbd>arrows</kbd>  
**pgRDF behind it:** [SPARQL, translated to SQL](index.md#cap-sparql)

<a id="2-2-two-lists"></a>

## 2.2 The two lists

| Dark | Light |
|:---:|:---:|
| [![2.2 The two lists, dark theme](img/thumbs/2-2-two-lists.dark.jpg)](img/2-2-two-lists.dark.jpg) | [![2.2 The two lists, light theme](img/thumbs/2-2-two-lists.light.jpg)](img/2-2-two-lists.light.jpg) |

m switches the class map for two lists: the graph's classes and predicates in columns, biggest first, up to 60 of each. A field in the trail narrows them as you type.

**Keys:** <kbd>m</kbd> <kbd>↵</kbd>  
**pgRDF behind it:** [SPARQL, translated to SQL](index.md#cap-sparql)

<a id="2-3-instances"></a>

## 2.3 A class's instances, page by page

| Dark | Light |
|:---:|:---:|
| [![2.3 A class's instances, page by page, dark theme](img/thumbs/2-3-instances.dark.jpg)](img/2-3-instances.dark.jpg) | [![2.3 A class's instances, page by page, light theme](img/thumbs/2-3-instances.light.jpg)](img/2-3-instances.light.jpg) |

↵ on a class draws its instances, 40 at a time. The last box says how many more there are; ↵ on it, or zooming in on it, reads the next page beside the others. The line under the trail says how many of how many are drawn.

**Keys:** <kbd>↵</kbd> <kbd>zoom</kbd>  
**pgRDF behind it:** [SPARQL, translated to SQL](index.md#cap-sparql)

<a id="2-4-term"></a>

## 2.4 A term and its links

| Dark | Light |
|:---:|:---:|
| [![2.4 A term and its links, dark theme](img/thumbs/2-4-term.dark.jpg)](img/2-4-term.dark.jpg) | [![2.4 A term and its links, light theme](img/thumbs/2-4-term.light.jpg)](img/2-4-term.light.jpg) |

↵ on any term draws its links in and out, a box per predicate with the values it leads to. Long predicates show the first few and a count of the rest. Literals, blank nodes and IRIs each have their own look.

**Keys:** <kbd>↵</kbd> <kbd>⌫</kbd>  
**pgRDF behind it:** [SPARQL, translated to SQL](index.md#cap-sparql)

<a id="2-5-predicate-flags"></a>

## 2.5 Choose which predicates to draw

| Dark | Light |
|:---:|:---:|
| [![2.5 Choose which predicates to draw, dark theme](img/thumbs/2-5-predicate-flags.dark.jpg)](img/2-5-predicate-flags.dark.jpg) | [![2.5 Choose which predicates to draw, light theme](img/thumbs/2-5-predicate-flags.light.jpg)](img/2-5-predicate-flags.light.jpg) |

The predicates panel shows, folds or hides each predicate on a term or a class map, with presets that fold the W3C vocabularies. The line under the trail says what is folded or hidden, and a click on it opens the panel.

**Keys:** <kbd>e</kbd> <kbd>h</kbd> <kbd>⇧E</kbd>  
**pgRDF behind it:** [SPARQL, translated to SQL](index.md#cap-sparql)

---

← [§1 The catalog](1-catalog.md) · [All it holds](index.md#all-it-holds) · [§3 Ask](3-ask.md) →
