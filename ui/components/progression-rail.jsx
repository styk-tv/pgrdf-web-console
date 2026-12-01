function buildProgressionActions({ graph, focusIri, quickQueries }) {
  if (focusIri) {
    const describeSparql = `DESCRIBE <${focusIri}>`;

    return [
      {
        key: "describe",
        label: "Describe",
        kind: "run-query",
        sparql: describeSparql,
      },
      {
        key: "copy-sparql",
        label: "Copy SPARQL",
        kind: "copy-query",
        sparql: describeSparql,
      },
    ];
  }

  return [
    ...((quickQueries || []).slice(0, 3).map((query, index) => ({
      key: query.key,
      label: index === 0 ? "Run browse" : query.label,
      kind: "run-query",
      sparql: query.sparql,
    }))),
    ...(graph?.state === "ingested"
      ? [{
          key: "materialize-rdfs",
          label: "Materialize RDFS",
          kind: "materialize",
          profile: "rdfs",
        }]
      : []),
  ];
}

function ProgressionRail({ actions, onAction }) {
  return (
    <div className="progression-rail">
      <div className="progression-head">Actions</div>
      <div className="progression-actions">
        {actions.map((action) => (
          <button key={action.key} type="button" onClick={() => onAction(action)}>
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}

window.ProgressionRail = ProgressionRail;
window.buildProgressionActions = buildProgressionActions;
