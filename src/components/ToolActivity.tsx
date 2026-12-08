import { Accordion, AccordionItem, Tag } from '@carbon/react';
import { WarningAlt } from '@carbon/icons-react';
import type { ToolItem } from '../state/tasks';

export default function ToolActivity({ item }: { item: ToolItem }) {
  return (
    <div className="tool">
      <div className="tool__row">
        <code className="tool__name">{item.toolName}</code>
        {!item.done && <span className="tool__status">{item.stopped ? 'stopped' : 'running…'}</span>}
        {item.done && item.count !== undefined && <span className="tool__status">{item.count} found</span>}
        {item.isError && <Tag type="red">failed</Tag>}
        {item.unchecked.map((u) => (
          <Tag key={`${u.scope}|${u.reason}`} type="warm-gray" className="tool__unchecked" renderIcon={WarningAlt}>
            {`Not checked: ${u.scope} (${u.reason})`}
          </Tag>
        ))}
      </div>
      {item.commands && item.commands.length > 0 && (
        <ul className="tool__commands">
          {item.commands.map((c, i) => (
            <li key={i}>
              <code>{c}</code>
            </li>
          ))}
        </ul>
      )}
      {item.calls.length > 0 && (
        <Accordion size="sm">
          <AccordionItem title={`${item.calls.length} IBM Cloud API ${item.calls.length === 1 ? 'call' : 'calls'}`}>
            <ul className="tool__calls">
              {item.calls.map((c, i) => (
                <li key={i}>
                  <code>
                    {c.method} {c.url} {c.status}
                  </code>
                </li>
              ))}
            </ul>
          </AccordionItem>
        </Accordion>
      )}
    </div>
  );
}
