import { useState } from 'react';
import PageHeading from './PageHeading';
import { Column, Grid, NumberInput, RadioButton, RadioButtonGroup, Tile } from '@carbon/react';
import { useThemePreference, type ThemeChoice } from '../state/theme';
import { useNotify } from '../state/notifications';
import { getSpendLimit, setSpendLimit } from './spendLimit';

export default function SettingsPage() {
  const [limit, setLimit] = useState<string | number>(getSpendLimit);
  const notify = useNotify();
  const { choice, setChoice } = useThemePreference();
  const limitInvalid = limit === '' || !(Number(limit) > 0);

  return (
    <section className="page" aria-label="Settings">
      <PageHeading title="Settings" />
      <Grid fullWidth className="page__grid">
        <Column sm={4} md={8} lg={6}>
        <Tile className="settings__section">
          <h2 className="settings__heading">Spending</h2>
          <NumberInput
            id="spend-limit"
            label="Spending limit (US dollars per conversation)"
            helperText="A conversation on Claude or OpenRouter stops taking questions once it costs this much. IBM Bob is not limited."
            min={0.01}
            step={1}
            allowEmpty
            invalid={limitInvalid}
            invalidText="Enter an amount greater than zero."
            hideSteppers
            value={limit}
            onChange={(_e: unknown, state: { value: string | number }) => {
              const n = Number(state.value);
              setLimit(state.value);
              if (state.value !== '' && Number.isFinite(n) && n > 0) {
                setSpendLimit(n);
                notify({ id: 'spend-limit', kind: 'success', title: 'Spending limit saved' });
              }
            }}
          />
        </Tile>
        <Tile className="settings__section">
          <h2 className="settings__heading">Appearance</h2>
          <RadioButtonGroup
            legendText="Theme"
            name="theme"
            orientation="vertical"
            valueSelected={choice}
            onChange={(value: string | number | undefined) => setChoice(value as ThemeChoice)}
          >
            <RadioButton id="theme-light" labelText="Light" value="light" />
            <RadioButton id="theme-dark" labelText="Dark" value="dark" />
            <RadioButton id="theme-system" labelText="Use system setting" value="system" />
          </RadioButtonGroup>
        </Tile>
        </Column>
      </Grid>
    </section>
  );
}
