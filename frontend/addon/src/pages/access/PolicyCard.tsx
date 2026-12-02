import { ConfirmDialog, Label, RadioGroup, RadioGroupItem, SectionCard } from '@oakestra/ui';
import { LoaderCircleIcon, ShieldIcon, UserCheckIcon, UsersIcon } from 'lucide-react';
import { useState } from 'react';

import { useSaveAccess } from '../../api';
import type { AccessPolicy, AccessSettings } from '../../types';
import { SaveStatus } from './SaveStatus';
import { accessImpact, type AccessRow, impactText, narrows } from './model';

export const POLICY_INFO: Record<
  AccessPolicy,
  { label: string; description: string; icon: React.ComponentType<{ className?: string }> }
> = {
  admins: {
    label: 'Administrators only',
    description: 'Nobody else can open the Playground or create keys.',
    icon: ShieldIcon,
  },
  granted: {
    label: 'Selected users',
    description: 'Administrators, plus the users you switch on below.',
    icon: UserCheckIcon,
  },
  everyone: {
    label: 'All dashboard users',
    description: 'Anyone who can sign in to the dashboard.',
    icon: UsersIcon,
  },
};

export function PolicyCard({
  data,
  rows,
  directoryAvailable,
}: {
  data: AccessSettings;
  rows: AccessRow[];
  directoryAvailable: boolean;
}) {
  const save = useSaveAccess();
  const [confirming, setConfirming] = useState<AccessPolicy | null>(null);
  const [saved, setSaved] = useState(false);

  // Shown as chosen while the request runs, and dropped on failure so the radio falls back to
  // the server's value (the shell toasts the error).
  const pending = save.isPending ? save.variables?.policy : undefined;
  const current = pending ?? data.policy;
  const impact = confirming ? accessImpact(rows, data.policy, confirming, directoryAvailable) : null;

  function commit(policy: AccessPolicy) {
    setSaved(false);
    save.mutate(
      { policy },
      {
        onSuccess: () => setSaved(true),
        onSettled: () => setConfirming(null),
      },
    );
  }

  function choose(policy: AccessPolicy) {
    if (policy === data.policy || save.isPending) return;
    if (narrows(data.policy, policy)) {
      const next = accessImpact(rows, data.policy, policy, directoryAvailable);
      if (next.users > 0 || !next.exact) {
        setConfirming(policy);
        return;
      }
    }
    commit(policy);
  }

  return (
    <SectionCard
      title="Who can use Playground and API keys"
      description="Administrators always have access. Changes apply right away."
      action={<SaveStatus pending={save.isPending} saved={saved} />}
    >
      <RadioGroup
        aria-label="Who can use Playground and API keys"
        value={current}
        onValueChange={(v) => choose(v as AccessPolicy)}
        className="oai:grid oai:gap-3 oai:md:grid-cols-3"
      >
        {data.policies.map((name) => {
          const info = POLICY_INFO[name];
          const Icon = info?.icon ?? UsersIcon;
          const busy = pending === name;
          return (
            <Label
              key={name}
              htmlFor={`policy-${name}`}
              className="oai:flex oai:cursor-pointer oai:items-start oai:gap-3 oai:rounded-md oai:border oai:p-3.5 oai:font-normal oai:transition-colors oai:hover:bg-accent/30 oai:has-data-[state=checked]:border-primary oai:has-data-[state=checked]:bg-accent/40 oai:has-focus-visible:ring-2 oai:has-focus-visible:ring-ring/30"
            >
              <RadioGroupItem
                id={`policy-${name}`}
                value={name}
                aria-labelledby={`policy-${name}-label`}
                aria-describedby={`policy-${name}-description`}
                disabled={save.isPending}
                className="oai:mt-0.5"
              />
              <span className="oai:min-w-0 oai:flex-1 oai:space-y-1">
                <span className="oai:flex oai:items-center oai:justify-between oai:gap-2">
                  <span
                    id={`policy-${name}-label`}
                    className="oai:text-sm oai:font-medium oai:leading-snug"
                  >
                    {info?.label ?? name}
                  </span>
                  {busy ? (
                    <LoaderCircleIcon
                      aria-hidden
                      className="oai:size-4 oai:shrink-0 oai:animate-spin oai:text-muted-foreground oai:motion-reduce:animate-none"
                    />
                  ) : (
                    <Icon
                      aria-hidden
                      className="oai:size-4 oai:shrink-0 oai:text-muted-foreground/70"
                    />
                  )}
                </span>
                <span
                  id={`policy-${name}-description`}
                  className="oai:block oai:text-sm oai:leading-snug oai:text-muted-foreground"
                >
                  {info?.description ?? 'A policy provided by this backend.'}
                </span>
              </span>
            </Label>
          );
        })}
      </RadioGroup>

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={`Switch to ${confirming ? (POLICY_INFO[confirming]?.label ?? confirming) : ''}?`}
        description={impact ? impactText(impact) : undefined}
        confirmLabel="Restrict access"
        destructive
        pending={save.isPending}
        onConfirm={() => confirming && commit(confirming)}
      />
    </SectionCard>
  );
}
