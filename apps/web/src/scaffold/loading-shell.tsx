export function LoadingShell({
  layout = "page",
}: Readonly<{ layout?: "page" | "setup" | "detail" | "list" }>) {
  const compact = layout === "list";
  return (
    <section aria-busy="true" aria-label="Loading" className="app-skeleton" data-layout={layout}>
      <span className="ui-sr-only" role="status">
        Loading
      </span>
      {!compact ? (
        <div aria-hidden="true" className="app-skeleton__panel app-skeleton__header">
          <span className="app-skeleton__line" />
          <span className="app-skeleton__line" />
        </div>
      ) : null}
      {layout === "setup" || layout === "detail" ? (
        <div aria-hidden="true" className="app-skeleton__panel app-skeleton__strip">
          <span className="app-skeleton__line" />
          <span className="app-skeleton__line" />
          <span className="app-skeleton__line" />
        </div>
      ) : null}
      <div aria-hidden="true" className="app-skeleton__panel app-skeleton__rows">
        {[0, 1, 2].map((row) => (
          <div className="app-skeleton__row" key={row}>
            <span className="app-skeleton__line app-skeleton__marker" />
            <div>
              <span className="app-skeleton__line" />
              <span className="app-skeleton__line" />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
