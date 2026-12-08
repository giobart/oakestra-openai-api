import { formatBytes, plural } from '@oakestra/ui';

import type { Node } from './types';

/**
 * The reference worth sending to the registry: a complete-looking OCI reference. Half-typed ones
 * like "ghcr.io/" would only produce errors while the user is still typing.
 */
export function inspectableReference(reference: string): string {
  const ref = reference.trim();
  if (!ref || /\s/.test(ref) || ref.endsWith('/') || ref.endsWith(':')) return '';
  const [, ...path] = ref.split('/');
  return path.length > 0 && path.every(Boolean) ? ref : '';
}

/** A model name from the reference's repository, e.g. ghcr.io/org/qwen3-4b:v1 gives qwen3-4b. */
export function suggestName(reference: string): string {
  const [withoutDigest = ''] = reference.trim().split('@');
  const repo = withoutDigest.split('/').pop() ?? '';
  const name = repo
    .replace(/:[^:]*$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return name.toLowerCase() === 'auto' ? '' : name;
}

const flagName = (arg: string): string => arg.split('=', 1)[0] ?? arg;

/** Adds the suggested flags the user has not set, so their own values always win. */
export function mergeArgs(current: string[], suggested: string[]): string[] {
  const set = new Set(current.filter((a) => a.startsWith('--')).map(flagName));
  return [...current, ...suggested.filter((a) => !set.has(flagName(a)))];
}

/**
 * The vLLM release an engine image is tagged with: "docker.io/vllm/vllm-openai:v0.32.1" gives
 * [0, 32, 1]. Untagged, "latest", nightly and digest-only images give null, because their
 * version cannot be told from the name.
 */
export function imageVersion(image: string): [number, number, number] | null {
  const [name = ''] = image.trim().split('@');
  const last = name.split('/').pop() ?? '';
  const colon = last.lastIndexOf(':');
  if (colon < 0) return null;
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(last.slice(colon + 1));
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

/** Whether `image` is tagged with a release older than major.minor; unknown tags are not. */
export function imageOlderThan(image: string, major: number, minor: number): boolean {
  const version = imageVersion(image);
  if (!version) return false;
  return version[0] < major || (version[0] === major && version[1] < minor);
}

/** Whole gigabytes, or one decimal below ten (1.5 GB). */
export function formatGb(bytes: number): string {
  return formatBytes(bytes, bytes < 10 * 1024 ** 3 ? 1 : 0);
}

/**
 * Context lengths are powers of two by convention and named in units of 1024: 32768 is "32k" and
 * 262144 "256k". Other lengths are rounded to thousands.
 */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  return tokens % 1024 === 0 ? `${tokens / 1024}k` : `${Math.round(tokens / 1000)}k`;
}

/** vLLM's default --gpu-memory-utilization (0.92 in vLLM 0.31), its share of dedicated VRAM. */
const VLLM_VRAM_SHARE = 0.92;

/**
 * The addon's ceiling on a GPU that shares the host's memory, which leaves the OS a tenth of the
 * RAM (CapUnifiedMemory in internal/deploy/argv.go).
 */
const UNIFIED_MAX_SHARE = 0.9;

export interface NodeFit {
  node: Node;
  /** The node could run the model once nothing else does. */
  fits: boolean;
  /** It fits, but other workloads leave too little memory right now. */
  busy: boolean;
  /** Why it does not fit; empty when it does. */
  reason: string;
}

/** How much of the node the engine may use for a model that wants vgpus GPUs. */
function capacityMb(node: Node, vgpus: number): number {
  if (vgpus > 0 && node.vram_mb > 0) return Math.floor(node.vram_mb * VLLM_VRAM_SHARE);
  if (vgpus > 0) return Math.floor(node.memory_total_mb * UNIFIED_MAX_SHARE);
  return node.memory_total_mb;
}

/**
 * Checks every node that can host a model at all (active, with the ModelPack CSI driver) against
 * the model's resources. On a GPU with its own VRAM the weights and KV cache must fit there; on a
 * GPU that shares the host's memory, and on CPU, they come out of the node's RAM.
 */
export function fitNodes(nodes: Node[], memoryMb: number, vgpus: number): NodeFit[] {
  return nodes
    .filter((node) => node.active && node.modelpack_csi)
    .map((node) => {
      const capacity = capacityMb(node, vgpus);
      let reason = '';
      if (vgpus > node.vgpus) {
        reason = node.vgpus === 0 ? 'has no GPU' : `has ${plural(node.vgpus, 'GPU')}`;
      } else if (memoryMb > capacity) {
        reason = `has room for ${Math.floor(capacity / 1024)} GB`;
      }
      return {
        node,
        fits: reason === '',
        busy: reason === '' && memoryMb > node.memory_mb,
        reason,
      };
    });
}
