export const IMAGEVIEW_ONLY_BUILD = import.meta.env.MODE === 'imageview';

export type WorkspaceProject = 'count' | 'anpr' | 'dpm' | 'imageview' | 'overlap' | 'downloader' | 'settings';

export function getInitialWorkspaceState(imageViewOnly: boolean): {
  project: WorkspaceProject;
  imageViewVisited: boolean;
} {
  return imageViewOnly
    ? { project: 'imageview' as const, imageViewVisited: true }
    : { project: 'count' as const, imageViewVisited: false };
}
