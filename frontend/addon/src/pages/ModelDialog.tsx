import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FormGrid,
  FormSection,
  InlineCode,
  Input,
  plural,
  ToggleGroup,
  ToggleGroupItem,
} from '@oakestra/ui';
import {
  CheckboxGroupField,
  FormDialog,
  SwitchField,
  TextareaField,
  TextField,
  useSchemaForm,
  type SchemaForm,
} from '@oakestra/ui/form';
import { AlertTriangleIcon, CheckIcon, LoaderCircleIcon } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useController, useFormContext, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { errorDetails, useModelInspection, useNodes, useSaveModel } from '../api';
import { formatMb, splitLines } from '../lib';
import {
  fitNodes,
  formatGb,
  formatTokens,
  imageOlderThan,
  inspectableReference,
  mergeArgs,
  suggestName,
} from '../model-sizing';
import type { CatalogModel, Capability, Model, ModelInspection, ModelRecommendation } from '../types';
import { capabilitiesOf } from './playground/decision';

type MemoryUnit = 'GB' | 'MB';

const MB_PER_GB = 1024;

const toMb = (value: string, unit: MemoryUnit): number => {
  const amount = Number(value);
  return Math.round(unit === 'GB' ? amount * MB_PER_GB : amount);
};

// Mirrors validateModel in internal/deploy/models.go; the backend stays the authority and its
// message lands on the field when it disagrees.
const NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

const schema = z
  .object({
    name: z.string(),
    reference: z.string(),
    engineImage: z.string(),
    engineArgs: z.string(),
    command: z.string(),
    memory: z.string(),
    memoryUnit: z.enum(['GB', 'MB']),
    vgpus: z.string(),
    auto: z.boolean(),
    capabilities: z.array(z.enum(['chat', 'embeddings', 'decisions'])),
  })
  .superRefine((form, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    const name = form.name.trim();
    if (!name) issue('name', 'Enter a name.');
    else if (!NAME_PATTERN.test(name)) issue('name', "Use up to 64 letters, digits, '.', '_' or '-'.");
    else if (name.toLowerCase() === 'auto')
      issue('name', '"auto" is reserved for automatic model selection.');

    if (!form.reference.trim()) issue('reference', 'Enter the ModelPack reference.');
    if (form.capabilities.length === 0) issue('capabilities', 'Pick at least one.');
    else if (form.capabilities.includes('decisions') && form.capabilities.includes('embeddings'))
      issue('capabilities', 'Decisions and Embeddings cannot be combined.');

    const memory = Number(form.memory);
    if (!form.memory.trim()) issue('memory', 'Enter how much memory the engine needs.');
    else if (!Number.isFinite(memory) || toMb(form.memory, form.memoryUnit) <= 0)
      issue('memory', 'Must be more than 0.');
    else if (form.memoryUnit === 'MB' && !Number.isInteger(memory))
      issue('memory', 'Use whole megabytes.');

    const vgpus = Number(form.vgpus);
    if (form.vgpus.trim() && (!Number.isInteger(vgpus) || vgpus < 0))
      issue('vgpus', 'Use a whole number, 0 or more.');
  });

type FormState = z.infer<typeof schema>;

/** Validation details of the backend, by its field names, onto the form's. */
const SERVER_FIELDS: Record<string, keyof FormState> = {
  name: 'name',
  reference: 'reference',
  memory_mb: 'memory',
  vgpus: 'vgpus',
  command: 'command',
  capabilities: 'capabilities',
};

// Shown in GB unless that would need a fraction, so an odd value like 5000 MB is not turned into
// 4.8828125 GB.
function memoryFields(mb: number | undefined): Pick<FormState, 'memory' | 'memoryUnit'> {
  if (mb === undefined || mb <= 0) return { memory: '', memoryUnit: 'GB' };
  return mb % MB_PER_GB === 0
    ? { memory: String(mb / MB_PER_GB), memoryUnit: 'GB' }
    : { memory: String(mb), memoryUnit: 'MB' };
}

const fromModel = (model?: Model): FormState => ({
  name: model?.name ?? '',
  reference: model?.reference ?? '',
  engineImage: model?.engine_image ?? '',
  engineArgs: model?.engine_args.join('\n') ?? '',
  command: model?.command?.join('\n') ?? '',
  ...memoryFields(model?.memory_mb),
  // The default engine is vLLM for GPUs; a new model on CPU would not start.
  vgpus: String(model?.vgpus ?? 1),
  auto: model?.auto ?? true,
  capabilities: model ? capabilitiesOf(model) : ['chat'],
});

