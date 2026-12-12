import { useState, useMemo, useEffect, useDeferredValue } from 'react';
import { detectDuplicates } from '../utils/parser';
import type { CVATDataset, CVATFrameData, DetectionSettings, DuplicateGroup, DuplicateSelection } from '../types';

const PASS_ATTR_VALUES = new Set(['true', '1', 'yes', 'y', 'on']);

interface FrameLabelCount {
  label: string;
  count: number;
}

interface FrameNonSkipLabelCount {
  label: string;
  lowerLabel: string;
  count: number;
}

interface FrameSummary {
  frameId: number;
  boxCount: number;
  minBoxId: number;
  maxBoxId: number;
  hasPass: boolean;
  skipLabelCount: number;
  nonSkipLabels: FrameNonSkipLabelCount[];
  allLabels: FrameLabelCount[];
}

interface IndexedDuplicateGroup {
  group: DuplicateGroup;
  frameNum: number;
  lowerFrameName: string;
}

export interface UseDuplicateDetectionArgs {
  dataset: CVATDataset | null;
  excludeLabels: string[];
  skipFrameFilterEnabled: boolean;
}

export interface DuplicateStats {
  totalFrames: number;
  totalBoxes: number;
  totalDuplicates: number;
  affectedFramesCount: number;
  duplicatePercent: number;
  firstBoxId: string;
  lastBoxId: string;
  labelBreakdown: { label: string; count: number }[];
  totalValidBoxes: number;
  excludeCount: number;
  framesWithSkipCount: number;
  finalCount: number;
  frameRange: { min: number; max: number };
}

export interface UseDuplicateDetectionReturn {
  // Settings
  settings: DetectionSettings;
  setSettings: React.Dispatch<React.SetStateAction<DetectionSettings>>;

  // Search & filters
  searchTerm: string;
  setSearchTerm: React.Dispatch<React.SetStateAction<string>>;
  selectedLabels: string[];
  setSelectedLabels: React.Dispatch<React.SetStateAction<string[]>>;
  selectedGroupId: string | null;
  setSelectedGroupId: React.Dispatch<React.SetStateAction<string | null>>;
  selectedGroupIds: string[];
  setSelectedGroupIds: React.Dispatch<React.SetStateAction<string[]>>;
  selectionByBoxId: Record<string, DuplicateSelection>;
  setBoxSelection: (boxId: string, selection: DuplicateSelection) => void;
  setGroupSelection: (group: DuplicateGroup, selection: DuplicateSelection) => void;

  // Frame range
  frameRangeStart: string;
  setFrameRangeStart: React.Dispatch<React.SetStateAction<string>>;
  frameRangeEnd: string;
  setFrameRangeEnd: React.Dispatch<React.SetStateAction<string>>;

  // Pagination
  currentPage: number;
  setCurrentPage: React.Dispatch<React.SetStateAction<number>>;
  itemsPerPage: number;
  totalPages: number;

  // Computed values
  duplicateGroups: DuplicateGroup[];
  stats: DuplicateStats;
  frameRange: { min: number; max: number };
  baseFilteredGroups: DuplicateGroup[];
  filteredDuplicateGroups: DuplicateGroup[];
  paginatedGroups: DuplicateGroup[];
  selectedGroup: DuplicateGroup | null;
  selectedFrameData: CVATFrameData | null;
}

