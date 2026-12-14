import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@oakestra/ui';
import { BoxIcon, ChevronDownIcon } from 'lucide-react';
import { useMemo } from 'react';

import { errorCode, isBackendFailure, useDeployments, useModels } from '../../api';
import { InputGroupButton } from '../../components/chat';
import type { Capability } from '../../types';
import { modelChoices } from './decision';

/** Ready models that serve `capability`, sorted by name, with "auto" first if it can route. */
export function useModelChoices(capability: Capability) {
  const deployments = useDeployments();
  const models = useModels();
  const choices = useMemo(
    () => modelChoices(deployments.data ?? [], models.data ?? [], capability),
    [deployments.data, models.data, capability],
  );
  return {
    choices,
    pending: deployments.isPending || models.isPending,
    error: deployments.error ?? models.error,
    refetch: () => void Promise.all([deployments.refetch(), models.refetch()]),
  };
}

/** The selected model, or the first choice once it is no longer ready. */
export const pickModel = (choices: readonly string[], selected: string): string =>
  choices.includes(selected) ? selected : (choices[0] ?? '');

/** The gateway's quota message names the limit and window; the prefix says what happened. */
export function describeError(err: unknown): string {
  if (isBackendFailure(err) && err.status === 429 && errorCode(err) === 'insufficient_quota') {
    return `Your token quota is used up. ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export function ModelPicker({
  choices,
  model,
  onChange,
  variant = 'inline',
}: {
  choices: string[];
  model: string;
  onChange: (model: string) => void;
  /** `inline` sits inside the chat input; `outline` stands on its own in a toolbar. */
  variant?: 'inline' | 'outline';
}) {
  const content = (
    <>
      <BoxIcon aria-hidden />
      <span className="oai:max-w-48 oai:truncate">{model}</span>
      <ChevronDownIcon aria-hidden />
    </>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {variant === 'inline' ? (
          <InputGroupButton size="sm" aria-label={`Model: ${model}`}>
            {content}
          </InputGroupButton>
        ) : (
          <Button type="button" variant="outline" size="sm" aria-label={`Model: ${model}`}>
            {content}
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="oai:min-w-56">
        <DropdownMenuLabel>Model</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={model} onValueChange={onChange}>
          {choices.map((name) => (
            <DropdownMenuRadioItem key={name} value={name}>
              {name === 'auto' ? (
                <span className="oai:flex oai:flex-col">
                  auto
                  <span className="oai:text-xs oai:text-muted-foreground">
                    The routing strategy picks a model per request
                  </span>
                </span>
              ) : (
                name
              )}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