const CAPABILITIES: { value: Capability; label: string; description: string }[] = [
  { value: 'chat', label: 'Chat', description: 'Chat completions and text completions.' },
  {
    value: 'embeddings',
    label: 'Embeddings',
    description: 'The /v1/embeddings route, for embedding models.',
  },
  {
    value: 'decisions',
    label: 'Decisions',
    description: "vLLM's structured decisions: /v1/systemone and /v1/decisions.",
  },
];

/** vLLM serves /v1/decisions from 0.33 (/v1/systemone from 0.32). */
const DECISIONS_SINCE: [number, number] = [0, 33];

const fromCatalog = (entry: CatalogModel): FormState => ({
  ...fromModel(),
  name: entry.name,
  reference: entry.reference,
  capabilities: entry.capabilities,
  engineArgs: entry.engine_args.join('\n'),
  ...memoryFields(entry.memory_mb),
  ...(entry.memory_mb > 0 ? { vgpus: String(entry.vgpus) } : {}),
});

/** Fields the inspection fills in until the user edits them. */
const PREFILLED = ['name', 'memory', 'vgpus', 'engineArgs'] as const;
type Prefilled = (typeof PREFILLED)[number];
const isPrefilled = (field: string | undefined): field is Prefilled =>
  (PREFILLED as readonly (string | undefined)[]).includes(field);

/**
 * Catalog facts are all zero when the backend could not read the registry. Those fields stay
 * untouched so the inspection fills them in; the ones the entry did supply are kept as they are.
 */
function catalogTouched(entry: CatalogModel): Set<Prefilled> {
  const touched = new Set<Prefilled>(['name']);
  if (entry.memory_mb > 0) {
    touched.add('memory');
    touched.add('vgpus');
  }
  if (entry.engine_args.length > 0) touched.add('engineArgs');
  return touched;
}

/**
 * Sets the fields the user has not edited from the inspection. Untouched engine arguments hold
 * only an earlier suggestion, so they are replaced rather than merged: switching from a Qwen to a
 * Llama reference must not keep the Qwen parsers.
 */
function prefill(
  form: Pick<SchemaForm<FormState>, 'setValue' | 'getValues'>,
  inspection: ModelInspection,
  reference: string,
  touched: ReadonlySet<Prefilled>,
) {
  const rec = inspection.recommended;
  if (!touched.has('name')) form.setValue('name', suggestName(reference) || form.getValues('name'));
  if (!touched.has('memory')) {
    const memory = memoryFields(rec.memory_mb);
    form.setValue('memory', memory.memory);
    form.setValue('memoryUnit', memory.memoryUnit);
  }
  if (!touched.has('vgpus')) form.setValue('vgpus', String(rec.vgpus));
  if (!touched.has('engineArgs')) form.setValue('engineArgs', rec.engine_args.join('\n'));
}

/** Registry answers that say the reference cannot work; the others only mean "could not check". */
const BLOCKING_REASONS = new Set(['not_found', 'not_modelpack', 'invalid_reference']);

const reasonOf = (error: unknown): string | undefined => {
  const reason = errorDetails(error).reason;
  return typeof reason === 'string' ? reason : undefined;
};

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

function engineSummary(form: Pick<FormState, 'engineImage' | 'engineArgs' | 'command'>): string {
  const args = splitLines(form.engineArgs).length;
  const parts = [form.engineImage.trim() || 'Default vLLM image'];
  if (args > 0) parts.push(plural(args, 'extra argument'));
  if (splitLines(form.command).length > 0) parts.push('command override');
  return parts.join(', ');
}

const PLACEHOLDERS = ['{model_path}', '{name}', '{port}', '{api_key}'];

/** A failure the form puts on one of its fields, like the client's own field errors. */
const fieldFailure = (field: keyof FormState, message: string) =>
  Object.assign(new Error(message), { fieldErrors: { [field]: message } });

/**
 * Create dialog, or edit dialog when `model` is set. Remount it (key) to reset the form.
 * `deployed` locks what the backend refuses to change while the model has deployments.
 */
