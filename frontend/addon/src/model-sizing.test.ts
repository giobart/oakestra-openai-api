import { describe, expect, it } from 'vitest';

import { node } from '../test/backend';
import {
  fitNodes,
  formatGb,
  formatTokens,
  inspectableReference,
  mergeArgs,
  suggestName,
} from './model-sizing';

describe('model sizing', () => {
  it('inspects only complete-looking references', () => {
    expect(inspectableReference(' ghcr.io/org/qwen:v1 ')).toBe('ghcr.io/org/qwen:v1');
    for (const partial of ['', 'ghcr.io', 'ghcr.io/', 'ghcr.io/org/', 'ghcr.io/org/qwen:', 'a b/c']) {
      expect(inspectableReference(partial)).toBe('');
    }
  });

  it('names a model after its repository', () => {
    expect(suggestName('ghcr.io/org/qwen3-4b-instruct:v1')).toBe('qwen3-4b-instruct');
    expect(suggestName('localhost:5000/qwen3.8-27b')).toBe('qwen3.8-27b');
    expect(suggestName('ghcr.io/org/qwen@sha256:abc')).toBe('qwen');
    expect(suggestName('ghcr.io/org/auto:v1')).toBe('');
  });

  it('adds only the flags the user has not set', () => {
    expect(mergeArgs(['--tool-call-parser', 'pythonic'], ['--enable-auto-tool-choice', '--tool-call-parser=hermes'])).toEqual([
      '--tool-call-parser',
      'pythonic',
      '--enable-auto-tool-choice',
    ]);
  });

  it('formats sizes', () => {
    expect(formatGb(1.5 * 1024 ** 3)).toBe('1.5 GB');
    expect(formatGb(28.75 * 1024 ** 3)).toBe('29 GB');
    expect(formatTokens(32768)).toBe('32k');
    expect(formatTokens(262144)).toBe('256k');
    expect(formatTokens(100000)).toBe('100k');
  });

  it('checks GPUs, VRAM and shared memory', () => {
    const spark = node({ name: 'spark', memory_total_mb: 124_000, memory_mb: 30_000 });
    const a100 = node({ name: 'a100', vram_mb: 81_920, memory_total_mb: 256_000, memory_mb: 200_000 });
    const cpu = node({ name: 'cpu', vgpus: 0, memory_total_mb: 64_000 });
    const off = node({ name: 'off', active: false });
    const noCsi = node({ name: 'no-csi', modelpack_csi: false });
    const fits = fitNodes([spark, a100, cpu, off, noCsi], 38 * 1024, 1);
    expect(fits.map((f) => [f.node.name, f.fits, f.busy, f.reason])).toEqual([
      // A GB10 shares its RAM; 0.9 of it is the most vLLM may take.
      ['spark', true, true, ''],
      ['a100', true, false, ''],
      ['cpu', false, false, 'has no GPU'],
    ]);
    expect(fitNodes([a100], 80 * 1024, 1)[0]?.reason).toBe('has room for 72 GB');
    expect(fitNodes([cpu], 60 * 1024, 0)[0]?.fits).toBe(true);
  });
});
