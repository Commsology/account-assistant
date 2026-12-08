import type { ReactNode } from 'react';
import { StructuredListBody, StructuredListCell, StructuredListRow, StructuredListWrapper, Tag } from '@carbon/react';
import { CheckmarkFilled, ErrorFilled, WarningAltFilled } from '@carbon/icons-react';

export type Risk = 'low' | 'medium' | 'high' | 'unrecognised';

/** Colour, icon and words together: colour is never the only sign of risk. */
const RISK_LOOK = {
  low: { type: 'green', icon: CheckmarkFilled, label: 'Low risk' },
  medium: { type: 'magenta', icon: WarningAltFilled, label: 'Medium risk' },
  high: { type: 'red', icon: ErrorFilled, label: 'High risk' },
  unrecognised: { type: 'gray', icon: WarningAltFilled, label: 'Not recognised' },
} as const;

export function RiskTag({ risk }: { risk: Risk }) {
  const look = RISK_LOOK[risk];
  return <Tag type={look.type} renderIcon={look.icon}>{look.label}</Tag>;
}

/** The fields of an approval card as rows of a Carbon structured list: a label cell, then its value cell. */
export function ApprovalFields({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  return (
    <StructuredListWrapper isCondensed className="approval__fields" aria-label="Approval details">
      <StructuredListBody>
        {rows.map((r) => (
          <StructuredListRow key={r.label}>
            <StructuredListCell noWrap className="approval__label">{r.label}</StructuredListCell>
            <StructuredListCell className="approval__value">{r.value}</StructuredListCell>
          </StructuredListRow>
        ))}
      </StructuredListBody>
    </StructuredListWrapper>
  );
}
