import { describe, expect, it } from 'vitest';
import { CommitMessageHistory } from '../src/ai/commitHistory';

describe('CommitMessageHistory', () => {
  it('stores recent unique messages in MRU order and ignores blanks', () => {
    const history = new CommitMessageHistory([], 3);

    expect(history.add('   \n  ')).toBe(false);
    expect(history.add('feat: one')).toBe(true);
    expect(history.add('fix: two')).toBe(true);
    expect(history.add('chore: three')).toBe(true);
    expect(history.getAll()).toEqual(['chore: three', 'fix: two', 'feat: one']);

    // Re-adding an existing item promotes it to the top without duplicating.
    history.add('feat: one');
    expect(history.getAll()).toEqual(['feat: one', 'chore: three', 'fix: two']);

    // Exceeding maxItems evicts the oldest entry.
    history.add('docs: four');
    expect(history.getAll()).toEqual(['docs: four', 'feat: one', 'chore: three']);

    history.clear();
    expect(history.getAll()).toEqual([]);
  });
});
