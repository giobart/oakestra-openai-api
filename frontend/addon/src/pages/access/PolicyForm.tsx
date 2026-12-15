import { ConfirmDialog, FormSection } from '@oakestra/ui';
import { ChoiceField, SettingsForm, useSchemaForm } from '@oakestra/ui/form';
import { type ReactNode, useMemo, useRef, useState } from 'react';
import { useWatch } from 'react-hook-form';
import { z } from 'zod';

import { useSaveSettings } from '../../api';
import type { AccessPolicy, AccessSettings } from '../../types';
import { accessImpact, type AccessRow, type Impact, impactText, narrows } from './model';

const POLICY_INFO: Record<AccessPolicy, { label: string; description: string }> = {
  admins: {
    label: 'Administrators only',
    description: 'Nobody else can open the Playground or create keys.',
  },
  granted: {
    label: 'Selected users',
    description: 'Administrators, plus the users you switch on below.',
  },
  everyone: {
    label: 'All dashboard users',
    description: 'Anyone who can sign in to the dashboard.',
  },
};

const schema = z.object({ policy: z.string() });

/**
 * The access policy as a draft. Narrowing it so that someone loses access asks first, from inside
 * the save. `children` gets the draft policy and renders above the save bar.
 */
export function PolicyForm({
  access,
  rows,
  directoryAvailable,
  children,
}: {
  access: AccessSettings;
  rows: AccessRow[];
  directoryAvailable: boolean;
  children?: (policy: AccessPolicy) => ReactNode;
}) {
  const save = useSaveSettings();
  const values = useMemo(() => ({ policy: access.policy }), [access.policy]);
  const [confirming, setConfirming] = useState<{ policy: AccessPolicy; impact: Impact } | null>(
    null,
  );
  const decision = useRef<((confirmed: boolean) => void) | null>(null);

  const settle = (confirmed: boolean) => {
    decision.current?.(confirmed);
    decision.current = null;
    setConfirming(null);
  };

  const form = useSchemaForm({
    schema,
    values,
    onSubmit: async (next) => {
      const policy = next.policy as AccessPolicy;
      if (policy === access.policy) return;
      if (narrows(access.policy, policy)) {
        const impact = accessImpact(rows, access.policy, policy, directoryAvailable);
        if (impact.users > 0 || !impact.exact) {
          const confirmed = await new Promise<boolean>((resolve) => {
            decision.current = resolve;
            setConfirming({ policy, impact });
          });
          if (!confirmed) {
            form.setValue('policy', access.policy);
            return;
          }
        }
      }
      // Only the policy is sent: a limit taken from the cache could undo a change made in
      // another tab meanwhile.
      await save.mutateAsync({ access: { policy } });
    },
  });

  const draftPolicy = useWatch({ control: form.control, name: 'policy' }) as AccessPolicy;

  return (
    <>
      <SettingsForm form={form} errorTitle="Could not save the settings">
        <FormSection
          id="access"
          title="Who can use Playground and API keys"
          description="Administrators always have access."
        >
          <ChoiceField
            name="policy"
            label="Access"
            options={access.policies.map((name) => ({
              value: name,
              label: POLICY_INFO[name]?.label ?? name,
              description: POLICY_INFO[name]?.description ?? 'A policy provided by this backend.',
            }))}
          />
        </FormSection>
        {children?.(draftPolicy)}
      </SettingsForm>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => !open && settle(false)}
        title={`Switch to ${confirming ? (POLICY_INFO[confirming.policy]?.label ?? confirming.policy) : ''}?`}
        description={confirming ? impactText(confirming.impact) : undefined}
        confirmLabel="Restrict access"
        destructive
        onConfirm={() => settle(true)}
      />
    </>
  );
}
