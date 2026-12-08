import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  QueryErrorAlert,
  Skeleton,
  formatBytes,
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
      <Icon aria-hidden className="oai:size-3.5 oai:text-muted-foreground" />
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
    <li className="oai:flex oai:items-start oai:gap-4 oai:rounded-lg oai:border oai:bg-card oai:p-4">
      <div className="oai:min-w-0 oai:flex-1 oai:space-y-2">
        <h3 className="oai:truncate oai:font-semibold">{entry.title}</h3>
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
              {entry.vgpus > 0 ? `${entry.vgpus} GPU` : 'no GPU'}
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
        <p className="oai:text-sm oai:text-muted-foreground">{entry.summary}</p>
        <p className="oai:flex oai:items-center oai:gap-3 oai:text-xs oai:text-muted-foreground">
          {entry.license ? <span>{LICENSES[entry.license.toLowerCase()] ?? entry.license}</span> : null}
          {entry.source_url ? (
            <a
              href={entry.source_url}
              target="_blank"
              rel="noreferrer"
              className="oai:inline-flex oai:items-center oai:gap-1 oai:underline-offset-2 hover:oai:underline"
            >
              Source <ExternalLinkIcon aria-hidden className="oai:size-3" />
            </a>
          ) : null}
        </p>
      </div>
      {added ? (
        <span
          className="oai:inline-flex oai:shrink-0 oai:items-center oai:gap-1 oai:py-1.5 oai:text-sm oai:text-muted-foreground"
          title={`Used by ${addedAs}`}
        >
          <CheckIcon aria-hidden className="oai:size-4" /> Added
        </span>
      ) : (
        <Button className="oai:shrink-0" onClick={onAdd} aria-label={`Add ${entry.title}`}>
          <PlusIcon aria-hidden /> Add
        </Button>
      )}
    </li>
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
      <DialogContent className="oai:flex oai:max-h-[90vh] oai:flex-col oai:gap-0 oai:p-0 oai:sm:max-w-3xl">
        <DialogHeader className="oai:border-b oai:px-6 oai:pt-5 oai:pb-4">
          <DialogTitle>Add model</DialogTitle>
          <DialogDescription>
            Pick a supported model to start from, or add your own ModelPack reference. You can
            still change everything before it is created.
          </DialogDescription>
        </DialogHeader>
        <div className="oai:min-h-0 oai:flex-1 oai:space-y-4 oai:overflow-y-auto oai:px-6 oai:py-5">
          <div className="oai:flex oai:items-center oai:justify-between oai:gap-4 oai:rounded-lg oai:border oai:border-dashed oai:p-4">
            <div>
              <h3 className="oai:font-semibold">Add your own</h3>
              <p className="oai:text-sm oai:text-muted-foreground">
                Any ModelPack artifact from an OCI registry.
              </p>
            </div>
            <Button variant="outline" className="oai:shrink-0" onClick={() => onPick()}>
              <PlusIcon aria-hidden /> Add your own
            </Button>
          </div>
          {catalog.isError ? (
            <QueryErrorAlert
              title="Could not load the catalog"
              error={catalog.error}
              onRetry={() => void catalog.refetch()}
            />
          ) : catalog.isPending ? (
            <div className="oai:space-y-3" aria-busy>
              <Skeleton className="oai:h-24 oai:w-full" />
              <Skeleton className="oai:h-24 oai:w-full" />
            </div>
          ) : (
            <ul className="oai:space-y-3">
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
        </div>
      </DialogContent>
    </Dialog>
  );
}
