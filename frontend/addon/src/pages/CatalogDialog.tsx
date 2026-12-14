import {
  Badge,
  Button,
  cn,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  focusRingClassName,
  formatBytes,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
  MetaList,
  QueryErrorAlert,
  Skeleton,
  Stack,
} from '@oakestra/ui';
import {
  BoxIcon,
  CheckIcon,
  ExternalLinkIcon,
  GpuIcon,
  HardDriveIcon,
  MemoryStickIcon,
  PlusIcon,
  TextIcon,
} from 'lucide-react';
import type { ComponentType } from 'react';

import { useCatalog } from '../api';
import { formatMb } from '../lib';
import { formatTokens } from '../model-sizing';
import type { CatalogModel, Model, UseCase } from '../types';

const USE_CASE_LABELS: Record<UseCase, string> = {
  chat: 'Chat',
  reasoning: 'Reasoning',
  tool_calls: 'Tool calls',
  decisions: 'Decisions',
};

// The repo stores raw lowercase SPDX ids; only the common ones are worth restyling.
const LICENSES: Record<string, string> = { 'apache-2.0': 'Apache-2.0', mit: 'MIT' };

function Fact({
  icon: Icon,
  title,
  children,
}: {
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <span className="oai:inline-flex oai:items-center oai:gap-1 oai:whitespace-nowrap" title={title}>
      <Icon aria-hidden className="oai:size-4 oai:text-muted-foreground" />
      {children}
    </span>
  );
}

function CatalogCard({
  entry,
  addedAs,
  onAdd,
}: {
  entry: CatalogModel;
  /** Name of the existing model that already uses this reference. */
  addedAs: string | undefined;
  onAdd: () => void;
}) {
  const added = addedAs !== undefined;
  return (
    <Item asChild variant="outline" className="oai:flex-nowrap oai:items-start oai:rounded-lg oai:bg-card">
      <li>
        <ItemContent className="oai:gap-2">
          <ItemTitle className="oai:block oai:truncate">{entry.title}</ItemTitle>
          <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-x-3 oai:gap-y-1.5 oai:text-sm oai:tabular-nums">
            {entry.use_cases.map((useCase) => (
              <Badge key={useCase} variant="secondary">
                {USE_CASE_LABELS[useCase] ?? useCase}
              </Badge>
            ))}
            {entry.download_bytes > 0 ? (
              <Fact icon={HardDriveIcon} title="Disk space for the weights">
                {formatBytes(entry.download_bytes, 1)} download
              </Fact>
            ) : null}
            {entry.memory_mb > 0 ? (
              <Fact icon={MemoryStickIcon} title="Memory the node needs">
                {formatMb(entry.memory_mb)} memory
              </Fact>
            ) : null}
            {entry.memory_mb > 0 ? (
              <Fact icon={GpuIcon} title="GPUs the node needs">
                {entry.vgpus > 0 ? `${entry.vgpus} GPU` : 'No GPU'}
              </Fact>
            ) : null}
            {entry.params || entry.precision ? (
              <Fact icon={BoxIcon} title="Parameters and precision">
                {[entry.params, entry.precision].filter(Boolean).join(' ')}
              </Fact>
            ) : null}
            {entry.max_context > 0 ? (
              <Fact icon={TextIcon} title="Context window">
                {formatTokens(entry.max_context)} context
              </Fact>
            ) : null}
          </div>
          <ItemDescription className="oai:line-clamp-none">{entry.summary}</ItemDescription>
          <MetaList size="xs">
            {entry.license ? <span>{LICENSES[entry.license.toLowerCase()] ?? entry.license}</span> : null}
            {entry.source_url ? (
              <a
                href={entry.source_url}
                target="_blank"
                rel="noreferrer"
                className={cn(
                  'oai:inline-flex oai:items-center oai:gap-1 oai:rounded-sm oai:underline-offset-2 oai:hover:underline',
                  focusRingClassName,
                )}
              >
                Source <ExternalLinkIcon aria-hidden className="oai:size-3" />
              </a>
            ) : null}
          </MetaList>
        </ItemContent>
        <ItemActions className="oai:shrink-0">
          {added ? (
            <span
              className="oai:inline-flex oai:items-center oai:gap-1 oai:py-1.5 oai:text-sm oai:text-muted-foreground"
              title={`Used by ${addedAs}`}
            >
              <CheckIcon aria-hidden className="oai:size-4" /> Added
            </span>
          ) : (
            <Button onClick={onAdd} aria-label={`Add ${entry.title}`}>
              <PlusIcon aria-hidden /> Add
            </Button>
          )}
        </ItemActions>
      </li>
    </Item>
  );
}

/** The first step of "Add model": pick a supported model, or fall through to an empty form. */
export function CatalogDialog({
  models,
  onPick,
  onClose,
}: {
  models: Model[];
  /** Called with the entry to prefill, or nothing for an empty form. */
  onPick: (entry?: CatalogModel) => void;
  onClose: () => void;
}) {
  const catalog = useCatalog();
  const used = new Map(models.map((m) => [m.reference.trim(), m.name]));

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="xl">
        <DialogHeader>
          <DialogTitle>Add model</DialogTitle>
          <DialogDescription>
            Pick a supported model to start from, or add your own ModelPack reference. You can
            still change everything before it is created.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Stack>
            <Item variant="outline" className="oai:flex-nowrap oai:rounded-lg oai:border-dashed">
              <ItemContent>
                <ItemTitle>Add your own</ItemTitle>
                <ItemDescription>Any ModelPack artifact from an OCI registry.</ItemDescription>
              </ItemContent>
              <ItemActions className="oai:shrink-0">
                <Button variant="outline" onClick={() => onPick()}>
                  <PlusIcon aria-hidden /> Add your own
                </Button>
              </ItemActions>
            </Item>
            {catalog.isError ? (
              <QueryErrorAlert
                title="Could not load the catalog"
                error={catalog.error}
                onRetry={() => void catalog.refetch()}
                retrying={catalog.isFetching}
              />
            ) : catalog.isPending ? (
              <Stack gap="sm" aria-busy>
                <Skeleton className="oai:h-24 oai:w-full" />
                <Skeleton className="oai:h-24 oai:w-full" />
              </Stack>
            ) : (
              <ul className="oai:flex oai:flex-col oai:gap-3">
                {catalog.data.map((entry) => (
                  <CatalogCard
                    key={entry.reference}
                    entry={entry}
                    addedAs={used.get(entry.reference.trim())}
                    onAdd={() => onPick(entry)}
                  />
                ))}
              </ul>
            )}
          </Stack>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
