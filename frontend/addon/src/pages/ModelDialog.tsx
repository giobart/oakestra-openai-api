import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSeparator,
  FieldSet,
  Input,
  Switch,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  plural,
} from '@oakestra/ui';
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  LoaderCircleIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { BackendError, useModelInspection, useNodes, useSaveModel } from '../api';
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

interface FormState {
  name: string;
  reference: string;
  engineImage: string;
  engineArgs: string;
  command: string;
  memory: string;
  memoryUnit: MemoryUnit;
  vgpus: string;
  auto: boolean;
  capabilities: Capability[];
}

type FieldName = 'name' | 'reference' | 'capabilities' | 'memory' | 'vgpus';
type Errors = Partial<Record<FieldName, string>>;

const MB_PER_GB = 1024;

// Shown in GB unless that would need a fraction, so an odd value like 5000 MB is not turned into
// 4.8828125 GB.
function memoryFields(mb: number | undefined): Pick<FormState, 'memory' | 'memoryUnit'> {
  if (mb === undefined || mb <= 0) return { memory: '', memoryUnit: 'GB' };
  return mb % MB_PER_GB === 0
    ? { memory: String(mb / MB_PER_GB), memoryUnit: 'GB' }
    : { memory: String(mb), memoryUnit: 'MB' };
}

const toMb = (value: string, unit: MemoryUnit): number => {
  const amount = Number(value);
  return Math.round(unit === 'GB' ? amount * MB_PER_GB : amount);
};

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
  {
    value: 'chat',
    label: 'Chat',
    description: 'Chat completions and text completions.',
  },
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

/** Fields the inspection fills in until the user edits them. */
const PREFILLED = ['name', 'memory', 'vgpus', 'engineArgs'] as const;
type Prefilled = (typeof PREFILLED)[number];
const isPrefilled = (field: string): field is Prefilled => (PREFILLED as readonly string[]).includes(field);

/**
 * The fields the user has not edited, set from the inspection. Untouched engine arguments hold
 * only an earlier suggestion, so they are replaced rather than merged: switching from a Qwen to a
 * Llama reference must not keep the Qwen parsers.
 */
function prefill(
  form: FormState,
  inspection: ModelInspection,
  reference: string,
  touched: ReadonlySet<Prefilled>,
): FormState {
  const rec = inspection.recommended;
  const next = { ...form };
  if (!touched.has('name')) next.name = suggestName(reference) || form.name;
  if (!touched.has('memory')) Object.assign(next, memoryFields(rec.memory_mb));
  if (!touched.has('vgpus')) next.vgpus = String(rec.vgpus);
  if (!touched.has('engineArgs')) {
    next.engineArgs = rec.engine_args.join('\n');
  }
  return next;
}

/** The recommendation applied on request: memory and GPUs replaced, missing flags added. */
const applyRecommendation = (form: FormState, rec: ModelRecommendation): FormState => ({
  ...form,
  ...memoryFields(rec.memory_mb),
  vgpus: String(rec.vgpus),
  engineArgs: mergeArgs(splitLines(form.engineArgs), rec.engine_args).join('\n'),
});

/** Registry answers that say the reference cannot work; the others only mean "could not check". */
const BLOCKING_REASONS = new Set(['not_found', 'not_modelpack', 'invalid_reference']);

const reasonOf = (error: unknown): string | undefined =>
  error instanceof BackendError && typeof error.details.reason === 'string'
    ? error.details.reason
    : undefined;

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

// Mirrors validateModel in internal/deploy/models.go; the backend stays the authority and its
// message is shown when it disagrees.
const NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function validate(form: FormState): Errors {
  const errors: Errors = {};
  const name = form.name.trim();
  if (!name) errors.name = 'Enter a name.';
  else if (!NAME_PATTERN.test(name))
    errors.name = "Use up to 64 letters, digits, '.', '_' or '-'.";
  else if (name.toLowerCase() === 'auto')
    errors.name = '"auto" is reserved for automatic model selection.';

  if (!form.reference.trim()) errors.reference = 'Enter the ModelPack reference.';
  if (form.capabilities.length === 0) errors.capabilities = 'Pick at least one.';
  else if (form.capabilities.includes('decisions') && form.capabilities.includes('embeddings'))
    errors.capabilities = 'Decisions and Embeddings cannot be combined.';

  const memory = Number(form.memory);
  if (!form.memory.trim()) errors.memory = 'Enter how much memory the engine needs.';
  else if (!Number.isFinite(memory) || toMb(form.memory, form.memoryUnit) <= 0)
    errors.memory = 'Must be more than 0.';
  else if (form.memoryUnit === 'MB' && !Number.isInteger(memory))
    errors.memory = 'Use whole megabytes.';

  const vgpus = Number(form.vgpus);
  if (form.vgpus.trim() && (!Number.isInteger(vgpus) || vgpus < 0))
    errors.vgpus = 'Use a whole number, 0 or more.';
  return errors;
}