export function ModelDialog({
  model,
  catalog,
  deployed = false,
  onClose,
}: {
  model?: Model;
  /** Prefills a new model from a catalog entry; ignored when editing. */
  catalog?: CatalogModel;
  deployed?: boolean;
  onClose: () => void;
}) {
  const save = useSaveModel();
  const [initial] = useState(() => (catalog && !model ? fromCatalog(catalog) : fromModel(model)));
  // Catalog values are curated, so they count as already set: the inspection of the same artifact
  // must not replace them with its own guesses.
  const touched = useRef(catalog && !model ? catalogTouched(catalog) : new Set<Prefilled>());
  // Set below once the inspection has answered; read when saving.
  const refusedRef = useRef<string | undefined>(undefined);

  const form = useSchemaForm({
    schema,
    defaultValues: initial,
    mapServerField: (path) => SERVER_FIELDS[path],
    onSubmit: async (values) => {
      // The registry already said this reference cannot work.
      if (refusedRef.current) throw fieldFailure('reference', refusedRef.current);
      const command = splitLines(values.command);
      return save.mutateAsync({
        id: model?.id,
        input: {
          name: values.name.trim(),
          reference: values.reference.trim(),
          engine_image: values.engineImage.trim(),
          engine_args: splitLines(values.engineArgs),
          command: command.length > 0 ? command : null,
          memory_mb: toMb(values.memory, values.memoryUnit),
          vgpus: Number(values.vgpus) || 0,
          auto: values.auto,
          capabilities: values.capabilities,
        },
      });
    },
    onSaved: onClose,
  });

  // useSchemaForm hands back a new object on every render, so effects depend on RHF's methods,
  // which are stable; depending on `form` would rerun them on every render, and the setError
  // below would then never settle.
  const { watch, setValue, getValues, setError, clearErrors, getFieldState } = form;

  useEffect(() => {
    const subscription = watch((_, { name, type }) => {
      // Only edits by the user count; the inspection's own setValue calls have no type.
      if (type === 'change' && isPrefilled(name)) touched.current.add(name);
    });
    return () => subscription.unsubscribe();
  }, [watch]);

  const watched = useWatch({ control: form.control });
  const typedReference = watched.reference ?? '';
  // Waits for a pause in typing, so the registry is asked once per reference and not per key.
  const reference = useDebounced(inspectableReference(typedReference), 500);
  const inspection = useModelInspection(reference);
  const recommended = inspection.data?.recommended;
  const prefilledFrom = useRef<ModelInspection | undefined>(undefined);
  useEffect(() => {
    // Only a new model is filled in by itself; editing one keeps its values and offers the
    // recommendation instead.
    const data = inspection.data;
    if (model || !data || prefilledFrom.current === data) return;
    prefilledFrom.current = data;
    prefill({ setValue, getValues }, data, reference, touched.current);
  }, [model, inspection.data, reference, setValue, getValues]);

  // The inspection is for the debounced reference; while the input is ahead of it, its verdict
  // is about the previous text and must not block saving.
  const inspectedCurrent = !!reference && reference === inspectableReference(typedReference);
  const inspectionReason =
    inspectedCurrent && inspection.isError ? reasonOf(inspection.error) : undefined;
  const referenceRefused =
    inspectionReason !== undefined && BLOCKING_REASONS.has(inspectionReason) && inspection.isError
      ? inspection.error.message
      : undefined;

  // The registry's verdict shows on the field at once, not only after a submit.
  useEffect(() => {
    refusedRef.current = referenceRefused;
    if (referenceRefused) {
      setError('reference', { type: 'inspection', message: referenceRefused });
    } else if (getFieldState('reference').error?.type === 'inspection') {
      clearErrors('reference');
    }
  }, [referenceRefused, setError, getFieldState, clearErrors]);

  const memoryMb = toMb(watched.memory ?? '', watched.memoryUnit ?? 'GB');
  const memoryValid = memoryMb > 0 && !form.formState.errors.memory;
  const capabilities = watched.capabilities ?? [];
  // An empty image is the backend's default, which is new enough.
  const oldImage =
    capabilities.includes('decisions') &&
    imageOlderThan(watched.engineImage ?? '', ...DECISIONS_SINCE);

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      form={form}
      size="lg"
      title={model ? `Edit ${model.name}` : 'Add model'}
      description="A model is a ModelPack artifact plus the engine that serves it. Place it on nodes on the Placement page."
      submitLabel={model ? 'Save changes' : 'Create model'}
      errorTitle="Could not save the model"
    >
      <FormSection title="Model" variant="plain" layout="stack">
        <TextField
          name="name"
          label="Name"
          autoComplete="off"
          spellCheck={false}
          placeholder="qwen-7b"
          description={
            <>
              What clients send as <InlineCode>model</InlineCode>. Also the name the engine serves.
            </>
          }
        />
        <div className="oai:flex oai:flex-col oai:gap-2">
          <TextField
            name="reference"
            label="ModelPack reference"
            mono
            autoComplete="off"
            spellCheck={false}
            placeholder="registry.example.com/models/qwen:7b"
            description="OCI reference of the model artifact, mounted into the engine by the ModelPack CSI driver."
          />
          {reference ? (
            <InspectionSummary inspection={inspection} refused={!!referenceRefused} />
          ) : null}
        </div>
        <CheckboxGroupField
          name="capabilities"
          label="Serves"
          orientation="horizontal"
          disabled={deployed}
          options={CAPABILITIES}
          description={
            deployed
              ? 'Locked while the model has deployments. Remove them on the Placement page to change it.'
              : capabilities.includes('decisions')
                ? 'vLLM is started with --logprobs-mode=raw_logprobs, which decisions need.'
                : 'A general model like Qwen3 serves chat and decisions from one engine; a dedicated decision checkpoint only serves decisions, and an embedding model only embeddings.'
          }
        />
        {oldImage ? (
          <Alert variant="warning">
            <AlertTriangleIcon aria-hidden />
            <AlertTitle>This engine image is too old for decisions</AlertTitle>
            <AlertDescription>
              vLLM serves /v1/systemone from v0.32 and /v1/decisions from v0.33. Use a newer image,
              or leave the image empty for the default.
            </AlertDescription>
          </Alert>
        ) : null}
      </FormSection>

      <FormSection title="Resources" variant="plain" layout="stack">
        <FormGrid>
          <MemoryField memoryMb={memoryMb} />
          <TextField
            name="vgpus"
            label="GPUs"
            type="number"
            inputMode="numeric"
            min={0}
            step={1}
            description="The default vLLM image needs 1. 0 runs on CPU only."
          />
        </FormGrid>
        {recommended ? (
          <RecommendationLine
            recommended={recommended}
            current={{
              memoryMb,
              vgpus: Number(watched.vgpus),
              engineArgs: splitLines(watched.engineArgs ?? ''),
            }}
            onApply={() => {
              touched.current.add('memory').add('vgpus').add('engineArgs');
              const memory = memoryFields(recommended.memory_mb);
              const options = { shouldDirty: true, shouldValidate: form.formState.isSubmitted };
              form.setValue('memory', memory.memory, options);
              form.setValue('memoryUnit', memory.memoryUnit, options);
              form.setValue('vgpus', String(recommended.vgpus), options);
              form.setValue(
                'engineArgs',
                mergeArgs(splitLines(form.getValues('engineArgs')), recommended.engine_args).join(
                  '\n',
                ),
                options,
              );
            }}
          />
        ) : null}
        {memoryValid ? (
          <NodeFitSummary memoryMb={memoryMb} vgpus={Number(watched.vgpus) || 0} />
        ) : null}
        <SwitchField
          name="auto"
          label="Eligible for auto"
          description={
            <>
              Requests with <InlineCode>"model": "auto"</InlineCode> may be routed to this model by
              the scheduler.
            </>
          }
        />
      </FormSection>

      <FormSection
        title="Engine"
        variant="plain"
        layout="stack"
        collapsible
        // The stored engine_image is never empty (the backend fills in its default), so only
        // args and a command count as custom engine settings worth showing.
        defaultOpen={initial.engineArgs.trim() !== '' || (model?.command?.length ?? 0) > 0}
        summary={engineSummary({
          engineImage: watched.engineImage ?? '',
          engineArgs: watched.engineArgs ?? '',
          command: watched.command ?? '',
        })}
      >
        <TextField
          name="engineImage"
          label="Engine image"
          mono
          autoComplete="off"
          spellCheck={false}
          placeholder="docker.io/vllm/vllm-openai"
          description="Leave empty for the default vLLM image."
        />
        <TextareaField
          name="engineArgs"
          label="Extra engine arguments"
          mono
          rows={3}
          spellCheck={false}
          placeholder={'--reasoning-parser=qwen3\n--enable-auto-tool-choice\n--tool-call-parser=hermes'}
          description="One argument per line, appended to the engine command. With vLLM the addon adds --max-model-len=auto, and --gpu-memory-utilization on GPUs without their own memory, unless you set them here."
        />
        <TextareaField
          name="command"
          label="Command override"
          optional
          mono
          rows={4}
          spellCheck={false}
          placeholder={'python\n-m\nmy.server\n--model\n{model_path}'}
          description={
            <>
              Replaces the image entrypoint, one argument per line, starting with the executable.
              Placeholders:{' '}
              {PLACEHOLDERS.map((placeholder, index) => (
                <span key={placeholder}>
                  {index > 0 ? ' ' : null}
                  <InlineCode>{placeholder}</InlineCode>
                </span>
              ))}
            </>
          }
        />
      </FormSection>
    </FormDialog>
  );
}

