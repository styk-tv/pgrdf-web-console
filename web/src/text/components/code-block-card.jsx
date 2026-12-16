import React from "react";
function CodeBlockCard({ title, description, language, value, onUse, onRun, onCopy }) {
  return (
    <section className="code-block-card">
      <div className="code-block-head">
        <div>
          <div className="code-block-title">{title}</div>
          <div className="code-block-description">{description}</div>
        </div>
        <span className="code-block-lang">{language}</span>
      </div>
      <pre className="code-block-body"><code>{value}</code></pre>
      <div className="code-block-actions">
        {onUse && <button type="button" onClick={onUse}>Use query</button>}
        {onRun && <button type="button" onClick={onRun}>Run</button>}
        <button type="button" onClick={() => onCopy(value)}>Copy {language}</button>
      </div>
    </section>
  );
}

export { CodeBlockCard };
