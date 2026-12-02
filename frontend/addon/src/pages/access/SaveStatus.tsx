import { CheckIcon, LoaderCircleIcon } from 'lucide-react';

/**
 * "Saving..." while a request runs, then "Saved" until the next edit. Always rendered (empty when
 * idle) so screen readers announce the change in an existing live region.
 */
export function SaveStatus({ pending, saved }: { pending: boolean; saved: boolean }) {
  return (
    <span
      role="status"
      className="oai:inline-flex oai:min-h-5 oai:items-center oai:gap-1.5 oai:text-sm oai:text-muted-foreground"
    >
      {pending ? (
        <>
          <LoaderCircleIcon
            aria-hidden
            className="oai:size-4 oai:animate-spin oai:motion-reduce:animate-none"
          />
          Saving...
        </>
      ) : saved ? (
        <>
          <CheckIcon aria-hidden className="oai:size-4 oai:text-success" /> Saved
        </>
      ) : null}
    </span>
  );
}