/**
 * The amount and its unit, bound to `memory` and `memoryUnit`. Switching the unit converts the
 * amount, which no bound field of @oakestra/ui can do, so this one is wired by hand.
 */
function MemoryField({ memoryMb }: { memoryMb: number }) {
  const id = useId();
  const { control, getValues } = useFormContext<FormState>();
  const { field: memoryField, fieldState: memoryState } = useController({ name: 'memory', control });
  const { field: unitField } = useController({ name: 'memoryUnit', control });
  const error = memoryState.error?.message;

  function changeUnit(next: MemoryUnit) {
    // Converting keeps the amount the same; a bare unit flip would silently change 16 GB to 16 MB.
    const current = getValues();
    if (current.memoryUnit === next) return;
    const amount = Number(current.memory);
    if (current.memory.trim() && Number.isFinite(amount)) {
      const mb = toMb(current.memory, current.memoryUnit);
      memoryField.onChange(String(next === 'MB' ? mb : Math.round((mb / MB_PER_GB) * 100) / 100));
    }
    unitField.onChange(next);
  }

  return (
    <Field data-invalid={memoryState.invalid || undefined} className="oai:gap-1.5">
      <FieldLabel htmlFor={`${id}-memory`}>Memory</FieldLabel>
      <div className="oai:flex oai:gap-2">
        <Input
          {...memoryField}
          id={`${id}-memory`}
          type="number"
          inputMode="decimal"
          min={0}
          step={unitField.value === 'GB' ? 'any' : 1}
          placeholder={unitField.value === 'GB' ? '16' : '16384'}
          aria-invalid={memoryState.invalid || undefined}
          aria-describedby={error ? `${id}-error` : `${id}-hint`}
        />
        <ToggleGroup
          type="single"
          variant="outline"
          aria-label="Memory unit"
          value={unitField.value}
          // Radix reports '' when the active item is clicked again; keep the unit.
          onValueChange={(next) => next && changeUnit(next as MemoryUnit)}
          className="oai:shrink-0"
        >
          <ToggleGroupItem value="GB" className="oai:px-3">
            GB
          </ToggleGroupItem>
          <ToggleGroupItem value="MB" className="oai:px-3">
            MB
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      {error ? (
        <FieldError id={`${id}-error`}>{error}</FieldError>
      ) : (
        <FieldDescription id={`${id}-hint`}>
          {unitField.value === 'GB' && memoryMb > 0
            ? `Requests ${memoryMb} MB. A node needs this much free memory.`
            : 'A node needs this much free memory to take the model.'}
        </FieldDescription>
      )}
    </Field>
  );
}

