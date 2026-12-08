const ORDER = ['Set by you', 'Set by the app', 'Package defaults', 'Not set'];

export type InputLine = { name: string; group: string; value: string; hidden?: true };

/** Every input of a catalog build with its value, in plain groups, as the signed card lists them. */
export default function DeployInputs({ lines }: { lines: InputLine[] }) {
  const groups = ORDER.map((g) => ({ g, items: lines.filter((l) => l.group === g) })).filter((x) => x.items.length > 0);
  return (
    <div className="approval__inputs">
      {groups.map(({ g, items }) => (
        <section key={g} aria-label={g}>
          <h4>{g}</h4>
          <dl>
            {items.map((l) => (
              <div key={l.name} className="approval__input">
                <dt><code>{l.name}</code>{l.hidden ? <> <small>hidden</small></> : null}</dt>
                <dd><pre>{l.value}</pre></dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
