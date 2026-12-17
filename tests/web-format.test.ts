import { describe, expect, it } from 'vitest';
import { formatBytes, parseList } from '../src/web/format.js';

describe('web helpers', () => {
  it('formatBytes scales units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(300 * 1024 * 1024 * 1024)).toBe('300 GB');
    expect(formatBytes(5 * 1024 ** 5)).toMatch(/TB$/);
  });

  it('parseList splits, trims and drops empties', () => {
    expect(parseList('a, b ,, c')).toEqual(['a', 'b', 'c']);
    expect(parseList('')).toEqual([]);
    expect(parseList(' , ')).toEqual([]);
  });
});
