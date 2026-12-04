export interface ViewerImage {
  id: string;
  key: string;
  name: string;
  frameId?: number;
  width: number;
  height: number;
}

export interface ViewerBox {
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

export interface ViewerSource {
  title: string;
  images: ViewerImage[];
  annotations: { labels: Record<string, string>; images: Record<string, ViewerAnnotation>; jobId?: number };
  warning?: string;
  initialIndex?: number;
  onIndexChange?: (index: number) => void;
  copyBoxToFrames?: (request: CopyBoxToFramesRequest) => Promise<CopyBoxToFramesResult>;
  getImage(key: string, options: { signal: AbortSignal; priority: boolean }): Promise<Blob>;
  dispose(): void;
}

export interface ViewerHandle { dispose(): void }