/** What the artifact says about the model, under the reference field. */
function InspectionSummary({
  inspection,
  refused,
}: {
  inspection: ReturnType<typeof useModelInspection>;
  /** The reference field already shows this error. */
  refused: boolean;
}) {
  if (inspection.isPending) {
    return (
      <p className="oai:flex oai:items-center oai:gap-2 oai:text-sm oai:text-muted-foreground">
        <LoaderCircleIcon aria-hidden className="oai:size-4 oai:animate-spin" />
        Reading the model from its registry...
      </p>
    );
  }
  if (inspection.isError) {
    if (refused) return null;
    const reason = reasonOf(inspection.error);
    // Private or unreachable registries are common and fine: the node may have the credentials
    // this server lacks, so the reference is kept as typed.
    if (reason === 'private' || reason === 'unreachable') {
      return (
        <p role="status" className="oai:text-sm oai:text-warning">
          Could not verify this reference: {inspection.error.message}. It will be saved as is.
        </p>
      );
    }
    return (
      <p role="status" className="oai:text-sm oai:text-muted-foreground">
        Could not read the model: {inspection.error.message}.
      </p>
    );
  }
  const { model, recommended } = inspection.data;
  const facts = [model.family, model.param_size, model.precision].filter(Boolean).join(' · ');
  return (
    <div role="status" aria-label="Model details" className="oai:flex oai:flex-wrap oai:items-center oai:gap-1.5">
      {facts ? <Badge variant="secondary">{facts}</Badge> : null}
      {model.weights_bytes > 0 ? (
        <Badge variant="outline">{formatGb(model.weights_bytes)} weights</Badge>
      ) : null}
      {model.max_context ? (
        <Badge variant="outline">{formatTokens(model.max_context)} context</Badge>
      ) : null}
      {model.reasoning ? <Badge variant="outline">Thinking</Badge> : null}
      {model.tool_calls ? <Badge variant="outline">Tool calls</Badge> : null}
      {recommended.engine_args.length === 0 && (model.reasoning || model.tool_calls) ? (
        <span className="oai:text-xs oai:text-muted-foreground">
          No known vLLM parser for this format; add one under Engine if you need it.
        </span>
      ) : null}
    </div>
  );
}

