import { describe, expect, it } from 'vitest';
import { getInitialWorkspaceState } from './edition';

describe('image view edition startup', () => {
  it('opens the existing ImageView workspace in the standalone edition', () => {
    expect(getInitialWorkspaceState(true)).toEqual({
      project: 'imageview',
      imageViewVisited: true,
    });
  });

  it('keeps the regular app startup unchanged', () => {
    expect(getInitialWorkspaceState(false)).toEqual({
      project: 'count',
      imageViewVisited: false,
    });
  });
});