export function useDuplicateDetection({
  dataset,
  excludeLabels,
  skipFrameFilterEnabled,
}: UseDuplicateDetectionArgs): UseDuplicateDetectionReturn {
  // Settings state
  const [settings, setSettings] = useState<DetectionSettings>({
    matchLabelOnly: true,
    tolerancePx: 0.0,
    // Default to 70% IoU so clearly overlapping duplicate boxes are surfaced
    // for explicit review. This only affects detection; the user must still
    // choose which Shape to keep before deleting.
    overlapThreshold: 70.0,
    useIoU: true,
  });

  // UI state
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [selectionByBoxId, setSelectionByBoxId] = useState<Record<string, DuplicateSelection>>({});

  // Frame range filter
  const [frameRangeStart, setFrameRangeStart] = useState<string>('');
  const [frameRangeEnd, setFrameRangeEnd] = useState<string>('');

  // Pagination
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 8;

  // Defer heavy detection/filtering inputs so typing and slider drags stay responsive on 8,000+ frame datasets
  const deferredSettings = useDeferredValue(settings);
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const deferredFrameRangeStart = useDeferredValue(frameRangeStart);
  const deferredFrameRangeEnd = useDeferredValue(frameRangeEnd);

  // Precompute lightweight per-frame summaries ONCE per dataset so frame-range edits never re-scan boxes
  const frameSummaries = useMemo((): FrameSummary[] => {
    if (!dataset || dataset.frames.length === 0) return [];
    const summaries: FrameSummary[] = [];
    for (let fIdx = 0; fIdx < dataset.frames.length; fIdx++) {
      const f = dataset.frames[fIdx];
      const frameId = parseInt(f.id, 10);
      if (isNaN(frameId)) continue;

      const boxes = f.boxes;
      const boxCount = boxes.length;
      let minBoxId = Infinity;
      let maxBoxId = -Infinity;
      let hasPass = false;
      let skipLabelCount = 0;

      const allLabelMap = new Map<string, number>();
      const nonSkipLabelMap = new Map<string, FrameNonSkipLabelCount>();

      for (let i = 0; i < boxCount; i++) {
        const b = boxes[i];
        const id = b.globalIndex;
        if (id < minBoxId) minBoxId = id;
        if (id > maxBoxId) maxBoxId = id;

        const label = b.label;
        allLabelMap.set(label, (allLabelMap.get(label) || 0) + 1);

        const existingNonSkip = nonSkipLabelMap.get(label);
        if (existingNonSkip) {
          existingNonSkip.count++;
        } else {
          const lowerLabel = label.toLowerCase();
          if (lowerLabel.includes('skip')) {
            skipLabelCount++;
          } else {
            nonSkipLabelMap.set(label, { label, lowerLabel, count: 1 });
          }
        }

        if (!hasPass) {
          for (let j = 0; j < b.attributes.length; j++) {
            const a = b.attributes[j];
            if (
              a.name.toLowerCase() === 'pass' &&
              PASS_ATTR_VALUES.has(a.value.trim().toLowerCase())
            ) {
              hasPass = true;
              break;
            }
          }
        }
      }

      const allLabels: FrameLabelCount[] = [];
      allLabelMap.forEach((count, label) => {
        allLabels.push({ label, count });
      });

      summaries.push({
        frameId,
        boxCount,
        minBoxId,
        maxBoxId,
        hasPass,
        skipLabelCount,
        nonSkipLabels: Array.from(nonSkipLabelMap.values()),
        allLabels,
      });
    }
    return summaries;
  }, [dataset]);

  // Frame range (min/max) derived directly from frameSummaries (O(frames), no second parseInt pass)
  const frameRange = useMemo(() => {
    if (frameSummaries.length === 0) return { min: 0, max: 0 };
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < frameSummaries.length; i++) {
      const id = frameSummaries[i].frameId;
      if (id < min) min = id;
      if (id > max) max = id;
    }
    return { min, max };
  }, [frameSummaries]);

  // Init frameRangeStart/End from dataset
  useEffect(() => {
    if (frameSummaries.length > 0) {
      setFrameRangeStart(String(frameRange.min));
      setFrameRangeEnd(String(frameRange.max));
    }
  }, [dataset, frameRange, frameSummaries.length]);

  useEffect(() => {
    setSelectedGroupIds([]);
    setSelectionByBoxId({});
  }, [dataset, settings]);

  const setBoxSelection = (boxId: string, selection: DuplicateSelection) => {
    setSelectionByBoxId(previous => ({ ...previous, [boxId]: selection }));
  };

  const setGroupSelection = (group: DuplicateGroup, selection: DuplicateSelection) => {
    setSelectionByBoxId(previous => {
      const next = { ...previous };
      group.boxes.forEach(box => { next[box.id] = selection; });
      return next;
    });
  };

  // Calculate duplicates dynamically based on dataset and deferred settings
  const duplicateGroups = useMemo(() => {
    if (!dataset) return [];
    return detectDuplicates(dataset, deferredSettings, { skipFramesWithSkipLabel: skipFrameFilterEnabled });
  }, [dataset, deferredSettings, skipFrameFilterEnabled]);

  // Precompute numeric frameId and lowercase frameName for duplicateGroups to avoid repeated parseInt/toLowerCase
  const indexedDuplicateGroups = useMemo((): IndexedDuplicateGroup[] => {
    return duplicateGroups.map(group => ({
      group,
      frameNum: parseInt(group.frameId, 10),
      lowerFrameName: group.frameName.toLowerCase(),
    }));
  }, [duplicateGroups]);

  // Reset page when duplicates change or search filters update
  useEffect(() => {
    setCurrentPage(1);
    setSelectedGroupId(null);
  }, [searchTerm, selectedLabels, settings, frameRangeStart, frameRangeEnd]);

  // Precompute lowercase exclude label lookup set
  const excludeSet = useMemo(
    () => new Set(excludeLabels.map(x => x.toLowerCase())),
    [excludeLabels]
  );

  // Extract statistics from precomputed frameSummaries and indexedDuplicateGroups
  const stats = useMemo((): DuplicateStats => {
    if (!dataset) {
      return {
        totalFrames: 0,
        totalBoxes: 0,
        totalDuplicates: 0,
        affectedFramesCount: 0,
        duplicatePercent: 0,
        firstBoxId: '—',
        lastBoxId: '—',
        labelBreakdown: [],
        totalValidBoxes: 0,
        excludeCount: 0,
        framesWithSkipCount: 0,
        finalCount: 0,
        frameRange: { min: 0, max: 0 },
      };
    }

    const minDatasetFrame = frameRange.min;
    const maxDatasetFrame = frameRange.max;

    const sVal = deferredFrameRangeStart ? parseInt(deferredFrameRangeStart, 10) : minDatasetFrame;
    const eVal = deferredFrameRangeEnd ? parseInt(deferredFrameRangeEnd, 10) : maxDatasetFrame;
    const clampedStart = Math.max(minDatasetFrame, Math.min(isNaN(sVal) ? minDatasetFrame : sVal, maxDatasetFrame));
    const clampedEnd = Math.max(clampedStart, Math.min(isNaN(eVal) ? maxDatasetFrame : eVal, maxDatasetFrame));

    let totalFrames = 0;
    let totalBoxes = 0;

    let minBoxId = Infinity;
    let maxBoxId = -Infinity;
    const labelCounts: Record<string, number> = {};

    let excludeCount = 0;
    let finalExcludeCount = 0;
    let framesWithSkipCount = 0;
    const hasCustomExcludes = excludeSet.size > 0;

    for (let i = 0; i < frameSummaries.length; i++) {
      const s = frameSummaries[i];
      if (s.frameId < clampedStart || s.frameId > clampedEnd) continue;

      totalFrames++;
      totalBoxes += s.boxCount;

      if (s.minBoxId < minBoxId) minBoxId = s.minBoxId;
      if (s.maxBoxId > maxBoxId) maxBoxId = s.maxBoxId;

      const allLabels = s.allLabels;
      for (let j = 0; j < allLabels.length; j++) {
        const entry = allLabels[j];
        labelCounts[entry.label] = (labelCounts[entry.label] || 0) + entry.count;
      }

      if (s.hasPass) {
        excludeCount += s.boxCount; // whole frame skipped
        finalExcludeCount += s.boxCount;
        framesWithSkipCount++;
      } else if (s.skipLabelCount > 0) {
        framesWithSkipCount++;
        finalExcludeCount += s.boxCount;
        if (skipFrameFilterEnabled) {
          let frameExtraExclude = 0;
          const nonSkipLabels = s.nonSkipLabels;
          for (let j = 0; j < nonSkipLabels.length; j++) {
            const entry = nonSkipLabels[j];
            const lbl = entry.lowerLabel;
            if (
              lbl === '_excl' ||
              lbl === '_exclude' ||
              lbl === '_excl_area' ||
              (hasCustomExcludes && excludeSet.has(lbl))
            ) {
              frameExtraExclude += entry.count;
            }
          }
          excludeCount += 1 + frameExtraExclude;
        } else {
          excludeCount += s.boxCount;
        }
      } else if (s.boxCount === 0) {
        framesWithSkipCount++;
      } else {
        let frameExtraExclude = 0;
        const nonSkipLabels = s.nonSkipLabels;
        for (let j = 0; j < nonSkipLabels.length; j++) {
          const entry = nonSkipLabels[j];
          const lbl = entry.lowerLabel;
          if (
            lbl === '_excl' ||
            lbl === '_exclude' ||
            lbl === '_excl_area' ||
            (hasCustomExcludes && excludeSet.has(lbl))
          ) {
            frameExtraExclude += entry.count;
          }
        }
        excludeCount += frameExtraExclude;
        finalExcludeCount += frameExtraExclude;
      }
    }

    const firstBoxId = minBoxId === Infinity ? '—' : String(minBoxId);
    const lastBoxId = maxBoxId === -Infinity ? '—' : String(maxBoxId);

    const labelBreakdown = Object.entries(labelCounts)
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count);

    // Count duplicate boxes (total boxes in groups minus 1 per group, which is kept)
    // Only count duplicates for filtered frames using precomputed numeric frameId
    let totalDuplicates = 0;
    const affectedFrameIds = new Set<string>();
    for (let i = 0; i < indexedDuplicateGroups.length; i++) {
      const entry = indexedDuplicateGroups[i];
      if (!isNaN(entry.frameNum) && entry.frameNum >= clampedStart && entry.frameNum <= clampedEnd) {
        totalDuplicates += entry.group.boxes.length - 1;
        affectedFrameIds.add(entry.group.frameId);
      }
    }

    const affectedFramesCount = affectedFrameIds.size;
    const duplicatePercent = totalBoxes > 0 ? (totalDuplicates / totalBoxes) * 100 : 0;
    const finalCount = Math.max(0, totalBoxes - finalExcludeCount);

    return {
      totalFrames,
      totalBoxes,
      totalDuplicates,
      affectedFramesCount,
      duplicatePercent: Math.round(duplicatePercent * 100) / 100,
      firstBoxId,
      lastBoxId,
      labelBreakdown,
      excludeCount,
      framesWithSkipCount,
      finalCount,
      totalValidBoxes: Math.max(0, totalBoxes - totalDuplicates),
      frameRange: { min: minDatasetFrame, max: maxDatasetFrame },
    };
  }, [dataset, frameSummaries, indexedDuplicateGroups, frameRange, deferredFrameRangeStart, deferredFrameRangeEnd, excludeSet, skipFrameFilterEnabled]);

  // Filter duplicate groups based on deferred search term and frame range
  const baseFilteredGroups = useMemo(() => {
    const lowerSearch = deferredSearchTerm.toLowerCase();
    const hasSearch = deferredSearchTerm.length > 0;
    const parsedStart = deferredFrameRangeStart === '' ? NaN : parseInt(deferredFrameRangeStart, 10);
    const parsedEnd = deferredFrameRangeEnd === '' ? NaN : parseInt(deferredFrameRangeEnd, 10);
    const hasStart = !isNaN(parsedStart);
    const hasEnd = !isNaN(parsedEnd);

    const result: DuplicateGroup[] = [];
    for (let i = 0; i < indexedDuplicateGroups.length; i++) {
      const { group, frameNum, lowerFrameName } = indexedDuplicateGroups[i];
      if (hasStart && !(frameNum >= parsedStart)) continue;
      if (hasEnd && !(frameNum <= parsedEnd)) continue;
      if (
        hasSearch &&
        !lowerFrameName.includes(lowerSearch) &&
        !group.frameId.toString().includes(deferredSearchTerm)
      ) {
        continue;
      }
      result.push(group);
    }
    return result;
  }, [indexedDuplicateGroups, deferredSearchTerm, deferredFrameRangeStart, deferredFrameRangeEnd]);

  // Filter by selected labels
  const filteredDuplicateGroups = useMemo(() => {
    if (selectedLabels.length === 0) return baseFilteredGroups;
    return baseFilteredGroups.filter(group =>
      group.boxes.some(box => selectedLabels.includes(box.label))
    );
  }, [baseFilteredGroups, selectedLabels]);

  // Paginated duplicate groups
  const paginatedGroups = useMemo(() => {
    const startIndex = (currentPage - 1) * itemsPerPage;
    return filteredDuplicateGroups.slice(startIndex, startIndex + itemsPerPage);
  }, [filteredDuplicateGroups, currentPage]);

  const totalPages = Math.ceil(filteredDuplicateGroups.length / itemsPerPage);

  // Selected group data
  const selectedGroup = useMemo(() => {
    if (!selectedGroupId) return null;
    return duplicateGroups.find(g => g.id === selectedGroupId) || null;
  }, [selectedGroupId, duplicateGroups]);

  // Frame details for selected group
  const selectedFrameData = useMemo(() => {
    if (!selectedGroup || !dataset) return null;
    return dataset.frames.find(f => f.id === selectedGroup.frameId) || null;
  }, [selectedGroup, dataset]);

  return {
    settings,
    setSettings,
    searchTerm,
    setSearchTerm,
    selectedLabels,
    setSelectedLabels,
    selectedGroupId,
    setSelectedGroupId,
    selectedGroupIds,
    setSelectedGroupIds,
    selectionByBoxId,
    setBoxSelection,
    setGroupSelection,
    frameRangeStart,
    setFrameRangeStart,
    frameRangeEnd,
    setFrameRangeEnd,
    currentPage,
    setCurrentPage,
    itemsPerPage,
    totalPages,
    duplicateGroups,
    stats,
    frameRange,
    baseFilteredGroups,
    filteredDuplicateGroups,
    paginatedGroups,
    selectedGroup,
    selectedFrameData,
  };
}
