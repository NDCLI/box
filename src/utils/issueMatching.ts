import type {
  CVATBox,
  CvatIssue,
  DuplicateGroup,
  DuplicateGroupIssueSummary,
  GroupIssueMatchScope,
  GroupIssueStatus,
  MatchedIssueItem,
} from '../types';

/** Margin (px) applied around bounding boxes when matching CVAT pin coordinates [x, y]. */
export const ISSUE_PIN_PADDING_PX = 8;

const EMPTY_SUMMARY: DuplicateGroupIssueSummary = {
  status: 'none',
  matchScope: 'none',
  directIssues: [],
  frameIssues: [],
  openDirectCount: 0,
  resolvedDirectCount: 0,
  openFrameCount: 0,
  resolvedFrameCount: 0,
  totalCount: 0,
};

/**
 * Index issues by string frame ID for O(1) lookup per duplicate group.
 */
export function groupIssuesByFrame(issues: CvatIssue[]): Map<string, CvatIssue[]> {
  const map = new Map<string, CvatIssue[]>();
  for (let i = 0; i < issues.length; i++) {
    const issue = issues[i];
    const key = String(issue.frame);
    const list = map.get(key);
    if (list) list.push(issue);
    else map.set(key, [issue]);
  }
  return map;
}

function getBoxServerId(box: CVATBox): number | null {
  if (typeof box.serverShapeId === 'number' && Number.isInteger(box.serverShapeId) && box.serverShapeId > 0) {
    return box.serverShapeId;
  }
  if (box.annotationKind === 'track') return null;
  const parsed = Number(box.id);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function isPointInBox(x: number, y: number, box: CVATBox, paddingPx: number): boolean {
  const minX = Math.min(box.xtl, box.xbr) - paddingPx;
  const maxX = Math.max(box.xtl, box.xbr) + paddingPx;
  const minY = Math.min(box.ytl, box.ybr) - paddingPx;
  const maxY = Math.max(box.ytl, box.ybr) + paddingPx;
  return x >= minX && x <= maxX && y >= minY && y <= maxY;
}

function compareMatchedIssues(a: MatchedIssueItem, b: MatchedIssueItem): number {
  // Open issues first
  if (a.issue.resolved !== b.issue.resolved) {
    return a.issue.resolved ? 1 : -1;
  }
  // Then newest first
  const timeA = Date.parse(a.issue.updatedDate || a.issue.createdDate || '') || 0;
  const timeB = Date.parse(b.issue.updatedDate || b.issue.createdDate || '') || 0;
  if (timeA !== timeB) return timeB - timeA;
  return b.issue.id - a.issue.id;
}

/**
 * Match all issues on a group's frame against its boxes in strict priority order:
 * 1. Direct box/shape ID match (`box_id`)
 * 2. Pin coordinate `[x, y]` inside any box bbox expanded by `paddingPx` (`position`)
 * 3. Same-frame fallback (`frame`)
 */
export function matchIssuesToGroup(
  group: DuplicateGroup,
  issuesByFrame: Map<string, CvatIssue[]>,
  paddingPx: number = ISSUE_PIN_PADDING_PX,
): DuplicateGroupIssueSummary {
  const frameList = issuesByFrame.get(String(group.frameId));
  if (!frameList || frameList.length === 0) return EMPTY_SUMMARY;

  const directIssues: MatchedIssueItem[] = [];
  const frameIssues: MatchedIssueItem[] = [];

  for (let i = 0; i < frameList.length; i++) {
    const issue = frameList[i];

    // Priority 1: Direct shape/box ID match
    if (typeof issue.shapeId === 'number' && Number.isInteger(issue.shapeId) && issue.shapeId > 0) {
      const matchedById = group.boxes
        .filter((box) => getBoxServerId(box) === issue.shapeId)
        .map((box) => box.id);
      if (matchedById.length > 0) {
        directIssues.push({ issue, matchType: 'box_id', matchedBoxIds: matchedById });
        continue;
      }
    }

    // Priority 2: Pin coordinate [x, y] inside box bbox (with tolerance padding)
    if (issue.position && issue.position.length === 2) {
      const [px, py] = issue.position;
      if (Number.isFinite(px) && Number.isFinite(py)) {
        const matchedByPos = group.boxes
          .filter((box) => isPointInBox(px, py, box, paddingPx))
          .map((box) => box.id);
        if (matchedByPos.length > 0) {
          directIssues.push({ issue, matchType: 'position', matchedBoxIds: matchedByPos });
          continue;
        }
      }
    }

    // Priority 3: Soft same-frame match
    frameIssues.push({ issue, matchType: 'frame', matchedBoxIds: [] });
  }

  directIssues.sort(compareMatchedIssues);
  frameIssues.sort(compareMatchedIssues);

  let openDirectCount = 0;
  let resolvedDirectCount = 0;
  for (const item of directIssues) {
    if (item.issue.resolved) resolvedDirectCount++;
    else openDirectCount++;
  }

  let openFrameCount = 0;
  let resolvedFrameCount = 0;
  for (const item of frameIssues) {
    if (item.issue.resolved) resolvedFrameCount++;
    else openFrameCount++;
  }

  let status: GroupIssueStatus = 'none';
  let matchScope: GroupIssueMatchScope = 'none';

  if (openDirectCount > 0) {
    status = 'open';
    matchScope = 'box';
  } else if (resolvedDirectCount > 0) {
    status = 'resolved';
    matchScope = 'box';
  } else if (openFrameCount > 0) {
    status = 'open';
    matchScope = 'frame';
  } else if (resolvedFrameCount > 0) {
    status = 'resolved';
    matchScope = 'frame';
  }

  return {
    status,
    matchScope,
    directIssues,
    frameIssues,
    openDirectCount,
    resolvedDirectCount,
    openFrameCount,
    resolvedFrameCount,
    totalCount: directIssues.length + frameIssues.length,
  };
}

export function buildGroupIssueMap(
  groups: DuplicateGroup[],
  issuesByFrame: Map<string, CvatIssue[]>,
  paddingPx: number = ISSUE_PIN_PADDING_PX,
): Map<string, DuplicateGroupIssueSummary> {
  const map = new Map<string, DuplicateGroupIssueSummary>();
  if (issuesByFrame.size === 0 || groups.length === 0) return map;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const summary = matchIssuesToGroup(group, issuesByFrame, paddingPx);
    if (summary.totalCount > 0) {
      map.set(group.id, summary);
    }
  }
  return map;
}

export function formatIssueTimestamp(isoDate: string | undefined, locale: 'vi' | 'en'): string {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return isoDate;
  try {
    return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return isoDate.slice(0, 16).replace('T', ' ');
  }
}

export { EMPTY_SUMMARY as EMPTY_GROUP_ISSUE_SUMMARY };
