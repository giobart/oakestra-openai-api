import {
  Badge,
  Button,
  ConfirmDialog,
  CopyButton,
  DropdownMenuItem,
  DropdownMenuSeparator,
  EmptyState,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
  Page,
  plural,
  QueryState,
  RowMenu,
} from '@oakestra/ui';
import { DataList, type DataListSortOption } from '@oakestra/ui/data-table';
import { BoxIcon, GpuIcon, MemoryStickIcon, PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';

import { useDeleteModel, useDeployments, useIsAdmin, useModels } from '../api';
import { formatMb } from '../lib';
import type { CatalogModel, Model } from '../types';
import { CatalogDialog } from './CatalogDialog';
import { ModelDialog } from './ModelDialog';
import { capabilitiesOf } from './playground/decision';

function Resources({ model }: { model: Model }) {
  return (
    <span className="oai:inline-flex oai:items-center oai:gap-3 oai:whitespace-nowrap oai:text-sm oai:tabular-nums">
      <span className="oai:inline-flex oai:items-center oai:gap-1" title="Memory">
        <MemoryStickIcon aria-hidden className="oai:size-4 oai:text-muted-foreground" />
        {formatMb(model.memory_mb)}
      </span>
      <span
        className={
          model.vgpus > 0
            ? 'oai:inline-flex oai:items-center oai:gap-1'
            : 'oai:inline-flex oai:items-center oai:gap-1 oai:text-muted-foreground'
        }
        title="GPUs"
      >
        <GpuIcon aria-hidden className="oai:size-4 oai:text-muted-foreground" />
        {model.vgpus > 0 ? `${model.vgpus} GPU` : 'No GPU'}
      </span>
    </span>
  );
}

const CAPABILITY_LABELS = {
  chat: 'Chat',
  decisions: 'Decisions',
  embeddings: 'Embeddings',
} as const;

const searchValue = (model: Model) =>
  [model.name, model.reference, ...capabilitiesOf(model)].join(' ');

const SORT_OPTIONS: readonly DataListSortOption<Model>[] = [
  { id: 'name', label: 'Name', value: (model) => model.name },
  { id: 'memory', label: 'Most memory', value: (model) => model.memory_mb, desc: true },
];

export function ModelsPage() {
  const models = useModels();
  const deployments = useDeployments();
  const admin = useIsAdmin();
  const [picking, setPicking] = useState(false);
  // `true` is the empty create dialog, a catalog entry prefills it, a model edits that one.
  const [editing, setEditing] = useState<Model | CatalogModel | true | null>(null);
  const [deleting, setDeleting] = useState<Model | null>(null);
  const remove = useDeleteModel();

  const deploymentCount = (model: Model) =>
    deployments.data?.filter((d) => d.model_id === model.id).length;

  const deleteDescription = (() => {
    const own = deleting ? (deployments.data?.filter((d) => d.model_id === deleting.id) ?? []) : [];
    if (own.length === 0) return 'The model definition is removed. Clients can no longer request it.';
    if (own.every((d) => d.state === 'deleting'))
      return 'This model is still being removed from its nodes, so the backend will refuse for now. Wait until that finishes, then delete it.';
    return 'This model still has deployments, so the backend will refuse. Remove them on the Placement page first.';
  })();

  const addButton = (
    <Button onClick={() => setPicking(true)}>
      <PlusIcon aria-hidden /> Add model
    </Button>
  );

  return (
    <Page
      title="Models"
      description="LLMs that can be placed on worker nodes and served through the endpoint."
      actions={admin && models.data?.length ? addButton : null}
    >
      <QueryState query={models} errorTitle="Could not load the models" skeleton="list">
        {(data) => (
          <DataList
            label="Models"
            noun="model"
            data={data}
            getRowId={(model) => model.id}
            searchValue={searchValue}
            searchPlaceholder="Search models"
            sortOptions={SORT_OPTIONS}
            emptyState={
              <EmptyState
                icon={<BoxIcon />}
                title="No models yet"
                description={
                  admin
                    ? 'A model is a ModelPack reference plus the engine that serves it. Add one, then place it on a node on the Placement page.'
                    : 'An admin has not added any models yet.'
                }
                actions={admin ? addButton : undefined}
              />
            }
            renderItem={(model) => {
              const count = deploymentCount(model);
              return (
                <Item data-testid={`model-${model.name}`} className="oai:flex-wrap">
                  <ItemContent className="oai:min-w-48">
                    <ItemTitle>
                      {model.name}
                      {model.auto ? (
                        <Badge
                          variant="secondary"
                          title='The scheduler may pick this model for "model": "auto"'
                        >
                          auto
                        </Badge>
                      ) : null}
                      {capabilitiesOf(model).map((capability) => (
                        <Badge key={capability} variant="outline">
                          {CAPABILITY_LABELS[capability]}
                        </Badge>
                      ))}
                    </ItemTitle>
                    <ItemDescription className="oai:flex oai:min-w-0 oai:items-center oai:gap-1">
                      <code className="oai:min-w-0 oai:truncate oai:font-mono" title={model.reference}>
                        {model.reference}
                      </code>
                      <CopyButton
                        value={model.reference}
                        label={`Copy the reference of ${model.name}`}
                        size="icon-xs"
                        className="oai:relative oai:z-10 oai:shrink-0"
                      />
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="oai:gap-4">
                    <Resources model={model} />
                    <span
                      className={
                        count
                          ? 'oai:w-28 oai:text-right oai:text-sm oai:tabular-nums'
                          : 'oai:w-28 oai:text-right oai:text-sm oai:tabular-nums oai:text-muted-foreground'
                      }
                    >
                      {count === undefined ? '-' : plural(count, 'deployment')}
                    </span>
                    {admin ? (
                      <RowMenu label={`Actions for ${model.name}`}>
                        <DropdownMenuItem onSelect={() => setEditing(model)}>
                          <PencilIcon aria-hidden />
                          Edit
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(model)}>
                          <Trash2Icon aria-hidden />
                          Delete
                        </DropdownMenuItem>
                      </RowMenu>
                    ) : null}
                  </ItemActions>
                </Item>
              );
            }}
          />
        )}
      </QueryState>

      {picking ? (
        <CatalogDialog
          models={models.data ?? []}
          onPick={(entry) => {
            setPicking(false);
            setEditing(entry ?? true);
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
      {editing !== null ? (
        <ModelDialog
          key={editing === true ? 'new' : 'id' in editing ? editing.id : `catalog:${editing.reference}`}
          model={typeof editing === 'object' && 'id' in editing ? editing : undefined}
          catalog={typeof editing === 'object' && !('id' in editing) ? editing : undefined}
          deployed={typeof editing === 'object' && 'id' in editing && !!deploymentCount(editing)}
          onClose={() => setEditing(null)}
        />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? 'model'}?`}
        description={deleteDescription}
        confirmLabel="Delete model"
        pendingLabel="Deleting..."
        destructive
        pending={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting, { onSettled: () => setDeleting(null) })}
      />
    </Page>
  );
}