/** The recommendation, with a button to use it once the form differs from it. */
function RecommendationLine({
  recommended,
  current,
  onApply,
}: {
  recommended: ModelRecommendation;
  current: { memoryMb: number; vgpus: number; engineArgs: string[] };
  onApply: () => void;
}) {
  const applied =
    current.memoryMb === recommended.memory_mb &&
    current.vgpus === recommended.vgpus &&
    mergeArgs(current.engineArgs, recommended.engine_args).length === current.engineArgs.length;
  return (
    <div className="oai:flex oai:flex-wrap oai:items-center oai:justify-between oai:gap-2 oai:rounded-md oai:bg-muted oai:px-3 oai:py-2 oai:text-sm">
      <span className="oai:text-muted-foreground">
        Recommended: <span className="oai:text-foreground">{formatMb(recommended.memory_mb)}</span>{' '}
        and <span className="oai:text-foreground">{plural(recommended.vgpus, 'GPU')}</span>, enough
        for the weights and a {formatTokens(recommended.context_length)} token context. More memory
        gives a longer one.
      </span>
      {applied ? null : (
        <Button type="button" variant="outline" size="sm" onClick={onApply}>
          Use recommended
        </Button>
      )}
    </div>
  );
}

/** Which nodes could run the model with the resources as entered. */
function NodeFitSummary({ memoryMb, vgpus }: { memoryMb: number; vgpus: number }) {
  const nodes = useNodes();
  const fits = useMemo(
    () => (nodes.data ? fitNodes(nodes.data.nodes, memoryMb, vgpus) : []),
    [nodes.data, memoryMb, vgpus],
  );
  // Without a node that has the CSI driver nothing can be placed anyway; the Placement page
  // explains that.
  if (fits.length === 0) return null;

  const good = fits.filter((f) => f.fits);
  if (good.length === 0) {
    return (
      <Alert variant="warning">
        <AlertTriangleIcon aria-hidden />
        <AlertTitle>No node can run this model</AlertTitle>
        <AlertDescription>
          <ul className="oai:flex oai:flex-col oai:gap-0.5">
            {fits.map((f) => (
              <li key={`${f.node.cluster}/${f.node.name}`}>
                {f.node.name} {f.reason}.
              </li>
            ))}
          </ul>
          {vgpus > 0 ? 'Use less memory, or a smaller or more strongly quantized model.' : null}
        </AlertDescription>
      </Alert>
    );
  }
  const names = good.map((f) => f.node.name);
  const shown =
    names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  const busy = good.filter((f) => f.busy);
  return (
    <p className="oai:flex oai:items-start oai:gap-2 oai:text-sm oai:text-muted-foreground">
      <CheckIcon aria-hidden className="oai:mt-0.5 oai:size-4 oai:shrink-0" />
      <span>
        Fits on {shown}.
        {busy.length > 0
          ? ` ${busy.map((f) => f.node.name).join(', ')} ${busy.length === 1 ? 'has' : 'have'} less free memory than that right now.`
          : null}
      </span>
    </p>
  );
}
