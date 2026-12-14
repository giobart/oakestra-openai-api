import { FormSection, QueryState } from '@oakestra/ui';
import { ChoiceField, SettingsForm, useSchemaForm } from '@oakestra/ui/form';
import { useMemo } from 'react';
import { z } from 'zod';

import { useSaveSettings, useSettings } from '../../api';
import type { Settings } from '../../types';
import { SettingsFrame } from './SettingsFrame';

/** Mirrors the strategies registered in internal/scheduler; unknown names get a generic line. */
const STRATEGY_DESCRIPTIONS: Record<string, string> = {
  'least-inflight':
    'Sends each request to the ready deployment with the fewest requests in flight, then the lowest known time to first token.',
};

const schema = z.object({ strategy: z.string() });

export function SchedulerPage() {
  const settings = useSettings();
  return (
    <SettingsFrame>
      <QueryState query={settings} errorTitle="Could not load the settings" skeleton="form">
        {(settingsData) => <SchedulerForm settings={settingsData} />}
      </QueryState>
    </SettingsFrame>
  );
}

function SchedulerForm({ settings }: { settings: Settings }) {
  const save = useSaveSettings();
  const values = useMemo(
    () => ({ strategy: settings.scheduler.strategy }),
    [settings.scheduler.strategy],
  );
  const form = useSchemaForm({
    schema,
    values,
    onSubmit: async ({ strategy }) => {
      if (strategy === settings.scheduler.strategy) return;
      // The strategy's own config is kept as the backend returned it.
      await save.mutateAsync({ scheduler: { strategy, config: settings.scheduler.config } });
    },
  });

  return (
    <SettingsForm form={form} errorTitle="Could not save the settings">
      <FormSection
        id="scheduler"
        title="Scheduler"
        description='Decides which ready model serves a request for model "auto".'
      >
        <ChoiceField
          name="strategy"
          label="Strategy"
          options={settings.strategies.map((name) => ({
            value: name,
            label: name,
            description: STRATEGY_DESCRIPTIONS[name] ?? 'A custom strategy provided by this backend.',
          }))}
        />
      </FormSection>
    </SettingsForm>
  );
}