const FIELD_IDS: Record<FieldName, string> = {
  name: 'model-name',
  reference: 'model-reference',
  capabilities: 'model-serves-chat',
  memory: 'model-memory',
  vgpus: 'model-gpus',
};

function engineSummary(form: FormState): string {
  const args = splitLines(form.engineArgs).length;
  const parts = [form.engineImage.trim() || 'Default vLLM image'];
  if (args > 0) parts.push(plural(args, 'extra argument'));
  if (splitLines(form.command).length > 0) parts.push('command override');
  return parts.join(', ');
}

const PLACEHOLDERS = ['{model_path}', '{name}', '{port}', '{api_key}'];

const chip =
  'oai:rounded oai:bg-muted oai:px-1 oai:py-0.5 oai:font-mono oai:text-xs oai:text-foreground';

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
  const [form, setForm] = useState(() => (catalog && !model ? fromCatalog(catalog) : fromModel(model)));
  // No errors before the first submit; after that they update while typing.
  const [submitted, setSubmitted] = useState(false);
  // The stored engine_image is never empty (the backend fills in its default), so only args and
  // a command count as "this model has custom engine settings worth showing".
  const [engineOpen, setEngineOpen] = useState(
    () => form.engineArgs.trim() !== '' || (model?.command?.length ?? 0) > 0,
  );
  const save = useSaveModel();
  // Catalog values are curated, so they count as already set: the inspection of the same artifact
  // must not replace them with its own guesses.
  const touched = useRef(catalog && !model ? catalogTouched(catalog) : new Set<Prefilled>());
  const set = <K extends keyof FormState>(field: K, value: FormState[K]) => {
    if (isPrefilled(field)) touched.current.add(field);
    setForm((current) => ({ ...current, [field]: value }));
  };

  // Waits for a pause in typing, so the registry is asked once per reference and not per key.
  const reference = useDebounced(inspectableReference(form.reference), 500);
  const inspection = useModelInspection(reference);
  const recommended = inspection.data?.recommended;
  const prefilledFrom = useRef<ModelInspection | undefined>(undefined);
  useEffect(() => {
    // Only a new model is filled in by itself; editing one keeps its values and offers the
    // recommendation instead.
    const data = inspection.data;
    if (model || !data || prefilledFrom.current === data) return;
    prefilledFrom.current = data;
    setForm((current) => prefill(current, data, reference, touched.current));
  }, [model, inspection.data, reference]);

  // The inspection is for the debounced reference; while the input is ahead of it, its verdict
  // is about the previous text and must not block Save.
  const inspectedCurrent = !!reference && reference === inspectableReference(form.reference);
  const inspectionReason = inspectedCurrent && inspection.isError ? reasonOf(inspection.error) : undefined;
  const referenceRefused =
    inspectionReason !== undefined && BLOCKING_REASONS.has(inspectionReason) && inspection.isError
      ? inspection.error.message
      : undefined;
  // The server's verdict on the reference as last submitted; typing a new one clears it.
  const [refused, setRefused] = useState<{ reference: string; message: string } | null>(null);
  const serverRefused = refused && refused.reference === form.reference.trim() ? refused.message : undefined;

  const errors: Errors = submitted ? validate(form) : {};
  const referenceError = errors.reference ?? referenceRefused ?? serverRefused;
  if (referenceError) errors.reference = referenceError;
  const memoryMb = toMb(form.memory, form.memoryUnit);

  function toggleCapability(capability: Capability, on: boolean) {
    setForm((current) => {
      const capabilities = CAPABILITIES.map((c) => c.value).filter((c) =>
        c === capability ? on : current.capabilities.includes(c),
      );
      return { ...current, capabilities };
    });
  }

  function changeUnit(unit: MemoryUnit) {
    // Converting keeps the amount the same; a bare unit flip would silently change 16 GB to 16 MB.
    setForm((current) => {
      if (current.memoryUnit === unit) return current;
      const amount = Number(current.memory);
      if (!current.memory.trim() || !Number.isFinite(amount)) return { ...current, memoryUnit: unit };
      const mb = toMb(current.memory, current.memoryUnit);
      const next = unit === 'MB' ? mb : Math.round((mb / MB_PER_GB) * 100) / 100;
      return { ...current, memoryUnit: unit, memory: String(next) };
    });
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    const problems = validate(form);
    const first = (Object.keys(FIELD_IDS) as FieldName[]).find((field) => problems[field]);
    if (first) {
      document.getElementById(FIELD_IDS[first])?.focus();
      return;
    }
    const command = splitLines(form.command);
    save.mutate(
      {
        id: model?.id,
        input: {
          name: form.name.trim(),
          reference: form.reference.trim(),
          engine_image: form.engineImage.trim(),
          engine_args: splitLines(form.engineArgs),
          command: command.length > 0 ? command : null,
          memory_mb: memoryMb,
          vgpus: Number(form.vgpus) || 0,
          auto: form.auto,
          capabilities: form.capabilities,
        },
      },
      {
        onSuccess: onClose,
        onError: (error) => {
          const message = error instanceof BackendError ? error.details.reference : undefined;
          if (typeof message === 'string') {
            setRefused({ reference: form.reference.trim(), message });
            document.getElementById(FIELD_IDS.reference)?.focus();
          }
        },
      },
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="oai:flex oai:max-h-[90vh] oai:flex-col oai:gap-0 oai:p-0 oai:sm:max-w-2xl">
        <form className="oai:flex oai:min-h-0 oai:flex-1 oai:flex-col" onSubmit={submit} noValidate>
          <DialogHeader className="oai:border-b oai:px-6 oai:pt-5 oai:pb-4">
            <DialogTitle>{model ? `Edit ${model.name}` : 'Add model'}</DialogTitle>
            <DialogDescription>
              A model is a ModelPack artifact plus the engine that serves it. Place it on nodes on
              the Placement page.
            </DialogDescription>
          </DialogHeader>

          <div className="oai:min-h-0 oai:flex-1 oai:overflow-y-auto oai:px-6 oai:py-5">
            <FieldGroup className="oai:gap-6">
              {save.isError && !serverRefused ? (
                <Alert variant="destructive">
                  <AlertCircleIcon aria-hidden />
                  <AlertTitle>Could not save the model</AlertTitle>
                  <AlertDescription>{save.error.message}</AlertDescription>
                </Alert>
              ) : null}

              <FieldSet className="oai:gap-4">
                <FieldLegend>Model</FieldLegend>
                <Field data-invalid={!!errors.name}>
                  <FieldLabel htmlFor="model-name">Name</FieldLabel>
                  <Input
                    id="model-name"
                    autoComplete="off"
                    spellCheck={false}
                    value={form.name}
                    onChange={(e) => set('name', e.target.value)}
                    placeholder="qwen-7b"
                    aria-invalid={!!errors.name}
                    aria-describedby="model-name-hint"
                  />
                  <FieldDescription id="model-name-hint">
                    What clients send as <code className={chip}>model</code>. Also the name the
                    engine serves.
                  </FieldDescription>
                  <FieldError>{errors.name}</FieldError>
                </Field>
                <Field data-invalid={!!errors.reference}>
                  <FieldLabel htmlFor="model-reference">ModelPack reference</FieldLabel>
                  <Input
                    id="model-reference"
                    autoComplete="off"
                    spellCheck={false}
                    className="oai:font-mono oai:text-[13px]"
                    value={form.reference}
                    onChange={(e) => set('reference', e.target.value)}
                    placeholder="registry.example.com/models/qwen:7b"
                    aria-invalid={!!errors.reference}
                    aria-describedby="model-reference-hint"
                  />
                  <FieldDescription id="model-reference-hint">
                    OCI reference of the model artifact, mounted into the engine by the ModelPack
                    CSI driver.
                  </FieldDescription>
                  <FieldError>{errors.reference}</FieldError>
                  {reference ? (
                    <InspectionSummary inspection={inspection} refused={!!referenceRefused} />
                  ) : null}
                </Field>
                <ServesField
                  value={form.capabilities}
                  engineImage={form.engineImage}
                  locked={deployed}
                  error={errors.capabilities}
                  onToggle={toggleCapability}
                />
              </FieldSet>

              <FieldSeparator />

              <FieldSet className="oai:gap-4">
                <FieldLegend>Resources</FieldLegend>
                <div className="oai:grid oai:gap-4 oai:sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                  <Field data-invalid={!!errors.memory}>
                    <FieldLabel htmlFor="model-memory">Memory</FieldLabel>
                    <div className="oai:flex oai:gap-2">
                      <Input
                        id="model-memory"
                        type="number"
                        inputMode="decimal"
                        min={0}
                        step={form.memoryUnit === 'GB' ? 'any' : 1}
                        placeholder={form.memoryUnit === 'GB' ? '16' : '16384'}
                        value={form.memory}
                        onChange={(e) => set('memory', e.target.value)}
                        aria-invalid={!!errors.memory}
                        aria-describedby="model-memory-hint"
                      />
                      <ToggleGroup
                        type="single"
                        variant="outline"
                        aria-label="Memory unit"
                        value={form.memoryUnit}
                        // Radix reports '' when the active item is clicked again; keep the unit.
                        onValueChange={(unit) => unit && changeUnit(unit as MemoryUnit)}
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
                    <FieldDescription id="model-memory-hint">
                      {form.memoryUnit === 'GB' && memoryMb > 0 && !errors.memory
                        ? `Requests ${memoryMb} MB. A node needs this much free memory.`
                        : 'A node needs this much free memory to take the model.'}
                    </FieldDescription>
                    <FieldError>{errors.memory}</FieldError>
                  </Field>
                  <Field data-invalid={!!errors.vgpus}>
                    <FieldLabel htmlFor="model-gpus">GPUs</FieldLabel>
                    <Input
                      id="model-gpus"
                      type="number"
                      inputMode="numeric"
                      min={0}
                      step={1}
                      value={form.vgpus}
                      onChange={(e) => set('vgpus', e.target.value)}
                      aria-invalid={!!errors.vgpus}
                      aria-describedby="model-gpus-hint"
                    />
                    <FieldDescription id="model-gpus-hint">
                      The default vLLM image needs 1. 0 runs on CPU only.
                    </FieldDescription>
                    <FieldError>{errors.vgpus}</FieldError>
                  </Field>
                </div>
                {recommended ? (
                  <RecommendationLine
                    recommended={recommended}
                    form={form}
                    onApply={() => {
                      touched.current.add('memory').add('vgpus').add('engineArgs');
                      setForm((current) => applyRecommendation(current, recommended));
                    }}
                  />
                ) : null}
                {memoryMb > 0 && !errors.memory ? (
                  <NodeFitSummary memoryMb={memoryMb} vgpus={Number(form.vgpus) || 0} />
                ) : null}
                <Field
                  orientation="horizontal"
                  className="oai:items-start oai:rounded-lg oai:border oai:p-4"
                >
                  <FieldContent>
                    <FieldLabel htmlFor="model-auto">Eligible for auto</FieldLabel>
                    <FieldDescription>
                      Requests with <code className={chip}>"model": "auto"</code> may be routed to
                      this model by the scheduler.
                    </FieldDescription>
                  </FieldContent>
                  <Switch
                    id="model-auto"
                    checked={form.auto}
                    onCheckedChange={(v) => set('auto', v)}
                  />
                </Field>
              </FieldSet>

              <FieldSeparator />

              <Collapsible
                open={engineOpen}
                onOpenChange={setEngineOpen}
                className="oai:rounded-lg oai:border"
              >
                <CollapsibleTrigger className="oai:group oai:flex oai:w-full oai:cursor-pointer oai:items-center oai:justify-between oai:gap-3 oai:rounded-lg oai:px-4 oai:py-3 oai:text-left oai:outline-none oai:hover:bg-muted/60 oai:focus-visible:bg-muted/60 oai:data-[state=open]:rounded-b-none oai:data-[state=open]:border-b">
                  <span className="oai:min-w-0">
                    <span className="oai:block oai:text-sm oai:font-medium">Engine</span>
                    <span className="oai:block oai:truncate oai:text-xs oai:text-muted-foreground">
                      {engineOpen
                        ? 'Image, extra arguments and command override.'
                        : engineSummary(form)}
                    </span>
                  </span>
                  <ChevronDownIcon
                    aria-hidden
                    className="oai:size-4 oai:shrink-0 oai:text-muted-foreground oai:transition-transform oai:group-data-[state=open]:rotate-180"
                  />
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <FieldGroup className="oai:gap-5 oai:p-4">
                    <Field>
                      <FieldLabel htmlFor="model-image">Engine image</FieldLabel>
                      <Input
                        id="model-image"
                        autoComplete="off"
                        spellCheck={false}
                        className="oai:font-mono oai:text-[13px]"
                        value={form.engineImage}
                        onChange={(e) => set('engineImage', e.target.value)}
                        placeholder="docker.io/vllm/vllm-openai"
                        aria-describedby="model-image-hint"
                      />
                      <FieldDescription id="model-image-hint">
                        Leave empty for the default vLLM image.
                      </FieldDescription>
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="model-args">Extra engine arguments</FieldLabel>
                      <Textarea
                        id="model-args"
                        rows={3}
                        spellCheck={false}
                        className="oai:font-mono oai:text-[13px]"
                        value={form.engineArgs}
                        onChange={(e) => set('engineArgs', e.target.value)}
                        placeholder={'--reasoning-parser=qwen3\n--enable-auto-tool-choice\n--tool-call-parser=hermes'}
                        aria-describedby="model-args-hint"
                      />
                      <FieldDescription id="model-args-hint">
                        One argument per line, appended to the engine command. With vLLM the addon adds
                        --max-model-len=auto, and --gpu-memory-utilization on GPUs without their own
                        memory, unless you set them here.
                      </FieldDescription>
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="model-command">Command override</FieldLabel>
                      <Textarea
                        id="model-command"
                        rows={4}
                        spellCheck={false}
                        className="oai:font-mono oai:text-[13px]"
                        value={form.command}
                        onChange={(e) => set('command', e.target.value)}
                        placeholder={'python\n-m\nmy.server\n--model\n{model_path}'}
                        aria-describedby="model-command-hint"
                      />
                      <FieldDescription id="model-command-hint">
                        Optional. Replaces the image entrypoint, one argument per line, starting
                        with the executable. Placeholders:{' '}
                        {PLACEHOLDERS.map((placeholder, index) => (
                          <span key={placeholder}>
                            {index > 0 ? ' ' : null}
                            <code className={chip}>{placeholder}</code>
                          </span>
                        ))}
                      </FieldDescription>
                    </Field>
                  </FieldGroup>
                </CollapsibleContent>
              </Collapsible>
            </FieldGroup>
          </div>

          <DialogFooter className="oai:border-t oai:px-6 oai:py-4">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending || !!referenceRefused}>
              {save.isPending ? (
                <>
                  <LoaderCircleIcon aria-hidden className="oai:animate-spin" />
                  Saving...
                </>
              ) : model ? (
                'Save changes'
              ) : (
                'Create model'
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Which API families the model serves, as checkbox cards. */
function ServesField({
  value,
  engineImage,
  locked,
  error,
  onToggle,
}: {
  value: Capability[];
  engineImage: string;
  locked: boolean;
  error: string | undefined;
  onToggle: (capability: Capability, on: boolean) => void;
}) {
  const decisions = value.includes('decisions');
  // An empty image is the backend's default, which is new enough.
  const oldImage = decisions && imageOlderThan(engineImage, ...DECISIONS_SINCE);
  return (
    <FieldSet className="oai:gap-0" data-invalid={!!error} aria-describedby="model-serves-hint">
      <FieldLegend variant="label">Serves</FieldLegend>
      <div className="oai:grid oai:gap-2 oai:sm:grid-cols-3">
        {CAPABILITIES.map((option) => {
          const id = `model-serves-${option.value}`;
          return (
            <label
              key={option.value}
              htmlFor={id}
              className="oai:flex oai:cursor-pointer oai:items-start oai:gap-3 oai:rounded-lg oai:border oai:p-3 oai:transition-colors oai:hover:bg-muted/40 oai:has-[[data-state=checked]]:border-primary/50 oai:has-[[data-state=checked]]:bg-primary/5 oai:has-[:disabled]:cursor-not-allowed oai:has-[:disabled]:opacity-70"
            >
              <Checkbox
                id={id}
                className="oai:mt-0.5"
                checked={value.includes(option.value)}
                disabled={locked}
                onCheckedChange={(checked) => onToggle(option.value, checked === true)}
                aria-labelledby={`${id}-label`}
                aria-describedby={`${id}-hint`}
                aria-invalid={!!error}
              />
              <span className="oai:grid oai:gap-0.5">
                <span id={`${id}-label`} className="oai:text-sm oai:font-medium">
                  {option.label}
                </span>
                <span id={`${id}-hint`} className="oai:text-xs oai:text-muted-foreground">
                  {option.description}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      <FieldDescription id="model-serves-hint" className="oai:mt-2">
        {locked
          ? 'Locked while the model has deployments. Remove them on the Placement page to change it.'
          : decisions
            ? 'vLLM is started with --logprobs-mode=raw_logprobs, which decisions need.'
            : 'A general model like Qwen3 serves chat and decisions from one engine; a dedicated decision checkpoint only serves decisions, and an embedding model only embeddings.'}
      </FieldDescription>
      <FieldError className="oai:mt-2">{error}</FieldError>
      {oldImage ? (
        <Alert variant="warning" className="oai:mt-3">
          <AlertTriangleIcon aria-hidden />
          <AlertTitle>This engine image is too old for decisions</AlertTitle>
          <AlertDescription>
            vLLM serves /v1/systemone from v0.32 and /v1/decisions from v0.33. Use a newer image, or
            leave the image empty for the default.
          </AlertDescription>
        </Alert>
      ) : null}
    </FieldSet>
  );
}

/** What the artifact says about the model, under the reference field. */
function InspectionSummary({
  inspection,
  refused,
}: {
  inspection: ReturnType<typeof useModelInspection>;
  /** The reference field already shows this error in red. */
  refused: boolean;
}) {
  if (inspection.isPending) {
    return (
      <FieldDescription className="oai:flex oai:items-center oai:gap-2">
        <LoaderCircleIcon aria-hidden className="oai:size-3.5 oai:animate-spin" />
        Reading the model from its registry...
      </FieldDescription>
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
      <FieldDescription role="status">
        Could not read the model: {inspection.error.message}
      </FieldDescription>
    );
  }
  const { model, recommended } = inspection.data;
  const facts = [model.family, model.param_size, model.precision].filter(Boolean).join(' · ');
  return (
    <div
      role="status"
      aria-label="Model details"
      className="oai:flex oai:flex-wrap oai:items-center oai:gap-1.5"
    >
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
  form,
  onApply,
}: {
  recommended: ModelRecommendation;
  form: FormState;
  onApply: () => void;
}) {
  const args = splitLines(form.engineArgs);
  const applied =
    toMb(form.memory, form.memoryUnit) === recommended.memory_mb &&
    Number(form.vgpus) === recommended.vgpus &&
    mergeArgs(args, recommended.engine_args).length === args.length;
  const gpus = plural(recommended.vgpus, 'GPU');
  return (
    <div className="oai:flex oai:flex-wrap oai:items-center oai:justify-between oai:gap-2 oai:rounded-lg oai:bg-muted/50 oai:px-3 oai:py-2 oai:text-sm">
      <span className="oai:text-muted-foreground">
        Recommended: <span className="oai:text-foreground">{formatMb(recommended.memory_mb)}</span>{' '}
        and <span className="oai:text-foreground">{gpus}</span>, enough for the weights and a{' '}
        {formatTokens(recommended.context_length)} token context. More memory gives a longer one.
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
  if (!nodes.data) return null;
  const fits = fitNodes(nodes.data.nodes, memoryMb, vgpus);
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
  const shown = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  const busy = good.filter((f) => f.busy);
  return (
    <p className="oai:flex oai:items-start oai:gap-2 oai:text-sm oai:text-muted-foreground">
      <CheckIcon aria-hidden className="oai:mt-0.5 oai:size-4 oai:shrink-0 oai:text-success" />
      <span>
        Fits on {shown}.
        {busy.length > 0
          ? ` ${busy.map((f) => f.node.name).join(', ')} ${busy.length === 1 ? 'has' : 'have'} less free memory than that right now.`
          : null}
      </span>
    </p>
  );
}
