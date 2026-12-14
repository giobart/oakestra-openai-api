import { useAddonPath } from '@oakestra/dashboard-sdk';
import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenuItem,
  EmptyState,
  Item,
  ItemActions,
  ItemContent,
  ItemTitle,
  MetaList,
  OneTimeSecret,
  Page,
  QueryState,
  RelativeTime,
  RowMenu,
} from '@oakestra/ui';
import { DataList, type DataListSortOption } from '@oakestra/ui/data-table';
import { FormDialog, TextField, useSchemaForm } from '@oakestra/ui/form';
import { ActivityIcon, KeyRoundIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { z } from 'zod';

import { useCreateKey, useDeleteKey, useIsAdmin, useKeys } from '../api';
import { AccessGate, QuotaSummary } from '../components/access';
import type { CreatedKey, Key } from '../types';

const keySchema = z.object({ name: z.string().trim().min(1, 'Enter a name.') });

function CreateKeyDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [created, setCreated] = useState<CreatedKey | null>(null);
  const create = useCreateKey();
  const form = useSchemaForm({
    schema: keySchema,
    defaultValues: { name: '' },
    onSubmit: (values) => create.mutateAsync(values.name),
    onSaved: (_, result) => setCreated(result),
  });

  const close = () => {
    onOpenChange(false);
    setCreated(null);
  };

  if (created) {
    return (
      <Dialog open={open} onOpenChange={(next) => !next && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Key {created.key.name} created</DialogTitle>
            <DialogDescription>Copy the secret now.</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <OneTimeSecret
              data-testid="key-secret"
              label="Secret"
              value={created.secret}
              description="This secret will not be shown again. Only a hash is stored: if you lose it, revoke the key and create a new one."
            />
          </DialogBody>
          <DialogFooter>
            <Button onClick={close}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      form={form}
      title="Create API key"
      description="Name it after the client that will use it."
      submitLabel="Create key"
      pendingLabel="Creating..."
      errorTitle="Could not create the key"
      size="sm"
    >
      <TextField name="name" label="Name" placeholder="e.g. editor-plugin" autoComplete="off" />
    </FormDialog>
  );
}

const searchValue = (key: Key) => [key.name, key.prefix, key.owner].join(' ');

const SORT_OPTIONS: readonly DataListSortOption<Key>[] = [
  { id: 'created', label: 'Newest', value: (key) => key.created_at, desc: true },
  { id: 'name', label: 'Name', value: (key) => key.name },
  { id: 'used', label: 'Recently used', value: (key) => key.last_used_at ?? 0, desc: true },
];

export function KeysPage() {
  return (
    <AccessGate title="API keys">
      <KeysContent />
    </AccessGate>
  );
}

function KeysContent() {
  const keys = useKeys();
  const admin = useIsAdmin();
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<Key | null>(null);
  const revoke = useDeleteKey();
  const path = useAddonPath();
  const navigate = useNavigate();
  const createButton = (
    <Button onClick={() => setCreating(true)}>
      <PlusIcon aria-hidden /> Create key
    </Button>
  );

  return (
    <Page
      title="API keys"
      description={
        admin
          ? 'Clients send a key as a bearer token to the OpenAI endpoint. Every key is listed here.'
          : 'Clients send a key as a bearer token to the OpenAI endpoint. You see and manage your own keys.'
      }
      meta={<QuotaSummary />}
      actions={keys.data?.length ? createButton : null}
    >
      <QueryState query={keys} errorTitle="Could not load the keys" skeleton="list">
        {(data) => (
          <DataList
            label="API keys"
            noun="key"
            data={data}
            getRowId={(key) => key.id}
            searchValue={searchValue}
            searchPlaceholder="Search keys"
            sortOptions={SORT_OPTIONS}
            emptyState={
              <EmptyState
                icon={<KeyRoundIcon />}
                title="No API keys yet"
                description="Create a key to let a client call the endpoint."
                actions={createButton}
              />
            }
            renderItem={(key) => (
              <Item data-testid={`key-${key.id}`}>
                <ItemContent>
                  <ItemTitle>
                    {key.name}
                    <code className="oai:font-mono oai:text-xs oai:font-normal oai:text-muted-foreground">
                      {key.prefix}...
                    </code>
                  </ItemTitle>
                  <MetaList size="xs">
                    {admin ? (
                      <span>
                        Owner: <span>{key.owner || 'admin-managed'}</span>
                      </span>
                    ) : null}
                    <span>
                      Created <RelativeTime value={key.created_at} />
                    </span>
                    <span>
                      Last used <RelativeTime value={key.last_used_at} fallback="never" />
                    </span>
                  </MetaList>
                </ItemContent>
                <ItemActions>
                  <RowMenu label={`Actions for ${key.name}`}>
                    <DropdownMenuItem
                      onSelect={() =>
                        void navigate(
                          `${path('usage')}?${new URLSearchParams({ api_key_id: key.id, group_by: 'model' })}`,
                        )
                      }
                    >
                      <ActivityIcon aria-hidden /> View usage
                    </DropdownMenuItem>
                    <DropdownMenuItem variant="destructive" onSelect={() => setRevoking(key)}>
                      <Trash2Icon aria-hidden /> Revoke
                    </DropdownMenuItem>
                  </RowMenu>
                </ItemActions>
              </Item>
            )}
          />
        )}
      </QueryState>

      <CreateKeyDialog open={creating} onOpenChange={setCreating} />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title={`Revoke ${revoking?.name ?? 'key'}?`}
        description="Clients using this key stop working immediately."
        confirmLabel="Revoke key"
        pendingLabel="Revoking..."
        destructive
        pending={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking, { onSettled: () => setRevoking(null) })}
      />
    </Page>
  );
}
