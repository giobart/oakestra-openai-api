/*
 * Chat primitives from the shadcn registry (`shadcn add message-scroller message bubble
 * input-group`, new-york style), generated with the `oai` prefix. They live here because
 * @oakestra/ui does not ship them yet; if it does, import them from there and drop this folder.
 * Local edits: imports point at @oakestra/ui, BubbleContent lost `asChild` (unused, and it would
 * pull in radix-ui directly), and the scroll-fade and shimmer utilities they use are copied into
 * addon.css instead of importing shadcn/tailwind.css.
 */
export * from './bubble';
export * from './input-group';
export * from './message';
export * from './message-scroller';
