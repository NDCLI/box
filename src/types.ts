export interface CVATAttribute {
  name: string;
  value: string;
}

export interface CVATBox {
  id: string; // generated client-side id for UI reference
  label: string;
  shapeType?: string;
  maskRle?: number[];
  labelId?: number;
  serverShapeId?: number;
  annotationKind?: 'shape' | 'track';
  serverPayload?: CvatShapePayload;
  xtl: number;
  ytl: number;
  xbr: number;
  ybr: number;
  occluded: boolean;
  z_order?: number;
  group_id?: number;
  source?: string;
  outside?: boolean;
  keyframe?: boolean;
  attributes: CVATAttribute[];
  // Track specific
  trackId?: string;
  // XML DOM Node reference or path to help recreate/clean
  originalIndex: number; 
  globalIndex: number;
}

export interface CvatShapeAttribute {
  spec_id: number;
  value: string;
}

export interface CvatShapePayload {
  id: number;
  label_id: number;
  frame: number;
  type: string;
  points: number[];
  occluded?: boolean;
  z_order?: number;
  group?: number;
  source?: string;
  outside?: boolean;
  keyframe?: boolean;
  attributes?: CvatShapeAttribute[];
}

export interface CVATFrameData {
  id: string; // frame index or image id
  name: string; // image name or frame number
  width: number;
  height: number;
  boxes: CVATBox[];
}

export interface CVATDataset {
  viewerPayload?: import('./imageview/metadata').ViewerPayload;
  filename: string;
  taskName?: string;
  labels: string[];
  labelColors?: Record<string, string>;
  type: 'images' | 'tracks';
  frames: CVATFrameData[];
  source?: 'zip' | 'xml' | 'cvat';
  cvatContext?: {
    serverUrl: string;
    taskId: number;
    jobId?: number;
  };
}

export interface DuplicateGroup {
  id: string;
  frameId: string;
  frameName: string;
  boxes: CVATBox[];
  overlapPercentage: number; // 100 for exact, or IoU * 100
}

export type DuplicateSelection = 'keep' | 'delete' | 'undecided';

export interface CvatIssueComment {
  id?: number;
  message: string;
  owner?: string;
  createdDate?: string;
  updatedDate?: string;
}

export interface CvatIssue {
  id: number;
  jobId?: number;
  frame: number;
  position?: [number, number] | null;
  resolved: boolean;
  owner?: string;
  assignee?: string;
  createdDate?: string;
  updatedDate?: string;
  /** Optional direct box/shape ID when provided by CVAT extension or internal API */
  shapeId?: number | null;
  comments: CvatIssueComment[];
  commentCount?: number;
  commentsLoaded?: boolean;
}

export type IssueMatchType = 'box_id' | 'position' | 'frame';

export interface MatchedIssueItem {
  issue: CvatIssue;
  matchType: IssueMatchType;
  /** Client-side IDs of boxes in the duplicate group that matched this issue (empty for frame-only matches). */
  matchedBoxIds: string[];
}

export type GroupIssueStatus = 'none' | 'open' | 'resolved';
export type GroupIssueMatchScope = 'none' | 'box' | 'frame';

export interface DuplicateGroupIssueSummary {
  status: GroupIssueStatus;
  matchScope: GroupIssueMatchScope;
  /** Issues matched directly to a box by shape ID or pin position */
  directIssues: MatchedIssueItem[];
  /** Other issues on the same frame that do not match a box in this group */
  frameIssues: MatchedIssueItem[];
  openDirectCount: number;
  resolvedDirectCount: number;
  openFrameCount: number;
  resolvedFrameCount: number;
  totalCount: number;
}

export type IssueFilterMode = 'all' | 'none' | 'has_issue';

export interface DetectionSettings {
  matchLabelOnly: boolean;
  tolerancePx: number; // 0 for exact match, or tolerance in pixels
  overlapThreshold: number; // IoU threshold (0 - 100%)
  useIoU: boolean; // if true, use IoU; if false, use Coordinate Tolerance
}
