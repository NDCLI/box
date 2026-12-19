import type { CvatShapePayload } from '../types';
import type { ViewerPayload } from './metadata';

export interface ViewerImage {
  id: string;
  key: string;
  name: string;
  frameId?: number;
  width: number;
  height: number;
}

export interface ViewerLabelOption {
  id: number;
  name: string;
  color?: string;
  type?: string;
}

export interface ViewerJobRange {
  id: number;
  startFrame: number;
  stopFrame: number;
  assignee?: string;
}

export interface ViewerBox {
  localId?: string;
  serverShapeId?: number;
  shapeType?: string;
  maskRle?: number[];
  label: string;
  labelId?: number;
  xtl: number;
  ytl: number;
  xbr: number;
  ybr: number;
  occluded?: boolean;
  zOrder?: number;
  group?: number;
  source?: string;
  serverAttributes?: { spec_id: number; value: string }[];
  serverPayload?: CvatShapePayload;
}

export interface ViewerAnnotation {
  id: string | number;
  width: number;
  height: number;
  boxes: ViewerBox[];
}

export interface CopyBoxToFramesRequest {
  box: ViewerBox;
  targetImages: ViewerImage[];
}

export interface CopyBoxToFramesResult {
  createdCount: number;
  createdBoxesByKey: Record<string, ViewerBox>;
}

export interface CreateBoxRequest {
  targetImage: ViewerImage;
  label: string;
  labelId: number;
  shapeType?: string;
  maskRle?: number[];
  xtl: number;
  ytl: number;
  xbr: number;
  ybr: number;
}

export interface CreateBoxResult {
  box: ViewerBox;
}

export interface UpdateBoxRequest {
  image: ViewerImage;
  box: ViewerBox;
  label?: string;
  labelId?: number;
  shapeType?: string;
  maskRle?: number[];
  xtl: number;
  ytl: number;
  xbr: number;
  ybr: number;
}

export interface UpdateBoxResult {
  box: ViewerBox;
}

export interface UpdateBoxesRequest {
  items: UpdateBoxRequest[];
}

export interface UpdateBoxesResult {
  updated: { key: string; box: ViewerBox }[];
}

export interface RestoreBoxesRequest {
  items: { image: ViewerImage; box: ViewerBox }[];
}

export interface RestoreBoxesResult {
  restored: { key: string; box: ViewerBox }[];
}

export interface DeleteBoxesRequest {
  items: { image: ViewerImage; box: ViewerBox }[];
  keepBoxes: ViewerBox[];
}

export interface DeleteBoxesResult {
  deletedShapeIds: number[];
  backupPath: string;
}

export interface ViewerSource {
  title: string;
  images: ViewerImage[];
  annotations: { labels: Record<string, string>; images: Record<string, ViewerAnnotation>; jobId?: number };
  labelOptions?: ViewerLabelOption[];
  jobs?: ViewerJobRange[];
  supportsMask?: boolean;
  warning?: string;
  initialIndex?: number;
  onIndexChange?: (index: number) => void;
  copyBoxToFrames?: (request: CopyBoxToFramesRequest) => Promise<CopyBoxToFramesResult>;
  createBox?: (request: CreateBoxRequest) => Promise<CreateBoxResult>;
  updateBox?: (request: UpdateBoxRequest) => Promise<UpdateBoxResult>;
  updateBoxes?: (request: UpdateBoxesRequest) => Promise<UpdateBoxesResult>;
  restoreBoxes?: (request: RestoreBoxesRequest) => Promise<RestoreBoxesResult>;
  deleteBoxes?: (request: DeleteBoxesRequest) => Promise<DeleteBoxesResult>;
  preloadFrames?: (frames?: number[]) => Promise<void>;
  updatePayload?: (payload: ViewerPayload) => ViewerSource['annotations'] | null;
  getImage(key: string, options: { signal: AbortSignal; priority: boolean }): Promise<Blob>;
  dispose(): void;
}

export interface ViewerEditState {
  count: number;
  saving: boolean;
  revision: object;
}

export interface ViewerFocusMaskOverlayItem {
  id: string;
  label: string;
  color: string;
  xtl: number;
  ytl: number;
  xbr: number;
  ybr: number;
  maskRle?: number[];
  hatched?: boolean;
}

export interface ViewerFocusTarget {
  frameId: number | string;
  frameName?: string;
  bounds: { xtl: number; ytl: number; xbr: number; ybr: number };
  boxIds?: number[];
  paddingPx?: number;
  maskOverlay?: ViewerFocusMaskOverlayItem[];
  summaryLabel?: string;
}

export interface ViewerHandle {
  getEditState?: () => ViewerEditState | undefined;
  savePendingChanges?: () => Promise<boolean>;
  focusTarget?: (target: ViewerFocusTarget) => boolean;
  setTranslate?: (translate?: ((text: string) => string) | null) => void;
  dispose(): void;
  updateAnnotations?: (annotations: ViewerSource['annotations']) => void;
}
