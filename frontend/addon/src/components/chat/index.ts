/*
 * Chat primitives from the shadcn registry (`shadcn add message-scroller message bubble
 * input-group`, new-york style), generated with the `oai` prefix. They live here because
 * @oakestra/ui does not ship them yet; if it does, import them from there and drop this folder.
 * Local edits: imports point at @oakestra/ui, BubbleContent lost `asChild` (unused, and it would
 * pull in radix-ui directly), and the scroll-fade and shimmer utilities they use are copied into
 * addon.css instead of importing shadcn/tailwind.css.
 *
 * trace.tsx is `trace` from the radix-nova style (new-york has none), with the same edits plus:
 * the chevron is lucide's directly instead of the registry's icon placeholder, the content lost
 * its accordion animation (the shell defines no accordion keyframes), and the title lost
 * shimmer-none, since the copied shimmer already stops for reduced motion.
 */
export * from './bubble';
export * from './input-group';
export * from './message';
export * from './message-scroller';
export * from './trace';
