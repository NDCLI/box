import { describe, expect, it } from 'vitest';
import { buildGroupIssueMap, groupIssuesByFrame, matchIssuesToGroup } from '../issueMatching';
import type { CVATBox, CvatIssue, DuplicateGroup } from '../../types';

const makeBox = (overrides: Partial<CVATBox> = {}): CVATBox => ({
  id: '101',
  serverShapeId: 101,
  annotationKind: 'shape',
  label: 'car',
  xtl: 100,
  ytl: 100,
  xbr: 200,
  ybr: 200,
  occluded: false,
  attributes: [],
  originalIndex: 0,
  globalIndex: 1,
  ...overrides,
});

const makeGroup = (overrides: Partial<DuplicateGroup> = {}): DuplicateGroup => ({
  id: 'g-1',
  frameId: '5',
  frameName: 'frame_005.jpg',
  overlapPercentage: 95,
  boxes: [
    makeBox({ id: '101', serverShapeId: 101, xtl: 100, ytl: 100, xbr: 200, ybr: 200 }),
    makeBox({ id: '102', serverShapeId: 102, xtl: 102, ytl: 102, xbr: 202, ybr: 202, globalIndex: 2, originalIndex: 1 }),
  ],
  ...overrides,
});

const makeIssue = (overrides: Partial<CvatIssue> = {}): CvatIssue => ({
  id: 1,
  frame: 5,
  resolved: false,
  position: null,
  owner: 'reviewer1',
  createdDate: '2026-12-01T10:00:00Z',
  comments: [{ id: 10, message: 'Duplicate box', owner: 'reviewer1' }],
  commentsLoaded: true,
  ...overrides,
});

describe('issueMatching', () => {
  it('returns none when the frame has no issues', () => {
    const map = groupIssuesByFrame([makeIssue({ frame: 99 })]);
    const summary = matchIssuesToGroup(makeGroup({ frameId: '5' }), map);
    expect(summary.status).toBe('none');
    expect(summary.matchScope).toBe('none');
    expect(summary.totalCount).toBe(0);
  });

  it('matches directly by shapeId with highest priority', () => {
    const issue = makeIssue({ id: 7, shapeId: 102, position: [999, 999], resolved: false });
    const summary = matchIssuesToGroup(makeGroup(), groupIssuesByFrame([issue]));
    expect(summary.status).toBe('open');
    expect(summary.matchScope).toBe('box');
    expect(summary.directIssues).toHaveLength(1);
    expect(summary.directIssues[0].matchType).toBe('box_id');
    expect(summary.directIssues[0].matchedBoxIds).toEqual(['102']);
    expect(summary.frameIssues).toHaveLength(0);
  });

  it('matches by pin position [x, y] inside box bbox with 8px padding', () => {
    // 95 is 5px outside xtl=100, within 8px tolerance
    const issueNearEdge = makeIssue({ id: 2, position: [95, 150], resolved: false });
    const summary = matchIssuesToGroup(makeGroup(), groupIssuesByFrame([issueNearEdge]));
    expect(summary.status).toBe('open');
    expect(summary.matchScope).toBe('box');
    expect(summary.directIssues).toHaveLength(1);
    expect(summary.directIssues[0].matchType).toBe('position');
    expect(summary.directIssues[0].matchedBoxIds).toContain('101');
  });

  it('falls back to same-frame match when pin is far from the duplicate group boxes', () => {
    const farIssue = makeIssue({ id: 3, position: [500, 500], resolved: false });
    const summary = matchIssuesToGroup(makeGroup(), groupIssuesByFrame([farIssue]));
    expect(summary.status).toBe('open');
    expect(summary.matchScope).toBe('frame');
    expect(summary.directIssues).toHaveLength(0);
    expect(summary.frameIssues).toHaveLength(1);
    expect(summary.frameIssues[0].matchType).toBe('frame');
  });

  it('prioritizes direct match status over same-frame status', () => {
    const directResolved = makeIssue({ id: 4, position: [150, 150], resolved: true });
    const otherFrameOpen = makeIssue({ id: 5, position: [800, 800], resolved: false });
    const summary = matchIssuesToGroup(makeGroup(), groupIssuesByFrame([directResolved, otherFrameOpen]));
    expect(summary.status).toBe('resolved');
    expect(summary.matchScope).toBe('box');
    expect(summary.resolvedDirectCount).toBe(1);
    expect(summary.openFrameCount).toBe(1);
  });

  it('prioritizes open direct issues over resolved direct issues', () => {
    const resolved = makeIssue({ id: 6, position: [150, 150], resolved: true });
    const open = makeIssue({ id: 7, position: [160, 160], resolved: false });
    const summary = matchIssuesToGroup(makeGroup(), groupIssuesByFrame([resolved, open]));
    expect(summary.status).toBe('open');
    expect(summary.matchScope).toBe('box');
    expect(summary.directIssues[0].issue.id).toBe(7);
  });

  it('buildGroupIssueMap skips groups without matching issues', () => {
    const g1 = makeGroup({ id: 'g-1', frameId: '5' });
    const g2 = makeGroup({ id: 'g-2', frameId: '6' });
    const map = buildGroupIssueMap([g1, g2], groupIssuesByFrame([makeIssue({ frame: 5 })]));
    expect(map.has('g-1')).toBe(true);
    expect(map.has('g-2')).toBe(false);
  });
});
