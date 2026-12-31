import {
  createSignal,
  createEffect,
  createMemo,
  onMount,
  onCleanup,
  Show,
  For,
  untrack,
  batch,
} from 'solid-js'
import ViewerIcon from './ViewerIcon'
import { MIN_ZOOM, MAX_ZOOM } from '../lib/constants'
import { clamp, findAnnotationKey, getFitState } from '../lib/annotations'
import { getMaskSpans } from '../../../utils/maskOverlap'
import { encodeGridToMaskRle, expandMaskToFrameBuffer, isPointInsideMask, paintStrokeOnBuffer, rasterizePolygonToBuffer } from '../../../utils/maskRle'
import {
  DEFAULT_ALLOWED_OVERLAP_PAIRS,
  DEFAULT_MASK_OVERLAP_SETTINGS,
  fitHeadBuffer,
  protectedMask,
  validMask,
  clipBufferAgainstOtherMasks,
  computeCutsForOtherMasks,
  loadMaskOverlapSettings,
  normalizeLabelPair,
  saveMaskOverlapSettings,
} from '../../../utils/maskOverlapRules'
import {
  IMAGEVIEW_SHORTCUTS_CHANGED_EVENT,
  IMAGEVIEW_SHORTCUTS_STORAGE_KEY,
  formatShortcutKey,
  loadImageViewShortcuts,
  matchesShortcutEvent,
  normalizeImageViewShortcuts,
  normalizeShortcutKey,
  parseChordShortcut,
  resetImageViewShortcuts,
  saveImageViewShortcuts,
} from '../../shortcuts'
import {
  IMAGEVIEW_AUTOSAVE_CHANGED_EVENT,
  IMAGEVIEW_AUTOSAVE_STORAGE_KEY,
  MAX_IMAGEVIEW_AUTOSAVE_MINUTES,
  MIN_IMAGEVIEW_AUTOSAVE_MINUTES,
  loadImageViewAutoSaveMinutes,
  saveImageViewAutoSaveMinutes,
} from '../../autosave'

function buildPriorityOffsets(forwardCount, backwardCount) {
  const offsets = [0]
  let f = 1
  let b = 1
  while (f <= forwardCount || b <= backwardCount) {
    if (f <= forwardCount) offsets.push(f++)
    if (f <= forwardCount) offsets.push(f++)
    if (b <= backwardCount) offsets.push(-(b++))
  }
  return offsets
}

// Keep a compact sliding window for blob/archive mode, and a wider window for
// zero-IPC custom protocol URLs backed by Rust's 512MB RAM LRU cache.
const PREFETCH_FORWARD_COUNT = 8
const PREFETCH_BACKWARD_COUNT = 2
const PREFETCH_OFFSETS = buildPriorityOffsets(PREFETCH_FORWARD_COUNT, PREFETCH_BACKWARD_COUNT)
const URL_PREFETCH_FORWARD_COUNT = 16
const URL_PREFETCH_BACKWARD_COUNT = 6
const URL_PREFETCH_OFFSETS = buildPriorityOffsets(URL_PREFETCH_FORWARD_COUNT, URL_PREFETCH_BACKWARD_COUNT)
const BLOB_PREFETCH_MAX_BYTES = 256 * 1024 * 1024
const URL_PREFETCH_MAX_BYTES = 1024 * 1024 * 1024
const URL_PREFETCH_MAX_FRAMES = 24
const BLOB_DECODED_LRU_MAX_FRAMES = 24
const URL_DECODED_LRU_MAX_FRAMES = 64
const MAX_PREFETCH_CONCURRENCY = 4
const LAST_DRAW_LABEL_STORAGE_KEY = 'imageview-last-draw-label'
const COLOR_SETTINGS_STORAGE_KEY = 'imageview-color-settings'
const APPEARANCE_SETTINGS_STORAGE_KEY = 'imageview-appearance-settings'
const MAX_HISTORY_SIZE = 50
const DEFAULT_COLOR_SETTINGS = { brightness: 100, contrast: 100, saturation: 100, gamma: 100 }
const DEFAULT_APPEARANCE_SETTINGS = { colorBy: 'label', opacity: 20, selectedOpacity: 40 }
const DISTINCT_COLOR_PALETTE = [
  '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4',
  '#ec4899', '#84cc16', '#f97316', '#14b8a6', '#6366f1', '#eab308',
  '#f43f5e', '#22c55e', '#0ea5e9', '#a855f7',
]

function loadSavedAppearanceSettings() {
  try {
    const raw = localStorage.getItem(APPEARANCE_SETTINGS_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_APPEARANCE_SETTINGS }
    const parsed = JSON.parse(raw)
    const colorBy = parsed?.colorBy === 'instance' || parsed?.colorBy === 'group' ? parsed.colorBy : 'label'
    const opacity = typeof parsed?.opacity === 'number' && Number.isFinite(parsed.opacity)
      ? clamp(Math.round(parsed.opacity), 0, 100)
      : DEFAULT_APPEARANCE_SETTINGS.opacity
    const selectedOpacity = typeof parsed?.selectedOpacity === 'number' && Number.isFinite(parsed.selectedOpacity)
      ? clamp(Math.round(parsed.selectedOpacity), 0, 100)
      : DEFAULT_APPEARANCE_SETTINGS.selectedOpacity
    return { colorBy, opacity, selectedOpacity }
  } catch {
    return { ...DEFAULT_APPEARANCE_SETTINGS }
  }
}

function hexToRgba(hex, alpha) {
  const clean = String(hex || '#3b82f6').replace('#', '')
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean
  const num = parseInt(full, 16)
  if (!Number.isFinite(num)) return `rgba(59, 130, 246, ${alpha})`
  return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`
}

function hashToPaletteColor(seed) {
  const str = String(seed ?? '')
  let hash = 0
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i)
    hash |= 0
  }
  return DISTINCT_COLOR_PALETTE[Math.abs(hash) % DISTINCT_COLOR_PALETTE.length]
}
const SHORTCUT_ITEMS = [
  { key: 'drawBox', label: 'Vẽ box' },
  { key: 'deleteBox', label: 'Xóa box' },
  { key: 'hideBox', label: 'Ẩn box lẻ' },
  { key: 'toggleAllBoxes', label: 'Ẩn/hiện tất cả box' },
  { key: 'prevImage', label: 'Ảnh trước' },
  { key: 'nextImage', label: 'Ảnh sau' },
  { key: 'toggleFrameSort', label: 'Sắp xếp theo Frame' },
  { key: 'copyConsecutive', label: 'Copy liên tiếp' },
  { key: 'rememberBox', label: 'Ghi nhớ box' },
]
const COLOR_SLIDERS = [
  { key: 'brightness', label: 'Độ sáng', min: 25, max: 200, step: 5, format: (v) => `${v}%` },
  { key: 'contrast', label: 'Tương phản', min: 25, max: 250, step: 5, format: (v) => `${v}%` },
  { key: 'saturation', label: 'Bão hòa', min: 0, max: 200, step: 5, format: (v) => `${v}%` },
  { key: 'gamma', label: 'Gamma', min: 25, max: 225, step: 5, format: (v) => (v / 100).toFixed(2) },
]

function loadSavedColorSettings() {
  try {
    const raw = localStorage.getItem(COLOR_SETTINGS_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_COLOR_SETTINGS }
    const parsed = JSON.parse(raw)
    const next = { ...DEFAULT_COLOR_SETTINGS }
    for (const slider of COLOR_SLIDERS) {
      const rawValue = parsed?.[slider.key]
      if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
        next[slider.key] = clamp(rawValue, slider.min, slider.max)
      }
    }
    return next
  } catch {
    return { ...DEFAULT_COLOR_SETTINGS }
  }
}

function sortImagesByServerOrder(list) {
  return list
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const aValid = Number.isFinite(a.item?.frameId)
      const bValid = Number.isFinite(b.item?.frameId)
      if (aValid && bValid && a.item.frameId !== b.item.frameId) {
        return a.item.frameId - b.item.frameId
      }
      return a.idx - b.idx
    })
    .map((entry) => entry.item)
}

// Keep the first event responsive and apply the latest sample before paint.
function frameHandler(apply) {
  let frame = null
  let pending
  function cancel() {
    if (frame != null) cancelAnimationFrame(frame)
    frame = null
    pending = undefined
  }
  function flush() {
    const value = pending
    cancel()
    if (value !== undefined) apply(value)
  }
  function handle(value) {
    if (frame != null) {
      pending = value
      return
    }
    frame = requestAnimationFrame(flush)
    apply(value)
  }
  return Object.assign(handle, { cancel, flush })
}

function issueSummary(issue) {
  const comment = issue.comments?.[0]
  const owner = issue.owner || comment?.owner
  return {
    author: (typeof owner === 'string' ? owner : owner?.username) || 'Reviewer',
    message: comment?.message || (issue.commentCount > 0 ? 'Chưa tải bình luận' : 'Chưa có nội dung'),
  }
}

export default function ViewerPage(props) {
  const [inspectorOpen, setInspectorOpen] = createSignal(true)
  const [inspectorTab, setInspectorTab] = createSignal('objects')
  const [serverSortOrder, setServerSortOrder] = createSignal(false)
  const [viewerImages, setViewerImages] = createSignal(props.source.images)
  const [viewerIndex, setViewerIndex] = createSignal(props.initialRouteState.index)
  const [searchQuery, setSearchQuery] = createSignal('')
  const [viewerTx, setViewerTx] = createSignal({ scale: 1, panX: 0, panY: 0 })
  const [viewerAnnotations, setViewerAnnotations] = createSignal(props.source.annotations)
  const [workingJobId, setWorkingJobId] = createSignal(null)
  const [showBoxes, setShowBoxes] = createSignal(false)
  const [hideAllFrameKeys, setHideAllFrameKeys] = createSignal(new Set())
  const [hiddenBoxKeys, setHiddenBoxKeys] = createSignal(new Set())
  const [hiddenLabels, setHiddenLabels] = createSignal(new Set())
  const [selectedBoxIndices, setSelectedBoxIndices] = createSignal([])
  const [hoveredBoxIndex, setHoveredBoxIndex] = createSignal(null)
  const [activeFocusMask, setActiveFocusMask] = createSignal(null)
  const [hiddenFocusMaskIds, setHiddenFocusMaskIds] = createSignal(new Set())
  let focusMaskCanvasRef = null
  let maskSessionSizes = new WeakMap()
  let polygonAnchor = null
  let maskLayerCanvasRef = null
  let strokeCanvas = null
  const [peekMask, setPeekMask] = createSignal(false)
  const [toolbarPosition, setToolbarPosition] = createSignal(null)
  const [copyDialogOpen, setCopyDialogOpen] = createSignal(false)
  const [colorPanelOpen, setColorPanelOpen] = createSignal(false)
  const [shortcutsPanelOpen, setShortcutsPanelOpen] = createSignal(false)
  const [capturingShortcutAction, setCapturingShortcutAction] = createSignal(null)
  const [isFullscreen, setIsFullscreen] = createSignal(false)
  let viewerRootRef = null
  let colorPopoverRef = null
  let colorBtnRef = null
  let shortcutsPopoverRef = null
  let shortcutsBtnRef = null
  const [colorSettings, setColorSettings] = createSignal(loadSavedColorSettings())
  const [appearanceSettings, setAppearanceSettings] = createSignal(loadSavedAppearanceSettings())
  const [headPreview, setHeadPreview] = createSignal(null)
  const [maskOverlapSettings, setMaskOverlapSettings] = createSignal(loadMaskOverlapSettings())
  const [maskRulesOpen, setMaskRulesOpen] = createSignal(false)
  const [newPairA, setNewPairA] = createSignal('')
  const [newPairB, setNewPairB] = createSignal('')
  const [copyFrameCount, setCopyFrameCount] = createSignal(5)
  const [skipDuplicateCopy, setSkipDuplicateCopy] = createSignal(true)
  const [mutationCount, setMutationCount] = createSignal(0)
  const [copyNotice, setCopyNotice] = createSignal(null)
  const [copiedBoxes, setCopiedBoxes] = createSignal([])

  createEffect(() => {
    const notice = copyNotice()
    if (!notice) return
    const timer = setTimeout(
      () => setCopyNotice((cur) => (cur === notice ? null : cur)),
      notice.type === 'error' ? 5000 : 3000,
    )
    onCleanup(() => clearTimeout(timer))
  })
  const [drawMode, setDrawMode] = createSignal(false)
  const [marqueeMode, setMarqueeMode] = createSignal(false)
  const [maskTool, setMaskTool] = createSignal(null) // null | 'brush' | 'eraser' | 'poly_add' | 'poly_sub'
  const [maskPolyPoints, setMaskPolyPoints] = createSignal([])
  const [brushSize, setBrushSize] = createSignal(16)
  const [brushShape, setBrushShape] = createSignal('circle') // 'circle' | 'square'
  const [isMaskPainting, setIsMaskPainting] = createSignal(false)
  let activeMaskPaintCleanup = null
  let activeMaskPaintState = null
  const [selectedDrawLabel, setSelectedDrawLabel] = createSignal('')
  const [drawDraft, setDrawDraft] = createSignal(null)
  const [resizeDraft, setResizeDraft] = createSignal(null)
  const [marqueeDraft, setMarqueeDraft] = createSignal(null)
  const [cursorImagePos, setCursorImagePos] = createSignal(null)
  const [spacePanning, setSpacePanning] = createSignal(false)
  const [isPanning, setIsPanning] = createSignal(false)
  const [shortcuts, setShortcuts] = createSignal(loadImageViewShortcuts())
  const [autoSaveMinutes, setAutoSaveMinutes] = createSignal(loadImageViewAutoSaveMinutes())
  const [syncedRevision, setSyncedRevision] = createSignal(0)
  const [syncBusy, setSyncBusy] = createSignal(false)
  const [pendingBoxesByKey, setPendingBoxesByKey] = createSignal({})
  const [undoStack, setUndoStack] = createSignal([])
  const [redoStack, setRedoStack] = createSignal([])
  let localBoxSeq = 0
  function createLocalBox(fields) {
    localBoxSeq += 1
    const { serverShapeId: _sid, serverPayload: _sp, localId: _lid, ...rest } = fields
    return {
      ...rest,
      localId: `local-${Date.now()}-${localBoxSeq}`,
    }
  }
  const imageByAnnotationKey = new Map()
  for (const img of props.source.images || []) {
    const k = img.key
    if (!imageByAnnotationKey.has(k)) {
      imageByAnnotationKey.set(k, img)
    }
  }
  const syncedBoxesById = new Map()
  const syncedBoxesByKey = new Map()
  const dirtyImageKeys = new Set()
  function setSyncedBox(shapeId, entry) {
    syncedBoxesById.set(shapeId, entry)
    let keyMap = syncedBoxesByKey.get(entry.imageKey)
    if (!keyMap) {
      keyMap = new Map()
      syncedBoxesByKey.set(entry.imageKey, keyMap)
    }
    keyMap.set(shapeId, entry)
  }
  function deleteSyncedBox(shapeId) {
    const existing = syncedBoxesById.get(shapeId)
    if (!existing) return
    syncedBoxesById.delete(shapeId)
    const keyMap = syncedBoxesByKey.get(existing.imageKey)
    if (keyMap) {
      keyMap.delete(shapeId)
      if (keyMap.size === 0) syncedBoxesByKey.delete(existing.imageKey)
    }
  }
  function rebuildSyncedBoxesFromAnnotations(anns) {
    syncedBoxesById.clear()
    syncedBoxesByKey.clear()
    dirtyImageKeys.clear()
    for (const [key, ann] of Object.entries(anns?.images || {})) {
      const matchedImg =
        imageByAnnotationKey.get(key) ??
        (props.source.images || []).find(
          (candidate) => findAnnotationKey(candidate, anns.images, anns.lookupById, anns.lookupByName) === key,
        )
      if (matchedImg && !imageByAnnotationKey.has(key)) {
        imageByAnnotationKey.set(key, matchedImg)
      }
      for (const box of ann?.boxes || []) {
        if (Number.isInteger(box?.serverShapeId)) {
          setSyncedBox(box.serverShapeId, {
            imageKey: key,
            image: matchedImg ?? { id: key, key, name: key, width: ann.width || 0, height: ann.height || 0 },
            box: { ...box },
          })
        }
      }
    }
  }
  rebuildSyncedBoxesFromAnnotations(props.source.annotations)

  function updateAnnotationsInPlace(nextAnnotations) {
    if (!nextAnnotations) return
    exitMaskEditMode()
    cancelActiveResize()
    cancelActiveMarquee()
    batch(() => {
      setSelectedBoxIndices([])
      setHoveredBoxIndex(null)
      setUndoStack([])
      setRedoStack([])
      setHasMaskAnnotations(props.source.supportsMask === true || containsMask(nextAnnotations))
      setViewerAnnotations(nextAnnotations)
      rebuildSyncedBoxesFromAnnotations(nextAnnotations)
      setSyncedRevision((r) => r + 1)
      setCopyNotice({
        type: 'info',
        text: 'Đã cập nhật annotation mới từ CVAT.',
      })
    })
  }
  let pendingFocusZoom = null
  let focusRetryToken = 0

  function getAnnotationForImage(targetImage, anns = viewerAnnotations()) {
    if (!targetImage) return null
    if (anns.images[targetImage.key]) return anns.images[targetImage.key]
    const foundKey = findAnnotationKey(targetImage, anns.images, anns.lookupById, anns.lookupByName)
    return foundKey ? anns.images[foundKey] : null
  }

  function applyFocusZoomForTarget(target, targetImage) {
    if (disposed || !viewerStage || !target || !targetImage) return false
    const boundsRect = refreshStageRect()
    if (!boundsRect || boundsRect.width <= 0 || boundsRect.height <= 0) return false
    const b = target.bounds
    if (!b) return true

    const ann = getAnnotationForImage(targetImage)
    const viewW = ann && ann.width ? ann.width : (targetImage.width || 0)
    const viewH = ann && ann.height ? ann.height : (targetImage.height || 0)
    const imgW = targetImage.width || viewW
    const imgH = targetImage.height || viewH
    if (imgW <= 0 || imgH <= 0) return false

    const ratioX = viewW > 0 ? imgW / viewW : 1
    const ratioY = viewH > 0 ? imgH / viewH : 1

    const boxW = Math.max(1, (b.xbr - b.xtl) * ratioX)
    const boxH = Math.max(1, (b.ybr - b.ytl) * ratioY)
    const maxDim = Math.max(boxW, boxH)
    const defaultPad = Math.max(24, Math.min(120, maxDim * 0.45))
    const pad = target.paddingPx != null ? Math.max(0, target.paddingPx) : defaultPad
    const regionW = Math.max(1, boxW + pad * 2)
    const regionH = Math.max(1, boxH + pad * 2)

    const fitScale = getFitState(imgW, imgH, viewerStage).scale
    lastFitScale = fitScale

    const targetScale = clamp(
      Math.min(boundsRect.width / regionW, boundsRect.height / regionH),
      Math.max(fitScale, MIN_ZOOM),
      Math.min(MAX_ZOOM, 12),
    )
    const centerX = ((b.xtl + b.xbr) / 2) * ratioX
    const centerY = ((b.ytl + b.ybr) / 2) * ratioY
    const panX = boundsRect.width / 2 - centerX * targetScale
    const panY = boundsRect.height / 2 - centerY * targetScale
    setViewerTx({ scale: targetScale, panX, panY })
    return true
  }

  function focusTarget(target) {
    if (!target) return false
    const list = viewerImages()
    if (!list.length) return false

    const frameIdNum = Number(target.frameId)
    const frameIdStr = String(target.frameId ?? '')
    let foundIndex = -1
    if (Number.isFinite(frameIdNum)) {
      foundIndex = list.findIndex((img) => Number(img.frameId) === frameIdNum)
    }
    if (foundIndex < 0 && frameIdStr) {
      foundIndex = list.findIndex((img) => String(img.id) === frameIdStr || String(img.key) === frameIdStr)
    }
    if (foundIndex < 0 && target.frameName) {
      const lowerName = String(target.frameName).toLowerCase()
      const baseName = lowerName.replace(/\\/g, '/').split('/').pop()
      foundIndex = list.findIndex((img) => {
        const candidate = String(img.name || '').toLowerCase()
        return candidate === lowerName || candidate.replace(/\\/g, '/').split('/').pop() === baseName
      })
    }
    if (foundIndex < 0) return false

    const targetImage = list[foundIndex]
    const ann = getAnnotationForImage(targetImage)
    const wantedIds = new Set((target.boxIds || []).filter((id) => Number.isInteger(id)))
    const matchedIndices = []
    if (ann && Array.isArray(ann.boxes) && wantedIds.size > 0) {
      ann.boxes.forEach((box, idx) => {
        if (Number.isInteger(box.serverShapeId) && wantedIds.has(box.serverShapeId)) {
          matchedIndices.push(idx)
        }
      })
    }

    const token = ++focusRetryToken
    pendingFocusZoom = { target, imageId: targetImage.id, token }
    const hasMaskOverlay = Array.isArray(target.maskOverlay) && target.maskOverlay.length > 0

    batch(() => {
      cancelActiveResize()
      cancelActiveMarquee()
      setShowBoxes(!hasMaskOverlay)
      setActiveFocusMask(hasMaskOverlay ? {
        imageId: targetImage.id,
        masks: target.maskOverlay,
        summaryLabel: target.summaryLabel || '',
      } : null)
      setHiddenFocusMaskIds(new Set())
      setDrawMode(false)
      setMarqueeMode(false)
      setHoveredBoxIndex(null)
      setViewerIndex(foundIndex)
      setDisplayedViewerIndex(foundIndex)
      setSelectedBoxIndices(matchedIndices)
    })

    const runApply = () => {
      if (disposed || token !== focusRetryToken) return false
      const currentList = viewerImages()
      const latestImg = currentList[foundIndex] || targetImage
      const applied = applyFocusZoomForTarget(target, latestImg)
      if (applied) {
        pendingFocusZoom = null
      }
      return applied
    }

    const appliedNow = runApply()
    if (!appliedNow) {
      let attempts = 0
      const retry = () => {
        if (disposed || token !== focusRetryToken || attempts++ > 30) return
        if (!runApply()) requestAnimationFrame(retry)
      }
      requestAnimationFrame(retry)
    } else {
      // Re-apply once layout finishes settling after switching from hidden tab
      requestAnimationFrame(() => {
        if (disposed || token !== focusRetryToken) return
        applyFocusZoomForTarget(target, viewerImages()[foundIndex] || targetImage)
      })
    }
    return true
  }

  const [issuesByFrame, setIssuesByFrame] = createSignal(new Map())
  const [showIssues, setShowIssues] = createSignal(
    (() => {
      try {
        return localStorage.getItem('viewer-show-issues') !== 'false'
      } catch {
        return true
      }
    })(),
  )
  const [hideResolvedIssues, setHideResolvedIssues] = createSignal(false)
  const [activeIssueId, setActiveIssueId] = createSignal(null)

  props.onRegisterApi?.({
    updateAnnotations: updateAnnotationsInPlace,
    focusTarget,
    setIssues: (next) => {
      setIssuesByFrame(next instanceof Map ? next : new Map())
      setActiveIssueId(null)
    },
    getEditState: () => ({
      count: dirtySummary().total,
      saving: syncBusy(),
      revision: viewerAnnotations(),
    }),
    savePendingChanges: () => syncPendingChanges(),
  })
  const [extractedUrls, setExtractedUrls] = createSignal({})
  const [displayedViewerIndex, setDisplayedViewerIndex] = createSignal(
    props.initialRouteState.index,
  )
  function getImageFrameKey(img) {
    if (!img) return null
    if (img.frameId != null && Number.isFinite(Number(img.frameId))) return String(img.frameId)
    if (img.frame != null && Number.isFinite(Number(img.frame))) return String(img.frame)
    if (img.id != null && /^\d+$/.test(String(img.id).trim())) return String(img.id).trim()
    if (img.name) {
      const m = String(img.name).match(/(\d+)/)
      if (m) return m[1]
    }
    return null
  }
  function issuesForImage(image) {
    const key = getImageFrameKey(image)
    if (key == null) return []
    const map = issuesByFrame()
    const items = map.get(key) || map.get(Number(key))
    if (!Array.isArray(items)) return []
    return hideResolvedIssues() ? items.filter((issue) => !issue.resolved) : items
  }

  const currentFrameIssues = createMemo(() => issuesForImage(viewerImages()[displayedViewerIndex()]))
  const issueFrameIndices = createMemo(() => {
    if (!issuesByFrame().size) return []
    const indices = []
    viewerImages().forEach((image, index) => {
      if (issuesForImage(image).length) indices.push(index)
    })
    return indices
  })
  const hasPreviousIssue = () => issueFrameIndices()[0] < viewerIndex()
  const hasNextIssue = () => issueFrameIndices().at(-1) > viewerIndex()

  function updateIssueVisibility(visible) {
    setShowIssues(visible)
    if (!visible) setActiveIssueId(null)
    try { localStorage.setItem('viewer-show-issues', String(visible)) } catch { /* optional */ }
  }

  function jumpToIssueFrame(direction) {
    const indices = issueFrameIndices()
    if (!indices.length) return
    const cur = viewerIndex()
    // The main toolbar wraps. The side panel disables its arrows at the ends.
    const target = direction === 'prev'
      ? indices.findLast((index) => index < cur) ?? indices.at(-1)
      : indices.find((index) => index > cur) ?? indices[0]
    goToImage(target)
    setActiveIssueId(null)
    if (!showIssues()) updateIssueVisibility(true)
  }

  const [image1Url, setImage1Url] = createSignal('')
  const [image2Url, setImage2Url] = createSignal('')
  const [activeBuffer, setActiveBuffer] = createSignal(1) // 1 or 2
  const [paintRevision, setPaintRevision] = createSignal(0)
  const decodedUrls = new Set()
  const decodedImages = new Map()
  const [imageError, setImageError] = createSignal('')
  const [retry, setRetry] = createSignal(0)
  const requests = new Map()
  const decodePromises = new Map()
  const paintedUrls = new Set()
  const paintPromises = new Map()

  function activatePaintedBuffer(buffer, url) {
    if (!paintedUrls.has(url)) return
    const bufferUrl = buffer === 1 ? image1Url() : image2Url()
    if (bufferUrl !== url || extractedUrls()[viewerIndex()] !== url) return

    setDisplayedViewerIndex(viewerIndex())
    setActiveBuffer(buffer)
  }

  function prePaintBuffer(buffer, url) {
    if (!url) return
    if (paintedUrls.has(url)) {
      activatePaintedBuffer(buffer, url)
      return
    }
    if (decodedUrls.has(url)) {
      paintedUrls.add(url)
      activatePaintedBuffer(buffer, url)
      // The first decoded frame may already be active. Refresh its loading indicator too.
      setPaintRevision((revision) => revision + 1)
      return
    }
    if (paintPromises.has(url)) return

    const paintPromise = new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    })
      .then(() => {
        paintedUrls.add(url)
        activatePaintedBuffer(buffer, url)
        setPaintRevision((revision) => revision + 1)
      })
      .finally(() => paintPromises.delete(url))

    paintPromises.set(url, paintPromise)
  }

  const displayedImage = () => {
    const list = viewerImages()
    if (list.length === 0) return null
    return list[Math.min(Math.max(displayedViewerIndex(), 0), list.length - 1)]
  }

  const displayedFrameName = () => {
    const image = displayedImage()
    return image?.frameId ?? displayedViewerIndex() + 1
  }

  const displayedFileName = () => displayedImage()?.name.replace(/\\/g, '/').split('/').pop() || ''

  const visibleFocusMask = () => {
    const maskState = activeFocusMask()
    const img = displayedImage()
    if (!maskState || !img || img.id !== maskState.imageId) return null
    return maskState
  }

  const currentVisibleMaskBoxes = createMemo(() => {
    if (!showBoxes() || visibleFocusMask()) return []
    const boxes = currentBoxes()
    if (!boxes.length) return []
    return boxes.filter((box) => box.shapeType === 'mask' && !isBoxHidden(box))
  })

  function getShapeDisplayColor(box, index = 0) {
    if (!box) return '#3b82f6'
    const mode = appearanceSettings().colorBy
    if (mode === 'instance') {
      const seed = Number.isInteger(box.serverShapeId) ? box.serverShapeId : (box.localId ?? `idx-${index}`)
      return hashToPaletteColor(seed)
    }
    if (mode === 'group') {
      const g = box.group ?? box.serverPayload?.group
      if (!g) return '#94a3b8'
      return hashToPaletteColor(`g-${g}`)
    }
    return getLabelColor(box.label)
  }

  let maskCanvasHasPixels = false

  function renderMaskCanvasWithLivePaint(overrideState = activeMaskPaintState) {
    const canvas = maskLayerCanvasRef
    if (!canvas) return
    const masks = currentVisibleMaskBoxes()
    const hasLivePaint = Boolean(overrideState?.buffer)
    if (masks.length === 0 && !hasLivePaint) {
      if (!maskCanvasHasPixels) return
      const context = canvas.getContext?.('2d')
      if (context && canvas.width > 0 && canvas.height > 0) {
        context.clearRect(0, 0, canvas.width, canvas.height)
      }
      maskCanvasHasPixels = false
      return
    }
    const img = displayedImage()
    if (!img) return
    const width = Math.max(1, Math.round(img.width || 0))
    const height = Math.max(1, Math.round(img.height || 0))
    if (width <= 1 && height <= 1) return
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    const context = canvas.getContext?.('2d')
    if (!context) return
    context.clearRect(0, 0, width, height)
    maskCanvasHasPixels = true

    const { opacity, selectedOpacity } = appearanceSettings()
    const allBoxes = currentBoxes()
    const selSet = new Set(selectedBoxIndices())
    const editingBox = overrideState?.targetBox ?? (peekMask() ? selectedBox() : null)
    for (let i = 0; i < masks.length; i++) {
      const box = masks[i]
      if (editingBox && (box === editingBox || (Number.isInteger(editingBox.serverShapeId) && box.serverShapeId === editingBox.serverShapeId) || (editingBox.localId && box.localId === editingBox.localId))) {
        continue
      }
      if (!box.maskRle?.length) continue
      const boxIdx = allBoxes.indexOf(box)
      const isSel = boxIdx >= 0 && selSet.has(boxIdx)
      const alpha = Math.max(0, Math.min(1, (isSel ? selectedOpacity : opacity) / 100))
      if (alpha <= 0) continue
      const spans = getMaskSpans(
        { id: String(box.serverShapeId ?? i), label: box.label, xtl: box.xtl, ytl: box.ytl, xbr: box.xbr, ybr: box.ybr, maskRle: box.maskRle },
        { width, height },
      )
      if (!spans.length) continue
      context.save()
      context.globalAlpha = alpha
      context.fillStyle = getShapeDisplayColor(box, boxIdx >= 0 ? boxIdx : i)
      context.beginPath()
      for (let s = 0; s < spans.length; s++) {
        const span = spans[s]
        context.rect(span.x1, span.y, span.x2 - span.x1, 1)
      }
      context.fill()
      context.restore()
    }

  }

  // The rest of the scene stays on the base canvas. Coalesce only the dirty rectangle
  // on the active layer, while recording every mouse sample in the binary buffer.
  function queueStrokePreview(state, rect) {
    const pending = state.bounds
    state.bounds = pending ? {
      minX: Math.min(pending.minX, rect.minX), minY: Math.min(pending.minY, rect.minY),
      maxX: Math.max(pending.maxX, rect.maxX), maxY: Math.max(pending.maxY, rect.maxY),
    } : rect
    if (state.previewFrame != null) return
    state.previewFrame = requestAnimationFrame(() => {
      state.previewFrame = null
      if (state !== activeMaskPaintState || !strokeCanvas) return
      const { minX, minY, maxX, maxY } = state.bounds
      state.bounds = null
      const ctx = strokeCanvas.getContext('2d')
      if (!ctx) return
      const width = maxX - minX + 1
      const height = maxY - minY + 1
      if (width < 1 || height < 1) return
      const patch = ctx.createImageData(width, height)
      const hex = (state.color || '#3b82f6').replace('#', '')
      const rgb = parseInt(hex.length === 3 ? [...hex].map(c => c + c).join('') : hex, 16)
      const alpha = Math.round(appearanceSettings().selectedOpacity * 2.55)
      for (let y = 0; y < height; y++) {
        const row = (minY + y) * state.width + minX
        for (let x = 0; x < width; x++) {
          if (!state.buffer[row + x]) continue
          const offset = (y * width + x) * 4
          patch.data[offset] = rgb >> 16 & 255
          patch.data[offset + 1] = rgb >> 8 & 255
          patch.data[offset + 2] = rgb & 255
          patch.data[offset + 3] = alpha
        }
      }
      ctx.putImageData(patch, minX, minY)
    })
  }

  function cancelActiveMaskPaint() {
    if (activeMaskPaintState?.previewFrame != null) cancelAnimationFrame(activeMaskPaintState.previewFrame)
    if (activeMaskPaintCleanup) {
      activeMaskPaintCleanup()
      activeMaskPaintCleanup = null
    }
    activeMaskPaintState = null
    setIsMaskPainting(false)
  }

  function clearMaskPolyDraft() {
    polygonAnchor = null
    setMaskPolyPoints([])
  }

  function finishMask(keepDrawing = false) {
    if (isMaskPainting() || editBusy()) return
    if (maskPolyPoints().length) {
      if (maskPolyPoints().length < 3) {
        setCopyNotice({ type: 'info', text: 'Cần ít nhất 3 đỉnh. Esc để bỏ polygon.' })
        return
      }
      if (!commitMaskPolygonDraft() || !keepDrawing) return
    }
    setPeekMask(false)
    setSelectedBoxIndices([])
    if (keepDrawing) {
      maskSessionSizes = new WeakMap()
      setMaskTool('brush')
      setCopyNotice({ type: 'info', text: 'Sẵn sàng vẽ mask mới. Ctrl+S để lưu các thay đổi.' })
    } else exitMaskEditMode()
  }

  function moveMaskToolbar(event) {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const bar = handle.parentElement
    const parent = bar.offsetParent
    if (!parent) return
    const bounds = parent.getBoundingClientRect()
    const start = bar.getBoundingClientRect()
    const dx = event.clientX - start.left
    const dy = event.clientY - start.top
    handle.setPointerCapture(event.pointerId)
    handle.onpointermove = e => {
      setToolbarPosition({
        left: clamp(e.clientX - bounds.left - dx, 0, Math.max(0, bounds.width - start.width)) + 'px',
        top: clamp(e.clientY - bounds.top - dy, 0, Math.max(0, bounds.height - start.height)) + 'px',
        transform: 'none',
      })
    }
    handle.onlostpointercapture = () => { handle.onpointermove = null }
  }

  function exitMaskEditMode() {
    maskSessionSizes = new WeakMap()
    setPeekMask(false)
    cancelActiveMaskPaint()
    clearMaskPolyDraft()
    setMaskTool(null)
    setMaskRulesOpen(false)
    setHeadPreview(null)
    setCursorImagePos(null)
  }

  function previewFrameHeads() {
    setHeadPreview(null)
    const image = displayedImage()
    const width = Math.round(image?.width || 0)
    const height = Math.round(image?.height || 0)
    if (!width || !height || !canResizeBox() || isFrameLockedByJob() || editBusy() ||
        isMaskPainting() || maskPolyPoints().length) return
    const imageKey = currentImageKey()
    const masks = currentVisibleMaskBoxes()
    const updates = []
    const review = { reasons: [] }
    const cfg = maskOverlapSettings()
    for (const beforeBox of masks) {
      if (beforeBox.label?.trim().toLowerCase() !== 'head' || protectedMask(beforeBox) ||
          !validMask(beforeBox, width, height)) continue
      const buffer = expandMaskToFrameBuffer(beforeBox, width, height)
      const removed = fitHeadBuffer(buffer, width, height, masks, cfg.maxCutPercent, beforeBox, review)
      if (!removed) continue
      const encoded = encodeGridToMaskRle(buffer, width, height, 0, 0)
      if (encoded) updates.push({ imageKey, image, beforeBox, afterBox: { ...beforeBox, ...encoded }, removed })
    }
    if (!updates.length) {
      setCopyNotice({ type: 'info', text: review.reasons[0] || 'Không có đầu cần cắt hoặc chưa ghép được người rõ ràng.' })
      return
    }
    setHeadPreview({ image, masks, cfg, updates, job: workingJobId(), skipped: review.reasons.length })
  }

  function applyFrameHeads() {
    const plan = headPreview()
    setHeadPreview(null)
    if (!plan || plan.image !== displayedImage() || plan.job !== workingJobId() ||
        isFrameLockedByJob() || !canResizeBox() || editBusy() || isMaskPainting() || maskPolyPoints().length ||
        plan.cfg !== maskOverlapSettings() || plan.masks !== currentVisibleMaskBoxes() ||
        plan.updates.some(u => protectedMask(u.beforeBox) || u.imageKey !== currentImageKey())) {
      setCopyNotice({ type: 'info', text: 'Frame hoặc mask đã thay đổi. Hãy xem trước lại.' })
      return
    }
    const updates = plan.updates
    batch(() => {
      for (const u of updates) replaceBoxInAnnotations(u.imageKey, u.beforeBox, u.afterBox)
      pushHistory({ kind: 'batch', label: 'Cắt đầu theo người', creates: [], updates, deletes: [], navigateIndex: displayedViewerIndex() })
    })
    setCopyNotice({ type: 'success', text: `Đã cắt ${updates.length} mask đầu. Ctrl+Z để hoàn tác, Ctrl+S để lưu.` })
  }

  function commitMaskBufferEdit({ buffer, width, height, targetBox, image, imageKey, targetIndex, value, actionName }) {
    const overlapCfg = maskOverlapSettings()
    const frameMasks = currentVisibleMaskBoxes()
    if (editBusy() || isFrameLockedByJob() || !canEditMask() || visibleFocusMask() || image !== displayedImage() ||
        imageKey !== currentImageKey() || targetIndex !== displayedViewerIndex() ||
        (targetBox && (!canResizeBox() || protectedMask(targetBox) || isBoxHidden(targetBox) ||
          !currentBoxes().includes(targetBox) || !validMask(targetBox, width, height)))) {
      setCopyNotice({ type: 'info', text: 'Không thể sửa mask bị khóa, ẩn, thiếu dữ liệu hoặc đã thay đổi.' })
      return false
    }
    if (targetBox && value === 1) {
      const pixelsBefore = targetBox.maskRle.reduce((count, run, i) => i % 2 ? count + run : count, 0)
      if (buffer.reduce((count, v) => count + v, 0) === pixelsBefore) return false
    }
    const activeLabel = targetBox ? targetBox.label : (activeLabelOption()?.name || '')
    const fitting = overlapCfg.fitHead && activeLabel.trim().toLowerCase() === 'head'
    const review = { reasons: [] }
    let trimmed = 0
    let clippedPixels = 0
    let cutResult = { cuts: [], skipped: [] }
    // Never chain head fitting and a second overlap operation, even on an ambiguous match.
    if (value === 1 && fitting) {
      trimmed = fitHeadBuffer(buffer, width, height, frameMasks, overlapCfg.maxCutPercent, targetBox, review)
    } else if (value === 1 && overlapCfg.mode === 'clip_new') {
      clippedPixels = clipBufferAgainstOtherMasks(buffer, width, height, activeLabel, targetBox, frameMasks, overlapCfg, review)
    } else if (value === 1 && canResizeBox() && overlapCfg.mode === 'cut_others') {
      cutResult = computeCutsForOtherMasks(buffer, width, height, activeLabel, targetBox, frameMasks, overlapCfg, maskSessionSizes)
    }

    const encoded = encodeGridToMaskRle(buffer, width, height, 0, 0)
    const frameLabel = image.frameId ?? targetIndex + 1
    const extraNote = [
      ...review.reasons,
      trimmed ? `cắt đầu ${trimmed} px` : '',
      clippedPixels > 0 ? `tách biên ${clippedPixels.toLocaleString()} px` : '',
      cutResult.cuts.length > 0 ? `cắt đè ${cutResult.cuts.length} mask` : '',
      cutResult.skipped.length > 0 ? `bỏ qua ${cutResult.skipped.length} mask` : '',
    ].filter(Boolean).join(', ')
    const suffix = extraNote ? ` (${extraNote}; Ctrl+S để lưu).` : ' (Ctrl+S để lưu).'

    const batchUpdates = cutResult.cuts.map((c) => ({
      imageKey,
      image,
      beforeBox: c.targetBox,
      afterBox: c.nextBox,
    }))

    if (targetBox) {
      if (!encoded) {
        setCopyNotice({ type: 'info', text: 'Đã giữ mask vì vùng còn lại rỗng. Dùng nút Xóa nếu muốn xóa đối tượng.' })
        return false
      }
      const nextBox = {
        ...targetBox,
        shapeType: 'mask',
        xtl: encoded.xtl,
        ytl: encoded.ytl,
        xbr: encoded.xbr,
        ybr: encoded.ybr,
        maskRle: encoded.maskRle,
      }
      replaceBoxInAnnotations(imageKey, targetBox, nextBox)
      for (const u of batchUpdates) {
        replaceBoxInAnnotations(u.imageKey, u.beforeBox, u.afterBox)
      }
      if (batchUpdates.length > 0) {
        pushHistory({
          kind: 'batch',
          label: `${actionName} mask "${targetBox.label}" & cắt ${batchUpdates.length} mask`,
          creates: [],
          updates: [
            { imageKey, image, beforeBox: targetBox, afterBox: nextBox },
            ...batchUpdates,
          ],
          deletes: [],
          navigateIndex: targetIndex,
        })
      } else {
        pushHistory({
          kind: 'update',
          label: `${actionName} mask "${targetBox.label}" (Frame ${frameLabel})`,
          image,
          imageKey,
          beforeBox: targetBox,
          afterBox: nextBox,
          navigateIndex: targetIndex,
        })
      }
      setCopyNotice({
        type: review.reasons.length || cutResult.skipped.length > 0 ? 'info' : 'success',
        text: `Đã cập nhật mask "${targetBox.label}" trên Frame ${frameLabel}${suffix}`,
      })
      return true
    }

    if (encoded) {
      const labelOpt = activeLabelOption()
      if (!labelOpt) return false
      const newMask = createLocalBox({
        label: labelOpt.name,
        labelId: labelOpt.id,
        shapeType: 'mask',
        maskRle: encoded.maskRle,
        xtl: encoded.xtl,
        ytl: encoded.ytl,
        xbr: encoded.xbr,
        ybr: encoded.ybr,
        occluded: false,
        zOrder: 0,
        group: 0,
        source: 'manual',
      })
      appendBoxesToAnnotations([{ key: imageKey, box: newMask }])
      for (const u of batchUpdates) {
        replaceBoxInAnnotations(u.imageKey, u.beforeBox, u.afterBox)
      }
      if (batchUpdates.length > 0) {
        pushHistory({
          kind: 'batch',
          label: `${actionName} mask "${labelOpt.name}" & cắt ${batchUpdates.length} mask`,
          creates: [{ imageKey, image, box: newMask }],
          updates: batchUpdates,
          deletes: [],
          navigateIndex: targetIndex,
        })
      } else {
        pushHistory({
          kind: 'create',
          label: `${actionName} mask "${labelOpt.name}" (Frame ${frameLabel})`,
          items: [{ imageKey, image, box: newMask }],
          navigateIndex: targetIndex,
        })
      }
      const nextList = findAnnotationForImage(image, viewerAnnotations())?.boxes || []
      const newIdx = nextList.findIndex((b) => b.localId === newMask.localId)
      if (newIdx >= 0) setSelectedBoxIndices([newIdx])
      setCopyNotice({
        type: review.reasons.length || cutResult.skipped.length > 0 ? 'info' : 'success',
        text: `Đã vẽ mask "${labelOpt.name}" trên Frame ${frameLabel}${suffix}`,
      })
      return true
    }

    if (clippedPixels > 0) {
      setCopyNotice({
        type: 'info',
        text: `Trùng hoàn toàn (${clippedPixels.toLocaleString()} px).`,
      })
    }
    return false
  }

  function commitMaskPolygonDraft() {
    const pts = maskPolyPoints()
    const tool = maskTool()
    if (!polygonAnchor || polygonAnchor.image !== displayedImage() || polygonAnchor.target !== selectedBox() ||
        polygonAnchor.job !== workingJobId() || editBusy()) {
      clearMaskPolyDraft()
      setCopyNotice({ type: 'info', text: 'Đã dừng polygon vì frame hoặc đối tượng thay đổi.' })
      return false
    }
    if ((tool !== 'poly_add' && tool !== 'poly_sub') || pts.length < 3) return false
    const img = displayedImage()
    const imgW = Math.round(img?.width || 0)
    const imgH = Math.round(img?.height || 0)
    if (!img || imgW <= 0 || imgH <= 0) return false

    const sel = selectedBox()
    const targetMask = sel && sel.shapeType === 'mask' ? sel : null
    if (tool === 'poly_sub' && !targetMask) {
      setCopyNotice({ type: 'info', text: 'Hãy chọn 1 mask trước khi trừ vùng bằng Polygon.' })
      clearMaskPolyDraft()
      return false
    }
    const imageKey = resolveAnnotationKey(img, viewerAnnotations()) ?? img.key
    const targetIndex = displayedViewerIndex()
    const buffer = targetMask
      ? expandMaskToFrameBuffer(targetMask, imgW, imgH)
      : new Uint8Array(imgW * imgH)
    const value = tool === 'poly_sub' ? 0 : 1
    const touched = rasterizePolygonToBuffer(buffer, imgW, imgH, pts, value)
    clearMaskPolyDraft()
    if (!touched) {
      setCopyNotice({ type: 'info', text: 'Vùng polygon vừa vẽ không nằm trong ảnh.' })
      return false
    }
    return commitMaskBufferEdit({
      buffer,
      width: imgW,
      height: imgH,
      targetBox: targetMask,
      image: img,
      imageKey,
      targetIndex,
      value,
      actionName: value === 1 ? 'polygon +' : 'polygon −',
    })
  }

  onCleanup(() => cancelActiveMaskPaint())

  // Local edits cannot enable a new tool. Recheck only on external reload.
  function containsMask(anns) {
    const images = anns?.images
    if (!images) return false
    for (const key in images) {
      const boxes = images[key]?.boxes
      if (!boxes) continue
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i]?.shapeType === 'mask') return true
      }
    }
    return false
  }
  const [hasMaskAnnotations, setHasMaskAnnotations] = createSignal(
    props.source.supportsMask ?? containsMask(props.source.annotations),
  )
  const canEditMask = () => canDrawBox() && (props.source.supportsMask === true || hasMaskAnnotations())

  function toggleMaskTool(tool) {
    if (!canEditMask() || isFrameLockedByJob() || editBusy()) return
    setPeekMask(false)
    if (maskTool() === tool) return
    if (maskPolyPoints().length) {
      setCopyNotice({ type: 'info', text: 'Nhấn N để khép polygon hoặc Esc để bỏ trước khi đổi công cụ.' })
      return
    }
    cancelActiveDraw()
    cancelActiveMarquee()
    cancelActiveMaskPaint()
    clearMaskPolyDraft()
    setDrawMode(false)
    setMarqueeMode(false)
    setMaskTool(tool)
    if (!showBoxes()) setShowBoxes(true)
    const sel = selectedBox()
    if ((tool === 'eraser' || tool === 'poly_sub') && (!sel || sel.shapeType !== 'mask')) {
      setCopyNotice({ type: 'info', text: 'Chọn 1 mask trên ảnh rồi dùng tẩy / polygon trừ.' })
    } else if (tool === 'brush') {
      const msg = sel && sel.shapeType === 'mask'
        ? `Đang sửa mask "${sel.label}" · Kéo cọ tô, [ ] đổi cỡ cọ, Shift+DblClick để sửa nhanh.`
        : `Đang vẽ mask mới "${activeLabelOption()?.name || ''}" · Kéo cọ tô, [ ] đổi cỡ cọ.`
      setCopyNotice({ type: 'info', text: msg })
    } else if (tool === 'poly_add') {
      const msg = sel && sel.shapeType === 'mask'
        ? `Polygon + trên "${sel.label}" · Click đặt đỉnh, Enter/DblClick/click điểm đầu để khép.`
        : `Polygon + mask mới "${activeLabelOption()?.name || ''}" · Click đặt đỉnh, Enter/DblClick/click điểm đầu để khép.`
      setCopyNotice({ type: 'info', text: msg })
    } else if (tool === 'poly_sub') {
      setCopyNotice({ type: 'info', text: `Polygon − trừ khỏi "${sel.label}" · Click đặt đỉnh, Enter/DblClick để cắt.` })
    }
  }

  createEffect(() => {
    currentVisibleMaskBoxes()
    displayedImage()
    appearanceSettings()
    selectedBoxIndices()
    peekMask()
    isMaskPainting()
    renderMaskCanvasWithLivePaint(activeMaskPaintState)
  })

  // Render active focus mask overlay (e.g. when opened from DPM/SSEG Preview)
  createEffect(() => {
    const maskState = visibleFocusMask()
    const hidden = hiddenFocusMaskIds()
    const img = displayedImage()
    const canvas = focusMaskCanvasRef
    if (!maskState || !img || !canvas) return
    const width = Math.max(1, Math.round(img.width || 0))
    const height = Math.max(1, Math.round(img.height || 0))
    if (width <= 1 && height <= 1) return
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext?.('2d')
    if (!context) return
    context.clearRect(0, 0, width, height)
    for (let i = maskState.masks.length - 1; i >= 0; i--) {
      const item = maskState.masks[i]
      if (!item || hidden.has(item.id)) continue
      const spans = getMaskSpans(item, { width, height })
      if (!spans.length) continue
      if (item.hatched) {
        const hatchPath = new Path2D()
        for (const span of spans) hatchPath.rect(span.x1, span.y, span.x2 - span.x1, 1)
        context.save()
        context.clip(hatchPath)
        context.strokeStyle = 'rgba(255,255,255,0.95)'
        context.lineWidth = Math.max(1.5, width / 1200)
        const spacing = Math.max(8, width / 160)
        for (let x = -height; x < width + height; x += spacing) {
          context.beginPath()
          context.moveTo(x, 0)
          context.lineTo(x + height, height)
          context.stroke()
        }
        context.restore()
      } else {
        context.save()
        context.globalAlpha = 0.5
        context.fillStyle = item.color || '#f59e0b'
        for (const span of spans) context.fillRect(span.x1, span.y, span.x2 - span.x1, 1)
        context.restore()
      }
    }
  })

  createEffect(() => {
    const url = extractedUrls()[viewerIndex()]
    if (!url) return

    const currentActive = activeBuffer()
    const activeUrl = currentActive === 1 ? image1Url() : image2Url()

    // If the target URL is already loaded and active, we just sync displayedViewerIndex immediately
    if (url === activeUrl) {
      setDisplayedViewerIndex(viewerIndex())
      return
    }

    const inactiveUrl = currentActive === 1 ? image2Url() : image1Url()

    if (url === inactiveUrl) {
      activatePaintedBuffer(currentActive === 1 ? 2 : 1, url)
      return
    }

    // If the active buffer is empty (initial load), load directly into it
    if (currentActive === 1 && !image1Url()) {
      setImage1Url(url)
      setDisplayedViewerIndex(viewerIndex()) // sync immediately for first load
      return
    }
    if (currentActive === 2 && !image2Url()) {
      setImage2Url(url)
      setDisplayedViewerIndex(viewerIndex()) // sync immediately for first load
      return
    }

    // Otherwise, load into the inactive buffer to prevent flash
    if (currentActive === 1) {
      setImage2Url(url)
    } else {
      setImage1Url(url)
    }
  })

  function preDecodeUrl(url) {
    if (decodedUrls.has(url)) return Promise.resolve()
    if (decodePromises.has(url)) return decodePromises.get(url)

    const img = new Image()
    decodedImages.set(url, img)
    img.src = url
    const decodePromise = (
      img.decode
        ? img.decode()
        : new Promise((resolve, reject) => {
            img.onload = resolve
            img.onerror = reject
          })
    )
      .then(() => decodedUrls.add(url))
      .catch((error) => { decodedImages.delete(url); throw error })
      .finally(() => decodePromises.delete(url))

    decodePromises.set(url, decodePromise)
    return decodePromise
  }

  let searchInput
  let viewerStage = null
  let cachedStageRect = null
  let viewerDrag = null
  let viewerTouch = null
  let activeDrawCleanup = null
  let activeResizeCleanup = null
  let activeMarqueeCleanup = null
  let suppressNextContextMenu = false
  let mutationQueue = Promise.resolve()
  let lastFitScale = 1
  let disposed = false

  function cancelActiveDraw() {
    if (activeDrawCleanup) {
      activeDrawCleanup()
      activeDrawCleanup = null
    }
    setDrawDraft(null)
  }

  function cancelActiveResize() {
    if (activeResizeCleanup) {
      activeResizeCleanup()
      activeResizeCleanup = null
    }
    setResizeDraft(null)
    if (!viewerDrag) document.body.style.cursor = ''
  }

  function cancelActiveMarquee() {
    if (activeMarqueeCleanup) {
      activeMarqueeCleanup()
      activeMarqueeCleanup = null
    }
    setMarqueeDraft(null)
  }

  const activeImage = () => {
    const list = viewerImages()
    if (list.length === 0) return null
    return list[Math.min(Math.max(viewerIndex(), 0), list.length - 1)]
  }

  let lastIndex = props.initialRouteState.index
  let direction = 1
  const lruExtractedOrder = new Map() // idx -> estimated decoded bytes, ordered oldest -> newest
  const touchLruFrame = (idx, costBytes) => {
    lruExtractedOrder.delete(idx)
    lruExtractedOrder.set(idx, costBytes)
  }
  const releaseUrl = (url) => {
    decodedUrls.delete(url)
    decodedImages.delete(url)
    paintedUrls.delete(url)
    if (typeof url === 'string' && url.startsWith('blob:')) {
      URL.revokeObjectURL(url)
    }
  }

  onCleanup(() => {
    disposed = true
    cancelActiveDraw()
    cancelActiveResize()
    cancelActiveMarquee()
    for (const request of requests.values()) request.controller.abort()
    requests.clear()
    Object.values(extractedUrls()).forEach(releaseUrl)
    lruExtractedOrder.clear()
    decodedImages.clear()
    decodePromises.clear()
    paintPromises.clear()
    document.body.style.cursor = ''
  })

  createEffect(() => {
    const index = viewerIndex()
    retry()
    const records = viewerImages()
    if (index !== lastIndex) direction = index > lastIndex ? 1 : -1
    lastIndex = index
    setImageError('')
    const useDirectUrl = typeof props.source.getImageUrl === 'function'
    const baseOffsets = useDirectUrl ? URL_PREFETCH_OFFSETS : PREFETCH_OFFSETS
    const maxBytes = useDirectUrl ? URL_PREFETCH_MAX_BYTES : BLOB_PREFETCH_MAX_BYTES
    const maxRetainedFrames = useDirectUrl ? URL_DECODED_LRU_MAX_FRAMES : BLOB_DECODED_LRU_MAX_FRAMES
    const offsets = baseOffsets.map(offset => offset * direction)
    const wanted = new Set([index])
    let bytes = records[index] ? records[index].width * records[index].height * 4 : 0
    for (const offset of offsets.slice(1)) {
      if (useDirectUrl && wanted.size >= URL_PREFETCH_MAX_FRAMES) break
      const next = index + offset
      const record = records[next]
      if (!record) continue
      const cost = record.width * record.height * 4 || 16 * 1024 * 1024
      if (bytes + cost > maxBytes) continue
      bytes += cost
      wanted.add(next)
    }

    untrack(() => {
      const existingUrls = extractedUrls()
      for (const idx of wanted) {
        if (existingUrls[idx]) {
          const rec = records[idx]
          touchLruFrame(idx, (rec?.width * rec?.height * 4) || 16 * 1024 * 1024)
        }
      }
      for (const [idx, request] of requests) {
        // Keep in-flight prefetch requests alive if the user just landed on them (no abort/restart flash).
        if (idx === index) {
          request.priority = true
          continue
        }
        if (!wanted.has(idx)) {
          request.controller.abort()
          requests.delete(idx)
        }
      }
      setExtractedUrls(current => {
        const next = { ...current }
        const protectedUrl1 = image1Url()
        const protectedUrl2 = image2Url()
        let totalBytes = 0
        for (const [k, cost] of lruExtractedOrder) {
          if (next[k]) totalBytes += cost
        }
        // Keep recently decoded frames warm in LRU up to maxRetainedFrames & maxBytes.
        for (const key of Object.keys(next)) {
          const numKey = Number(key)
          if (!lruExtractedOrder.has(numKey)) {
            const rec = records[numKey]
            const cost = (rec?.width * rec?.height * 4) || 16 * 1024 * 1024
            lruExtractedOrder.set(numKey, cost)
            totalBytes += cost
          }
        }
        for (const [lruIdx, cost] of Array.from(lruExtractedOrder.entries())) {
          if (lruExtractedOrder.size <= maxRetainedFrames && totalBytes <= maxBytes) break
          if (wanted.has(lruIdx)) continue
          const url = next[lruIdx]
          if (!url) {
            lruExtractedOrder.delete(lruIdx)
            continue
          }
          if (url === protectedUrl1 || url === protectedUrl2) continue
          releaseUrl(url)
          delete next[lruIdx]
          lruExtractedOrder.delete(lruIdx)
          totalBytes = Math.max(0, totalBytes - cost)
        }
        return next
      })
      const fetchImage = (idx, priority) => {
        if (requests.has(idx) || extractedUrls()[idx] || !records[idx]) return Promise.resolve()
        const controller = new AbortController()
        const request = { controller, priority }
        requests.set(idx, request)
        const cost = (records[idx].width * records[idx].height * 4) || 16 * 1024 * 1024
        const loadPromise = useDirectUrl
          ? Promise.resolve().then(async () => {
              const url = props.source.getImageUrl(records[idx].key, { priority, signal: controller.signal })
              if (disposed || controller.signal.aborted) return
              try {
                await preDecodeUrl(url)
                if (disposed || controller.signal.aborted) { releaseUrl(url); return }
                touchLruFrame(idx, cost)
                setExtractedUrls(current => {
                  if (current[idx]) { releaseUrl(url); return current }
                  return { ...current, [idx]: url }
                })
              } catch (error) { releaseUrl(url); throw error }
            })
          : props.source.getImage(records[idx].key, { priority, signal: controller.signal })
              .then(async blob => {
                if (disposed || controller.signal.aborted) return
                const url = URL.createObjectURL(blob)
                try {
                  await preDecodeUrl(url)
                  if (disposed || controller.signal.aborted) { releaseUrl(url); return }
                  touchLruFrame(idx, cost)
                  setExtractedUrls(current => {
                    if (current[idx]) { releaseUrl(url); return current }
                    return { ...current, [idx]: url }
                  })
                } catch (error) { releaseUrl(url); throw error }
              })

        return loadPromise
          .catch(error => {
            if (!disposed && !controller.signal.aborted && idx === viewerIndex()) {
              setImageError(error?.message || 'Không tải được ảnh.')
            }
          })
          .finally(() => { if (requests.get(idx) === request) requests.delete(idx) })
      }
      void fetchImage(index, true)
      const queueIndexes = offsets
        .slice(1)
        .map(offset => index + offset)
        .filter(targetIdx => wanted.has(targetIdx) && !extractedUrls()[targetIdx] && !requests.has(targetIdx))
      const runPrefetchQueue = (isCancelled) => {
        let cursor = 0
        let inFlight = 0
        const pump = () => {
          if (isCancelled() || disposed) return
          while (inFlight < MAX_PREFETCH_CONCURRENCY && cursor < queueIndexes.length) {
            const targetIdx = queueIndexes[cursor++]
            if (extractedUrls()[targetIdx] || requests.has(targetIdx)) continue
            inFlight += 1
            void fetchImage(targetIdx, false).finally(() => {
              inFlight -= 1
              pump()
            })
          }
        }
        pump()
      }
      if (useDirectUrl) {
        let cancelled = false
        queueMicrotask(() => runPrefetchQueue(() => cancelled))
        onCleanup(() => { cancelled = true })
      } else {
        let cancelled = false
        const timer = setTimeout(() => runPrefetchQueue(() => cancelled), 30)
        onCleanup(() => {
          cancelled = true
          clearTimeout(timer)
        })
      }
    })
  })

  // Sync index with URL and search query
  createEffect(() => {
    const displayImages = viewerImages()
    const maxIndex = Math.max(0, displayImages.length - 1)
    const safeIndex = Math.min(Math.max(viewerIndex(), 0), maxIndex)

    if (safeIndex !== viewerIndex()) {
      setViewerIndex(safeIndex)
      return
    }

    props.source.onIndexChange?.(safeIndex)
    if (displayImages[safeIndex]) {
      if (!searchInput?.matches(':focus')) {
        setSearchQuery('')
      }
    }
  })

  let prevSourceImages = props.source.images
  let cachedOrderSource = null
  let cachedSortedImages = null
  let cachedSourceIndexByKey = null
  let cachedServerIndexByKey = null

  function ensureOrderCache(sourceImages) {
    if (cachedOrderSource === sourceImages && cachedSortedImages && cachedSourceIndexByKey && cachedServerIndexByKey) {
      return
    }
    cachedOrderSource = sourceImages
    cachedSortedImages = sortImagesByServerOrder(sourceImages)
    cachedSourceIndexByKey = new Map(sourceImages.map((img, idx) => [img.key, idx]))
    cachedServerIndexByKey = new Map(cachedSortedImages.map((img, idx) => [img.key, idx]))
  }

  createEffect(() => {
    const nextSourceImages = props.source.images
    if (nextSourceImages !== prevSourceImages) {
      prevSourceImages = nextSourceImages
      cachedOrderSource = null
      cachedSortedImages = null
      cachedSourceIndexByKey = null
      cachedServerIndexByKey = null
      setServerSortOrder(false)
      setViewerImages(nextSourceImages)
    }
  })

  function goToImage(index) {
    pendingFocusZoom = null
    focusRetryToken += 1
    setViewerIndex(clamp(index, 0, viewerImages().length - 1))
  }

  function goToPreviousImage() {
    goToImage(viewerIndex() - 1)
  }

  function goToNextImage() {
    goToImage(viewerIndex() + 1)
  }

  function toggleServerSortOrder() {
    const currentKey = activeImage()?.key
    const prevImages = viewerImages()
    const next = !serverSortOrder()
    ensureOrderCache(props.source.images)
    const nextImages = next ? cachedSortedImages : props.source.images
    const indexByKey = next ? cachedServerIndexByKey : cachedSourceIndexByKey
    const foundIndex = currentKey != null ? indexByKey.get(currentKey) : undefined
    const newIndex = foundIndex !== undefined ? foundIndex : 0

    const currentUrls = extractedUrls()
    const remappedUrls = {}
    for (const [idxStr, url] of Object.entries(currentUrls)) {
      const oldImg = prevImages[Number(idxStr)]
      const mappedIdx = oldImg ? indexByKey.get(oldImg.key) : undefined
      if (mappedIdx !== undefined) {
        remappedUrls[mappedIdx] = url
      } else {
        releaseUrl(url)
      }
    }
    for (const req of requests.values()) req.controller.abort()
    requests.clear()
    lastIndex = newIndex

    batch(() => {
      setServerSortOrder(next)
      setViewerImages(nextImages)
      setExtractedUrls(remappedUrls)
      setViewerIndex(newIndex)
      setDisplayedViewerIndex(newIndex)
    })
  }

  function getStageRect(stage = viewerStage) {
    if (!stage) return null
    if (cachedStageRect && cachedStageRect.width > 0 && cachedStageRect.height > 0) {
      return cachedStageRect
    }
    const rect = stage.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      cachedStageRect = rect
    }
    return rect
  }

  function refreshStageRect() {
    if (!viewerStage) {
      cachedStageRect = null
      return null
    }
    const rect = viewerStage.getBoundingClientRect()
    cachedStageRect = rect.width > 0 && rect.height > 0 ? rect : null
    return rect
  }

  function constrainViewerPan(tx, stage) {
    if (!stage) return tx
    const { scale, panX, panY } = tx

    const bounds = stage === viewerStage ? getStageRect(stage) : stage.getBoundingClientRect()
    const stageWidth = bounds.width
    const stageHeight = bounds.height

    const img = displayedImage()
    if (!img || img.width === 0 || img.height === 0) return tx

    const imgWidth = img.width * scale
    const imgHeight = img.height * scale

    const maxPanX = imgWidth + stageWidth * 5
    const maxPanY = imgHeight + stageHeight * 5

    const constrainedPanX = Math.min(Math.max(panX, -maxPanX), maxPanX)
    const constrainedPanY = Math.min(Math.max(panY, -maxPanY), maxPanY)

    return { scale, panX: constrainedPanX, panY: constrainedPanY }
  }

  function resetViewerZoom() {
    pendingFocusZoom = null
    focusRetryToken += 1
    const stage = viewerStage
    const img = displayedImage()

    if (stage && img && img.width > 0) {
      const fit = getFitState(img.width, img.height, stage)
      setViewerTx(fit)
      lastFitScale = fit.scale
    } else {
      const reset = { scale: 1, panX: 0, panY: 0 }
      setViewerTx(reset)
      lastFitScale = 1
    }
  }

  function refreshVisibleImage() {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const host = viewerStage?.getRootNode()?.host
      const pane = host?.closest('.imageview-pane')
      if (disposed || !viewerStage || pane?.hidden) return

      const image = viewerStage.querySelectorAll('.viewer-image')[activeBuffer() - 1]
      const url = extractedUrls()[viewerIndex()]
      if (!image || !url || image.getAttribute('src') !== url) return

      const refresh = () => {
        if (disposed) return
        setViewerTx(current => ({ ...current }))
        setPaintRevision(revision => revision + 1)
      }
      if (image.decode) void image.decode().then(refresh, refresh)
      else refresh()
    }))
  }

  // Keep zoom controls centered around the middle of the viewport. This gives
  // keyboard and touch users the same predictable result as wheel zooming.
  function zoomViewerBy(factor) {
    pendingFocusZoom = null
    focusRetryToken += 1
    if (!viewerStage) return

    const { scale, panX, panY } = viewerTx()
    const bounds = getStageRect(viewerStage)
    const cx = bounds.width / 2
    const cy = bounds.height / 2
    const ix = (cx - panX) / scale
    const iy = (cy - panY) / scale
    const nextScale = clamp(scale * factor, MIN_ZOOM, MAX_ZOOM)

    setViewerTx(
      constrainViewerPan(
        {
          scale: nextScale,
          panX: cx - ix * nextScale,
          panY: cy - iy * nextScale,
        },
        viewerStage,
      ),
    )
  }

  // Maintain zoom or reset to fit when switching images
  createEffect(() => {
    // Run this when displayed index actually changes
    const dispIdx = displayedViewerIndex()

    untrack(() => {
      if (pendingFocusZoom) return
      const currentScale = viewerTx().scale
      const isAtFitScale = Math.abs(currentScale - lastFitScale) < 0.01
      const stage = viewerStage
      const img = displayedImage()

      // Image not loaded yet (width=0) — keep current viewerTx, will be handled in onLoad
      if (!img || img.width === 0) return

      if (isAtFitScale) {
        resetViewerZoom()
      }
      // User has zoomed — keep scale + pan exactly as-is for position comparison
    })
  })

  // Fit scale when mode matches
  onMount(() => {
    refreshStageRect()
    resetViewerZoom()
    const observer = new ResizeObserver(() => {
      refreshStageRect()
      // A dragged mask toolbar can otherwise end up outside the resized stage.
      if (toolbarPosition()) setToolbarPosition(null)
      if (Math.abs(viewerTx().scale - lastFitScale) < 0.01) resetViewerZoom()
    })
    if (viewerStage) observer.observe(viewerStage)
    const host = viewerStage?.getRootNode()?.host
    const pane = host?.closest('.imageview-pane')
    const paneObserver = pane ? new MutationObserver(() => {
      if (pane.hidden) {
        cancelActiveDraw()
        cancelActiveResize()
        cancelActiveMarquee()
        setCursorImagePos(null)
        setSpacePanning(false)
        suppressNextContextMenu = false
      } else {
        refreshVisibleImage()
      }
    }) : null
    paneObserver?.observe(pane, { attributes: true, attributeFilter: ['hidden'] })
    const onVisibilityChange = () => { if (!document.hidden) refreshVisibleImage() }
    const root = viewerRootRef?.getRootNode?.()
    const syncFullscreenState = () => {
      refreshStageRect()
      const activeRoot = viewerRootRef?.getRootNode?.()
      const next = Boolean(document.fullscreenElement || activeRoot?.fullscreenElement)
      setIsFullscreen(next)
      if (next) {
        void navigator.keyboard?.lock?.(['Escape'])?.catch?.(() => {})
      } else {
        navigator.keyboard?.unlock?.()
      }
    }
    syncFullscreenState()
    window.addEventListener('focus', refreshVisibleImage)
    document.addEventListener('visibilitychange', onVisibilityChange)
    document.addEventListener('fullscreenchange', syncFullscreenState)
    if (root && root !== document && typeof root.addEventListener === 'function') {
      root.addEventListener('fullscreenchange', syncFullscreenState)
    }
    onCleanup(() => {
      observer.disconnect()
      paneObserver?.disconnect()
      window.removeEventListener('focus', refreshVisibleImage)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('fullscreenchange', syncFullscreenState)
      if (root && root !== document && typeof root.removeEventListener === 'function') {
        root.removeEventListener('fullscreenchange', syncFullscreenState)
      }
      navigator.keyboard?.unlock?.()
    })
  })

  let wheelTx
  const applyWheel = frameHandler(({ tx, clientX, clientY, base }) => {
    wheelTx = undefined
    if (viewerTx() !== base) return
    setViewerTx(tx)
    if (drawMode()) {
      cancelPendingCursorPos()
      const pt = toImageCoords(clientX, clientY, { clampToImage: false })
      if (pt) {
        setCursorImagePos(pt)
        if (drawDraft()) setDrawDraft(prev => prev && { ...prev, currentX: pt.x, currentY: pt.y })
      }
    }
  })
  onCleanup(applyWheel.cancel)
  // Wheel zoom effect
  function onWheel(event) {
    if (event.target?.closest?.('.mask-rules-popover, .viewer-mask-floating-toolbar')) return
    if ((maskTool() === 'brush' || maskTool() === 'eraser') && (event.shiftKey || event.ctrlKey) && event.deltaY) {
      event.preventDefault()
      setBrushSize(size => clamp(size + (event.deltaY < 0 ? 2 : -5), 1, 100))
      return
    }
    pendingFocusZoom = null
    focusRetryToken += 1
    event.preventDefault()
    if (!viewerStage) return

    const base = viewerTx()
    const { scale, panX, panY } = wheelTx?.base === base ? wheelTx.tx : base
    const bounds = getStageRect()
    const cx = event.clientX - bounds.left
    const cy = event.clientY - bounds.top

    const ix = (cx - panX) / scale
    const iy = (cy - panY) / scale

    const zoomFactor = event.deltaY < 0 ? 1.1 : 0.9
    let newScale = scale * zoomFactor

    newScale = Math.min(Math.max(newScale, MIN_ZOOM), MAX_ZOOM)

    const newPanX = cx - ix * newScale
    const newPanY = cy - iy * newScale

    const newTx = { scale: newScale, panX: newPanX, panY: newPanY }
    const constrainedTx = constrainViewerPan(newTx, viewerStage)
    wheelTx = { tx: constrainedTx, base, clientX: event.clientX, clientY: event.clientY }
    applyWheel(wheelTx)
  }

  // Ref callback to cleanly handle mount/unmount event bindings
  const handleStageRef = (el) => {
    if (viewerStage) {
      viewerStage.removeEventListener('wheel', onWheel)
    }
    viewerStage = el
    cachedStageRect = null
    if (el) {
      el.addEventListener('wheel', onWheel, { passive: false })
    }
  }

  onCleanup(() => {
    if (viewerStage) {
      viewerStage.removeEventListener('wheel', onWheel)
    }
  })

  // Keyboard navigation
  onMount(() => {
    let chordFirstHeld = false
    let lastChordFirstPressedAt = 0
    let pendingCaptureChordFirstKey = ''

    function readCapturedKey(event) {
      const isSpaceCapture = event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar'
      const baseKey = isSpaceCapture ? ' ' : normalizeShortcutKey(event.key, '')
      if (!baseKey) return ''
      if (event.ctrlKey || event.metaKey) {
        if (event.altKey || event.shiftKey) return ''
        return normalizeShortcutKey(`ctrl+${baseKey}`, '')
      }
      if (event.altKey) return ''
      return event.shiftKey ? normalizeShortcutKey(`shift+${baseKey}`, '') : baseKey
    }

    function commitCapturedShortcut(action, key) {
      const updated = saveImageViewShortcuts({
        ...shortcuts(),
        [action]: key,
      })
      setShortcuts(updated)
      setCapturingShortcutAction(null)
    }

    function toggleAllBoxesVisibility() {
      const imageKey = currentImageKey()
      const boxes = currentBoxes()
      if (!showBoxes()) {
        setShowBoxes(true)
        clearFrameHiddenBoxes(imageKey, boxes)
        return
      }
      const hidden = hiddenBoxKeys()
      const isHideAllActive = Boolean(imageKey && hideAllFrameKeys().has(imageKey))
      const allCurrentlyHidden =
        boxes.length > 0 &&
        boxes.every((box) => {
          const key = getBoxVisibilityKey(imageKey, box)
          return Boolean(key && hidden.has(key))
        })
      if (isHideAllActive || allCurrentlyHidden) {
        clearFrameHiddenBoxes(imageKey, boxes)
      } else {
        if (imageKey) {
          setHideAllFrameKeys((prev) => {
            if (prev.has(imageKey)) return prev
            const next = new Set(prev)
            next.add(imageKey)
            return next
          })
        }
        if (boxes.length > 0) {
          setHiddenBoxKeys((prev) => {
            let changed = false
            const next = new Set(prev)
            for (const box of boxes) {
              const key = getBoxVisibilityKey(imageKey, box)
              if (key && !next.has(key)) {
                next.add(key)
                changed = true
              }
            }
            return changed ? next : prev
          })
        }
        setSelectedBoxIndices([])
        setHoveredBoxIndex(null)
        cancelActiveResize()
        cancelActiveMarquee()
      }
    }

    function onKeyDown(event) {
      const host = viewerStage?.getRootNode()?.host
      const imageViewPane = host?.closest('.imageview-pane')
      if (!host || !imageViewPane || imageViewPane.hidden) return
      const target = event.composedPath()[0] || event.target

      if ((event.ctrlKey || event.metaKey) && (event.key === 'f' || event.key === 'F')) {
        event.preventDefault()
        event.stopPropagation()
        if (searchInput) searchInput.focus()
        return
      }

      const isInputTarget = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) || target?.isContentEditable

      const activeCapture = capturingShortcutAction()
      if (shortcutsPanelOpen() && activeCapture) {
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Escape') {
          pendingCaptureChordFirstKey = ''
          setCapturingShortcutAction(null)
          return
        }
        if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab', 'Dead', 'Process'].includes(event.key)) {
          return
        }
        const capturedKey = readCapturedKey(event)
        if (!capturedKey) return
        if (activeCapture === 'toggleAllBoxes' && !capturedKey.startsWith('shift+') && !capturedKey.startsWith('ctrl+')) {
          if (!pendingCaptureChordFirstKey) {
            pendingCaptureChordFirstKey = capturedKey
            return
          }
          if (capturedKey !== pendingCaptureChordFirstKey) {
            const chord = normalizeShortcutKey(`${pendingCaptureChordFirstKey}+${capturedKey}`, shortcuts().toggleAllBoxes)
            pendingCaptureChordFirstKey = ''
            commitCapturedShortcut(activeCapture, chord)
          }
          return
        }
        pendingCaptureChordFirstKey = ''
        commitCapturedShortcut(activeCapture, capturedKey)
        return
      }

      if (event.key === 'Escape' && target !== searchInput && (copyDialogOpen() || colorPanelOpen() || shortcutsPanelOpen())) {
        event.preventDefault()
        if (isInputTarget && typeof target?.blur === 'function') target.blur()
        if (copyDialogOpen()) setCopyDialogOpen(false)
        else if (colorPanelOpen()) setColorPanelOpen(false)
        else {
          pendingCaptureChordFirstKey = ''
          setCapturingShortcutAction(null)
          setShortcutsPanelOpen(false)
        }
        viewerStage?.focus()
        return
      }

      if (isInputTarget) return

      const currentShortcuts = shortcuts()
      if (maskTool() && !event.ctrlKey && !event.metaKey) {
        const key = event.key.toLowerCase()
        if ((!event.altKey && key === 'n') || (event.altKey && key === 'enter')) {
          event.preventDefault()
          if (!event.repeat) finishMask(event.shiftKey)
          return
        }
        if (event.altKey && key === 'q') {
          event.preventDefault()
          if (!event.repeat) setBrushShape(shape => shape === 'circle' ? 'square' : 'circle')
          return
        }
        const tool = !event.altKey && !event.shiftKey && ({ b: 'brush', e: 'eraser', q: 'poly_add', r: 'poly_sub' })[key]
        if (tool) {
          event.preventDefault()
          if (!event.repeat && maskTool() !== tool) toggleMaskTool(tool)
          return
        }
      }
      const toggleAllChord = parseChordShortcut(currentShortcuts.toggleAllBoxes)
      if (toggleAllChord) {
        const [firstKey, secondKey] = toggleAllChord
        if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && matchesShortcutEvent(event, firstKey)) {
          chordFirstHeld = true
          if (!event.repeat) lastChordFirstPressedAt = Date.now()
        }
        const isChordMatch =
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          matchesShortcutEvent(event, secondKey) &&
          (chordFirstHeld || (lastChordFirstPressedAt > 0 && Date.now() - lastChordFirstPressedAt <= 600))
        if (isChordMatch) {
          event.preventDefault()
          lastChordFirstPressedAt = 0
          toggleAllBoxesVisibility()
          return
        }
      } else if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        matchesShortcutEvent(event, currentShortcuts.toggleAllBoxes)
      ) {
        event.preventDefault()
        toggleAllBoxesVisibility()
        return
      }

      const isSpaceKey = event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar'
      const spaceConfiguredForDraw = !maskTool() && (currentShortcuts.spaceToDraw || currentShortcuts.drawBox === ' ')

      if (isSpaceKey) {
        if (drawMode()) {
          if (spaceConfiguredForDraw && !drawDraft() && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault()
            if (!event.repeat) toggleDrawMode(false)
            return
          }
          if (drawDraft() || !spaceConfiguredForDraw) {
            event.preventDefault()
            if (!event.repeat) setSpacePanning(true)
            return
          }
        } else if (!spaceConfiguredForDraw && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault()
          if (!event.repeat) setSpacePanning(true)
          return
        }
      }

      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
        if (canEditAnnotations()) {
          event.preventDefault()
          event.stopPropagation()
          void syncPendingChanges({ reason: 'manual' })
          return
        }
      }

      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        event.stopPropagation()
        if (maskPolyPoints().length && !event.shiftKey) setMaskPolyPoints(prev => prev.slice(0, -1))
        else if (event.shiftKey) void handleRedo()
        else void handleUndo()
        return
      }

      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'y') {
        event.preventDefault()
        event.stopPropagation()
        void handleRedo()
        return
      }

      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a') {
        if (showBoxes() && canEditAnnotations() && !isFrameLockedByJob() && !drawMode()) {
          event.preventDefault()
          event.stopPropagation()
          const boxes = currentBoxes()
          const imageKey = currentImageKey()
          const visibleIndices = []
          for (let i = 0; i < boxes.length; i += 1) {
            if (!isBoxHidden(boxes[i], imageKey)) visibleIndices.push(i)
          }
          setSelectedBoxIndices(visibleIndices)
          setCopyNotice(null)
          return
        }
      }

      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'v') {
        if (canCopyBox() && !isFrameLockedByJob() && copiedBoxes().length > 0) {
          event.preventDefault()
          event.stopPropagation()
          void handlePasteBox()
          return
        }
      }

      if (matchesShortcutEvent(event, currentShortcuts.rememberBox)) {
        const selBoxes = selectedBoxes()
        const hovBox = !drawMode() ? hoveredBox() : null
        const boxesToRemember = selBoxes.length > 0 ? selBoxes : hovBox ? [hovBox] : []
        if (canCopyBox() && !isFrameLockedByJob() && boxesToRemember.length > 0) {
          event.preventDefault()
          event.stopPropagation()
          handleRememberBox(boxesToRemember)
          return
        }
      }

      if (matchesShortcutEvent(event, currentShortcuts.copyConsecutive)) {
        const selBoxes = selectedBoxes()
        const hovIdx = !drawMode() ? hoveredBoxIndex() : null
        const hovBox = !drawMode() ? hoveredBox() : null
        if (!isFrameLockedByJob() && remainingFramesCount() > 0 && !editBusy() && (selBoxes.length > 0 || hovBox)) {
          event.preventDefault()
          event.stopPropagation()
          if (selBoxes.length === 0 && hovBox && hovIdx != null) {
            setSelectedBoxIndices([hovIdx])
          }
          openCopyDialog()
          return
        }
      }

      const matchesDeleteShortcut =
        matchesShortcutEvent(event, currentShortcuts.deleteBox) ||
        (currentShortcuts.deleteBox === 'Delete' && !event.shiftKey && event.key === 'Backspace')
      if (matchesDeleteShortcut && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (showBoxes() && canDeleteBox() && !isFrameLockedByJob()) {
          const boxes = currentBoxes()
          const imageKey = currentImageKey()
          const selTargets = selectedBoxIndices()
            .filter((idx) => idx >= 0 && idx < boxes.length && !isBoxHidden(boxes[idx], imageKey))
            .map((idx) => ({ box: boxes[idx], boxIndex: idx }))
          if (selTargets.length > 0) {
            event.preventDefault()
            event.stopPropagation()
            void deleteBoxesAt(selTargets)
            return
          }
          const hoverIdx = !drawMode() ? hoveredBoxIndex() : null
          const hoverBox = hoverIdx != null && hoverIdx >= 0 && hoverIdx < boxes.length && !isBoxHidden(boxes[hoverIdx], imageKey)
            ? boxes[hoverIdx]
            : null
          if (hoverBox) {
            event.preventDefault()
            event.stopPropagation()
            void deleteBoxesAt([{ box: hoverBox, boxIndex: hoverIdx }])
            return
          }
        }
      }

      if (matchesShortcutEvent(event, currentShortcuts.hideBox) && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (showBoxes()) {
          const selBoxes = selectedBoxes()
          if (selBoxes.length > 0) {
            event.preventDefault()
            hideBoxes(selBoxes)
            return
          }
          const hovBox = !drawMode() ? hoveredBox() : null
          if (hovBox) {
            event.preventDefault()
            hideBox(hovBox, hoveredBoxIndex())
            return
          }
        }
      }

      if (event.key === 'Escape') {
        if (maskTool()) {
          event.preventDefault()
          if (maskPolyPoints().length > 0) {
            clearMaskPolyDraft()
          } else {
            exitMaskEditMode()
          }
          return
        }
        if (marqueeDraft()) {
          event.preventDefault()
          cancelActiveMarquee()
          return
        }
        if (resizeDraft()) {
          event.preventDefault()
          cancelActiveResize()
          return
        }
        if (drawDraft()) {
          event.preventDefault()
          cancelActiveDraw()
          return
        }
        if (drawMode()) {
          event.preventDefault()
          toggleDrawMode(false)
          return
        }
        if (marqueeMode()) {
          event.preventDefault()
          toggleMarqueeMode(false)
          return
        }
        if (selectedBoxIndices().length > 0) {
          event.preventDefault()
          setSelectedBoxIndices([])
          return
        }
        if (isFullscreen()) {
          event.preventDefault()
          void toggleFullscreen(false)
          return
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && /^[1-9]$/.test(event.key)) {
        const digit = Number(event.key)
        const nextOpt = labelOptions()[digit - 1]
        if (nextOpt) {
          if (showBoxes() && canResizeBox() && !isFrameLockedByJob()) {
            const targetBox = selectedBox() || (!drawMode() ? hoveredBox() : null)
            if (targetBox) {
              event.preventDefault()
              void handleChangeBoxLabel(targetBox, nextOpt)
              return
            }
          }
          if (canDrawBox() && !isFrameLockedByJob()) {
            event.preventDefault()
            handleSelectDrawLabel(nextOpt.name)
            return
          }
        }
      }

      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        isSpaceKey &&
        !drawMode() &&
        spaceConfiguredForDraw
      ) {
        if (canDrawBox() && !isFrameLockedByJob()) {
          event.preventDefault()
          if (!event.repeat) toggleDrawMode(true)
          return
        }
      }

      const bAliasFree = ![
        currentShortcuts.drawBox,
        currentShortcuts.deleteBox,
        currentShortcuts.hideBox,
        currentShortcuts.toggleAllBoxes,
        currentShortcuts.prevImage,
        currentShortcuts.nextImage,
        currentShortcuts.toggleFrameSort,
        currentShortcuts.copyConsecutive,
        currentShortcuts.rememberBox,
      ].includes('b')
      const matchesDrawShortcut =
        matchesShortcutEvent(event, currentShortcuts.drawBox) ||
        (bAliasFree && !canEditMask() && event.key.toLowerCase() === 'b')

      if (!event.ctrlKey && !event.metaKey && !event.altKey && matchesDrawShortcut) {
        if (canDrawBox() && !isFrameLockedByJob()) {
          event.preventDefault()
          toggleDrawMode()
          return
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'm') {
        if (canEditAnnotations() && !isFrameLockedByJob()) {
          event.preventDefault()
          toggleMarqueeMode()
          return
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'b') {
        if (canEditMask() && !isFrameLockedByJob()) {
          event.preventDefault()
          toggleMaskTool('brush')
          return
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && (maskTool() === 'poly_add' || maskTool() === 'poly_sub')) {
        if (event.key === 'Enter' && maskPolyPoints().length >= 3) {
          event.preventDefault()
          commitMaskPolygonDraft()
          return
        }
        if (event.key === 'Backspace' && maskPolyPoints().length > 0) {
          event.preventDefault()
          setMaskPolyPoints((prev) => prev.slice(0, -1))
          return
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'p') {
        if (canEditMask() && !isFrameLockedByJob()) {
          event.preventDefault()
          toggleMaskTool(event.shiftKey ? 'poly_sub' : 'poly_add')
          return
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'e') {
        if (canEditMask() && !isFrameLockedByJob()) {
          event.preventDefault()
          toggleMaskTool('eraser')
          return
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && maskTool()) {
        if (event.key === '[') {
          event.preventDefault()
          setBrushSize((s) => Math.max(1, s - (s > 20 ? 4 : 2)))
          return
        }
        if (event.key === ']') {
          event.preventDefault()
          setBrushSize((s) => Math.min(100, s + (s >= 20 ? 4 : 2)))
          return
        }
      }

      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key === 'ArrowRight' || matchesShortcutEvent(event, currentShortcuts.nextImage))
      ) {
        event.preventDefault()
        goToNextImage()
      } else if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key === 'ArrowLeft' || matchesShortcutEvent(event, currentShortcuts.prevImage))
      ) {
        event.preventDefault()
        goToPreviousImage()
      } else if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        matchesShortcutEvent(event, currentShortcuts.toggleFrameSort)
      ) {
        event.preventDefault()
        toggleServerSortOrder()
      }
    }

    function onKeyUp(event) {
      if (event.code === 'Space') setSpacePanning(false)
      const activeCapture = capturingShortcutAction()
      if (shortcutsPanelOpen() && activeCapture === 'toggleAllBoxes' && pendingCaptureChordFirstKey) {
        const releasedKey = readCapturedKey(event)
        if (releasedKey === pendingCaptureChordFirstKey) {
          const single = normalizeShortcutKey(pendingCaptureChordFirstKey, shortcuts().toggleAllBoxes)
          pendingCaptureChordFirstKey = ''
          commitCapturedShortcut(activeCapture, single)
        }
      }
      const toggleAllChord = parseChordShortcut(shortcuts().toggleAllBoxes)
      if (toggleAllChord && matchesShortcutEvent(event, toggleAllChord[0])) {
        chordFirstHeld = false
      }
    }

    function onWindowBlur() {
      setSpacePanning(false)
      chordFirstHeld = false
      lastChordFirstPressedAt = 0
      pendingCaptureChordFirstKey = ''
    }

    function onShortcutsChanged(event) {
      const next = event?.detail ? normalizeImageViewShortcuts(event.detail) : loadImageViewShortcuts()
      setShortcuts(next)
      if ((next.spaceToDraw || next.drawBox === ' ') && !drawDraft()) {
        setSpacePanning(false)
      }
    }

    function onAutoSaveChanged(event) {
      if (event instanceof CustomEvent && typeof event.detail === 'number') {
        setAutoSaveMinutes(event.detail)
      } else {
        setAutoSaveMinutes(loadImageViewAutoSaveMinutes())
      }
    }

    function onStorageChanged(event) {
      if (event.key === IMAGEVIEW_SHORTCUTS_STORAGE_KEY) {
        setShortcuts(loadImageViewShortcuts())
      } else if (event.key === IMAGEVIEW_AUTOSAVE_STORAGE_KEY) {
        setAutoSaveMinutes(loadImageViewAutoSaveMinutes())
      }
    }

    function onBeforeUnload(event) {
      if (dirtySummary().total > 0 || syncBusy()) {
        event.preventDefault()
        event.returnValue = ''
      }
    }

    function onDocumentMouseDown(event) {
      const composed = typeof event.composedPath === 'function' ? event.composedPath() : []
      const path = composed.length > 0 ? composed : [event.target]
      const inColorPopoverOrBtn =
        (colorPopoverRef && path.includes(colorPopoverRef)) ||
        (colorBtnRef && path.includes(colorBtnRef)) ||
        path.some(
          (el) =>
            el?.classList?.contains?.('color-settings-popover') ||
            el?.classList?.contains?.('box-color-btn')
        )
      if (colorPanelOpen() && !inColorPopoverOrBtn) {
        setColorPanelOpen(false)
      }
      const inShortcutsPopoverOrBtn =
        (shortcutsPopoverRef && path.includes(shortcutsPopoverRef)) ||
        (shortcutsBtnRef && path.includes(shortcutsBtnRef)) ||
        path.some(
          (el) =>
            el?.classList?.contains?.('shortcuts-settings-popover') ||
            el?.classList?.contains?.('viewer-shortcuts-btn')
        )
      if (shortcutsPanelOpen() && !inShortcutsPopoverOrBtn) {
        setCapturingShortcutAction(null)
        setShortcutsPanelOpen(false)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener(IMAGEVIEW_SHORTCUTS_CHANGED_EVENT, onShortcutsChanged)
    window.addEventListener(IMAGEVIEW_AUTOSAVE_CHANGED_EVENT, onAutoSaveChanged)
    window.addEventListener('storage', onStorageChanged)
    window.addEventListener('beforeunload', onBeforeUnload)
    document.addEventListener('mousedown', onDocumentMouseDown)
    onCleanup(() => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener(IMAGEVIEW_SHORTCUTS_CHANGED_EVENT, onShortcutsChanged)
      window.removeEventListener(IMAGEVIEW_AUTOSAVE_CHANGED_EVENT, onAutoSaveChanged)
      window.removeEventListener('storage', onStorageChanged)
      window.removeEventListener('beforeunload', onBeforeUnload)
      document.removeEventListener('mousedown', onDocumentMouseDown)
    })
  })

  function toImageCoords(clientX, clientY, options = {}) {
    const { clampToImage = true } = options
    const stage = viewerStage
    const img = displayedImage()
    if (!stage || !img) return null
    const bounds = getStageRect(stage)
    const { scale, panX, panY } = viewerTx()
    const ann = currentAnnotation()
    const viewW = ann && ann.width ? ann.width : img.width
    const viewH = ann && ann.height ? ann.height : img.height
    const containerW = img.width || viewW
    const containerH = img.height || viewH
    if (!scale || scale <= 0 || !viewW || !viewH || !containerW || !containerH) return null

    const sx = clientX - bounds.left
    const sy = clientY - bounds.top
    const rawX = ((sx - panX) / scale) * (viewW / containerW)
    const rawY = ((sy - panY) / scale) * (viewH / containerH)
    const x = clampToImage ? clamp(rawX, 0, viewW) : rawX
    const y = clampToImage ? clamp(rawY, 0, viewH) : rawY
    return {
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
    }
  }

  function handleViewerDoubleClick(event) {
    if (!maskTool() && event?.shiftKey && canEditMask() && !isFrameLockedByJob()) {
      const pt = toImageCoords(event.clientX, event.clientY, { clampToImage: true })
      if (pt) {
        if (!showBoxes()) setShowBoxes(true)
        const boxes = currentBoxes()
        const imageKey = currentImageKey()
        let bestIdx = -1
        let bestArea = Infinity
        for (let i = 0; i < boxes.length; i += 1) {
          const b = boxes[i]
          if (b.shapeType !== 'mask' || protectedMask(b) || isBoxHidden(b, imageKey)) continue
          if (isPointInsideMask(pt.x, pt.y, b)) {
            const area = (b.xbr - b.xtl) * (b.ybr - b.ytl)
            if (area < bestArea) {
              bestArea = area
              bestIdx = i
            }
          }
        }
        if (bestIdx >= 0) {
          event.preventDefault()
          event.stopPropagation()
          setSelectedBoxIndices([bestIdx])
          cancelActiveDraw()
          cancelActiveMarquee()
          cancelActiveMaskPaint()
          clearMaskPolyDraft()
          setDrawMode(false)
          setMarqueeMode(false)
          setMaskTool('brush')
          const maskBox = boxes[bestIdx]
          setCopyNotice({
            type: 'info',
            text: `Đang sửa nhanh mask "${maskBox.label}" · Chọn Cọ/Tẩy/Polygon hoặc nhấn ✓ để hoàn tất.`,
          })
          return
        }
      }
    }
    if ((maskTool() === 'poly_add' || maskTool() === 'poly_sub') && maskPolyPoints().length >= 3) {
      event?.preventDefault?.()
      commitMaskPolygonDraft()
      return
    }
    if (drawMode() || maskTool()) return
    resetViewerZoom()
  }

  function handleViewerMouseDown(event) {
    applyWheel.flush()
    hover.cancel()
    refreshStageRect()
    viewerStage?.focus()
    if (searchInput) searchInput.blur()
    suppressNextContextMenu = false

    if (event.button === 2 && resizeDraft()) {
      event.preventDefault()
      suppressNextContextMenu = true
      cancelActiveResize()
      return
    }

    if (drawMode() && event.button === 2 && drawDraft()) {
      event.preventDefault()
      suppressNextContextMenu = true
      cancelActiveDraw()
      return
    }

    if ((maskTool() === 'poly_add' || maskTool() === 'poly_sub') && canEditMask() && event.button === 2 && maskPolyPoints().length > 0) {
      event.preventDefault()
      suppressNextContextMenu = true
      setMaskPolyPoints((prev) => prev.slice(0, -1))
      return
    }

    if ((maskTool() === 'poly_add' || maskTool() === 'poly_sub') && canEditMask() && event.button === 0 && !spacePanning()) {
      event.preventDefault()
      event.stopPropagation()
      if (isFrameLockedByJob()) {
        const job = workingJob()
        setCopyNotice({
          type: 'info',
          text: job
            ? `Frame này nằm ngoài Job #${job.id}, không thể chỉnh sửa mask tại đây.`
            : 'Frame này đang bị khóa, không thể chỉnh sửa mask tại đây.',
        })
        return
      }
      const pt = toImageCoords(event.clientX, event.clientY, { clampToImage: true })
      if (!pt || editBusy() || visibleFocusMask()) return
      const pts = maskPolyPoints()
      // Snap-close if clicking near the first vertex
      if (pts.length >= 3) {
        const snapRadius = 8 / Math.max(0.1, viewerTx().scale)
        if (Math.hypot(pt.x - pts[0].x, pt.y - pts[0].y) <= snapRadius) {
          commitMaskPolygonDraft()
          return
        }
      }
      const sel = selectedBox()
      if (maskTool() === 'poly_sub' && (!sel || sel.shapeType !== 'mask')) {
        setCopyNotice({ type: 'info', text: 'Hãy chọn 1 mask trước khi trừ vùng bằng Polygon.' })
        return
      }
      if (maskTool() === 'poly_add' && (!sel || sel.shapeType !== 'mask') && !activeLabelOption()) {
        setCopyNotice({ type: 'error', text: 'Chưa có nhãn để vẽ mask.' })
        return
      }
      if (!pts.length) polygonAnchor = { image: displayedImage(), target: sel, job: workingJobId() }
      setMaskPolyPoints((prev) => [...prev, { x: pt.x, y: pt.y }])
      setCursorImagePos(pt)
      return
    }

    if ((maskTool() === 'brush' || maskTool() === 'eraser') && canEditAnnotations() && event.button === 0 && !spacePanning()) {
      event.preventDefault()
      event.stopPropagation()
      if (isFrameLockedByJob()) {
        const job = workingJob()
        setCopyNotice({
          type: 'info',
          text: job
            ? `Frame này nằm ngoài Job #${job.id}, không thể chỉnh sửa mask tại đây.`
            : 'Frame này đang bị khóa, không thể chỉnh sửa mask tại đây.',
        })
        return
      }
      const img = displayedImage()
      const imgW = Math.round(img?.width || 0)
      const imgH = Math.round(img?.height || 0)
      const pt = toImageCoords(event.clientX, event.clientY, { clampToImage: true })
      if (!img || imgW <= 0 || imgH <= 0 || !pt || editBusy() || visibleFocusMask()) return

      const tool = maskTool()
      const sel = selectedBox()
      const targetMask = sel && sel.shapeType === 'mask' ? sel : null
      if (tool === 'eraser' && !targetMask) {
        setCopyNotice({ type: 'info', text: 'Hãy chọn 1 mask trước khi dùng tẩy.' })
        return
      }
      if (tool === 'brush' && !targetMask && !activeLabelOption()) {
        setCopyNotice({ type: 'error', text: 'Chưa có nhãn để vẽ mask.' })
        return
      }

      const imageKey = resolveAnnotationKey(img, viewerAnnotations()) ?? img.key
      const targetIndex = displayedViewerIndex()
      const buffer = targetMask
        ? expandMaskToFrameBuffer(targetMask, imgW, imgH)
        : new Uint8Array(imgW * imgH)
      const value = tool === 'eraser' ? 0 : 1
      const paintLabel = targetMask ? targetMask.label : activeLabelOption().name
      const paintColor = targetMask ? getShapeDisplayColor(targetMask, currentBoxes().indexOf(targetMask)) : getLabelColor(paintLabel)

      cancelActiveMaskPaint()
      activeMaskPaintState = {
        buffer,
        width: imgW,
        height: imgH,
        color: paintColor,
        targetBox: targetMask,
        image: img,
        imageKey,
        targetIndex,
        value,
        dirty: false,
        lastX: pt.x,
        lastY: pt.y,
      }
      setPeekMask(false)
      setIsMaskPainting(true)
      if (targetMask) {
        queueStrokePreview(activeMaskPaintState, {
          minX: Math.max(0, Math.floor(targetMask.xtl)), minY: Math.max(0, Math.floor(targetMask.ytl)),
          maxX: Math.min(imgW - 1, Math.ceil(targetMask.xbr) - 1), maxY: Math.min(imgH - 1, Math.ceil(targetMask.ybr) - 1),
        })
      }

      const paintAt = (nextPt) => {
        if (!activeMaskPaintState || !nextPt) return
        const hit = paintStrokeOnBuffer(
          activeMaskPaintState.buffer,
          activeMaskPaintState.width,
          activeMaskPaintState.height,
          activeMaskPaintState.lastX,
          activeMaskPaintState.lastY,
          nextPt.x,
          nextPt.y,
          brushSize(),
          brushShape(),
          activeMaskPaintState.value,
        )
        if (hit) activeMaskPaintState.dirty = true
        activeMaskPaintState.lastX = nextPt.x
        activeMaskPaintState.lastY = nextPt.y
        if (hit) queueStrokePreview(activeMaskPaintState, hit)
      }

      paintAt(pt)

      const onWindowMouseMove = (moveEvent) => {
        const nextPt = toImageCoords(moveEvent.clientX, moveEvent.clientY, { clampToImage: true })
        if (!nextPt) return
        scheduleCursorPos(nextPt)
        paintAt(nextPt)
      }

      const finishStroke = () => {
        const state = activeMaskPaintState
        cancelActiveMaskPaint()
        if (!state || !state.dirty) return
        commitMaskBufferEdit({
          buffer: state.buffer,
          width: state.width,
          height: state.height,
          targetBox: state.targetBox,
          image: state.image,
          imageKey: state.imageKey,
          targetIndex: state.targetIndex,
          value: state.value,
          actionName: state.value === 1 ? 'tô thêm' : 'tẩy',
        })
      }

      const onWindowMouseUp = () => batch(finishStroke)
      window.addEventListener('blur', cancelActiveMaskPaint, { once: true })
      window.addEventListener('mousemove', onWindowMouseMove)
      window.addEventListener('mouseup', onWindowMouseUp, { once: true })
      activeMaskPaintCleanup = () => {
        window.removeEventListener('blur', cancelActiveMaskPaint)
        window.removeEventListener('mousemove', onWindowMouseMove)
        window.removeEventListener('mouseup', onWindowMouseUp)
      }
      return
    }

    if (drawMode() && canDrawBox() && event.button === 0 && !spacePanning()) {
      event.preventDefault()
      if (isFrameLockedByJob()) {
        const job = workingJob()
        setCopyNotice({
          type: 'info',
          text: job
            ? `Frame này nằm ngoài Job #${job.id}, không thể đặt điểm vẽ tại đây.`
            : 'Frame này đang bị khóa, không thể đặt điểm vẽ tại đây.',
        })
        return
      }
      const pt = toImageCoords(event.clientX, event.clientY, { clampToImage: false })
      if (!pt) return
      setSelectedBoxIndices([])
      setCopyDialogOpen(false)

      const existingDraft = untrack(drawDraft)
      if (!existingDraft) {
        cancelActiveDraw()
        setDrawDraft({
          startX: pt.x,
          startY: pt.y,
          currentX: pt.x,
          currentY: pt.y,
        })

        let drawRaf = null
        let pendingDrawPt = null
        const flushDrawPt = () => {
          drawRaf = null
          if (pendingDrawPt) {
            const p = pendingDrawPt
            pendingDrawPt = null
            setDrawDraft((prev) => (prev ? { ...prev, currentX: p.x, currentY: p.y } : null))
          }
        }
        const onWindowMouseMove = (moveEvent) => {
          const nextPt = toImageCoords(moveEvent.clientX, moveEvent.clientY, { clampToImage: false })
          if (!nextPt) return
          if (drawRaf == null) {
            setDrawDraft((prev) => (prev ? { ...prev, currentX: nextPt.x, currentY: nextPt.y } : null))
            drawRaf = requestAnimationFrame(flushDrawPt)
          } else {
            pendingDrawPt = nextPt
          }
        }

        window.addEventListener('mousemove', onWindowMouseMove)
        activeDrawCleanup = () => {
          if (drawRaf != null) {
            cancelAnimationFrame(drawRaf)
            drawRaf = null
          }
          pendingDrawPt = null
          window.removeEventListener('mousemove', onWindowMouseMove)
        }
        return
      }

      cancelActiveDraw()
      const width = Math.abs(pt.x - existingDraft.startX)
      const height = Math.abs(pt.y - existingDraft.startY)
      if (width < 1 || height < 1) return
      commitDrawnBox({
        ...existingDraft,
        currentX: pt.x,
        currentY: pt.y,
      })
      return
    }

    if (
      showBoxes() &&
      canEditAnnotations() &&
      !isFrameLockedByJob() &&
      !drawMode() &&
      !spacePanning() &&
      !event.altKey &&
      event.button === 0 &&
      (marqueeMode() || event.shiftKey || event.ctrlKey || event.metaKey)
    ) {
      const pt = toImageCoords(event.clientX, event.clientY, { clampToImage: false })
      if (pt) {
        event.preventDefault()
        const additive = event.shiftKey || event.ctrlKey || event.metaKey
        const startClientX = event.clientX
        const startClientY = event.clientY
        cancelActiveMarquee()
        setMarqueeDraft({
          startX: pt.x,
          startY: pt.y,
          currentX: pt.x,
          currentY: pt.y,
        })
        let marqueeRaf = null
        let pendingMarqueePt = null
        const flushMarqueePt = () => {
          marqueeRaf = null
          if (pendingMarqueePt) {
            const p = pendingMarqueePt
            pendingMarqueePt = null
            setMarqueeDraft((prev) => (prev ? { ...prev, currentX: p.x, currentY: p.y } : null))
          }
        }
        const onWindowMouseMove = (moveEvent) => {
          const nextPt = toImageCoords(moveEvent.clientX, moveEvent.clientY, { clampToImage: false })
          if (!nextPt) return
          if (marqueeRaf == null) {
            setMarqueeDraft((prev) => (prev ? { ...prev, currentX: nextPt.x, currentY: nextPt.y } : null))
            marqueeRaf = requestAnimationFrame(flushMarqueePt)
          } else {
            pendingMarqueePt = nextPt
          }
        }
        const onWindowMouseUp = (upEvent) => {
          if (upEvent.button !== 0) {
            cancelActiveMarquee()
            return
          }
          const finalPt = toImageCoords(upEvent.clientX, upEvent.clientY, { clampToImage: false })
          const draft = untrack(marqueeDraft)
          cancelActiveMarquee()
          if (!draft) return
          if (Math.hypot(upEvent.clientX - startClientX, upEvent.clientY - startClientY) < 3) {
            if (!additive) {
              setSelectedBoxIndices([])
              setCopyNotice(null)
            }
            return
          }
          const endX = finalPt ? finalPt.x : draft.currentX
          const endY = finalPt ? finalPt.y : draft.currentY
          const mx1 = Math.min(draft.startX, endX)
          const my1 = Math.min(draft.startY, endY)
          const mx2 = Math.max(draft.startX, endX)
          const my2 = Math.max(draft.startY, endY)
          if (mx2 - mx1 < 1 && my2 - my1 < 1) return
          const boxes = currentBoxes()
          const imageKey = currentImageKey()
          const matchedIndices = []
          for (let i = 0; i < boxes.length; i += 1) {
            const box = boxes[i]
            if (isBoxHidden(box, imageKey)) continue
            if (!(box.xbr < mx1 || box.xtl > mx2 || box.ybr < my1 || box.ytl > my2)) {
              matchedIndices.push(i)
            }
          }
          if (additive) {
            setSelectedBoxIndices((prev) => {
              const merged = new Set(prev)
              for (const idx of matchedIndices) merged.add(idx)
              return Array.from(merged)
            })
          } else {
            setSelectedBoxIndices(matchedIndices)
          }
          setCopyNotice(null)
        }
        window.addEventListener('mousemove', onWindowMouseMove)
        window.addEventListener('mouseup', onWindowMouseUp)
        activeMarqueeCleanup = () => {
          if (marqueeRaf != null) {
            cancelAnimationFrame(marqueeRaf)
            marqueeRaf = null
          }
          pendingMarqueePt = null
          window.removeEventListener('mousemove', onWindowMouseMove)
          window.removeEventListener('mouseup', onWindowMouseUp)
        }
        return
      }
    }

    if (event.button !== 0 && event.button !== 1) return
    event.preventDefault()
    viewerDrag = {
      lastX: event.clientX,
      lastY: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      clearOnUp: event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey,
    }
    document.body.style.cursor = 'grabbing'
  }

  let cursorRafId = null
  let pendingCursorPt = undefined
  let panRafId = null
  let pendingPanDx = 0
  let pendingPanDy = 0

  function flushCursorPos() {
    cursorRafId = null
    if (pendingCursorPt !== undefined) {
      const pt = pendingCursorPt
      pendingCursorPt = undefined
      setCursorImagePos(pt)
    }
  }

  function scheduleCursorPos(pt) {
    if (cursorRafId == null) {
      // Leading edge: apply first move immediately (0ms latency + sync tests).
      setCursorImagePos(pt)
      cursorRafId = requestAnimationFrame(flushCursorPos)
    } else {
      // Coalesce rapid bursts inside the same vsync frame (e.g. 500–1000Hz mice).
      pendingCursorPt = pt
    }
  }

  function cancelPendingCursorPos() {
    if (cursorRafId != null) {
      cancelAnimationFrame(cursorRafId)
      cursorRafId = null
    }
    pendingCursorPt = undefined
  }

  function flushPanDelta() {
    panRafId = null
    if (pendingPanDx === 0 && pendingPanDy === 0) return
    const dx = pendingPanDx
    const dy = pendingPanDy
    pendingPanDx = 0
    pendingPanDy = 0
    const { scale, panX, panY } = viewerTx()
    setViewerTx(constrainViewerPan({ scale, panX: panX + dx, panY: panY + dy }, viewerStage))
  }

  function schedulePanDelta(dx, dy) {
    if (panRafId == null) {
      const { scale, panX, panY } = viewerTx()
      setViewerTx(constrainViewerPan({ scale, panX: panX + dx, panY: panY + dy }, viewerStage))
      panRafId = requestAnimationFrame(flushPanDelta)
    } else {
      pendingPanDx += dx
      pendingPanDy += dy
    }
  }

  function cancelPendingPan() {
    if (panRafId != null) {
      cancelAnimationFrame(panRafId)
      panRafId = null
    }
    pendingPanDx = 0
    pendingPanDy = 0
  }

  onCleanup(() => {
    cancelPendingCursorPos()
    cancelPendingPan()
  })

  function handleViewerMouseMove(event) {
    if (viewerDrag) {
      const dx = event.clientX - viewerDrag.lastX
      const dy = event.clientY - viewerDrag.lastY
      if (!viewerDrag.moved && Math.hypot(event.clientX - viewerDrag.startX, event.clientY - viewerDrag.startY) >= 3) {
        viewerDrag.moved = true
        setIsPanning(true)
      }
      viewerDrag.lastX = event.clientX
      viewerDrag.lastY = event.clientY
      schedulePanDelta(dx, dy)
      return
    }

    if ((drawMode() && !drawDraft()) || (maskTool() && !isMaskPainting())) {
      scheduleCursorPos(toImageCoords(event.clientX, event.clientY, { clampToImage: false }))
      return
    }

    if (!drawMode() && !maskTool() && !resizeDraft() && showBoxes()) {
      hover({ clientX: event.clientX, clientY: event.clientY, target: event.composedPath?.()[0] || event.target, image: displayedImage() })
    }
  }

  // Build row buckets lazily, only for frames the pointer actually visits.
  let indexedBoxes
  let rows
  function hoverCandidates(y) {
    const boxes = currentBoxes()
    const height = currentAnnotation()?.height || displayedImage()?.height || 1
    const row = value => clamp(Math.floor(value * 32 / height), 0, 31)
    if (indexedBoxes !== boxes) {
      indexedBoxes = boxes
      rows = Array.from({ length: 32 }, () => [])
      boxes.forEach((box, i) => {
        const last = row(box.ybr)
        for (let r = row(box.ytl); r <= last; r++) rows[r].push(i)
      })
    }
    return rows[row(y)] ?? []
  }
  const hover = frameHandler(event => {
    if (event.image !== displayedImage()) return
    if (!drawMode() && !maskTool() && !resizeDraft() && !viewerDrag && showBoxes() && canEditAnnotations() && !isFrameLockedByJob()) {
      const target = event.target
      if (target?.classList?.contains?.('resize-handle')) return
      const pt = toImageCoords(event.clientX, event.clientY)
      if (!pt) {
        setHoveredBoxIndex(null)
        return
      }
      const boxes = currentBoxes()
      const imageKey = currentImageKey()
      let bestIndex = null
      let bestArea = Infinity
      for (const i of hoverCandidates(pt.y)) {
        const b = boxes[i]
        if (isBoxHidden(b, imageKey)) continue
        const inBox = pt.x >= b.xtl && pt.x <= b.xbr && pt.y >= b.ytl && pt.y <= b.ybr
        if (!inBox) continue
        const inside = b.shapeType === 'mask'
          ? isPointInsideMask(pt.x, pt.y, b)
          : true
        if (inside) {
          const area = (b.xbr - b.xtl) * (b.ybr - b.ytl)
          if (area < bestArea) {
            bestArea = area
            bestIndex = i
          }
        }
      }
      setHoveredBoxIndex(bestIndex)
    }
  })
  onCleanup(hover.cancel)

  function handleViewerMouseUp() {
    if (panRafId != null) {
      cancelAnimationFrame(panRafId)
      flushPanDelta()
    }
    if (viewerDrag && !viewerDrag.moved && viewerDrag.clearOnUp) {
      setSelectedBoxIndices([])
    }
    viewerDrag = null
    setIsPanning(false)
    document.body.style.cursor = ''
  }

  function handleViewerMouseLeave() {
    hover.cancel()
    cancelPendingCursorPos()
    setCursorImagePos(null)
    if (!resizeDraft()) setHoveredBoxIndex(null)
    handleViewerMouseUp()
  }

  function getTouchDistance(touches) {
    return Math.hypot(
      touches[0].clientX - touches[1].clientX,
      touches[0].clientY - touches[1].clientY,
    )
  }

  function handleViewerTouchStart(event) {
    refreshStageRect()
    if (searchInput) searchInput.blur()
    const { touches } = event
    if (touches.length === 2 && viewerStage) {
      event.preventDefault()
      const bounds = viewerStage.getBoundingClientRect()
      const centerX = (touches[0].clientX + touches[1].clientX) / 2 - bounds.left
      const centerY = (touches[0].clientY + touches[1].clientY) / 2 - bounds.top
      const tx = viewerTx()
      viewerTouch = {
        distance: getTouchDistance(touches),
        tx,
        imageX: (centerX - tx.panX) / tx.scale,
        imageY: (centerY - tx.panY) / tx.scale,
      }
    } else if (touches.length === 1) {
      const touch = touches[0]
      viewerTouch = {
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        lastY: touch.clientY,
        scale: viewerTx().scale,
      }
    }
  }

  function handleViewerTouchMove(event) {
    if (!viewerTouch || !viewerStage) return
    event.preventDefault()
    const { touches } = event
    if (touches.length === 2 && viewerTouch.distance) {
      const bounds = viewerStage.getBoundingClientRect()
      const centerX = (touches[0].clientX + touches[1].clientX) / 2 - bounds.left
      const centerY = (touches[0].clientY + touches[1].clientY) / 2 - bounds.top
      const scale = clamp(
        viewerTouch.tx.scale * (getTouchDistance(touches) / viewerTouch.distance),
        MIN_ZOOM,
        MAX_ZOOM,
      )
      setViewerTx(
        constrainViewerPan(
          {
            scale,
            panX: centerX - viewerTouch.imageX * scale,
            panY: centerY - viewerTouch.imageY * scale,
          },
          viewerStage,
        ),
      )
      return
    }

    if (touches.length === 1 && viewerTouch.lastX != null) {
      const touch = touches[0]
      const tx = viewerTx()
      setViewerTx(
        constrainViewerPan(
          {
            scale: tx.scale,
            panX: tx.panX + touch.clientX - viewerTouch.lastX,
            panY: tx.panY + touch.clientY - viewerTouch.lastY,
          },
          viewerStage,
        ),
      )
      viewerTouch.lastX = touch.clientX
      viewerTouch.lastY = touch.clientY
    }
  }

  function handleViewerTouchEnd() {
    if (
      viewerTouch?.startX != null &&
      Math.abs(viewerTouch.startX - viewerTouch.lastX) >= 64 &&
      Math.abs(viewerTouch.startX - viewerTouch.lastX) >
        Math.abs(viewerTouch.startY - viewerTouch.lastY) &&
      Math.abs(viewerTouch.scale - lastFitScale) < 0.01
    ) {
      if (viewerTouch.startX > viewerTouch.lastX) goToNextImage()
      else goToPreviousImage()
    }
    viewerTouch = null
  }

  function handleViewerImageLoad(event) {
    const { naturalWidth, naturalHeight } = event.target
    if (!naturalWidth) return

    // Find which index this loaded URL belongs to (not necessarily viewerIndex
    // which may have changed during loading).
    const loadedUrl = event.target.src
    const urls = extractedUrls()
    const curIdx = viewerIndex()
    let loadedIdx = urls[curIdx] === loadedUrl ? curIdx : -1
    if (loadedIdx < 0) {
      for (const [idxStr, url] of Object.entries(urls)) {
        if (url === loadedUrl) {
          loadedIdx = parseInt(idxStr, 10)
          break
        }
      }
    }
    if (loadedIdx < 0) return

    const list = viewerImages()
    const img = list[Math.min(Math.max(loadedIdx, 0), list.length - 1)]
    if (!img || img.width > 0 || img.height > 0) return

    const wasZero = !img.width || img.width === 0

    setViewerImages((current) =>
      current.map((item) =>
        item.id === img.id ? { ...item, width: naturalWidth, height: naturalHeight } : item,
      ),
    )

    if (wasZero) {
      setTimeout(() => {
        if (pendingFocusZoom && pendingFocusZoom.imageId === img.id) {
          const applied = applyFocusZoomForTarget(pendingFocusZoom.target, { ...img, width: naturalWidth, height: naturalHeight })
          if (applied) pendingFocusZoom = null
          return
        }
        const currentScale = viewerTx().scale
        const isAtFitScale = Math.abs(currentScale - lastFitScale) < 0.01
        if (isAtFitScale) {
          resetViewerZoom()
        }
      }, 0)
    }
  }

  // Memoised annotation data for the currently displayed image.
  // Replaces three separate helpers that each duplicated the foundKey lookup.
  const currentAnnotation = createMemo(() => {
    const img = displayedImage()
    const currentAnnotations = viewerAnnotations()
    if (!img) return null
    if (currentAnnotations.images[img.key]) return currentAnnotations.images[img.key]
    const foundKey = findAnnotationKey(
      img,
      currentAnnotations.images,
      currentAnnotations.lookupById,
      currentAnnotations.lookupByName,
    )
    return foundKey ? currentAnnotations.images[foundKey] : null
  })

  const annotationMetrics = createMemo(() => {
    const { scale, panX, panY } = viewerTx()
    const img = displayedImage()
    const ann = currentAnnotation()
    const viewW = ann && ann.width ? ann.width : (img?.width || 0)
    const viewH = ann && ann.height ? ann.height : (img?.height || 0)
    const containerW = img?.width || viewW
    const containerH = img?.height || viewH
    const scaleX = viewW > 0 && containerW > 0 ? scale * (containerW / viewW) : scale
    const scaleY = viewH > 0 && containerH > 0 ? scale * (containerH / viewH) : scale
    return { scale, panX, panY, scaleX, scaleY }
  })

  const crosshairBounds = createMemo(() => {
    const img = displayedImage()
    const ann = currentAnnotation()
    const maxW = (ann && ann.width) ? ann.width : (img?.width || 0)
    const maxH = (ann && ann.height) ? ann.height : (img?.height || 0)
    const { panX, panY, scaleX, scaleY } = annotationMetrics()
    const stageBounds = getStageRect(viewerStage)
    const stageW = stageBounds?.width || 0
    const stageH = stageBounds?.height || 0
    const xMin = scaleX > 0 ? Math.min(0, -panX / scaleX) : 0
    const xMax = scaleX > 0 ? Math.max(maxW, (stageW - panX) / scaleX) : maxW
    const yMin = scaleY > 0 ? Math.min(0, -panY / scaleY) : 0
    const yMax = scaleY > 0 ? Math.max(maxH, (stageH - panY) / scaleY) : maxH
    return { xMin, xMax, yMin, yMax }
  })

  const annotationTransform = () => {
    const { panX, panY, scaleX, scaleY } = annotationMetrics()
    return `translate(${panX}, ${panY}) scale(${scaleX}, ${scaleY})`
  }

  const AnnotationLabel = (labelProps) => (
    <text
      x={annotationMetrics().panX + labelProps.x * annotationMetrics().scaleX}
      y={annotationMetrics().panY + labelProps.y * annotationMetrics().scaleY - 3}
      fill="#ffffff"
      style={{
        'font-size': '11px',
        'font-weight': 'bold',
        'paint-order': 'stroke',
        stroke: labelProps.color,
        'stroke-width': '2.25px',
        'dominant-baseline': 'text-after-edge',
        'pointer-events': 'none',
      }}
    >
      {labelProps.text}
    </text>
  )

  const currentBoxes = () => currentAnnotation()?.boxes || []

  const currentImageKey = createMemo(() => {
    const img = displayedImage()
    return img ? (resolveAnnotationKey(img, viewerAnnotations()) ?? img.key ?? '') : ''
  })

  function getBoxVisibilityKey(imageKey, box) {
    if (!box) return ''
    const prefix = imageKey ?? ''
    if (Number.isInteger(box.serverShapeId)) return `${prefix}:id:${box.serverShapeId}`
    return `${prefix}:box:${box.label}:${box.xtl}:${box.ytl}:${box.xbr}:${box.ybr}`
  }

  function isBoxHidden(box, imageKey = currentImageKey()) {
    if (!box) return false
    if (hiddenLabels().has(box.label)) return true
    const key = getBoxVisibilityKey(imageKey, box)
    return Boolean(key && hiddenBoxKeys().has(key))
  }

  const hiddenBoxesCount = createMemo(() => {
    const imageKey = currentImageKey()
    const boxes = currentBoxes()
    let count = 0
    for (const box of boxes) {
      const key = getBoxVisibilityKey(imageKey, box)
      if (key && hiddenBoxKeys().has(key)) count += 1
    }
    return count
  })

  function toggleLabelFilter(labelName) {
    if (!labelName) return
    const currentlyHidden = hiddenLabels().has(labelName)
    setHiddenLabels((prev) => {
      const next = new Set(prev)
      if (currentlyHidden) next.delete(labelName)
      else next.add(labelName)
      return next
    })
    if (!currentlyHidden) {
      const boxes = currentBoxes()
      setSelectedBoxIndices((prev) =>
        prev.filter((idx) => idx >= 0 && idx < boxes.length && boxes[idx]?.label !== labelName),
      )
      const hovIdx = hoveredBoxIndex()
      if (hovIdx != null && hovIdx >= 0 && hovIdx < boxes.length && boxes[hovIdx]?.label === labelName) {
        setHoveredBoxIndex(null)
      }
    }
  }

  function clearLabelFilters() {
    setHiddenLabels(new Set())
  }

  function hideBoxes(boxesToHide) {
    const list = (boxesToHide || []).filter(Boolean)
    if (list.length === 0) return
    const imageKey = currentImageKey()
    const keys = list.map((box) => getBoxVisibilityKey(imageKey, box)).filter(Boolean)
    if (keys.length === 0) return
    setHiddenBoxKeys((prev) => {
      const next = new Set(prev)
      for (const key of keys) next.add(key)
      return next
    })
    const allBoxes = currentBoxes()
    const hiddenSet = new Set(list)
    setSelectedBoxIndices((prev) =>
      prev.filter((idx) => idx >= 0 && idx < allBoxes.length && !hiddenSet.has(allBoxes[idx])),
    )
    const hovIdx = hoveredBoxIndex()
    if (hovIdx != null && hovIdx >= 0 && hovIdx < allBoxes.length && hiddenSet.has(allBoxes[hovIdx])) {
      setHoveredBoxIndex(null)
    }
    const toggleAllKeyLabel = formatShortcutKey(shortcuts().toggleAllBoxes)
    setCopyNotice({
      type: 'info',
      text: list.length === 1
        ? `Đã ẩn box "${list[0].label}" (nhấn ${toggleAllKeyLabel} để hiện lại).`
        : `Đã ẩn ${list.length} box (nhấn ${toggleAllKeyLabel} để hiện lại).`,
    })
  }

  function hideBox(box) {
    if (!box) return
    hideBoxes([box])
  }

  function clearFrameHiddenBoxes(imageKey, boxes) {
    if (imageKey) {
      setHideAllFrameKeys((prev) => {
        if (!prev.has(imageKey)) return prev
        const next = new Set(prev)
        next.delete(imageKey)
        return next
      })
    }
    if (!boxes || boxes.length === 0) return 0
    let restoredCount = 0
    setHiddenBoxKeys((prev) => {
      const next = new Set(prev)
      for (const box of boxes) {
        const key = getBoxVisibilityKey(imageKey, box)
        if (key && next.delete(key)) {
          restoredCount += 1
        }
      }
      return restoredCount > 0 ? next : prev
    })
    return restoredCount
  }

  function unhideCurrentFrameBoxes() {
    const imageKey = currentImageKey()
    const boxes = currentBoxes()
    const restoredCount = clearFrameHiddenBoxes(imageKey, boxes)
    if (restoredCount > 0) {
      setCopyNotice({
        type: 'info',
        text: `Đã hiện lại ${restoredCount} box ẩn trên frame này.`,
      })
    }
    return restoredCount
  }

  const getLabelColor = (label) => viewerAnnotations().labels[label] || '#ff0000'

  const getAnnotationIdText = () => {
    const ann = currentAnnotation()
    return ann ? `ID: ${ann.id}` : 'No ID'
  }

  const labelOptions = createMemo(() => props.source.labelOptions ?? [])
  const filterableLabels = createMemo(() => {
    const counts = new Map()
    for (const box of currentBoxes()) {
      if (!box?.label) continue
      counts.set(box.label, (counts.get(box.label) || 0) + 1)
    }
    const seen = new Set()
    const list = []
    for (const opt of labelOptions()) {
      if (!opt?.name || seen.has(opt.name)) continue
      seen.add(opt.name)
      list.push({
        name: opt.name,
        color: opt.color || getLabelColor(opt.name),
        count: counts.get(opt.name) || 0,
      })
    }
    for (const name of Object.keys(viewerAnnotations().labels || {})) {
      if (!name || seen.has(name)) continue
      seen.add(name)
      list.push({
        name,
        color: getLabelColor(name),
        count: counts.get(name) || 0,
      })
    }
    for (const name of counts.keys()) {
      if (!name || seen.has(name)) continue
      seen.add(name)
      list.push({
        name,
        color: getLabelColor(name),
        count: counts.get(name) || 0,
      })
    }
    return list
  })
  const availableJobs = createMemo(() => (Array.isArray(props.source.jobs) ? props.source.jobs : []))
  const workingJob = createMemo(() => {
    const id = workingJobId()
    if (id == null) return null
    return availableJobs().find((job) => job.id === id) ?? null
  })
  createEffect(() => {
    const job = workingJob()
    const currentFrameId = untrack(() => activeImage()?.frameId)
    if (typeof props.source.setLockedJobRange === 'function') {
      // Update shared Rust scope priority so the existing background preloader prioritizes
      // the locked Job plus its adjacent comparison neighbors (±50 frames) without spawning a duplicate worker pool!
      props.source.setLockedJobRange(
        job ? { startFrame: job.startFrame, stopFrame: job.stopFrame } : null,
        currentFrameId,
      )
      return
    }
    if (!job || typeof props.source.preloadFrames !== 'function') return
    const padStart = job.startFrame - 50
    const padStop = job.stopFrame + 50
    const jobFrames = props.source.images
      .filter((img) => Number.isInteger(img?.frameId) && img.frameId >= padStart && img.frameId <= padStop)
      .map((img) => img.frameId)
    if (jobFrames.length > 0) {
      void props.source.preloadFrames(jobFrames).catch(() => {})
    }
  })
  function isImageInWorkingJob(img) {
    const job = workingJob()
    if (!job) return true
    if (!img || !Number.isInteger(img.frameId)) return true
    return img.frameId >= job.startFrame && img.frameId <= job.stopFrame
  }
  const isFrameLockedByJob = createMemo(() => {
    const job = workingJob()
    if (!job) return false
    const activeFrameId = activeImage()?.frameId
    const displayedFrameId = displayedImage()?.frameId
    const activeLocked = Number.isInteger(activeFrameId) && (activeFrameId < job.startFrame || activeFrameId > job.stopFrame)
    const displayedLocked = Number.isInteger(displayedFrameId) && (displayedFrameId < job.startFrame || displayedFrameId > job.stopFrame)
    return activeLocked || displayedLocked
  })
  const canCopyBox = () => typeof props.source.copyBoxToFrames === 'function'
  const canDrawBox = () => typeof props.source.createBox === 'function' && labelOptions().length > 0
  const canResizeBox = () => typeof props.source.updateBox === 'function'
  const canDeleteBox = () => typeof props.source.deleteBoxes === 'function'
  const canRestoreBoxes = () => typeof props.source.restoreBoxes === 'function'
  const canEditAnnotations = () => canCopyBox() || canDrawBox() || canDeleteBox() || canResizeBox()
  const editBusy = () => syncBusy() || mutationCount() > 0
  const canUndoAction = () => {
    const action = undoStack()[undoStack().length - 1]
    if (!action) return false
    return action.kind === 'update' ? canResizeBox() : canEditAnnotations()
  }
  const canRedoAction = () => {
    const action = redoStack()[redoStack().length - 1]
    if (!action) return false
    return action.kind === 'update' ? canResizeBox() : canEditAnnotations()
  }

  function findImageForAnnotationKey(key) {
    const direct = imageByAnnotationKey.get(key)
    if (direct) return direct
    const list = viewerImages()
    const found = list.find((img) => (resolveAnnotationKey(img, viewerAnnotations()) ?? img.key) === key)
    if (found) {
      imageByAnnotationKey.set(key, found)
      return found
    }
    return null
  }

  function isBoxModifiedFromSynced(box, syncedBox) {
    if (!box || !syncedBox) return false
    if (box.label !== syncedBox.label) return true
    if ((box.labelId ?? null) !== (syncedBox.labelId ?? null)) return true
    if ((box.shapeType ?? 'rectangle') !== (syncedBox.shapeType ?? 'rectangle')) return true
    if (Math.abs(box.xtl - syncedBox.xtl) > 0.001) return true
    if (Math.abs(box.ytl - syncedBox.ytl) > 0.001) return true
    if (Math.abs(box.xbr - syncedBox.xbr) > 0.001) return true
    if (Math.abs(box.ybr - syncedBox.ybr) > 0.001) return true
    if (box.shapeType === 'mask') {
      const a = box.maskRle || []
      const b = syncedBox.maskRle || []
      if (a.length !== b.length) return true
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return true
      }
    }
    return false
  }

  const dirtySummary = createMemo(() => {
    syncedRevision()
    const anns = viewerAnnotations()
    const creates = []
    const updates = []
    const deletes = []
    if (dirtyImageKeys.size === 0) {
      return { creates, updates, deletes, total: 0 }
    }

    const cleanKeys = []
    for (const key of dirtyImageKeys) {
      const ann = anns?.images?.[key]
      const img = findImageForAnnotationKey(key)
      const keySynced = syncedBoxesByKey.get(key)
      const presentIds = keySynced ? new Set() : null
      let keyHasChanges = false

      for (const box of ann?.boxes || []) {
        if (Number.isInteger(box?.serverShapeId) && syncedBoxesById.has(box.serverShapeId)) {
          if (presentIds) presentIds.add(box.serverShapeId)
          const syncedEntry = syncedBoxesById.get(box.serverShapeId)
          if (syncedEntry && isBoxModifiedFromSynced(box, syncedEntry.box)) {
            keyHasChanges = true
            updates.push({
              imageKey: key,
              image: img ?? syncedEntry.image,
              box,
              syncedBox: syncedEntry.box,
            })
          }
        } else if (img) {
          keyHasChanges = true
          creates.push({ imageKey: key, image: img, box })
        }
      }

      if (keySynced) {
        for (const [shapeId, syncedEntry] of keySynced.entries()) {
          if (!presentIds.has(shapeId)) {
            keyHasChanges = true
            deletes.push({
              shapeId,
              imageKey: syncedEntry.imageKey,
              image: syncedEntry.image,
              box: syncedEntry.box,
            })
          }
        }
      }

      if (!keyHasChanges) {
        cleanKeys.push(key)
      }
    }

    for (const key of cleanKeys) {
      dirtyImageKeys.delete(key)
    }

    return {
      creates,
      updates,
      deletes,
      total: creates.length + updates.length + deletes.length,
    }
  })

  createEffect(() => {
    const minutes = autoSaveMinutes()
    if (!canEditAnnotations() || !Number.isFinite(minutes) || minutes <= 0) return
    const intervalMs = minutes * 60 * 1000
    const timer = setInterval(() => {
      if (dirtySummary().total > 0 && !syncBusy()) {
        void syncPendingChanges({ reason: 'autosave' })
      }
    }, intervalMs)
    onCleanup(() => clearInterval(timer))
  })

  createEffect(() => {
    const options = labelOptions()
    if (options.length === 0) {
      setSelectedDrawLabel('')
      return
    }
    const current = untrack(selectedDrawLabel)
    if (current && options.some((opt) => opt.name === current)) return
    let saved = ''
    try {
      saved = localStorage.getItem(LAST_DRAW_LABEL_STORAGE_KEY) || ''
    } catch { /* Storage is optional. */ }
    const matched = options.find((opt) => opt.name === saved)
    setSelectedDrawLabel(matched ? matched.name : options[0].name)
  })

  function handleSelectDrawLabel(name) {
    setSelectedDrawLabel(name)
    try {
      localStorage.setItem(LAST_DRAW_LABEL_STORAGE_KEY, name)
    } catch { /* Storage is optional. */ }
  }

  const activeLabelOption = createMemo(() => {
    const options = labelOptions()
    const name = selectedDrawLabel()
    return options.find((opt) => opt.name === name) ?? options[0] ?? null
  })

  const remainingJobSuffix = createMemo(() => {
    const job = workingJob()
    if (!job) return null
    const list = viewerImages()
    const n = list.length
    const suffix = new Uint32Array(n + 1)
    for (let i = n - 1; i >= 0; i -= 1) {
      const img = list[i]
      const inJob = !Number.isInteger(img?.frameId) || (img.frameId >= job.startFrame && img.frameId <= job.stopFrame)
      suffix[i] = suffix[i + 1] + (inJob ? 1 : 0)
    }
    return suffix
  })

  const remainingFramesCount = createMemo(() => {
    const list = viewerImages()
    const start = viewerIndex() + 1
    if (start >= list.length) return 0
    const suffix = remainingJobSuffix()
    return suffix ? suffix[start] : list.length - start
  })

  const selectedBoxes = createMemo(() => {
    const boxes = currentBoxes()
    const imageKey = currentImageKey()
    return selectedBoxIndices()
      .map((idx) => (idx >= 0 && idx < boxes.length ? boxes[idx] : null))
      .filter((box) => box && !isBoxHidden(box, imageKey))
  })

  const primarySelectedBoxIndex = createMemo(() => {
    const indices = selectedBoxIndices()
    const boxes = currentBoxes()
    const imageKey = currentImageKey()
    for (let i = indices.length - 1; i >= 0; i -= 1) {
      const idx = indices[i]
      if (idx >= 0 && idx < boxes.length && !isBoxHidden(boxes[idx], imageKey)) {
        return idx
      }
    }
    return null
  })

  const selectedBox = createMemo(() => {
    const idx = primarySelectedBoxIndex()
    const boxes = currentBoxes()
    return idx != null && idx >= 0 && idx < boxes.length ? boxes[idx] : null
  })

  const hoveredBox = createMemo(() => {
    if (drawMode()) return null
    const idx = hoveredBoxIndex()
    const boxes = currentBoxes()
    const box = idx != null && idx >= 0 && idx < boxes.length ? boxes[idx] : null
    return box && !isBoxHidden(box) ? box : null
  })

  const activeHandleBoxIndex = createMemo(() => {
    if (!showBoxes() || !canEditAnnotations() || isFrameLockedByJob()) return null
    if (resizeDraft()) return resizeDraft().boxIndex
    if (drawMode() || drawDraft() || spacePanning()) return null
    const boxes = currentBoxes()
    const hoverIdx = hoveredBoxIndex()
    if (hoverIdx != null && hoverIdx >= 0 && hoverIdx < boxes.length && !isBoxHidden(boxes[hoverIdx])) {
      return hoverIdx
    }
    const indices = selectedBoxIndices()
    if (indices.length === 1) {
      const selIdx = indices[0]
      if (selIdx != null && selIdx >= 0 && selIdx < boxes.length && !isBoxHidden(boxes[selIdx])) {
        return selIdx
      }
    }
    return null
  })

  const activeHandleBox = createMemo(() => {
    const idx = activeHandleBoxIndex()
    const boxes = currentBoxes()
    const box = idx != null && idx >= 0 && idx < boxes.length ? boxes[idx] : null
    return box && box.shapeType !== 'mask' ? box : null
  })

  createEffect(() => {
    viewerIndex()
    displayedImage()
    workingJobId()
    maskSessionSizes = new WeakMap()
    cancelActiveMaskPaint()
    clearMaskPolyDraft()
    setHeadPreview(null)
    setPeekMask(false)
    setSelectedBoxIndices([])
    setHoveredBoxIndex(null)
    setCopyDialogOpen(false)
    cancelActiveResize()
    cancelActiveMarquee()
    if (!untrack(drawDraft)) setCursorImagePos(null)
  })

  createEffect(() => {
    if (isFrameLockedByJob()) {
      setSelectedBoxIndices([])
      setHoveredBoxIndex(null)
      setCopyDialogOpen(false)
      setMarqueeMode(false)
      cancelActiveResize()
      cancelActiveMarquee()
      if (!untrack(drawDraft)) setCursorImagePos(null)
    }
  })

  createEffect(() => {
    if (!showBoxes()) {
      setHideAllFrameKeys((prev) => (prev.size > 0 ? new Set() : prev))
      setSelectedBoxIndices([])
      setHoveredBoxIndex(null)
      setCopyDialogOpen(false)
      setDrawMode(false)
      setMarqueeMode(false)
      exitMaskEditMode()
      cancelActiveDraw()
      cancelActiveResize()
      cancelActiveMarquee()
      cancelActiveMaskPaint()
      setCursorImagePos(null)
    }
  })

  function toggleDrawMode(force) {
    if (!canDrawBox()) return
    const next = typeof force === 'boolean' ? force : !drawMode()
    if (next && isFrameLockedByJob()) return
    if (next && maskTool()) exitMaskEditMode()
    setDrawMode(next)
    if (next) {
      setShowBoxes(true)
      setMarqueeMode(false)
      cancelActiveMarquee()
      setHoveredBoxIndex(null)
      setCopyDialogOpen(false)
      cancelActiveResize()
    } else {
      cancelActiveDraw()
      setCursorImagePos(null)
    }
  }

  function toggleMarqueeMode(force) {
    if (!canEditAnnotations()) return
    const next = typeof force === 'boolean' ? force : !marqueeMode()
    if (next && isFrameLockedByJob()) return
    if (next && maskTool()) exitMaskEditMode()
    if (next) {
      setShowBoxes(true)
      if (drawMode()) toggleDrawMode(false)
      setMarqueeMode(true)
    } else {
      setMarqueeMode(false)
      cancelActiveMarquee()
    }
  }

  function enqueueMutation(task) {
    setMutationCount((n) => n + 1)
    const run = mutationQueue.then(task, task)
    mutationQueue = run.catch(() => {})
    return run.finally(() => {
      setMutationCount((n) => Math.max(0, n - 1))
    })
  }

  function pushHistory(action) {
    setUndoStack((prev) => [...prev.slice(-(MAX_HISTORY_SIZE - 1)), { ...action, jobId: workingJobId() }])
    setRedoStack([])
  }

  function isSameBox(a, b) {
    return (
      a.label === b.label &&
      Math.abs(a.xtl - b.xtl) < 0.5 &&
      Math.abs(a.ytl - b.ytl) < 0.5 &&
      Math.abs(a.xbr - b.xbr) < 0.5 &&
      Math.abs(a.ybr - b.ybr) < 0.5
    )
  }

  function resolveAnnotationKey(img, currentAnns) {
    if (!img || !currentAnns) return null
    if (currentAnns.images[img.key]) return img.key
    return findAnnotationKey(
      img,
      currentAnns.images,
      currentAnns.lookupById,
      currentAnns.lookupByName,
    )
  }

  function findAnnotationForImage(img, currentAnns) {
    const key = resolveAnnotationKey(img, currentAnns)
    return key ? currentAnns.images[key] : null
  }

  function appendBoxesToAnnotations(entries) {
    if (entries.length === 0) return
    for (const { key } of entries) {
      if (key) dirtyImageKeys.add(key)
    }
    setViewerAnnotations((prev) => {
      const nextImages = { ...prev.images }
      for (const { key, box } of entries) {
        const existing = nextImages[key]
        if (existing) {
          nextImages[key] = { ...existing, boxes: [...existing.boxes, box] }
        }
      }
      return { ...prev, images: nextImages }
    })
  }

  function replaceBoxInAnnotations(key, targetBox, nextBox) {
    if (!key) return
    dirtyImageKeys.add(key)
    setViewerAnnotations((prev) => {
      const existing = prev.images[key]
      if (!existing) return prev
      const targetId = targetBox.serverShapeId
      const targetLocalId = targetBox.localId
      let replaced = false
      const nextBoxes = existing.boxes.map((candidate) => {
        if (replaced) return candidate
        const match =
          candidate === targetBox ||
          (typeof targetLocalId === 'string' && candidate.localId === targetLocalId) ||
          (Number.isInteger(targetId) && candidate.serverShapeId === targetId)
        if (!match) return candidate
        replaced = true
        return nextBox
      })
      if (!replaced) return prev
      return {
        ...prev,
        images: {
          ...prev.images,
          [key]: { ...existing, boxes: nextBoxes },
        },
      }
    })
  }

  const RESIZE_HANDLES = [
    { id: 'nw', cursor: 'nwse-resize', xSide: 'left', ySide: 'top' },
    { id: 'n', cursor: 'ns-resize', xSide: 'mid', ySide: 'top' },
    { id: 'ne', cursor: 'nesw-resize', xSide: 'right', ySide: 'top' },
    { id: 'e', cursor: 'ew-resize', xSide: 'right', ySide: 'mid' },
    { id: 'se', cursor: 'nwse-resize', xSide: 'right', ySide: 'bottom' },
    { id: 's', cursor: 'ns-resize', xSide: 'mid', ySide: 'bottom' },
    { id: 'sw', cursor: 'nesw-resize', xSide: 'left', ySide: 'bottom' },
    { id: 'w', cursor: 'ew-resize', xSide: 'left', ySide: 'mid' },
  ]

  function computeResizedBounds(originalBox, handle, pt, maxW, maxH, clampToImage = true) {
    const minSize = 1
    const roundCoord = (v) => Math.round(v * 100) / 100
    const boundX = clampToImage && maxW > 0 ? clamp(pt.x, 0, maxW) : pt.x
    const boundY = clampToImage && maxH > 0 ? clamp(pt.y, 0, maxH) : pt.y
    let xtl = originalBox.xtl
    let ytl = originalBox.ytl
    let xbr = originalBox.xbr
    let ybr = originalBox.ybr

    if (handle.includes('w')) xtl = Math.min(boundX, xbr - minSize)
    if (handle.includes('e')) xbr = Math.max(boundX, xtl + minSize)
    if (handle.includes('n')) ytl = Math.min(boundY, ybr - minSize)
    if (handle.includes('s')) ybr = Math.max(boundY, ytl + minSize)

    return {
      xtl: roundCoord(xtl),
      ytl: roundCoord(ytl),
      xbr: roundCoord(xbr),
      ybr: roundCoord(ybr),
    }
  }

  function clampBoxToImage(bounds, maxW, maxH, minSize = 1) {
    const roundCoord = (v) => Math.round(v * 100) / 100
    let xtl = maxW > 0 ? clamp(bounds.xtl, 0, maxW) : bounds.xtl
    let ytl = maxH > 0 ? clamp(bounds.ytl, 0, maxH) : bounds.ytl
    let xbr = maxW > 0 ? clamp(bounds.xbr, 0, maxW) : bounds.xbr
    let ybr = maxH > 0 ? clamp(bounds.ybr, 0, maxH) : bounds.ybr
    if (xbr - xtl < minSize) {
      if (maxW <= 0 || xtl + minSize <= maxW) xbr = xtl + minSize
      else xtl = Math.max(0, xbr - minSize)
    }
    if (ybr - ytl < minSize) {
      if (maxH <= 0 || ytl + minSize <= maxH) ybr = ytl + minSize
      else ytl = Math.max(0, ybr - minSize)
    }
    return {
      xtl: roundCoord(xtl),
      ytl: roundCoord(ytl),
      xbr: roundCoord(xbr),
      ybr: roundCoord(ybr),
    }
  }

  function computeMovedBounds(originalBox, dx, dy, maxW, maxH) {
    const roundCoord = (v) => Math.round(v * 100) / 100
    const w = originalBox.xbr - originalBox.xtl
    const h = originalBox.ybr - originalBox.ytl
    let xtl = originalBox.xtl + dx
    let ytl = originalBox.ytl + dy
    if (maxW > 0) xtl = clamp(xtl, 0, Math.max(0, maxW - w))
    if (maxH > 0) ytl = clamp(ytl, 0, Math.max(0, maxH - h))
    return {
      xtl: roundCoord(xtl),
      ytl: roundCoord(ytl),
      xbr: roundCoord(xtl + w),
      ybr: roundCoord(ytl + h),
    }
  }

  function commitResizedBox(draft) {
    if (!canResizeBox() || !draft?.image || !isImageInWorkingJob(draft.image)) return
    setCopyNotice(null)
    const isMove = draft.handle === 'move'
    const nextBox = {
      ...draft.originalBox,
      xtl: draft.xtl,
      ytl: draft.ytl,
      xbr: draft.xbr,
      ybr: draft.ybr,
    }
    replaceBoxInAnnotations(draft.imageKey, draft.originalBox, nextBox)
    pushHistory({
      kind: 'update',
      label: `${isMove ? 'Di chuyển' : 'Đổi kích thước'} box "${draft.originalBox.label}"`,
      image: draft.image,
      imageKey: draft.imageKey,
      beforeBox: draft.originalBox,
      afterBox: nextBox,
      navigateIndex: draft.navigateIndex,
    })
    setCopyNotice({
      type: 'info',
      text: `${isMove ? 'Đã di chuyển' : 'Đã cập nhật kích thước'} box "${draft.originalBox.label}".`,
    })
  }

  function startBoxResize(event, handleId, targetBoxIndex = hoveredBoxIndex() ?? primarySelectedBoxIndex()) {
    if (event.button !== 0 || !showBoxes() || !canResizeBox() || isFrameLockedByJob() || drawDraft() || spacePanning()) return
    const img = displayedImage()
    const ann = currentAnnotation()
    const boxes = currentBoxes()
    const boxIndex = targetBoxIndex
    const box = boxIndex != null && boxIndex >= 0 && boxIndex < boxes.length ? boxes[boxIndex] : null
    if (!img || !box || box.shapeType === 'mask' || boxIndex == null) return

    event.stopPropagation()
    event.preventDefault()
    setSelectedBoxIndices([boxIndex])

    const imageKey = resolveAnnotationKey(img, viewerAnnotations()) ?? img.key
    const maxW = ann && ann.width ? ann.width : (img.width || 0)
    const maxH = ann && ann.height ? ann.height : (img.height || 0)

    cancelActiveResize()
    setResizeDraft({
      image: img,
      imageKey,
      boxIndex,
      originalBox: box,
      handle: handleId,
      xtl: box.xtl,
      ytl: box.ytl,
      xbr: box.xbr,
      ybr: box.ybr,
      navigateIndex: viewerIndex(),
    })

    const onWindowMouseMove = frameHandler((moveEvent) => {
      const pt = toImageCoords(moveEvent.clientX, moveEvent.clientY, { clampToImage: false })
      if (!pt) return
      setResizeDraft((prev) => (
        prev
          ? { ...prev, ...computeResizedBounds(prev.originalBox, prev.handle, pt, maxW, maxH, false) }
          : null
      ))
    })

    const onWindowMouseUp = (upEvent) => {
      if (upEvent.button === 2) {
        cancelActiveResize()
        return
      }
      if (upEvent.button !== 0) return
      onWindowMouseMove.flush()
      const draft = untrack(resizeDraft)
      cancelActiveResize()
      if (!draft) return
      const clampedDraft = {
        ...draft,
        ...clampBoxToImage(draft, maxW, maxH),
      }
      const changed =
        Math.abs(clampedDraft.xtl - clampedDraft.originalBox.xtl) >= 0.01 ||
        Math.abs(clampedDraft.ytl - clampedDraft.originalBox.ytl) >= 0.01 ||
        Math.abs(clampedDraft.xbr - clampedDraft.originalBox.xbr) >= 0.01 ||
        Math.abs(clampedDraft.ybr - clampedDraft.originalBox.ybr) >= 0.01
      if (!changed) return
      void commitResizedBox(clampedDraft)
    }

    window.addEventListener('mousemove', onWindowMouseMove)
    window.addEventListener('mouseup', onWindowMouseUp)
    activeResizeCleanup = () => {
      onWindowMouseMove.cancel()
      window.removeEventListener('mousemove', onWindowMouseMove)
      window.removeEventListener('mouseup', onWindowMouseUp)
    }
  }

  let suppressNextBoxClick = false

  function selectObject(event, index) {
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      setSelectedBoxIndices((prev) =>
        prev.includes(index)
          ? prev.filter((i) => i !== index)
          : [...prev, index],
      )
    } else {
      setSelectedBoxIndices((prev) =>
        prev.length === 1 && prev[0] === index ? [] : [index],
      )
    }
    setCopyNotice(null)
  }

  function handleBoxMouseDown(event, boxIndex) {
    if (!canEditAnnotations() || isFrameLockedByJob() || drawMode()) return
    event.stopPropagation()
    if (event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.button !== 0 || spacePanning() || !canResizeBox()) return
    const img = displayedImage()
    const ann = currentAnnotation()
    const boxes = currentBoxes()
    const box = boxIndex >= 0 && boxIndex < boxes.length ? boxes[boxIndex] : null
    const startPt = toImageCoords(event.clientX, event.clientY, { clampToImage: false })
    if (!img || !box || box.shapeType === 'mask' || !startPt) return

    event.preventDefault()
    const startClientX = event.clientX
    const startClientY = event.clientY
    const imageKey = resolveAnnotationKey(img, viewerAnnotations()) ?? img.key
    const maxW = ann && ann.width ? ann.width : (img.width || 0)
    const maxH = ann && ann.height ? ann.height : (img.height || 0)
    let moved = false

    cancelActiveResize()

    const onWindowMouseMove = frameHandler((moveEvent) => {
      const dist = Math.hypot(moveEvent.clientX - startClientX, moveEvent.clientY - startClientY)
      if (!moved) {
        if (dist < 3) return
        moved = true
        suppressNextBoxClick = true
        setSelectedBoxIndices([boxIndex])
        document.body.style.cursor = 'move'
        setResizeDraft({
          image: img,
          imageKey,
          boxIndex,
          originalBox: box,
          handle: 'move',
          xtl: box.xtl,
          ytl: box.ytl,
          xbr: box.xbr,
          ybr: box.ybr,
          navigateIndex: viewerIndex(),
        })
      }
      const pt = toImageCoords(moveEvent.clientX, moveEvent.clientY, { clampToImage: false })
      if (!pt) return
      setResizeDraft((prev) => (
        prev
          ? { ...prev, ...computeMovedBounds(prev.originalBox, pt.x - startPt.x, pt.y - startPt.y, maxW, maxH) }
          : null
      ))
    })

    const onWindowMouseUp = (upEvent) => {
      if (upEvent.button === 2) {
        cancelActiveResize()
        return
      }
      if (upEvent.button !== 0) return
      onWindowMouseMove.flush()
      const draft = untrack(resizeDraft)
      cancelActiveResize()
      if (!moved || !draft) return
      const changed =
        Math.abs(draft.xtl - draft.originalBox.xtl) >= 0.01 ||
        Math.abs(draft.ytl - draft.originalBox.ytl) >= 0.01 ||
        Math.abs(draft.xbr - draft.originalBox.xbr) >= 0.01 ||
        Math.abs(draft.ybr - draft.originalBox.ybr) >= 0.01
      if (!changed) return
      void commitResizedBox(draft)
    }

    window.addEventListener('mousemove', onWindowMouseMove)
    window.addEventListener('mouseup', onWindowMouseUp)
    activeResizeCleanup = () => {
      onWindowMouseMove.cancel()
      window.removeEventListener('mousemove', onWindowMouseMove)
      window.removeEventListener('mouseup', onWindowMouseUp)
    }
  }

  function removeBoxesFromAnnotations(entries) {
    if (entries.length === 0) return
    for (const { key } of entries) {
      if (key) dirtyImageKeys.add(key)
    }
    setViewerAnnotations((prev) => {
      const nextImages = { ...prev.images }
      const byKey = new Map()
      for (const { key, box } of entries) {
        if (!byKey.has(key)) byKey.set(key, [])
        byKey.get(key).push(box)
      }
      for (const [key, boxesToRemove] of byKey) {
        const existing = nextImages[key]
        if (!existing) continue
        const removeIds = new Set(boxesToRemove.map((b) => b.serverShapeId).filter((id) => Number.isInteger(id)))
        const removeLocalIds = new Set(boxesToRemove.map((b) => b.localId).filter((id) => typeof id === 'string' && id.length > 0))
        const removeRefs = new Set(boxesToRemove)
        nextImages[key] = {
          ...existing,
          boxes: existing.boxes.filter((candidate) => {
            if (Number.isInteger(candidate.serverShapeId) && removeIds.has(candidate.serverShapeId)) return false
            if (typeof candidate.localId === 'string' && removeLocalIds.has(candidate.localId)) return false
            return !removeRefs.has(candidate)
          }),
        }
      }
      return { ...prev, images: nextImages }
    })
  }

  function currentPendingBoxes() {
    const img = displayedImage()
    if (!img) return []
    const map = pendingBoxesByKey()
    const key = resolveAnnotationKey(img, viewerAnnotations()) ?? img.key
    return map[key] ?? []
  }

  const clampedCopyCount = createMemo(() => {
    const max = remainingFramesCount()
    if (max <= 0) return 0
    const parsed = Math.floor(Number(copyFrameCount()) || 0)
    return Math.min(Math.max(1, parsed), max)
  })

  const copyPreviewTargets = createMemo(() => {
    if (!copyDialogOpen()) return []
    const count = clampedCopyCount()
    if (count <= 0) return []
    const list = viewerImages()
    const start = viewerIndex() + 1
    const job = workingJob()
    if (!job) return list.slice(start, start + count)
    const targets = []
    for (let i = start; i < list.length && targets.length < count; i += 1) {
      const img = list[i]
      if (!Number.isInteger(img?.frameId) || (img.frameId >= job.startFrame && img.frameId <= job.stopFrame)) {
        targets.push(img)
      }
    }
    return targets
  })

  const isColorAdjusted = createMemo(() => {
    const s = colorSettings()
    const a = appearanceSettings()
    return (
      s.brightness !== 100 ||
      s.contrast !== 100 ||
      s.saturation !== 100 ||
      s.gamma !== 100 ||
      a.colorBy !== DEFAULT_APPEARANCE_SETTINGS.colorBy ||
      a.opacity !== DEFAULT_APPEARANCE_SETTINGS.opacity ||
      a.selectedOpacity !== DEFAULT_APPEARANCE_SETTINGS.selectedOpacity
    )
  })

  function updateAppearanceSetting(key, value) {
    setAppearanceSettings((prev) => {
      const next = { ...prev, [key]: value }
      try {
        localStorage.setItem(APPEARANCE_SETTINGS_STORAGE_KEY, JSON.stringify(next))
      } catch { /* Storage is optional. */ }
      return next
    })
  }

  function updateMaskOverlapSettings(patch) {
    setMaskOverlapSettings((prev) => saveMaskOverlapSettings({ ...prev, ...patch }))
  }

  const gammaExponent = createMemo(() => 100 / Math.max(25, colorSettings().gamma))

  const imageFilterStyle = createMemo(() => {
    const { brightness, contrast, saturation, gamma } = colorSettings()
    const parts = []
    if (gamma !== 100) parts.push('url(#viewer-color-gamma)')
    if (brightness !== 100) parts.push(`brightness(${brightness}%)`)
    if (contrast !== 100) parts.push(`contrast(${contrast}%)`)
    if (saturation !== 100) parts.push(`saturate(${saturation}%)`)
    return parts.length > 0 ? parts.join(' ') : 'none'
  })

  function updateColorSetting(key, value) {
    setColorSettings((prev) => {
      const next = { ...prev, [key]: value }
      try {
        localStorage.setItem(COLOR_SETTINGS_STORAGE_KEY, JSON.stringify(next))
      } catch { /* Storage is optional. */ }
      return next
    })
  }

  function resetColorSettings() {
    const next = { ...DEFAULT_COLOR_SETTINGS }
    setColorSettings(next)
    const nextApp = { ...DEFAULT_APPEARANCE_SETTINGS }
    setAppearanceSettings(nextApp)
    try {
      localStorage.setItem(COLOR_SETTINGS_STORAGE_KEY, JSON.stringify(next))
      localStorage.setItem(APPEARANCE_SETTINGS_STORAGE_KEY, JSON.stringify(nextApp))
    } catch { /* Storage is optional. */ }
  }

  function toggleColorPanel() {
    setColorPanelOpen((prev) => {
      const next = !prev
      if (next) {
        setCopyDialogOpen(false)
        setCapturingShortcutAction(null)
        setShortcutsPanelOpen(false)
      }
      return next
    })
  }

  function toggleShortcutsPanel() {
    setShortcutsPanelOpen((prev) => {
      const next = !prev
      if (next) {
        setColorPanelOpen(false)
        setCopyDialogOpen(false)
      } else {
        setCapturingShortcutAction(null)
      }
      return next
    })
  }

  function handleResetShortcuts() {
    setCapturingShortcutAction(null)
    const next = resetImageViewShortcuts()
    setShortcuts(next)
  }

  function openCopyDialog() {
    if (isFrameLockedByJob() || selectedBoxes().length === 0 || remainingFramesCount() <= 0 || editBusy()) return
    const max = remainingFramesCount()
    if (copyFrameCount() > max || copyFrameCount() < 1) {
      setCopyFrameCount(Math.min(5, max))
    }
    setCopyNotice(null)
    setColorPanelOpen(false)
    setCapturingShortcutAction(null)
    setShortcutsPanelOpen(false)
    setCopyDialogOpen((prev) => !prev)
  }

  function handleRememberBox(overrideBoxes) {
    const boxes = Array.isArray(overrideBoxes) ? overrideBoxes : selectedBoxes()
    if (boxes.length === 0 || !canCopyBox()) return
    setCopiedBoxes(boxes)
    setCopyNotice({
      type: 'info',
      text: boxes.length === 1
        ? `Đã ghi nhớ "${boxes[0].label}". Chuyển tới ảnh cần dán rồi bấm "Dán box".`
        : `Đã ghi nhớ ${boxes.length} box. Chuyển tới ảnh cần dán rồi bấm "Dán ${boxes.length} box".`,
    })
  }

  function commitDrawnBox(draft) {
    const target = displayedImage()
    const labelOpt = activeLabelOption()
    const targetIndex = displayedViewerIndex()
    if (!target || !labelOpt || !canDrawBox() || isFrameLockedByJob() || !isImageInWorkingJob(target)) return

    const ann = currentAnnotation()
    const maxW = ann && ann.width ? ann.width : (target.width || 0)
    const maxH = ann && ann.height ? ann.height : (target.height || 0)
    const startX = maxW > 0 ? clamp(draft.startX, 0, maxW) : draft.startX
    const currentX = maxW > 0 ? clamp(draft.currentX, 0, maxW) : draft.currentX
    const startY = maxH > 0 ? clamp(draft.startY, 0, maxH) : draft.startY
    const currentY = maxH > 0 ? clamp(draft.currentY, 0, maxH) : draft.currentY

    const xtl = Math.round(Math.min(startX, currentX) * 100) / 100
    const ytl = Math.round(Math.min(startY, currentY) * 100) / 100
    const xbr = Math.round(Math.max(startX, currentX) * 100) / 100
    const ybr = Math.round(Math.max(startY, currentY) * 100) / 100
    if (xbr - xtl < 1 || ybr - ytl < 1) return

    setCopiedBoxes([])

    const targetKey = resolveAnnotationKey(target, viewerAnnotations()) ?? target.key
    const newBox = createLocalBox({
      label: labelOpt.name,
      labelId: labelOpt.id,
      xtl,
      ytl,
      xbr,
      ybr,
      occluded: false,
      zOrder: 0,
      group: 0,
      source: 'manual',
    })
    setDrawMode(false)
    setMarqueeMode(false)
    cancelActiveDraw()
    setCursorImagePos(null)
    setCopyNotice(null)
    appendBoxesToAnnotations([{ key: targetKey, box: newBox }])
    pushHistory({
      kind: 'create',
      label: `vẽ "${labelOpt.name}" (Frame ${target.frameId ?? targetIndex + 1})`,
      items: [{ imageKey: targetKey, image: target, box: newBox }],
      navigateIndex: targetIndex,
    })
    setCopyNotice({
      type: 'success',
      text: `Đã vẽ box "${labelOpt.name}" trên Frame ${target.frameId ?? targetIndex + 1} (nhấn Ctrl+S để lưu).`,
    })
  }

  function deleteBoxesAt(entries) {
    const target = displayedImage()
    const targetIndex = displayedViewerIndex()
    const list = (entries || []).filter((entry) => entry?.box)
    if (list.length === 0 || !target || !canDeleteBox() || !isImageInWorkingJob(target)) return
    const targetKey = resolveAnnotationKey(target, viewerAnnotations()) ?? target.key
    const removedEntries = list.map(({ box }) => ({ key: targetKey, box }))

    setSelectedBoxIndices([])
    setHoveredBoxIndex(null)
    cancelActiveResize()
    cancelActiveMarquee()
    setCopyDialogOpen(false)
    setCopyNotice(null)
    removeBoxesFromAnnotations(removedEntries)

    const frameLabel = target.frameId ?? targetIndex + 1
    pushHistory({
      kind: 'delete',
      label: list.length === 1
        ? `xóa "${list[0].box.label}" (Frame ${frameLabel})`
        : `xóa ${list.length} box (Frame ${frameLabel})`,
      items: list.map(({ box }) => ({ imageKey: targetKey, image: target, box })),
      navigateIndex: targetIndex,
    })
    setCopyNotice({
      type: 'success',
      text: list.length === 1
        ? `Đã xóa "${list[0].box.label}" trên Frame ${frameLabel}.`
        : `Đã xóa ${list.length} box trên Frame ${frameLabel}.`,
    })
  }

  async function handleDeleteSelectedBoxes() {
    const boxes = currentBoxes()
    const imageKey = currentImageKey()
    const entries = selectedBoxIndices()
      .filter((idx) => idx >= 0 && idx < boxes.length && !isBoxHidden(boxes[idx], imageKey))
      .map((idx) => ({ box: boxes[idx], boxIndex: idx }))
    await deleteBoxesAt(entries)
  }

  function focusActionFrame(action) {
    if (!showBoxes()) setShowBoxes(true)
    setSelectedBoxIndices([])
    setCopyDialogOpen(false)
    if (
      Number.isInteger(action.navigateIndex) &&
      action.navigateIndex >= 0 &&
      action.navigateIndex < viewerImages().length &&
      action.navigateIndex !== viewerIndex()
    ) {
      setViewerIndex(action.navigateIndex)
    }
  }

  function collectKeepBoxes(items, currentAnns) {
    const deleteIds = new Set(items.map((item) => item.box.serverShapeId).filter((id) => Number.isInteger(id)))
    const keepBoxes = []
    const seenKeys = new Set(items.map((item) => item.imageKey))
    for (const key of seenKeys) {
      const ann = currentAnns.images[key]
      for (const candidate of ann?.boxes || []) {
        if (Number.isInteger(candidate.serverShapeId) && candidate.serverPayload && !deleteIds.has(candidate.serverShapeId)) {
          keepBoxes.push(candidate)
        }
      }
    }
    return keepBoxes
  }

  function handleChangeBoxLabel(targetBox, nextLabelOpt) {
    const image = activeImage()
    const imageKey = image ? (resolveAnnotationKey(image, viewerAnnotations()) ?? image.key) : ''
    const navigateIndex = viewerIndex()
    if (!canResizeBox() || !image || !targetBox || !nextLabelOpt || !isImageInWorkingJob(image)) return
    if (targetBox.label === nextLabelOpt.name && (targetBox.labelId == null || targetBox.labelId === nextLabelOpt.id)) {
      return
    }
    setCopyNotice(null)
    const nextBox = {
      ...targetBox,
      label: nextLabelOpt.name,
      labelId: nextLabelOpt.id ?? targetBox.labelId,
    }
    replaceBoxInAnnotations(imageKey, targetBox, nextBox)
    pushHistory({
      kind: 'update',
      label: `Đổi nhãn "${targetBox.label}" → "${nextLabelOpt.name}"`,
      image,
      imageKey,
      beforeBox: targetBox,
      afterBox: nextBox,
      navigateIndex,
    })
    setCopyNotice({
      type: 'info',
      text: `Đã đổi nhãn box thành "${nextLabelOpt.name}".`,
    })
  }

  // Preflight the entire group before undoing any mask changes.
  function maskHistoryMatches(action, undo) {
    const updates = action.kind === 'update' ? [action] : action.updates || []
    const present = updates.map(u => ({ ...u, box: undo ? u.afterBox : u.beforeBox }))
    const creates = action.kind === 'create' ? action.items : action.creates || []
    const deletes = action.kind === 'delete' ? action.items : action.deletes || []
    present.push(...(undo ? creates : deletes))
    const absent = undo ? deletes : creates
    function matches(item, required) {
      const { box, image, imageKey } = item
      if (box?.shapeType !== 'mask') return true
      if (action.jobId !== workingJobId() || !isImageInWorkingJob(image) || protectedMask(box)) return false
      const boxes = viewerAnnotations()?.images?.[imageKey]?.boxes || []
      const found = boxes.filter(b => b === box ||
        (Number.isInteger(box.serverShapeId) && b.serverShapeId === box.serverShapeId) ||
        (box.localId && b.localId === box.localId))
      if (!required) return found.length === 0
      return found.length === 1 && !protectedMask(found[0]) && !isBoxHidden(found[0], imageKey) &&
        !isBoxModifiedFromSynced(found[0], box)
    }
    return present.every(item => matches(item, true)) && absent.every(item => matches(item, false))
  }

  function runHistoryStep(direction) {
    const isUndo = direction === 'undo'
    const stack = isUndo ? undoStack() : redoStack()
    if (stack.length === 0 || editBusy() || isMaskPainting() || maskPolyPoints().length) return
    const action = stack[stack.length - 1]
    if (action.kind === 'update' ? !canResizeBox() : !canEditAnnotations()) return
    setCopyNotice(null)

    if (!maskHistoryMatches(action, isUndo)) {
      setCopyNotice({ type: 'info', text: 'Dừng hoàn tác vì job hoặc mask đã thay đổi, bị khóa hay đang ẩn.' })
      return
    }
    const shouldDelete = isUndo ? action.kind === 'create' : action.kind === 'delete'

    if (action.kind === 'batch') {
      if (isUndo) {
        for (const u of action.updates || []) {
          replaceBoxInAnnotations(u.imageKey, u.afterBox, u.beforeBox)
        }
        if (action.creates?.length) {
          removeBoxesFromAnnotations(action.creates.map((item) => ({ key: item.imageKey, box: item.box })))
        }
        if (action.deletes?.length) {
          appendBoxesToAnnotations(action.deletes.map((item) => ({ key: item.imageKey, box: item.box })))
        }
      } else {
        for (const u of action.updates || []) {
          replaceBoxInAnnotations(u.imageKey, u.beforeBox, u.afterBox)
        }
        if (action.creates?.length) {
          appendBoxesToAnnotations(action.creates.map((item) => ({ key: item.imageKey, box: item.box })))
        }
        if (action.deletes?.length) {
          removeBoxesFromAnnotations(action.deletes.map((item) => ({ key: item.imageKey, box: item.box })))
        }
      }
    } else if (action.kind === 'update') {
      const currentBox = isUndo ? action.afterBox : action.beforeBox
      const targetBox = isUndo ? action.beforeBox : action.afterBox
      replaceBoxInAnnotations(action.imageKey, currentBox, targetBox)
    } else if (shouldDelete) {
      removeBoxesFromAnnotations(action.items.map((item) => ({ key: item.imageKey, box: item.box })))
    } else {
      appendBoxesToAnnotations(action.items.map((item) => ({ key: item.imageKey, box: item.box })))
    }

    if (isUndo) {
      setUndoStack((prev) => prev.slice(0, -1))
      setRedoStack((prev) => [...prev, action])
    } else {
      setRedoStack((prev) => prev.slice(0, -1))
      setUndoStack((prev) => [...prev.slice(-(MAX_HISTORY_SIZE - 1)), action])
    }

    focusActionFrame(action)
    if (maskTool() && action.navigateIndex === displayedViewerIndex()) {
      const updated = action.kind === 'update' ? action : action.updates?.[0]
      const created = action.kind === 'create' ? action.items?.[0] : action.creates?.[0]
      const target = created ? (!isUndo && created.box) : (isUndo ? updated?.beforeBox : updated?.afterBox)
      if (target?.shapeType === 'mask') {
        const index = currentBoxes().findIndex(b => b === target ||
          (Number.isInteger(target.serverShapeId) && b.serverShapeId === target.serverShapeId) ||
          (target.localId && target.localId === b.localId))
        if (index >= 0) setSelectedBoxIndices([index])
      }
    }
    setCopyNotice({
      type: 'info',
      text: `${isUndo ? 'Đã hoàn tác' : 'Đã làm lại'}: ${action.label}.`,
    })
  }

  const handleUndo = () => runHistoryStep('undo')
  const handleRedo = () => runHistoryStep('redo')

  function handlePasteBox() {
    const boxes = copiedBoxes()
    const target = activeImage()
    const targetIndex = viewerIndex()
    if (boxes.length === 0 || !target || !canCopyBox() || editBusy() || !isImageInWorkingJob(target)) return

    const currentAnns = viewerAnnotations()
    const targetKey = resolveAnnotationKey(target, currentAnns) ?? target.key
    const ann = findAnnotationForImage(target, currentAnns)
    const existingBoxes = ann?.boxes || []
    const boxesToPaste = boxes.filter(
      (box) => !existingBoxes.some((existing) => isSameBox(existing, box)),
    )
    const frameLabel = target.frameId ?? targetIndex + 1

    if (boxesToPaste.length === 0) {
      setCopyNotice({
        type: 'info',
        text: boxes.length === 1
          ? `Frame ${frameLabel} đã có box giống hệt.`
          : `Frame ${frameLabel} đã có tất cả ${boxes.length} box giống hệt.`,
      })
      return
    }

    setCopyNotice(null)
    const createdEntries = boxesToPaste.map((box) => ({
      key: targetKey,
      box: createLocalBox(box),
    }))
    appendBoxesToAnnotations(createdEntries)
    if (createdEntries.length > 0) {
      pushHistory({
        kind: 'create',
        label: createdEntries.length === 1
          ? `dán "${createdEntries[0].box.label}" (Frame ${frameLabel})`
          : `dán ${createdEntries.length} box (Frame ${frameLabel})`,
        items: createdEntries.map(({ key, box: createdBox }) => ({
          imageKey: key,
          image: target,
          box: createdBox,
        })),
        navigateIndex: targetIndex,
      })
    }
    const skipped = boxes.length - boxesToPaste.length
    setCopyNotice({
      type: 'success',
      text: createdEntries.length === 1
        ? `Đã dán "${createdEntries[0].box.label}" vào Frame ${frameLabel}.`
        : skipped > 0
          ? `Đã dán ${createdEntries.length} box vào Frame ${frameLabel} (bỏ qua ${skipped} box trùng).`
          : `Đã dán ${createdEntries.length} box vào Frame ${frameLabel}.`,
    })
  }

  function handleCopyBoxSubmit(event) {
    event.preventDefault()
    const boxes = selectedBoxes()
    const targetIndex = viewerIndex()
    if (isFrameLockedByJob() || boxes.length === 0 || !canCopyBox() || editBusy()) return

    const candidates = copyPreviewTargets().filter((img) => isImageInWorkingJob(img))
    if (candidates.length === 0) return

    const currentAnns = viewerAnnotations()

    if (boxes.length === 1) {
      const box = boxes[0]
      const targetImages = skipDuplicateCopy()
        ? candidates.filter((img) => {
            const ann = findAnnotationForImage(img, currentAnns)
            return !(ann?.boxes || []).some((existing) => isSameBox(existing, box))
          })
        : candidates

      if (targetImages.length === 0) {
        setCopyNotice({
          type: 'info',
          text: `Cả ${candidates.length} frame kế tiếp đã có box giống hệt.`,
        })
        setCopyDialogOpen(false)
        return
      }

      setCopyNotice(null)
      const createdEntries = targetImages.map((img) => ({
        key: resolveAnnotationKey(img, currentAnns) ?? img.key,
        image: img,
        box: createLocalBox(box),
      }))
      appendBoxesToAnnotations(createdEntries.map(({ key, box: createdBox }) => ({ key, box: createdBox })))
      if (createdEntries.length > 0) {
        pushHistory({
          kind: 'create',
          label: `copy "${box.label}" (${createdEntries.length} frame)`,
          items: createdEntries.map(({ key, image, box: createdBox }) => ({
            imageKey: key,
            image,
            box: createdBox,
          })),
          navigateIndex: targetIndex,
        })
      }
      const skipped = candidates.length - targetImages.length
      setCopyDialogOpen(false)
      setCopyNotice({
        type: 'success',
        text:
          skipped > 0
            ? `Đã copy "${box.label}" sang ${createdEntries.length} frame (bỏ qua ${skipped} frame đã có).`
            : `Đã copy "${box.label}" sang ${createdEntries.length} frame kế tiếp.`,
      })
      return
    }

    const items = []
    let skippedCount = 0
    for (const img of candidates) {
      const ann = findAnnotationForImage(img, currentAnns)
      const existing = ann?.boxes || []
      for (const box of boxes) {
        if (skipDuplicateCopy() && existing.some((candidate) => isSameBox(candidate, box))) {
          skippedCount += 1
          continue
        }
        items.push({ image: img, box })
      }
    }

    if (items.length === 0) {
      setCopyNotice({
        type: 'info',
        text: `Cả ${candidates.length} frame kế tiếp đã có tất cả ${boxes.length} box giống hệt.`,
      })
      setCopyDialogOpen(false)
      return
    }

    setCopyNotice(null)
    const createdEntries = items.map(({ image: img, box }) => ({
      key: resolveAnnotationKey(img, currentAnns) ?? img.key,
      image: img,
      box: createLocalBox(box),
    }))
    appendBoxesToAnnotations(createdEntries.map(({ key, box: createdBox }) => ({ key, box: createdBox })))
    if (createdEntries.length > 0) {
      pushHistory({
        kind: 'create',
        label: `copy ${boxes.length} box (${candidates.length} frame)`,
        items: createdEntries.map(({ key, image, box: createdBox }) => ({
          imageKey: key,
          image,
          box: createdBox,
        })),
        navigateIndex: targetIndex,
      })
    }
    setCopyDialogOpen(false)
    setCopyNotice({
      type: 'success',
      text: skippedCount > 0
        ? `Đã copy ${createdEntries.length} box sang ${candidates.length} frame (bỏ qua ${skippedCount} box trùng).`
        : `Đã copy ${boxes.length} box sang ${candidates.length} frame kế tiếp (${createdEntries.length} box).`,
    })
  }

  function reconcileSyncedBoxesInAnnotations(pairs) {
    if (!pairs || pairs.length === 0) return
    const pairsByKey = new Map()
    for (const pair of pairs) {
      const key = pair?.item?.imageKey
      if (!key || !pair?.serverBox) continue
      if (!pairsByKey.has(key)) pairsByKey.set(key, [])
      pairsByKey.get(key).push(pair)
    }
    if (pairsByKey.size === 0) return
    setViewerAnnotations((prev) => {
      let nextImages = null
      for (const [key, keyPairs] of pairsByKey) {
        const existing = prev.images[key]
        if (!existing) continue
        let keyChanged = false
        const nextBoxes = existing.boxes.map((candidate) => {
          for (let i = 0; i < keyPairs.length; i += 1) {
            const { item, serverBox } = keyPairs[i]
            const targetBox = item.box
            const match =
              candidate === targetBox ||
              (typeof targetBox.localId === 'string' && candidate.localId === targetBox.localId) ||
              (Number.isInteger(targetBox.serverShapeId) && candidate.serverShapeId === targetBox.serverShapeId)
            if (!match) continue
            keyChanged = true
            if (!isBoxModifiedFromSynced(candidate, targetBox)) {
              return {
                ...serverBox,
                ...(candidate.localId ? { localId: candidate.localId } : {}),
              }
            }
            return {
              ...candidate,
              serverShapeId: serverBox.serverShapeId,
              serverPayload: serverBox.serverPayload,
            }
          }
          return candidate
        })
        if (keyChanged) {
          if (!nextImages) nextImages = { ...prev.images }
          nextImages[key] = { ...existing, boxes: nextBoxes }
        }
      }
      return nextImages ? { ...prev, images: nextImages } : prev
    })
  }

  function reconcileHistoryWithSyncedBoxes(createdPairs, updatedPairs, deletedIds) {
    const createdByLocalId = new Map()
    for (const { item, serverBox } of createdPairs) {
      if (item.box.localId && serverBox) {
        createdByLocalId.set(item.box.localId, serverBox)
      }
    }
    const updatedByShapeId = new Map()
    for (const { item, serverBox } of updatedPairs) {
      const sid = serverBox?.serverShapeId ?? item.box.serverShapeId
      if (Number.isInteger(sid) && serverBox) {
        updatedByShapeId.set(sid, serverBox)
      }
    }
    const deletedSet = new Set(deletedIds)

    const patchBox = (b) => {
      if (!b) return b
      if (b.localId && createdByLocalId.has(b.localId)) {
        const srv = createdByLocalId.get(b.localId)
        return {
          ...b,
          serverShapeId: srv.serverShapeId,
          serverPayload: srv.serverPayload,
        }
      }
      if (Number.isInteger(b.serverShapeId) && deletedSet.has(b.serverShapeId)) {
        const { serverShapeId: _sid, serverPayload: _sp, ...rest } = b
        return rest.localId ? rest : createLocalBox(rest)
      }
      if (Number.isInteger(b.serverShapeId) && updatedByShapeId.has(b.serverShapeId)) {
        const srv = updatedByShapeId.get(b.serverShapeId)
        return {
          ...b,
          serverPayload: srv.serverPayload ?? b.serverPayload,
        }
      }
      return b
    }

    const patchStack = (stack) =>
      stack.map((action) => {
        if (action.kind === 'batch') {
          return {
            ...action,
            creates: (action.creates || []).map((it) => ({ ...it, box: patchBox(it.box) })),
            updates: (action.updates || []).map((u) => ({
              ...u,
              beforeBox: patchBox(u.beforeBox),
              afterBox: patchBox(u.afterBox),
            })),
            deletes: (action.deletes || []).map((it) => ({ ...it, box: patchBox(it.box) })),
          }
        }
        if (action.kind === 'update') {
          return {
            ...action,
            beforeBox: patchBox(action.beforeBox),
            afterBox: patchBox(action.afterBox),
          }
        }
        return {
          ...action,
          items: action.items.map((it) => ({ ...it, box: patchBox(it.box) })),
        }
      })

    if (createdByLocalId.size > 0 || updatedByShapeId.size > 0 || deletedSet.size > 0) {
      setUndoStack(patchStack)
      setRedoStack(patchStack)
    }
  }

  async function syncPendingChanges({ reason = 'manual' } = {}) {
    if (isMaskPainting() || maskPolyPoints().length) {
      if (reason === 'manual') setCopyNotice({ type: 'info', text: 'Hãy hoàn tất nét cọ hoặc polygon trước khi lưu.' })
      return false
    }
    if (syncBusy() || !canEditAnnotations()) return false
    const diff = dirtySummary()
    if (diff.total === 0) {
      if (reason === 'manual') {
        setCopyNotice({
          type: 'info',
          text: 'Không có thay đổi chưa lưu.',
        })
      }
      return true
    }

    setSyncBusy(true)
    try {
      await enqueueMutation(async () => {
        const createdPairs = []
        const updatedPairs = []
        const deletedIds = []

        // 1. Creates
        if (diff.creates.length > 0) {
          if (diff.creates.length === 1 && canDrawBox()) {
            const item = diff.creates[0]
            const resolvedLabelId =
              item.box.labelId ??
              labelOptions().find((opt) => opt.name === item.box.label)?.id ??
              0
            const res = await props.source.createBox({
              targetImage: item.image,
              label: item.box.label,
              labelId: resolvedLabelId,
              shapeType: item.box.shapeType,
              maskRle: item.box.maskRle,
              xtl: item.box.xtl,
              ytl: item.box.ytl,
              xbr: item.box.xbr,
              ybr: item.box.ybr,
            })
            createdPairs.push({ item, serverBox: res.box })
          } else if (canRestoreBoxes()) {
            const res = await props.source.restoreBoxes({
              items: diff.creates.map((c) => ({ image: c.image, box: c.box })),
            })
            diff.creates.forEach((item, idx) => {
              const serverBox = res.restored?.[idx]?.box
              if (serverBox) createdPairs.push({ item, serverBox })
            })
          } else if (canDrawBox()) {
            for (const item of diff.creates) {
              const resolvedLabelId =
                item.box.labelId ??
                labelOptions().find((opt) => opt.name === item.box.label)?.id ??
                0
              const res = await props.source.createBox({
                targetImage: item.image,
                label: item.box.label,
                labelId: resolvedLabelId,
                shapeType: item.box.shapeType,
                maskRle: item.box.maskRle,
                xtl: item.box.xtl,
                ytl: item.box.ytl,
                xbr: item.box.xbr,
                ybr: item.box.ybr,
              })
              createdPairs.push({ item, serverBox: res.box })
            }
          }

          for (const { item, serverBox } of createdPairs) {
            if (Number.isInteger(serverBox?.serverShapeId)) {
              setSyncedBox(serverBox.serverShapeId, {
                imageKey: item.imageKey,
                image: item.image,
                box: { ...serverBox },
              })
            }
          }
          reconcileSyncedBoxesInAnnotations(createdPairs)
        }

        // 2. Updates
        if (diff.updates.length > 0) {
          if (typeof props.source.updateBoxes === 'function') {
            const res = await props.source.updateBoxes({
              items: diff.updates.map((u) => ({
                image: u.image,
                box: u.box,
                label: u.box.label,
                labelId: u.box.labelId,
                shapeType: u.box.shapeType,
                maskRle: u.box.maskRle,
                xtl: u.box.xtl,
                ytl: u.box.ytl,
                xbr: u.box.xbr,
                ybr: u.box.ybr,
              })),
            })
            diff.updates.forEach((item, idx) => {
              const serverBox = res.updated?.[idx]?.box
              if (serverBox) updatedPairs.push({ item, serverBox })
            })
          } else if (canResizeBox()) {
            for (const item of diff.updates) {
              const res = await props.source.updateBox({
                image: item.image,
                box: item.box,
                label: item.box.label,
                labelId: item.box.labelId,
                shapeType: item.box.shapeType,
                maskRle: item.box.maskRle,
                xtl: item.box.xtl,
                ytl: item.box.ytl,
                xbr: item.box.xbr,
                ybr: item.box.ybr,
              })
              if (res?.box) updatedPairs.push({ item, serverBox: res.box })
            }
          }

          for (const { item, serverBox } of updatedPairs) {
            const sid = serverBox?.serverShapeId ?? item.box.serverShapeId
            if (Number.isInteger(sid)) {
              setSyncedBox(sid, {
                imageKey: item.imageKey,
                image: item.image,
                box: { ...serverBox },
              })
            }
          }
          reconcileSyncedBoxesInAnnotations(updatedPairs)
        }

        // 3. Deletes
        if (diff.deletes.length > 0 && canDeleteBox()) {
          const currentAnns = viewerAnnotations()
          const deleteIdSet = new Set(diff.deletes.map((d) => d.shapeId))
          const affectedKeys = new Set(diff.deletes.map((d) => d.imageKey))
          const keepBoxes = []
          for (const key of affectedKeys) {
            const ann = currentAnns?.images?.[key]
            for (const candidate of ann?.boxes || []) {
              if (
                Number.isInteger(candidate.serverShapeId) &&
                candidate.serverPayload &&
                !deleteIdSet.has(candidate.serverShapeId)
              ) {
                keepBoxes.push(candidate)
              }
            }
          }
          await props.source.deleteBoxes({
            items: diff.deletes.map((d) => ({ image: d.image, box: d.box })),
            keepBoxes,
          })
          for (const d of diff.deletes) {
            deleteSyncedBox(d.shapeId)
            deletedIds.push(d.shapeId)
          }
        }

        batch(() => {
          reconcileHistoryWithSyncedBoxes(createdPairs, updatedPairs, deletedIds)
          setSyncedRevision((r) => r + 1)
          setCopyNotice({
            type: 'success',
            text:
              reason === 'autosave'
                ? `Tự động lưu: đã đồng bộ ${diff.total} thay đổi lên CVAT.`
                : `Đã đồng bộ ${diff.total} thay đổi lên CVAT.`,
          })
        })
      })
      return dirtySummary().total === 0
    } catch (err) {
      setCopyNotice({
        type: 'error',
        text: err instanceof Error ? err.message : String(err),
      })
      return false
    } finally {
      setSyncBusy(false)
    }
  }

  const imageLoadState = createMemo(() => {
    paintRevision()
    if (!activeImage()) return 'empty'

    const url = extractedUrls()[viewerIndex()]
    if (!url) return 'loading'

    const activeUrl = activeBuffer() === 1 ? image1Url() : image2Url()
    return activeUrl === url && paintedUrls.has(url) ? 'ready' : 'loading'
  })

  async function toggleFullscreen(force) {
    const root = viewerRootRef?.getRootNode?.()
    const currentlyFullscreen = Boolean(document.fullscreenElement || root?.fullscreenElement)
    const nextFullscreen = typeof force === 'boolean' ? force : !currentlyFullscreen
    try {
      if (!nextFullscreen) {
        navigator.keyboard?.unlock?.()
        if (currentlyFullscreen) {
          await document.exitFullscreen?.()
        }
      } else {
        const target = viewerRootRef?.requestFullscreen
          ? viewerRootRef
          : viewerRootRef?.getRootNode?.()?.host
        await target?.requestFullscreen?.()
        void navigator.keyboard?.lock?.(['Escape'])?.catch?.(() => {})
      }
    } catch {
      // Ignore fullscreen API rejections (e.g., unsupported or blocked by policy)
    }
  }

  return (
    <main ref={viewerRootRef} class="viewer-shell viewer-shell-contained" data-frame-id={currentAnnotation()?.id}>
      <Show when={imageError()}>
        <div class="viewer-error" role="alert">{imageError()}<button onClick={() => setRetry(value => value + 1)}>Thử lại</button></div>
      </Show>
      <section class="viewer-panel">
        <Show
          when={activeImage()}
          fallback={
            <div class="empty-gallery">
              <h3>Tab preview chưa có dữ liệu ảnh</h3>
              <p>Quay lại tab chính và bấm vào một ảnh để nạp danh sách vào đây.</p>
            </div>
          }
        >
          {(img) => (
            <>
              <div class="viewer-toolbar" aria-label="Thanh công cụ xem ảnh">
                <div class="viewer-toolbar-leading">
                  <button
                    type="button"
                    class={`box-toggle-btn ${showBoxes() ? 'active' : ''}`}
                    onClick={() => setShowBoxes(!showBoxes())}
                    title={
                      showBoxes()
                        ? 'Thoát chế độ chỉnh sửa & ẩn các box annotation'
                        : 'Bật chế độ chỉnh sửa & hiện các box annotation'
                    }
                    aria-pressed={showBoxes()}
                  >
                    <ViewerIcon name="edit" />
                    <span>{showBoxes() ? 'Đang chỉnh sửa' : 'Chỉnh sửa'}</span>
                  </button>
                  <Show when={canEditAnnotations()}>
                    <button
                      type="button"
                      class={`viewer-save-btn ${dirtySummary().total > 0 ? 'viewer-save-btn--dirty' : ''}`}
                      disabled={syncBusy()}
                      onClick={() => void syncPendingChanges({ reason: 'manual' })}
                      aria-label={
                        syncBusy()
                          ? 'Đang lưu lên CVAT'
                          : dirtySummary().total > 0
                            ? `Lưu ${dirtySummary().total} thay đổi lên CVAT (Ctrl+S)`
                            : 'Lưu thay đổi lên CVAT (Ctrl+S)'
                      }
                      title={
                        syncBusy()
                          ? 'Đang đồng bộ lên CVAT…'
                          : dirtySummary().total > 0
                            ? `Có ${dirtySummary().total} thay đổi chưa lưu lên CVAT · Nhấn Ctrl+S để lưu${autoSaveMinutes() > 0 ? ` (tự động lưu mỗi ${autoSaveMinutes()} phút)` : ''}`
                            : `Đã đồng bộ · Nhấn Ctrl+S để lưu thủ công${autoSaveMinutes() > 0 ? ` (tự động lưu mỗi ${autoSaveMinutes()} phút)` : ''}`
                      }
                    >
                      <ViewerIcon name="save" />
                      <Show
                        when={!syncBusy()}
                        fallback={<span>Đang lưu…</span>}
                      >
                        <Show when={dirtySummary().total > 0}>
                          <span class="viewer-save-dot" aria-hidden="true" />
                        </Show>
                        <span>{dirtySummary().total > 0 ? `Lưu (${dirtySummary().total})` : 'Lưu'}</span>
                      </Show>
                    </button>
                    <div class="box-history-group" role="group" aria-label="Hoàn tác và làm lại">
                      <button
                        type="button"
                        class="box-history-btn"
                        disabled={editBusy() || !canUndoAction()}
                        onClick={() => void handleUndo()}
                        title={
                          undoStack().length > 0
                            ? `Hoàn tác: ${undoStack()[undoStack().length - 1].label} (Ctrl+Z)`
                            : 'Hoàn tác (Ctrl+Z)'
                        }
                        aria-label="Hoàn tác"
                      >
                        <ViewerIcon name="undo" />
                        <span>Hoàn tác</span>
                      </button>
                      <button
                        type="button"
                        class="box-history-btn"
                        disabled={editBusy() || !canRedoAction()}
                        onClick={() => void handleRedo()}
                        title={
                          redoStack().length > 0
                            ? `Làm lại: ${redoStack()[redoStack().length - 1].label} (Ctrl+Y)`
                            : 'Làm lại (Ctrl+Y)'
                        }
                        aria-label="Làm lại"
                      >
                        <ViewerIcon name="redo" />
                        <span>Làm lại</span>
                      </button>
                    </div>
                  </Show>
                </div>

                <div class="viewer-nav-controls" role="group" aria-label="Điều hướng ảnh">
                  <Show when={issueFrameIndices().length > 0}>
                    <button
                      type="button"
                      class="viewer-issue-step-btn"
                      onClick={() => jumpToIssueFrame('prev')}
                      title="Frame có issue trước đó"
                      aria-label="Frame có issue trước đó"
                    >
                      <ViewerIcon name="previousIssue" />
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="viewer-icon-btn"
                    onClick={goToPreviousImage}
                    disabled={viewerIndex() <= 0}
                    aria-label="Ảnh trước"
                    title="Ảnh trước (←)"
                  >
                    <ViewerIcon name="previous" />
                  </button>
                  <button
                    type="button"
                    class="viewer-icon-btn"
                    onClick={goToNextImage}
                    disabled={viewerIndex() >= viewerImages().length - 1}
                    aria-label="Ảnh tiếp theo"
                    title="Ảnh tiếp theo (→)"
                  >
                    <ViewerIcon name="next" />
                  </button>
                  <Show when={issueFrameIndices().length > 0}>
                    <button
                      type="button"
                      class="viewer-issue-step-btn"
                      onClick={() => jumpToIssueFrame('next')}
                      title={`Frame có issue tiếp theo (${issueFrameIndices().length} frame)`}
                      aria-label="Frame có issue tiếp theo"
                    >
                      <ViewerIcon name="nextIssue" />
                    </button>
                  </Show>
                  <div class="viewer-timeline">
                    <input
                      class="viewer-frame-slider"
                      type="range"
                      min="0"
                      max={viewerImages().length - 1}
                      value={viewerIndex()}
                      disabled={viewerImages().length < 2}
                      aria-label="Điều hướng ảnh"
                      aria-valuetext={String(viewerIndex() + 1) + ' / ' + viewerImages().length}
                      onInput={(event) => goToImage(event.currentTarget.valueAsNumber)}
                      onChange={() => viewerStage?.focus()}
                    />
                    <div class="viewer-title-block">
                      <span class="viewer-filename" title={displayedImage()?.name}>{displayedFileName()}</span>
                      <span class="viewer-counter" aria-live="polite">
                        {viewerIndex() + 1} <span aria-hidden="true">/</span> {viewerImages().length}
                      </span>
                    </div>
                  </div>
                  <label class="viewer-frame-search">
                    <input
                      ref={searchInput}
                      type="text"
                      value={searchQuery()}
                      onInput={(e) => {
                        const query = e.target.value.trim()
                        setSearchQuery(query)
                        if (!query) return

                        const displayList = viewerImages()
                        const currentAnns = viewerAnnotations()
                        let foundIndex = -1

                        const isNumeric = /^\d+$/.test(query)
                        if (isNumeric) {
                          foundIndex = displayList.findIndex(item => String(item.frameId) === query)
                          const foundKey = Object.keys(currentAnns.images).find((k) => {
                            const ann = currentAnns.images[k]
                            return ann && ann.id !== null && ann.id.toString() === query
                          })

                          if (foundKey && foundIndex < 0) {
                            const cleanKey = foundKey.toLowerCase().split('/').pop()
                            foundIndex = displayList.findIndex((item) => {
                              const imgName = item.name.toLowerCase()
                              return imgName === foundKey.toLowerCase() || imgName.endsWith(cleanKey)
                            })
                          }
                        }

                        if (foundIndex === -1) {
                          foundIndex = displayList.findIndex((item) =>
                            item.name.toLowerCase().includes(query.toLowerCase()),
                          )
                        }

                        if (foundIndex !== -1 && foundIndex !== viewerIndex()) {
                          setViewerIndex(foundIndex)
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === 'Escape') {
                          e.target.blur()
                        }
                      }}
                      onFocus={() => setSearchQuery('')}
                      onBlur={() => {
                        setSearchQuery('')
                      }}
                      class="viewer-search-input"
                      aria-label="Tìm kiếm ảnh theo tên hoặc ID annotation"
                      placeholder={String(displayedFrameName())}
                      title="Tìm kiếm ảnh theo tên hoặc ID annotation"
                    />
                    <ViewerIcon name="search" />
                  </label>
                </div>

                <div class="viewer-toolbar-actions">
                  <button
                    type="button"
                    aria-label="Sắp xếp theo Frame"
                    class={`viewer-sort-btn ${serverSortOrder() ? 'active' : ''}`}
                    onClick={toggleServerSortOrder}
                    aria-pressed={serverSortOrder()}
                    title={
                      serverSortOrder()
                        ? `Đang sắp xếp theo thứ tự mặc định của server CVAT (bấm để tắt) (${formatShortcutKey(shortcuts().toggleFrameSort)})`
                        : `Đang sắp xếp theo thứ tự hiện tại (bấm để bật thứ tự mặc định của server CVAT) (${formatShortcutKey(shortcuts().toggleFrameSort)})`
                    }
                  >
                    <svg class="viewer-sort-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
                      <path
                        d="M4.5 2.5v11M4.5 2.5 2.5 4.5M4.5 2.5l2 2M11.5 13.5v-11M11.5 13.5l-2-2M11.5 13.5l2-2"
                        stroke="currentColor"
                        stroke-width="1.4"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                    <span>Theo Frame</span>
                  </button>
                  <button
                    type="button"
                    aria-label={showIssues() ? 'Ẩn ghim issue trên ảnh' : 'Hiện ghim issue trên ảnh'}
                    class={`viewer-issues-btn ${showIssues() ? 'active' : ''}`}
                    onClick={() => updateIssueVisibility(!showIssues())}
                    title={showIssues() ? 'Ẩn ghim issue trên ảnh' : 'Hiện ghim issue trên ảnh'}
                    aria-pressed={showIssues()}
                  >
                    <ViewerIcon name="issues" />
                    <span>{currentFrameIssues().length > 0 ? `Issues (${currentFrameIssues().length})` : 'Issues'}</span>
                  </button>
                  <button
                    ref={(el) => { shortcutsBtnRef = el }}
                    type="button"
                    aria-label="Cài đặt phím tắt ImageView"
                    class={`viewer-shortcuts-btn ${shortcutsPanelOpen() ? 'active' : ''}`}
                    onClick={toggleShortcutsPanel}
                    title="Cài đặt phím tắt ImageView"
                    aria-pressed={shortcutsPanelOpen()}
                  >
                    <svg class="viewer-shortcuts-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
                      <path d="M3.1 3.5h9.8a1.6 1.6 0 0 1 1.6 1.6v5.8a1.6 1.6 0 0 1-1.6 1.6H3.1a1.6 1.6 0 0 1-1.6-1.6V5.1a1.6 1.6 0 0 1 1.6-1.6Z" stroke="currentColor" stroke-width="1.35" />
                      <path d="M4 6.5h1.5M7.25 6.5h1.5M10.5 6.5H12M4 9.5h8" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
                    </svg>
                    <span>Phím tắt</span>
                  </button>
                  <button
                    type="button"
                    class={`viewer-fullscreen-btn ${isFullscreen() ? 'active' : ''}`}
                    onClick={() => void toggleFullscreen()}
                    aria-label={isFullscreen() ? 'Thoát toàn màn hình' : 'Toàn màn hình'}
                    title={isFullscreen() ? 'Thoát toàn màn hình (Esc)' : 'Toàn màn hình'}
                    aria-pressed={isFullscreen()}
                  >
                    <Show
                      when={isFullscreen()}
                      fallback={
                        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                          <path
                            d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"
                            stroke="currentColor"
                            stroke-width="1.5"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                          />
                        </svg>
                      }
                    >
                      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                        <path
                          d="M6 2.5V6H2.5M10 2.5V6h3.5M13.5 10H10v3.5M2.5 10H6v3.5"
                          stroke="currentColor"
                          stroke-width="1.5"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </Show>
                    <span>{isFullscreen() ? 'Thoát toàn màn hình' : 'Toàn màn hình'}</span>
                  </button>
                  <Show when={availableJobs().length > 0}>
                    <div class="viewer-job-lock-group">
                      <span class="viewer-job-short" aria-hidden="true">{workingJob() ? `Job #${workingJob().id}` : 'Khóa Job'}</span>
                      <select
                        class={`viewer-job-lock-select ${workingJob() ? 'is-active' : ''}`}
                        aria-label="Khóa chỉnh sửa theo Job"
                        title="Khóa chỉnh sửa theo Job"
                        value={workingJobId() != null ? String(workingJobId()) : ''}
                        onChange={(e) => {
                          const val = e.currentTarget.value
                          setWorkingJobId(val ? Number(val) : null)
                          e.currentTarget.blur()
                          viewerStage?.focus()
                        }}
                      >
                        <option value="">Khóa Job: Không chọn</option>
                        <For each={availableJobs()}>
                          {(job) => (
                            <option value={String(job.id)}>
                              {`Job #${job.id} (${job.startFrame}–${job.stopFrame})${job.assignee ? ` · ${job.assignee}` : ''}`}
                            </option>
                          )}
                        </For>
                      </select>
                    </div>
                  </Show>
                  <button
                    type="button"
                    class="viewer-inspector-toggle"
                    hidden={inspectorOpen() && inspectorTab() === 'issues'}
                    aria-expanded={inspectorOpen()}
                    aria-controls="viewer-inspector"
                    aria-label={inspectorOpen() ? 'Thu gọn bảng đối tượng' : 'Mở bảng đối tượng'}
                    title={inspectorOpen() ? 'Thu gọn bảng đối tượng' : 'Mở bảng đối tượng'}
                    onClick={() => setInspectorOpen((open) => !open)}
                  >
                    <ViewerIcon name="panel" />
                  </button>
                </div>
              </div>

              <aside class="viewer-rail viewer-annotation-bar" aria-label="Thanh công cụ xem ảnh">
                <Show when={canEditAnnotations() && (showBoxes() || drawMode() || maskTool() || copiedBoxes().length > 0)}>
                  <div class="viewer-mode-group" role="group" aria-label="Chế độ chuột">
                    <button
                      type="button"
                      class={`viewer-mode-btn ${!drawMode() && !marqueeMode() && !maskTool() ? 'active' : ''}`}
                      onClick={() => {
                        if (drawMode()) toggleDrawMode(false)
                        if (maskTool()) exitMaskEditMode()
                        toggleMarqueeMode(false)
                      }}
                      aria-label="Chọn"
                      aria-pressed={!drawMode() && !marqueeMode() && !maskTool()}
                      title="Chế độ chọn box & kéo ảnh (Esc)"
                    >
                      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                        <path
                          d="M3.5 2.5L12.5 8.5L8.2 9.4L6.4 13.5L3.5 2.5Z"
                          stroke="currentColor"
                          stroke-width="1.4"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class={`viewer-mode-btn ${marqueeMode() && !drawMode() ? 'active' : ''}`}
                      onClick={() => toggleMarqueeMode()}
                      aria-label="Chọn vùng nhiều box"
                      aria-pressed={marqueeMode() && !drawMode()}
                      title="Khoanh vùng chọn nhiều box (hoặc giữ Shift + kéo)"
                      disabled={!canEditAnnotations() || isFrameLockedByJob()}
                    >
                      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                        <path
                          d="M2.5 4V2.5H4M7 2.5H9M12 2.5H13.5V4M13.5 7V9M13.5 12V13.5H12M9 13.5H7M4 13.5H2.5V12M2.5 9V7"
                          stroke="currentColor"
                          stroke-width="1.4"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </button>
                      <span class="viewer-rail-divider" aria-hidden="true" />
                    <Show when={canDrawBox()}>
                      <button
                        type="button"
                        class={`viewer-mode-btn ${drawMode() ? 'active' : ''}`}
                        onClick={() => toggleDrawMode(true)}
                        aria-label="Vẽ box"
                        aria-pressed={drawMode()}
                        disabled={isFrameLockedByJob()}
                        title={`Chế độ vẽ box mới (${
                          shortcuts().spaceToDraw && shortcuts().drawBox !== ' '
                            ? `Space / ${formatShortcutKey(shortcuts().drawBox)}`
                            : formatShortcutKey(shortcuts().drawBox)
                        })`}
                      >
                        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                          <path
                            d="M3.7 4.5h6.6a1.2 1.2 0 0 1 1.2 1.2v6.6a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V5.7a1.2 1.2 0 0 1 1.2-1.2Z"
                            stroke="currentColor"
                            stroke-width="1.4"
                          />
                          <path d="M12.5 1.5V5.5M10.5 3.5H14.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
                        </svg>
                      </button>
                      <Show when={canEditMask()}>
                      <button
                        type="button"
                        class={`viewer-mode-btn viewer-mask-brush-btn ${maskTool() === 'brush' ? 'active' : ''}`}
                        onClick={() => toggleMaskTool('brush')}
                        aria-label="Vẽ mask"
                        aria-pressed={maskTool() === 'brush'}
                        disabled={isFrameLockedByJob()}
                        title="Vẽ / tô thêm mask (B)"
                      >
                        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                          <path d="M11.8 2.2a1.7 1.7 0 0 1 2.4 2.4l-6.6 6.6-2.8.4.4-2.8 6.6-6.6Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
                          <path d="M2.5 13.5c1.1 0 2-.7 2-1.8 0-.8-.5-1.4-1.2-1.4s-1.2.6-1.2 1.4c0 .7-.4 1.3-1 1.8h1.4Z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        class={`viewer-mode-btn viewer-mask-eraser-btn ${maskTool() === 'eraser' ? 'active' : ''}`}
                        onClick={() => toggleMaskTool('eraser')}
                        aria-label="Tẩy mask"
                        aria-pressed={maskTool() === 'eraser'}
                        disabled={isFrameLockedByJob()}
                        title="Tẩy pixel trên mask đang chọn (E)"
                      >
                        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                          <path d="M6.3 13.2 2.4 9.3a1.4 1.4 0 0 1 0-2l5.4-5.4a1.4 1.4 0 0 1 2 0l3.9 3.9a1.4 1.4 0 0 1 0 2l-4.5 4.5a1.4 1.4 0 0 1-1.9.9H14" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
                          <path d="M5.4 5.4 10.6 10.6" stroke="currentColor" stroke-width="1.2" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        class={`viewer-mode-btn viewer-mask-poly-add-btn ${maskTool() === 'poly_add' ? 'active' : ''}`}
                        onClick={() => toggleMaskTool('poly_add')}
                        aria-label="Vẽ mask bằng polygon"
                        aria-pressed={maskTool() === 'poly_add'}
                        disabled={isFrameLockedByJob()}
                        title="Vẽ / tô thêm mask bằng Polygon (P)"
                      >
                        <svg viewBox="0 0 18 18" width="15" height="15" fill="none" aria-hidden="true">
                          <path d="M7.5 3 2.5 7l1.8 6.5h6.4l1.1-4" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" />
                          <circle cx="13" cy="5.5" r="3.6" fill="currentColor" />
                          <path d="M13 3.8v3.4M11.3 5.5h3.4" stroke="var(--bg-surface, #121824)" stroke-width="1.3" stroke-linecap="round" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        class={`viewer-mode-btn viewer-mask-poly-sub-btn ${maskTool() === 'poly_sub' ? 'active' : ''}`}
                        onClick={() => toggleMaskTool('poly_sub')}
                        aria-label="Trừ mask bằng polygon"
                        aria-pressed={maskTool() === 'poly_sub'}
                        disabled={isFrameLockedByJob()}
                        title="Cắt / trừ vùng mask bằng Polygon (R hoặc Shift+P)"
                      >
                        <svg viewBox="0 0 18 18" width="15" height="15" fill="none" aria-hidden="true">
                          <path d="M7.5 3 2.5 7l1.8 6.5h6.4l1.1-4" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" />
                          <circle cx="13" cy="5.5" r="3.6" fill="currentColor" />
                          <path d="M11.3 5.5h3.4" stroke="var(--bg-surface, #121824)" stroke-width="1.3" stroke-linecap="round" />
                        </svg>
                      </button>
                      </Show>
                    </Show>
                  </div>
                </Show>
                <div class="viewer-zoom-controls" role="group" aria-label="Thu phóng">
                  <button
                    type="button"
                    class="viewer-tool-btn"
                    onClick={() => zoomViewerBy(0.85)}
                    aria-label="Thu nhỏ"
                    title="Thu nhỏ"
                  >
                    <ViewerIcon name="zoomOut" />
                  </button>
                  <button
                    type="button"
                    class="viewer-tool-btn"
                    onClick={() => zoomViewerBy(1.15)}
                    aria-label="Phóng to"
                    title="Phóng to"
                  >
                    <ViewerIcon name="zoomIn" />
                  </button>
                  <button
                    type="button"
                    class="viewer-fit-btn"
                    aria-label="Vừa khung"
                    onClick={resetViewerZoom}
                    title="Vừa khung (double click trên ảnh)"
                  >
                    <ViewerIcon name="fit" />
                  </button>
                </div>
                <button
                  ref={(el) => { colorBtnRef = el }}
                  type="button"
                  class={`box-color-btn ${colorPanelOpen() ? 'active' : ''} ${isColorAdjusted() ? 'is-adjusted' : ''}`}
                  onClick={toggleColorPanel}
                  title="Chỉnh độ sáng và độ tương phản ảnh"
                  aria-pressed={colorPanelOpen()}
                >
                  <svg class="box-color-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
                    <circle cx="8" cy="8" r="3.2" stroke="currentColor" stroke-width="1.5" />
                    <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
                  </svg>
                  <span class="sr-only">Ánh sáng</span>
                </button>
              </aside>

              <div class="viewer-stage-wrap">
                <Show when={colorPanelOpen()}>
                  <div ref={(el) => { colorPopoverRef = el }} class="color-settings-popover" role="dialog" aria-label="Chỉnh màu & ánh sáng" onMouseDown={(e) => e.stopPropagation()}>
                    <div class="color-settings-header">
                      <strong>Chỉnh màu & ánh sáng</strong>
                      <div class="color-settings-header-actions">
                        <button
                          type="button"
                          class="color-settings-reset"
                          disabled={!isColorAdjusted()}
                          onClick={resetColorSettings}
                          title="Đặt lại mặc định"
                        >
                          Đặt lại
                        </button>
                        <button
                          type="button"
                          class="color-settings-close"
                          onClick={() => setColorPanelOpen(false)}
                          aria-label="Đóng"
                          title="Đóng (Esc)"
                        >
                          ×
                        </button>
                      </div>
                    </div>
                    <div class="color-settings-list">
                      <For each={COLOR_SLIDERS}>
                        {(slider) => {
                          const value = () => colorSettings()[slider.key]
                          const pct = () => ((value() - slider.min) / (slider.max - slider.min)) * 100
                          return (
                            <label class="color-slider-row">
                              <span class="color-slider-label">{slider.label}</span>
                              <input
                                type="range"
                                class="color-slider-input"
                                min={slider.min}
                                max={slider.max}
                                step={slider.step}
                                value={value()}
                                style={{ '--slider-pct': `${pct()}%` }}
                                onInput={(e) => updateColorSetting(slider.key, Number(e.currentTarget.value))}
                                onDblClick={() => updateColorSetting(slider.key, DEFAULT_COLOR_SETTINGS[slider.key])}
                                title="Kéo để chỉnh (Double click để đặt lại)"
                              />
                              <span class="color-slider-value">{slider.format(value())}</span>
                            </label>
                          )
                        }}
                      </For>
                    </div>
                  </div>
                </Show>

                <Show when={maskTool() && canEditMask()}>
                  <div
                    class="viewer-mask-floating-toolbar"
                    style={toolbarPosition() || {}}
                    role="toolbar"
                    aria-label="Thanh công cụ chỉnh sửa mask"
                    onMouseDown={(e) => e.stopPropagation()}
                    onDblClick={(e) => e.stopPropagation()}
                  >
                    <button type="button" class="viewer-mask-ft-btn is-handle" title="Kéo thanh công cụ, nhấp đúp để đặt lại" aria-label="Kéo thanh công cụ" onPointerDown={moveMaskToolbar} onDblClick={() => setToolbarPosition(null)}>⠿</button>
                    <button
                      type="button"
                      class="viewer-mask-ft-btn is-done"
                      onClick={() => finishMask()}
                      aria-label="Hoàn tất sửa mask"
                      title={maskPolyPoints().length ? 'Khép polygon (N hoặc Enter)' : 'Hoàn tất sửa mask (N)'}
                    >
                      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
                        <path d="M3 8.5 6.3 11.8 13 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                    </button>
                    <button type="button" class="viewer-mask-ft-btn is-continue" title="Hoàn tất và vẽ mask mới (Shift+N)" aria-label="Hoàn tất và vẽ tiếp" onClick={() => finishMask(true)}>✓+</button>
                    <span class="viewer-mask-ft-divider" aria-hidden="true" />
                    <button
                      type="button"
                      class={`viewer-mask-ft-btn ${maskTool() === 'brush' ? 'active' : ''}`}
                      onClick={() => toggleMaskTool('brush')}
                      aria-label="Cọ vẽ mask"
                      title="Cọ vẽ (B) · Shift + cuộn đổi cỡ · Space + kéo để di chuyển"
                    >
                      <svg viewBox="0 0 16 16" width="15" height="15" fill="none" aria-hidden="true">
                        <path d="M11.8 2.2a1.7 1.7 0 0 1 2.4 2.4l-6.6 6.6-2.8.4.4-2.8 6.6-6.6Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
                        <path d="M2.5 13.5c1.1 0 2-.7 2-1.8 0-.8-.5-1.4-1.2-1.4s-1.2.6-1.2 1.4c0 .7-.4 1.3-1 1.8h1.4Z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class={`viewer-mask-ft-btn ${maskTool() === 'eraser' ? 'active' : ''}`}
                      onClick={() => toggleMaskTool('eraser')}
                      aria-label="Tẩy mask"
                      title="Tẩy pixel trên mask đang chọn (E)"
                    >
                      <svg viewBox="0 0 16 16" width="15" height="15" fill="none" aria-hidden="true">
                        <path d="M6.3 13.2 2.4 9.3a1.4 1.4 0 0 1 0-2l5.4-5.4a1.4 1.4 0 0 1 2 0l3.9 3.9a1.4 1.4 0 0 1 0 2l-4.5 4.5a1.4 1.4 0 0 1-1.9.9H14" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
                        <path d="M5.4 5.4 10.6 10.6" stroke="currentColor" stroke-width="1.2" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class={`viewer-mask-ft-btn ${maskTool() === 'poly_add' ? 'active' : ''}`}
                      onClick={() => toggleMaskTool('poly_add')}
                      aria-label="Thêm bằng Polygon"
                      title="Vẽ / thêm vùng mask bằng Polygon (P)"
                    >
                      <svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true">
                        <path d="M7.5 3 2.5 7l1.8 6.5h6.4l1.1-4" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" />
                        <circle cx="13" cy="5.5" r="3.6" fill="currentColor" />
                        <path d="M13 3.8v3.4M11.3 5.5h3.4" stroke="var(--bg-surface-elevated, #171f2e)" stroke-width="1.3" stroke-linecap="round" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class={`viewer-mask-ft-btn ${maskTool() === 'poly_sub' ? 'active' : ''}`}
                      onClick={() => toggleMaskTool('poly_sub')}
                      aria-label="Trừ bằng Polygon"
                      title="Cắt / trừ vùng mask bằng Polygon (R hoặc Shift+P)"
                    >
                      <svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true">
                        <path d="M7.5 3 2.5 7l1.8 6.5h6.4l1.1-4" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" />
                        <circle cx="13" cy="5.5" r="3.6" fill="currentColor" />
                        <path d="M11.3 5.5h3.4" stroke="var(--bg-surface-elevated, #171f2e)" stroke-width="1.3" stroke-linecap="round" />
                      </svg>
                    </button>
                    <Show when={maskTool() === 'brush' || maskTool() === 'eraser'}>
                      <span class="viewer-mask-ft-divider" aria-hidden="true" />
                      <input type="number" min="1" max="100" value={brushSize()} class="viewer-mask-ft-size"
                        aria-label="Đường kính cọ (px)" title="Shift/Ctrl + cuộn để đổi cỡ cọ"
                        onChange={e => { setBrushSize(clamp(Math.round(Number(e.currentTarget.value) || 1), 1, 100)); e.currentTarget.value = String(brushSize()) }}
                        onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
                      <button type="button" class="viewer-mask-ft-btn" title="Đổi cọ tròn / vuông (Alt+Q)" aria-label="Đổi hình cọ"
                        onClick={() => setBrushShape(shape => shape === 'circle' ? 'square' : 'circle')}>{brushShape() === 'circle' ? '●' : '■'}</button>
                    </Show>
                    <button type="button" class="viewer-mask-ft-btn" classList={{ active: peekMask() }}
                      aria-label="Tạm ẩn mask đang chọn" aria-pressed={peekMask()} disabled={selectedBox()?.shapeType !== 'mask'}
                      title="Tạm ẩn / hiện mask đang chọn" onClick={() => setPeekMask(v => !v)}>
                      <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                        <path d="M1 10Q10 -3 19 10Q10 23 1 10Z" /><circle cx="10" cy="10" r="3" />
                        <Show when={peekMask()}><path d="M2 2L18 18" /></Show>
                      </svg>
                    </button>
                  </div>
                </Show>

                <Show when={maskRulesOpen() && maskTool()}>
                  <div class="mask-rules-popover" role="dialog" aria-label="Quy tắc chồng lấn mask" onMouseDown={(e) => e.stopPropagation()}>
                    <div class="color-settings-header">
                      <strong>Quy tắc chồng lấn mask</strong>
                      <div class="color-settings-header-actions">
                        <button
                          type="button"
                          class="color-settings-reset"
                          onClick={() => updateMaskOverlapSettings({
                            allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS],
                            fitHead: false,
                            applySameLabel: DEFAULT_MASK_OVERLAP_SETTINGS.applySameLabel,
                            maxCutPercent: DEFAULT_MASK_OVERLAP_SETTINGS.maxCutPercent,
                          })}
                        >
                          Mặc định
                        </button>
                        <button type="button" class="color-settings-close" onClick={() => setMaskRulesOpen(false)} aria-label="Đóng">×</button>
                      </div>
                    </div>
                    <label style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
                      <input type="checkbox" checked={!!maskOverlapSettings().fitHead}
                        onChange={(e) => updateMaskOverlapSettings({ fitHead: e.currentTarget.checked })} />
                      Tự cắt head theo person khi vẽ hoặc sửa đầu
                    </label>
                    <button type="button" class="color-settings-reset" onClick={previewFrameHeads}
                      disabled={editBusy() || isFrameLockedByJob() || !canResizeBox() || isMaskPainting() || maskPolyPoints().length > 0}
                      title="Chỉ cắt khi khớp ít nhất 80% và xác định rõ người. Không đổi mask person.">
                      Xem trước cắt đầu · frame này
                    </button>
                    <div>Khớp ≥ 80%, chênh ít nhất 15 điểm %. Tự cắt đầu hoạt động riêng khi Tách biên tắt.</div>
                    <Show when={headPreview() && headPreview().masks === currentVisibleMaskBoxes() && headPreview().cfg === maskOverlapSettings() && headPreview().image === displayedImage()}>
                      <div role="status">
                        <For each={headPreview().updates}>{u => <div>Head #{u.beforeBox.serverShapeId ?? u.beforeBox.localId} · bỏ {u.removed} px</div>}</For>
                        <div>Cần kiểm tra thêm {headPreview().skipped} đầu</div>
                        <button type="button" class="color-settings-reset" onClick={applyFrameHeads}>Áp dụng</button>
                        <button type="button" class="color-settings-reset" onClick={() => setHeadPreview(null)}>Hủy</button>
                      </div>
                    </Show>
                    <div class="color-settings-section-title">Cặp nhãn được phép đè nhau</div>
                    <div class="mask-rules-chips">
                      <For each={maskOverlapSettings().allowedPairs}>
                        {(pair) => (
                          <span class="mask-rules-chip">
                            <span>{pair.replace('|', ' ↔ ')}</span>
                            <button
                              type="button"
                              disabled={pair === 'head|person'}
                              title={pair === 'head|person' ? 'Luôn bảo vệ đầu và người' : 'Xóa cặp'}
                              aria-label={`Xóa cặp ${pair}`}
                              onClick={() => updateMaskOverlapSettings({
                                allowedPairs: maskOverlapSettings().allowedPairs.filter((p) => p !== pair),
                              })}
                            >
                              ×
                            </button>
                          </span>
                        )}
                      </For>
                    </div>
                    <form
                      class="mask-rules-add-row"
                      onSubmit={(e) => {
                        e.preventDefault()
                        const a = newPairA().trim()
                        const b = newPairB().trim()
                        if (!a || !b) return
                        const pair = normalizeLabelPair(a, b)
                        if (!maskOverlapSettings().allowedPairs.includes(pair)) {
                          updateMaskOverlapSettings({ allowedPairs: [...maskOverlapSettings().allowedPairs, pair] })
                        }
                        setNewPairA('')
                        setNewPairB('')
                      }}
                    >
                      <input type="text" placeholder="Nhãn 1 (vd: person)" value={newPairA()} onInput={(e) => setNewPairA(e.currentTarget.value)} />
                      <input type="text" placeholder="Nhãn 2 (vd: bicycle)" value={newPairB()} onInput={(e) => setNewPairB(e.currentTarget.value)} />
                      <button type="submit">Thêm</button>
                    </form>
                    <label class="shortcuts-space-toggle">
                      <input
                        type="checkbox"
                        class="shortcuts-space-checkbox"
                        checked={maskOverlapSettings().applySameLabel}
                        onChange={(e) => updateMaskOverlapSettings({ applySameLabel: e.currentTarget.checked })}
                      />
                      <span>Tách cả mask cùng nhãn</span>
                    </label>
                    <label class="color-slider-row">
                      <span class="color-slider-label">Cắt tối đa</span>
                      <input
                        type="range"
                        class="color-slider-input"
                        min={5}
                        max={100}
                        step={5}
                        value={maskOverlapSettings().maxCutPercent}
                        style={{ '--slider-pct': `${((maskOverlapSettings().maxCutPercent - 5) / 95) * 100}%` }}
                        onInput={(e) => updateMaskOverlapSettings({ maxCutPercent: Number(e.currentTarget.value) })}
                        title="Giới hạn tổng phần cắt tự động trên từng mask trong một thao tác"
                      />
                      <span class="color-slider-value">{maskOverlapSettings().maxCutPercent}%</span>
                    </label>
                  </div>
                </Show>

                <Show when={shortcutsPanelOpen()}>
                  <div
                    ref={(el) => { shortcutsPopoverRef = el }}
                    class="shortcuts-settings-popover"
                    role="dialog"
                    aria-label="Cài đặt phím tắt ImageView"
                    onMouseDown={(e) => e.stopPropagation()}
                  >
                    <div class="shortcuts-settings-header">
                      <strong>Phím tắt ImageView</strong>
                      <div class="shortcuts-settings-header-actions">
                        <button
                          type="button"
                          class="shortcuts-settings-reset"
                          onClick={handleResetShortcuts}
                          title="Khôi phục phím tắt mặc định"
                        >
                          Mặc định
                        </button>
                        <button
                          type="button"
                          class="shortcuts-settings-close"
                          onClick={() => {
                            setCapturingShortcutAction(null)
                            setShortcutsPanelOpen(false)
                          }}
                          aria-label="Đóng"
                          title="Đóng (Esc)"
                        >
                          ×
                        </button>
                      </div>
                    </div>
                    <label class="shortcuts-space-toggle">
                      <input
                        type="checkbox"
                        class="shortcuts-space-checkbox"
                        checked={shortcuts().spaceToDraw}
                        onChange={(e) => {
                          const updated = saveImageViewShortcuts({
                            ...shortcuts(),
                            spaceToDraw: e.currentTarget.checked,
                          })
                          setShortcuts(updated)
                        }}
                      />
                      <span>Dùng phím Space để vẽ box</span>
                    </label>
                    <div class="shortcuts-settings-list">
                      <For each={SHORTCUT_ITEMS}>
                        {(item) => {
                          const isCapturing = () => capturingShortcutAction() === item.key
                          return (
                            <div class="shortcuts-settings-row">
                              <span class="shortcuts-settings-label">{item.label}</span>
                              <button
                                type="button"
                                class={`shortcuts-key-btn ${isCapturing() ? 'capturing' : ''}`}
                                data-shortcut-action={item.key}
                                onClick={() => {
                                  setCapturingShortcutAction((prev) => (prev === item.key ? null : item.key))
                                }}
                                title={isCapturing() ? 'Nhấn phím mới (Esc để hủy)' : `Đổi phím tắt cho ${item.label}`}
                              >
                                {isCapturing() ? 'Nhấn phím…' : formatShortcutKey(shortcuts()[item.key])}
                              </button>
                            </div>
                          )
                        }}
                      </For>
                    </div>
                    <div class="shortcuts-autosave-row">
                      <label for="viewer-autosave-minutes" class="shortcuts-settings-label">
                        Tự động lưu (phút)
                      </label>
                      <input
                        id="viewer-autosave-minutes"
                        type="number"
                        class="shortcuts-autosave-input"
                        min={MIN_IMAGEVIEW_AUTOSAVE_MINUTES}
                        max={MAX_IMAGEVIEW_AUTOSAVE_MINUTES}
                        step="1"
                        value={autoSaveMinutes()}
                        onChange={(e) => {
                          const next = saveImageViewAutoSaveMinutes(Number(e.currentTarget.value))
                          setAutoSaveMinutes(next)
                          e.currentTarget.value = String(next)
                        }}
                        title="Khoảng thời gian tự động đồng bộ lên CVAT (0 = chỉ lưu khi nhấn Ctrl+S)"
                      />
                    </div>
                    <div class="shortcuts-fixed-hints">
                      Ctrl+S Lưu CVAT · Ctrl+Z Hoàn tác · Ctrl+Y Làm lại · Ctrl+V Dán · Ctrl+A Chọn tất cả · Esc Hủy
                    </div>
                  </div>
                </Show>

                <Show when={copyDialogOpen() && selectedBoxes().length > 0}>
                  <form class="copy-box-popover" onSubmit={handleCopyBoxSubmit}>
                    <div class="copy-box-header">
                      <strong>
                        {selectedBoxes().length === 1 && selectedBox()
                          ? `Copy box "${selectedBox().label}"`
                          : `Copy ${selectedBoxes().length} box`}
                      </strong>
                      <span class="copy-box-sub">
                        {`Từ vị trí ${viewerIndex() + 1}/${viewerImages().length} (Frame ${displayedFrameName()})`}
                      </span>
                    </div>
                    <div class="copy-box-row">
                      <label for="copy-frame-count">Số frame kế tiếp:</label>
                      <input
                        id="copy-frame-count"
                        type="number"
                        min="1"
                        max={remainingFramesCount()}
                        value={copyFrameCount()}
                        onInput={(e) => setCopyFrameCount(e.currentTarget.value)}
                        disabled={editBusy()}
                        autofocus
                      />
                      <span class="copy-box-max">{`/ tối đa ${remainingFramesCount()}`}</span>
                    </div>
                    <Show when={copyPreviewTargets().length > 0}>
                      <div class="copy-box-preview">
                        {`Thứ tự app: vị trí ${viewerIndex() + 2} → ${viewerIndex() + 1 + clampedCopyCount()} (${
                          copyPreviewTargets().length > 1
                            ? `Frame ${copyPreviewTargets()[0]?.frameId ?? viewerIndex() + 2} → Frame ${copyPreviewTargets()[copyPreviewTargets().length - 1]?.frameId ?? viewerIndex() + 1 + clampedCopyCount()}`
                            : `Frame ${copyPreviewTargets()[0]?.frameId ?? viewerIndex() + 2}`
                        })`}
                      </div>
                    </Show>
                    <label class="copy-box-checkbox">
                      <input
                        type="checkbox"
                        checked={skipDuplicateCopy()}
                        onChange={(e) => setSkipDuplicateCopy(e.currentTarget.checked)}
                        disabled={editBusy()}
                      />
                      <span>Bỏ qua frame đã có box giống hệt</span>
                    </label>
                    <div class="copy-box-actions">
                      <button
                        type="button"
                        class="copy-box-cancel"
                        onClick={() => setCopyDialogOpen(false)}
                        disabled={editBusy()}
                      >
                        Hủy
                      </button>
                      <button
                        type="submit"
                        class="copy-box-confirm"
                        disabled={editBusy() || clampedCopyCount() <= 0}
                      >
                        {editBusy() ? 'Đang copy…' : `Copy sang ${clampedCopyCount()} frame`}
                      </button>
                    </div>
                  </form>
                </Show>

                <Show when={copyNotice()}>
                  <div class={`copy-box-notice copy-box-notice-${copyNotice().type}`} role="status">
                    <span>{copyNotice().text}</span>
                    <button
                      type="button"
                      class="copy-box-notice-close"
                      onClick={() => setCopyNotice(null)}
                      aria-label="Đóng thông báo"
                    >
                      ×
                    </button>
                  </div>
                </Show>

                <div
                  ref={handleStageRef}
                  class="viewer-stage"
                  role="img"
                  tabindex="0"
                  aria-busy={imageLoadState() === 'loading'}
                  aria-label={`Xem ảnh ${displayedImage()?.name || ''}. Dùng mũi tên trái và phải để chuyển ảnh.`}
                  style={{
                    cursor: ((drawMode() || marqueeMode() || maskTool()) && !spacePanning())
                      ? ((maskTool() === 'brush' || maskTool() === 'eraser') ? 'none' : 'crosshair')
                      : (spacePanning() ? 'grab' : 'default'),
                  }}
                  onMouseDown={handleViewerMouseDown}
                  onMouseMove={handleViewerMouseMove}
                  onMouseUp={handleViewerMouseUp}
                  onMouseLeave={handleViewerMouseLeave}
                  onContextMenu={(e) => {
                    if (drawDraft() || resizeDraft() || suppressNextContextMenu) {
                      e.preventDefault()
                      suppressNextContextMenu = false
                      cancelActiveDraw()
                      cancelActiveResize()
                    }
                  }}
                  onDblClick={handleViewerDoubleClick}
                  onTouchStart={handleViewerTouchStart}
                  onTouchMove={handleViewerTouchMove}
                  onTouchEnd={handleViewerTouchEnd}
                  onTouchCancel={handleViewerTouchEnd}
                >
                <div
                  class="viewer-image-container"
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    transform: `translate(${viewerTx().panX}px, ${viewerTx().panY}px) scale(${viewerTx().scale})`,
                    'transform-origin': '0 0',
                    'will-change': 'transform',
                    width: displayedImage()?.width ? `${displayedImage().width}px` : 'auto',
                    height: displayedImage()?.height ? `${displayedImage().height}px` : 'auto',
                  }}
                >
                  <img
                    src={image1Url()}
                    alt={activeBuffer() === 1 ? displayedImage()?.name || '' : ''}
                    aria-hidden={activeBuffer() !== 1}
                    decoding="async"
                    draggable="false"
                    fetchpriority={activeBuffer() === 1 ? 'high' : 'low'}
                    onLoad={(e) => {
                      handleViewerImageLoad(e)
                      prePaintBuffer(1, e.currentTarget.src)
                    }}
                    class="viewer-image"
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: '100%',
                      opacity: 1,
                      'z-index': activeBuffer() === 1 ? 2 : 1,
                      'pointer-events': activeBuffer() === 1 ? 'auto' : 'none',
                      display: image1Url() ? 'block' : 'none',
                      filter: imageFilterStyle(),
                    }}
                  />
                  <img
                    src={image2Url()}
                    alt={activeBuffer() === 2 ? displayedImage()?.name || '' : ''}
                    aria-hidden={activeBuffer() !== 2}
                    decoding="async"
                    draggable="false"
                    fetchpriority={activeBuffer() === 2 ? 'high' : 'low'}
                    onLoad={(e) => {
                      handleViewerImageLoad(e)
                      prePaintBuffer(2, e.currentTarget.src)
                    }}
                    class="viewer-image"
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      height: '100%',
                      opacity: 1,
                      'z-index': activeBuffer() === 2 ? 2 : 1,
                      'pointer-events': activeBuffer() === 2 ? 'auto' : 'none',
                      display: image2Url() ? 'block' : 'none',
                      filter: imageFilterStyle(),
                    }}
                  />
                  <Show when={showIssues() && currentFrameIssues().length > 0}>
                    <div
                      class="viewer-issues-overlay"
                      style={{
                        position: 'absolute',
                        inset: 0,
                        'z-index': 25,
                        'pointer-events': 'none',
                      }}
                    >
                      <For each={currentFrameIssues()}>
                        {(issue, idx) => {
                          const pos = Array.isArray(issue?.position) && issue.position.length >= 2
                            ? issue.position
                            : [24, 24 + idx() * 28]
                          const isResolved = Boolean(issue?.resolved)
                          const isOpen = () => activeIssueId() === issue.id
                          const { author, message } = issueSummary(issue)
                          return (
                            <div
                              style={{
                                position: 'absolute',
                                left: `${pos[0]}px`,
                                top: `${pos[1]}px`,
                                transform: `translate(-50%, -50%) scale(${1 / Math.max(0.1, viewerTx().scale)})`,
                                'transform-origin': 'center center',
                                'pointer-events': 'auto',
                                'z-index': isOpen() ? 30 : 25,
                              }}
                              onPointerDown={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setActiveIssueId((prev) => (prev === issue.id ? null : issue.id))
                                }}
                                title={`${isResolved ? 'Resolved' : 'Open'} · ${author}: ${message}`}
                                style={{
                                  width: '22px',
                                  height: '22px',
                                  'border-radius': '999px',
                                  border: '2px solid #ffffff',
                                  background: isResolved ? '#10b981' : '#f59e0b',
                                  color: '#0f172a',
                                  'font-size': '11px',
                                  'font-weight': 800,
                                  display: 'flex',
                                  'align-items': 'center',
                                  'justify-content': 'center',
                                  cursor: 'pointer',
                                  'box-shadow': '0 2px 8px rgba(0,0,0,0.45)',
                                }}
                              >
                                {isResolved ? '✓' : '!'}
                              </button>
                              <Show when={isOpen()}>
                                <div
                                  style={{
                                    position: 'absolute',
                                    top: '26px',
                                    left: '0',
                                    'min-width': '200px',
                                    'max-width': '280px',
                                    padding: '8px 10px',
                                    'border-radius': '8px',
                                    border: `1px solid ${isResolved ? '#10b981' : '#f59e0b'}`,
                                    background: 'rgba(15, 23, 42, 0.96)',
                                    color: '#f1f5f9',
                                    'font-size': '11px',
                                    'line-height': '1.4',
                                    'box-shadow': '0 8px 24px rgba(0,0,0,0.55)',
                                    'white-space': 'normal',
                                  }}
                                >
                                  <div style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px', 'margin-bottom': '4px', 'font-weight': 700 }}>
                                    <span style={{ color: isResolved ? '#34d399' : '#fbbf24' }}>
                                      {isResolved ? 'Resolved' : 'Open'} · #{issue.id}
                                    </span>
                                    <span style={{ color: '#94a3b8' }}>{author}</span>
                                  </div>
                                  <div>{message}</div>
                                </div>
                              </Show>
                            </div>
                          )
                        }}
                      </For>
                    </div>
                  </Show>
                  <Show when={showBoxes() && !visibleFocusMask() && (currentVisibleMaskBoxes().length > 0 || isMaskPainting())}>
                    <canvas
                      ref={(el) => { maskLayerCanvasRef = el }}
                      class="viewer-masks-canvas"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: '100%',
                        'z-index': 3,
                        'pointer-events': 'none',
                        'image-rendering': 'pixelated',
                      }}
                    />
                  </Show>
                  <Show when={showBoxes() && isMaskPainting() && !visibleFocusMask()}>
                    <canvas ref={el => { strokeCanvas = el }} class="viewer-mask-stroke"
                      width={Math.round(displayedImage()?.width || 0)} height={Math.round(displayedImage()?.height || 0)}
                      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', 'z-index': 4, 'pointer-events': 'none', 'image-rendering': 'pixelated' }} />
                  </Show>
                  <Show when={visibleFocusMask()}>
                    <canvas
                      ref={(el) => { focusMaskCanvasRef = el }}
                      class="viewer-focus-mask-canvas"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: '100%',
                        'z-index': 4,
                        'pointer-events': 'none',
                        'image-rendering': 'pixelated',
                      }}
                    />
                  </Show>
                </div>
                <Show when={visibleFocusMask()}>
                  {(maskState) => (
                    <div class="viewer-mask-overlay-bar" onMouseDown={(e) => e.stopPropagation()} onDblClick={(e) => e.stopPropagation()}>
                      <Show when={maskState().summaryLabel}>
                        <span class="viewer-mask-overlay-summary">{maskState().summaryLabel}</span>
                      </Show>
                      <For each={maskState().masks}>
                        {(item) => {
                          const isHidden = () => hiddenFocusMaskIds().has(item.id)
                          return (
                            <button
                              type="button"
                              class={`viewer-mask-toggle-btn ${isHidden() ? 'is-hidden' : ''}`}
                              onClick={() => {
                                setHiddenFocusMaskIds((prev) => {
                                  const next = new Set(prev)
                                  if (next.has(item.id)) next.delete(item.id)
                                  else next.add(item.id)
                                  return next
                                })
                              }}
                              title={isHidden() ? `Hiện ${item.label} #${item.id}` : `Ẩn ${item.label} #${item.id}`}
                            >
                              <span
                                class="viewer-mask-swatch"
                                style={item.hatched
                                  ? { 'background-image': 'repeating-linear-gradient(135deg, transparent 0 2px, #ffffff 2px 3px)' }
                                  : { 'background-color': item.color || '#f59e0b' }}
                              />
                              <span>{item.label} #{item.id}</span>
                            </button>
                          )
                        }}
                      </For>
                      <button
                        type="button"
                        class="viewer-mask-close-btn"
                        onClick={() => setActiveFocusMask(null)}
                        aria-label="Đóng lớp phủ mask"
                        title="Đóng lớp phủ mask"
                      >
                        ×
                      </button>
                    </div>
                  )}
                </Show>
                <Show when={showBoxes()}>
                  <svg
                    class="viewer-annotations"
                    style={{
                      position: 'absolute',
                      inset: 0,
                      width: '100%',
                      height: '100%',
                      'z-index': 3,
                      'pointer-events': 'none',
                    }}
                  >
                    <g transform={annotationTransform()}>
                      <For each={currentBoxes()}>
                        {(box, index) => {
                          const hidden = () => isBoxHidden(box)
                          const labelColor = () => getShapeDisplayColor(box, index())
                          const isSelected = () => selectedBoxIndices().includes(index())
                          const isHovered = () => !drawMode() && hoveredBoxIndex() === index()
                          const fillAlpha = () => {
                            if (box.shapeType === 'mask') return 0
                            const { opacity, selectedOpacity } = appearanceSettings()
                            if (isSelected()) return Math.max(0, Math.min(1, selectedOpacity / 100))
                            if (isHovered()) return Math.max(0.08, Math.min(1, (opacity + 10) / 100))
                            return Math.max(0, Math.min(1, opacity / 100))
                          }
                          return (
                            <Show when={!hidden()}>
                              <>
                                <rect
                                  x={box.xtl}
                                  y={box.ytl}
                                  width={box.xbr - box.xtl}
                                  height={box.ybr - box.ytl}
                                  fill={fillAlpha() > 0 ? hexToRgba(labelColor(), fillAlpha()) : 'transparent'}
                                  stroke={labelColor()}
                                  stroke-width={isSelected() || isHovered() ? 1.25 : 0.75}
                                  stroke-dasharray={box.shapeType === 'mask' ? '4 2' : undefined}
                                  vector-effect="non-scaling-stroke"
                                  style={{
                                    'pointer-events': (canEditAnnotations() && !isFrameLockedByJob() && !drawMode() && !maskTool()) ? 'auto' : 'none',
                                    cursor: (canEditAnnotations() && !isFrameLockedByJob() && !drawMode() && !maskTool())
                                      ? (box.shapeType === 'mask' ? 'pointer' : (canResizeBox() ? 'move' : 'pointer'))
                                      : 'default',
                                  }}
                                  onMouseDown={(e) => handleBoxMouseDown(e, index())}
                                  onClick={(e) => {
                                    if (!canEditAnnotations() || isFrameLockedByJob() || drawMode()) return
                                    e.stopPropagation()
                                    if (suppressNextBoxClick) {
                                      suppressNextBoxClick = false
                                      return
                                    }
                                    selectObject(e, index())
                                  }}
                                />
                                <Show when={isSelected()}>
                                  <rect
                                    x={box.xtl}
                                    y={box.ytl}
                                    width={box.xbr - box.xtl}
                                    height={box.ybr - box.ytl}
                                    fill="none"
                                    stroke="#ffffff"
                                    stroke-width={0.75}
                                    vector-effect="non-scaling-stroke"
                                    stroke-dasharray="6 4"
                                    style={{ 'pointer-events': 'none' }}
                                  />
                                </Show>
                              </>
                            </Show>
                          )
                        }}
                      </For>
                      <For each={currentPendingBoxes()}>
                        {(pending) => (
                          <rect
                            x={pending.xtl}
                            y={pending.ytl}
                            width={pending.xbr - pending.xtl}
                            height={pending.ybr - pending.ytl}
                            fill="rgba(59, 130, 246, 0.16)"
                            stroke={pending.color}
                            stroke-width={2}
                            vector-effect="non-scaling-stroke"
                            stroke-dasharray="5 3"
                            style={{ 'pointer-events': 'none' }}
                          />
                        )}
                      </For>
                      <Show when={(maskTool() === 'brush' || maskTool() === 'eraser') && !spacePanning() && Boolean(cursorImagePos())}>
                        <Show
                          when={brushShape() === 'square'}
                          fallback={(
                            <circle
                              class="viewer-brush-cursor"
                              cx={cursorImagePos()?.x ?? 0}
                              cy={cursorImagePos()?.y ?? 0}
                              r={brushSize() / 2}
                              fill={maskTool() === 'eraser' ? 'rgba(244,63,94,0.16)' : 'rgba(59,130,246,0.14)'}
                              stroke={maskTool() === 'eraser' ? '#f43f5e' : (activeLabelOption()?.color || '#3b82f6')}
                              stroke-width={1.25}
                              vector-effect="non-scaling-stroke"
                              style={{ 'pointer-events': 'none' }}
                            />
                          )}
                        >
                          <rect
                            class="viewer-brush-cursor"
                            x={(cursorImagePos()?.x ?? 0) - brushSize() / 2}
                            y={(cursorImagePos()?.y ?? 0) - brushSize() / 2}
                            width={brushSize()}
                            height={brushSize()}
                            fill={maskTool() === 'eraser' ? 'rgba(244,63,94,0.16)' : 'rgba(59,130,246,0.14)'}
                            stroke={maskTool() === 'eraser' ? '#f43f5e' : (activeLabelOption()?.color || '#3b82f6')}
                            stroke-width={1.25}
                            vector-effect="non-scaling-stroke"
                            style={{ 'pointer-events': 'none' }}
                          />
                        </Show>
                      </Show>
                      <Show when={(maskTool() === 'poly_add' || maskTool() === 'poly_sub') && maskPolyPoints().length > 0}>
                        {(() => {
                          const pts = maskPolyPoints()
                          const cursor = cursorImagePos()
                          const isSub = maskTool() === 'poly_sub'
                          const strokeColor = isSub ? '#f43f5e' : (activeLabelOption()?.color || '#3b82f6')
                          const fillColor = isSub ? 'rgba(244,63,94,0.18)' : hexToRgba(strokeColor, 0.22)
                          const allPts = cursor ? [...pts, cursor] : pts
                          const pointsStr = allPts.map((p) => `${p.x},${p.y}`).join(' ')
                          const r = Math.max(1.5, 4 / Math.max(0.1, viewerTx().scale))
                          return (
                            <g class="viewer-mask-poly-draft" style={{ 'pointer-events': 'none' }}>
                              <polygon
                                points={pointsStr}
                                fill={fillColor}
                                stroke={strokeColor}
                                stroke-width={1.5}
                                stroke-dasharray={isSub ? '5 3' : undefined}
                                vector-effect="non-scaling-stroke"
                              />
                              <For each={pts}>
                                {(pt, idx) => (
                                  <circle
                                    cx={pt.x}
                                    cy={pt.y}
                                    r={idx() === 0 && pts.length >= 3 ? r * 1.45 : r}
                                    fill={idx() === 0 && pts.length >= 3 ? '#10b981' : '#ffffff'}
                                    stroke={strokeColor}
                                    stroke-width={1.5}
                                    vector-effect="non-scaling-stroke"
                                  />
                                )}
                              </For>
                            </g>
                          )
                        })()}
                      </Show>
                      <Show when={drawMode() && !spacePanning() && Boolean(cursorImagePos()) && !drawDraft()}>
                        <line
                          class="viewer-crosshair-h"
                          x1={Math.min(crosshairBounds().xMin, cursorImagePos()?.x ?? 0)}
                          y1={cursorImagePos()?.y ?? 0}
                          x2={Math.max(crosshairBounds().xMax, cursorImagePos()?.x ?? 0)}
                          y2={cursorImagePos()?.y ?? 0}
                          stroke="#ef4444"
                          stroke-width={0.75}
                          vector-effect="non-scaling-stroke"
                          style={{ 'pointer-events': 'none' }}
                        />
                        <line
                          class="viewer-crosshair-v"
                          x1={cursorImagePos()?.x ?? 0}
                          y1={Math.min(crosshairBounds().yMin, cursorImagePos()?.y ?? 0)}
                          x2={cursorImagePos()?.x ?? 0}
                          y2={Math.max(crosshairBounds().yMax, cursorImagePos()?.y ?? 0)}
                          stroke="#ef4444"
                          stroke-width={0.75}
                          vector-effect="non-scaling-stroke"
                          style={{ 'pointer-events': 'none' }}
                        />
                      </Show>
                      <Show when={drawDraft()}>
                        {(draft) => {
                          const xtl = () => Math.min(draft().startX, draft().currentX)
                          const ytl = () => Math.min(draft().startY, draft().currentY)
                          const w = () => Math.abs(draft().currentX - draft().startX)
                          const h = () => Math.abs(draft().currentY - draft().startY)
                          const color = () => activeLabelOption()?.color || '#3b82f6'
                          return (
                            <rect
                              x={xtl()}
                              y={ytl()}
                              width={w()}
                              height={h()}
                              fill="rgba(59, 130, 246, 0.18)"
                              stroke={color()}
                              stroke-width={1}
                              vector-effect="non-scaling-stroke"
                              stroke-dasharray="6 3"
                              style={{ 'pointer-events': 'none' }}
                            />
                          )
                        }}
                      </Show>
                      <Show when={marqueeDraft()}>
                        {(draft) => {
                          const xtl = () => Math.min(draft().startX, draft().currentX)
                          const ytl = () => Math.min(draft().startY, draft().currentY)
                          const w = () => Math.abs(draft().currentX - draft().startX)
                          const h = () => Math.abs(draft().currentY - draft().startY)
                          return (
                            <rect
                              class="viewer-marquee-rect"
                              x={xtl()}
                              y={ytl()}
                              width={w()}
                              height={h()}
                              fill="rgba(59, 130, 246, 0.14)"
                              stroke="#3b82f6"
                              stroke-width={1}
                              vector-effect="non-scaling-stroke"
                              stroke-dasharray="4 3"
                              style={{ 'pointer-events': 'none' }}
                            />
                          )
                        }}
                      </Show>
                      <Show when={resizeDraft()}>
                        {(draft) => (
                          <rect
                            x={draft().xtl}
                            y={draft().ytl}
                            width={draft().xbr - draft().xtl}
                            height={draft().ybr - draft().ytl}
                            fill="rgba(59, 130, 246, 0.18)"
                            stroke={getLabelColor(draft().originalBox.label)}
                            stroke-width={1}
                            vector-effect="non-scaling-stroke"
                            stroke-dasharray="6 3"
                            style={{ 'pointer-events': 'none' }}
                          />
                        )}
                      </Show>
                    </g>
                    <g>
                      <For each={currentBoxes()}>
                        {(box, idx) => (
                          <Show when={!isBoxHidden(box)}>
                            <AnnotationLabel
                              x={box.xtl}
                              y={box.ytl}
                              color={getShapeDisplayColor(box, idx())}
                              text={box.label}
                            />
                          </Show>
                        )}
                      </For>
                      <For each={currentPendingBoxes()}>
                        {(pending) => (
                          <AnnotationLabel
                            x={pending.xtl}
                            y={pending.ytl}
                            color={pending.color}
                            text={`${pending.label}…`}
                          />
                        )}
                      </For>
                      <Show when={drawDraft()}>
                        {(draft) => {
                          const xtl = () => Math.min(draft().startX, draft().currentX)
                          const ytl = () => Math.min(draft().startY, draft().currentY)
                          const w = () => Math.abs(draft().currentX - draft().startX)
                          const h = () => Math.abs(draft().currentY - draft().startY)
                          const color = () => activeLabelOption()?.color || '#3b82f6'
                          const label = () => activeLabelOption()?.name || ''
                          return (
                            <AnnotationLabel
                              x={xtl()}
                              y={ytl()}
                              color={color()}
                              text={`${label()} · ${Math.round(w())}×${Math.round(h())}`}
                            />
                          )
                        }}
                      </Show>
                      <Show when={resizeDraft()}>
                        {(draft) => (
                          <AnnotationLabel
                            x={draft().xtl}
                            y={draft().ytl}
                            color={getLabelColor(draft().originalBox.label)}
                            text={`${draft().originalBox.label} · ${Math.round(draft().xbr - draft().xtl)}×${Math.round(draft().ybr - draft().ytl)}`}
                          />
                        )}
                      </Show>
                      <Show when={activeHandleBox()}>
                        {(box) => {
                          const targetIdx = () => activeHandleBoxIndex()
                          const activeBounds = () => {
                            const draft = resizeDraft()
                            if (draft && draft.boxIndex === targetIdx()) return draft
                            return box()
                          }
                          return (
                            <For each={RESIZE_HANDLES}>
                              {(handle) => {
                                const coords = () => {
                                  const { panX, panY, scaleX, scaleY } = annotationMetrics()
                                  const b = activeBounds()
                                  const sx1 = panX + b.xtl * scaleX
                                  const sy1 = panY + b.ytl * scaleY
                                  const sx2 = panX + b.xbr * scaleX
                                  const sy2 = panY + b.ybr * scaleY
                                  const hx = handle.xSide === 'left' ? sx1 : handle.xSide === 'right' ? sx2 : (sx1 + sx2) / 2
                                  const hy = handle.ySide === 'top' ? sy1 : handle.ySide === 'bottom' ? sy2 : (sy1 + sy2) / 2
                                  return { hx, hy }
                                }
                                return (
                                  <rect
                                    class="resize-handle"
                                    data-handle={handle.id}
                                    x={coords().hx - 2.5}
                                    y={coords().hy - 2.5}
                                    width={5}
                                    height={5}
                                    fill="#ffffff"
                                    stroke={getLabelColor(box().label)}
                                    stroke-width={1}
                                    style={{
                                      'pointer-events': canResizeBox() ? 'auto' : 'none',
                                      cursor: handle.cursor,
                                    }}
                                    onMouseEnter={() => {
                                      if (!drawMode() && !resizeDraft()) setHoveredBoxIndex(targetIdx())
                                    }}
                                    onMouseDown={(e) => startBoxResize(e, handle.id, targetIdx())}
                                    onClick={(e) => e.stopPropagation()}
                                  />
                                )
                              }}
                            </For>
                          )
                        }}
                      </Show>
                    </g>
                  </svg>
                </Show>
                <Show when={imageLoadState() === 'loading'}>
                  <div class="viewer-loading" role="status" aria-live="polite">
                    <span class="loading-spinner loading-spinner-small" aria-hidden="true" />
                    <span>{`Đang tải Frame ${activeImage()?.frameId ?? viewerIndex() + 1}…`}</span>
                  </div>
                </Show>
              </div>
              </div>

              <Show when={colorSettings().gamma !== 100}>
                <svg
                  width="0"
                  height="0"
                  style={{ position: 'absolute', width: 0, height: 0, 'pointer-events': 'none' }}
                  aria-hidden="true"
                >
                  <defs>
                    <filter id="viewer-color-gamma" color-interpolation-filters="sRGB">
                      <feComponentTransfer>
                        <feFuncR type="gamma" amplitude="1" exponent={gammaExponent()} offset="0" />
                        <feFuncG type="gamma" amplitude="1" exponent={gammaExponent()} offset="0" />
                        <feFuncB type="gamma" amplitude="1" exponent={gammaExponent()} offset="0" />
                      </feComponentTransfer>
                    </filter>
                  </defs>
                </svg>
              </Show>

              <aside class="viewer-inspector" classList={{ 'is-issues': inspectorTab() === 'issues' }} id="viewer-inspector" hidden={!inspectorOpen()} aria-label="Bảng đối tượng">
                <div class="viewer-tabs" role="group" aria-label="Bảng đối tượng">
                  <button type="button" class="viewer-objects-tab" aria-pressed={inspectorTab() === 'objects'}
                    onClick={() => setInspectorTab('objects')}>Đối tượng</button>
                  <button type="button" class="viewer-labels-tab" aria-pressed={inspectorTab() === 'labels'}
                    onClick={() => setInspectorTab('labels')}>Nhãn</button>
                  <button type="button" class="viewer-issues-tab" aria-pressed={inspectorTab() === 'issues'}
                    onClick={() => setInspectorTab('issues')}>Issues</button>
                  <Show when={inspectorTab() === 'issues'}>
                    <button type="button" class="viewer-issue-collapse" title="Thu gọn bảng đối tượng"
                      aria-label="Thu gọn bảng đối tượng" onClick={() => setInspectorOpen(false)}>
                      <ViewerIcon name="collapse" />
                    </button>
                  </Show>
                </div>

                <Show when={inspectorTab() === 'issues'}>
                  <div class="viewer-issue-controls" role="group" aria-label="Điều hướng Issue">
                    <span class="viewer-issue-count" aria-live="polite"><span>Số mục:</span> {currentFrameIssues().length}</span>
                    <button type="button" class="viewer-issue-prev" title="Frame có issue trước đó"
                      aria-label="Frame có issue trước đó" disabled={!hasPreviousIssue()} onClick={() => jumpToIssueFrame('prev')}>
                      <ViewerIcon name="previous" />
                    </button>
                    <button type="button" class="viewer-issue-next" title="Frame có issue tiếp theo"
                      aria-label="Frame có issue tiếp theo" disabled={!hasNextIssue()} onClick={() => jumpToIssueFrame('next')}>
                      <ViewerIcon name="next" />
                    </button>
                    <button type="button" class="viewer-issue-visibility" aria-pressed={showIssues()}
                      aria-label={showIssues() ? 'Ẩn ghim issue trên ảnh' : 'Hiện ghim issue trên ảnh'}
                      title={showIssues() ? 'Ẩn ghim issue trên ảnh' : 'Hiện ghim issue trên ảnh'}
                      onClick={() => updateIssueVisibility(!showIssues())}>
                      <ViewerIcon name={showIssues() ? 'visible' : 'hidden'} />
                    </button>
                    <button type="button" class="viewer-issue-resolved" aria-pressed={hideResolvedIssues()}
                      aria-label={hideResolvedIssues() ? 'Hiện issue đã giải quyết' : 'Ẩn issue đã giải quyết'}
                      title={hideResolvedIssues() ? 'Hiện issue đã giải quyết' : 'Ẩn issue đã giải quyết'}
                      onClick={() => {
                        setHideResolvedIssues((hidden) => !hidden)
                        if (!currentFrameIssues().some((issue) => issue.id === activeIssueId())) setActiveIssueId(null)
                      }}>
                      <ViewerIcon name={hideResolvedIssues() ? 'resolvedHidden' : 'resolved'} />
                    </button>
                  </div>
                </Show>

                <div class="viewer-inspector-body">
                  <Show when={canEditAnnotations() && (showBoxes() || copiedBoxes().length > 0)}>
                    <div class="viewer-tool-settings" hidden={inspectorTab() === 'issues'}>
                      <Show when={canDrawBox()}>
                        <label class="viewer-label-picker" title="Nhãn sẽ dùng khi vẽ box mới">
                          <span>Nhãn vẽ</span>
                          <span
                            class="viewer-label-dot"
                            style={{ background: activeLabelOption()?.color || '#3b82f6' }}
                            aria-hidden="true"
                          />
                          <select
                            class="viewer-label-select"
                            disabled={isFrameLockedByJob()}
                            value={activeLabelOption()?.name || ''}
                            onChange={(e) => {
                              handleSelectDrawLabel(e.currentTarget.value)
                              e.currentTarget.blur()
                              viewerStage?.focus()
                            }}
                            aria-label="Chọn nhãn vẽ box"
                          >
                            <For each={labelOptions()}>
                              {(opt) => <option value={opt.name}>{opt.name}</option>}
                            </For>
                          </select>
                        </label>
                      </Show>
                      <Show when={maskTool()}>
                        <div class="viewer-brush-controls" title="Điều chỉnh kích thước và hình dạng cọ ([ / ])">
                          <input
                            type="range"
                            class="viewer-brush-slider"
                            min="1"
                            max="100"
                            value={brushSize()}
                            onInput={(e) => setBrushSize(Number(e.currentTarget.value))}
                            aria-label="Cỡ cọ mask"
                          />
                          <span class="viewer-brush-size">{brushSize()}px</span>
                          <button
                            type="button"
                            class={`viewer-brush-shape-btn ${brushShape() === 'circle' ? 'active' : ''}`}
                            onClick={() => setBrushShape('circle')}
                            title="Cọ tròn"
                            aria-label="Cọ tròn"
                          >
                            ●
                          </button>
                          <button
                            type="button"
                            class={`viewer-brush-shape-btn ${brushShape() === 'square' ? 'active' : ''}`}
                            onClick={() => setBrushShape('square')}
                            title="Cọ vuông"
                            aria-label="Cọ vuông"
                          >
                            ■
                          </button>
                          <div class="viewer-overlap-mode-group" role="group" aria-label="Chế độ tách mask">
                            <button
                              type="button"
                              class={`viewer-overlap-mode-btn ${maskOverlapSettings().mode === 'off' ? 'active' : ''}`}
                              onClick={() => updateMaskOverlapSettings({ mode: 'off' })}
                              title="Vẽ tự do, cho phép đè lên mask khác"
                            >
                              Tắt
                            </button>
                            <button
                              type="button"
                              class={`viewer-overlap-mode-btn ${maskOverlapSettings().mode === 'clip_new' ? 'active' : ''}`}
                              onClick={() => updateMaskOverlapSettings({ mode: 'clip_new' })}
                              title="Tách biên: tự bỏ pixel trùng khỏi nét mới, giữ nguyên mask cũ"
                            >
                              Tách biên
                            </button>
                            <button
                              type="button"
                              class={`viewer-overlap-mode-btn is-cut ${maskOverlapSettings().mode === 'cut_others' ? 'active' : ''}`}
                              onClick={() => updateMaskOverlapSettings({ mode: 'cut_others' })}
                              title="Ghi đè: tự cắt pixel trùng khỏi mask cũ (vẫn tôn trọng whitelist & ngưỡng bảo vệ)"
                            >
                              Ghi đè
                            </button>
                          </div>
                          <button
                            type="button"
                            class={`viewer-brush-shape-btn ${maskRulesOpen() ? 'active' : ''}`}
                            aria-expanded={maskRulesOpen()}
                            onClick={() => setMaskRulesOpen((v) => !v)}
                            title="Thiết lập cặp nhãn được phép chồng lấn & ngưỡng bảo vệ"
                          >
                            Quy tắc
                          </button>
                        </div>
                      </Show>
                    </div>
                  </Show>

                  <div class="viewer-object-header" hidden={inspectorTab() !== 'objects'}>
                    <span class="viewer-item-count"><span>Đối tượng</span> · {currentBoxes().length}</span>
                    <Show when={canEditAnnotations() && (showBoxes() || copiedBoxes().length > 0)}>
                      <div class="viewer-annot-group">
                        <Show when={canCopyBox() && showBoxes()}>
                          <button
                            type="button"
                            class={`box-copy-btn ${copyDialogOpen() ? 'active' : ''}`}
                            disabled={isFrameLockedByJob() || selectedBoxes().length === 0 || remainingFramesCount() <= 0 || editBusy()}
                            onClick={openCopyDialog}
                            aria-label={selectedBoxes().length > 1 ? `Copy liên tiếp ${selectedBoxes().length} box` : 'Copy liên tiếp'}
                            title={
                              selectedBoxes().length === 0
                                ? `Click chọn 1 hoặc nhiều box trên ảnh trước khi copy (${formatShortcutKey(shortcuts().copyConsecutive)})`
                                : remainingFramesCount() <= 0
                                  ? 'Đang ở frame cuối cùng trong danh sách'
                                  : selectedBoxes().length > 1
                                    ? `Copy ${selectedBoxes().length} box đang chọn sang nhiều frame kế tiếp (${formatShortcutKey(shortcuts().copyConsecutive)})`
                                    : `Copy box đang chọn sang nhiều frame kế tiếp (${formatShortcutKey(shortcuts().copyConsecutive)})`
                            }
                          >
                            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                              <path
                                d="M3.7 4.5h5.6a1.2 1.2 0 0 1 1.2 1.2v5.6a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V5.7a1.2 1.2 0 0 1 1.2-1.2Z"
                                stroke="currentColor"
                                stroke-width="1.4"
                              />
                              <path d="M5.5 4.5V3a1 1 0 0 1 1-1h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-1.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            class="box-remember-btn"
                            disabled={isFrameLockedByJob() || selectedBoxes().length === 0 || editBusy()}
                            onClick={handleRememberBox}
                            aria-label={selectedBoxes().length > 1 ? `Ghi nhớ ${selectedBoxes().length} box` : 'Ghi nhớ box'}
                            title={
                              selectedBoxes().length === 0
                                ? `Click chọn 1 hoặc nhiều box trên ảnh để ghi nhớ (${formatShortcutKey(shortcuts().rememberBox)})`
                                : selectedBoxes().length > 1
                                  ? `Ghi nhớ ${selectedBoxes().length} box đang chọn để dán thủ công sang các ảnh bất kỳ (${formatShortcutKey(shortcuts().rememberBox)})`
                                  : `Ghi nhớ box đang chọn để dán thủ công sang các ảnh bất kỳ (${formatShortcutKey(shortcuts().rememberBox)})`
                            }
                          >
                            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                              <path
                                d="M4 2.5h8a1 1 0 0 1 1 1v10.5l-5-3-5 3V3.5a1 1 0 0 1 1-1Z"
                                stroke="currentColor"
                                stroke-width="1.4"
                                stroke-linejoin="round"
                              />
                            </svg>
                          </button>
                        </Show>
                        <Show when={canDeleteBox() && showBoxes()}>
                          <button
                            type="button"
                            class="box-delete-btn"
                            disabled={
                              isFrameLockedByJob() ||
                              selectedBoxes().length === 0 ||
                              editBusy()
                            }
                            onClick={() => void handleDeleteSelectedBoxes()}
                            aria-label={selectedBoxes().length > 1 ? `Xóa ${selectedBoxes().length} box` : 'Xóa box'}
                            title={
                              selectedBoxes().length === 0
                                ? `Click chọn 1 hoặc nhiều box trên ảnh để xóa (${formatShortcutKey(shortcuts().deleteBox)})`
                                : selectedBoxes().length > 1
                                  ? `Xóa ${selectedBoxes().length} box đang chọn trên CVAT (${formatShortcutKey(shortcuts().deleteBox)})`
                                  : `Xóa box đang chọn trên CVAT (${formatShortcutKey(shortcuts().deleteBox)})`
                            }
                          >
                            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                              <path
                                d="M3 4.5h10M6 4.5V3a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v1.5M5 4.5l.6 8.2a1 1 0 0 0 1 .9h2.8a1 1 0 0 0 1-.9L11 4.5"
                                stroke="currentColor"
                                stroke-width="1.4"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                              />
                            </svg>
                          </button>
                        </Show>
                        <Show when={canResizeBox() && showBoxes() && selectedBoxes().length === 1 && selectedBox() && labelOptions().length > 0}>
                          <select
                            class="box-label-change-select"
                            aria-label="Đổi nhãn box đang chọn"
                            title="Đổi nhãn box đang chọn (hoặc nhấn phím 1-9)"
                            disabled={isFrameLockedByJob() || editBusy()}
                            value={String(selectedBox()?.labelId ?? selectedBox()?.label ?? '')}
                            onChange={(e) => {
                              const val = e.currentTarget.value
                              const nextOpt = labelOptions().find((opt) => String(opt.id) === val || opt.name === val)
                              if (nextOpt && selectedBox()) {
                                void handleChangeBoxLabel(selectedBox(), nextOpt)
                              }
                              e.currentTarget.blur()
                              viewerStage?.focus()
                            }}
                          >
                            <For each={labelOptions()}>
                              {(opt) => <option value={String(opt.id ?? opt.name)}>{opt.name}</option>}
                            </For>
                          </select>
                        </Show>
                        <Show when={showBoxes() && hiddenBoxesCount() > 0}>
                          <button
                            type="button"
                            class="box-unhide-btn"
                            onClick={() => unhideCurrentFrameBoxes()}
                            title={`Hiện lại tất cả box đang ẩn trên frame này (${formatShortcutKey(shortcuts().toggleAllBoxes)})`}
                          >
                            {`Hiện ${hiddenBoxesCount()} box ẩn (${formatShortcutKey(shortcuts().toggleAllBoxes)})`}
                          </button>
                        </Show>
                        <Show when={canCopyBox() && copiedBoxes().length > 0}>
                          <div class="box-paste-group">
                            <button
                              type="button"
                              class="box-paste-btn"
                              disabled={isFrameLockedByJob() || editBusy()}
                              onClick={handlePasteBox}
                              aria-label={
                                editBusy()
                                  ? 'Đang xử lý…'
                                  : copiedBoxes().length === 1
                                    ? `Dán "${copiedBoxes()[0].label}"`
                                    : `Dán ${copiedBoxes().length} box`
                              }
                              title={
                                copiedBoxes().length === 1
                                  ? `Dán "${copiedBoxes()[0].label}" vào ảnh đang xem (Ctrl+V)`
                                  : `Dán ${copiedBoxes().length} box vào ảnh đang xem (Ctrl+V)`
                              }
                            >
                              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
                                <path d="M6 2.5h4v2H6z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
                                <path d="M6 3.5H4a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                              </svg>
                              <Show when={copiedBoxes().length > 1}>
                                <span class="box-paste-count">{copiedBoxes().length}</span>
                              </Show>
                            </button>
                            <button
                              type="button"
                              class="box-paste-clear"
                              disabled={editBusy()}
                              onClick={() => setCopiedBoxes([])}
                              title="Bỏ ghi nhớ box"
                              aria-label="Bỏ ghi nhớ box"
                            >
                              ×
                            </button>
                          </div>
                        </Show>
                      </div>
                    </Show>
                  </div>
                  <div class="viewer-object-list" hidden={inspectorTab() !== 'objects'}>
                    <Show when={inspectorOpen() && inspectorTab() === 'objects'}>
                      <For each={currentBoxes()} fallback={<p class="viewer-empty">Ảnh này chưa có đối tượng.</p>}>
                        {(box, index) => {
                          let row
                          const hidden = () => isBoxHidden(box)
                          const selected = () => selectedBoxIndices().includes(index())
                          const filtered = () => hiddenLabels().has(box.label)
                          const canSelect = () => showBoxes() && canEditAnnotations() && !isFrameLockedByJob()
                            && !drawMode() && !maskTool() && !hidden()
                          createEffect(() => {
                            if (primarySelectedBoxIndex() === index()) row?.scrollIntoView?.({ block: 'nearest' })
                          })
                          return (
                            <div ref={row} class="viewer-object" style={{ '--object-color': getShapeDisplayColor(box, index()) }}
                              classList={{ 'is-hidden': hidden(), 'is-selected': selected(), 'is-hovered': hoveredBoxIndex() === index() }}>
                              <button type="button" class="viewer-object-select" aria-pressed={selected()}
                                disabled={!canSelect()} onClick={(event) => selectObject(event, index())}>
                                <span class="viewer-object-id" title={box.localId || undefined}>
                                  {box.localId && box.serverShapeId == null ? `*${box.localId.split('-').pop()}` : `#${box.serverShapeId ?? index() + 1}`}
                                </span>
                                <span class="viewer-object-label" title={box.label}>{box.label}</span>
                                <span class="viewer-object-type">{box.shapeType === 'mask' ? 'Mask' : 'Box'}</span>
                                <span class="viewer-object-size">
                                  {Math.round(box.xbr - box.xtl)} × {Math.round(box.ybr - box.ytl)} px
                                </span>
                              </button>
                              <Show when={showBoxes()}>
                                <button type="button" class="viewer-object-visibility"
                                  title={filtered() ? 'Nhãn đang ẩn' : hidden() ? 'Hiện đối tượng' : 'Ẩn đối tượng'}
                                  aria-label={hidden() ? 'Hiện đối tượng' : 'Ẩn đối tượng'}
                                  disabled={filtered() || isMaskPainting() || maskPolyPoints().length > 0}
                                  onClick={() => hidden() ? clearFrameHiddenBoxes(currentImageKey(), [box]) : hideBox(box)}>
                                  <ViewerIcon name={hidden() ? 'hidden' : 'visible'} />
                                </button>
                              </Show>
                            </div>
                          )
                        }}
                      </For>
                    </Show>
                  </div>

                  <div class="viewer-labels-list" hidden={inspectorTab() !== 'labels'}>
                    <Show when={filterableLabels().length > 0} fallback={<p class="viewer-empty">Không có nhãn.</p>}>
                      <div class="viewer-label-filter-group" role="group" aria-label="Lọc ẩn nhanh theo nhãn">
                        <For each={filterableLabels()}>
                          {(item) => {
                            const isHidden = () => hiddenLabels().has(item.name)
                            return (
                              <button
                                type="button"
                                class={`viewer-label-filter-chip ${isHidden() ? 'is-hidden' : ''}`}
                                aria-pressed={isHidden()}
                                aria-label={`${isHidden() ? 'Hiện' : 'Ẩn'} nhãn ${item.name}`}
                                disabled={!showBoxes()}
                                title={`${isHidden() ? 'Bấm để hiện lại' : 'Bấm để ẩn nhanh'} nhãn "${item.name}"`}
                                onClick={() => toggleLabelFilter(item.name)}
                              >
                                <span
                                  class="viewer-label-filter-dot"
                                  style={{ background: item.color }}
                                  aria-hidden="true"
                                />
                                <span class="viewer-label-filter-name">{item.name}</span>
                                <Show when={item.count > 0}>
                                  <span class="viewer-label-filter-count">{item.count}</span>
                                </Show>
                                <Show when={showBoxes()}>
                                  <ViewerIcon name={isHidden() ? 'hidden' : 'visible'} />
                                </Show>
                              </button>
                            )
                          }}
                        </For>
                        <Show when={hiddenLabels().size > 0}>
                          <button
                            type="button"
                            class="viewer-label-filter-reset"
                            onClick={() => clearLabelFilters()}
                            title="Hiện lại tất cả nhãn đang ẩn"
                            aria-label="Hiện tất cả nhãn"
                          >
                            Hiện hết
                          </button>
                        </Show>
                      </div>
                    </Show>
                  </div>

                  <div class="viewer-issue-list" hidden={inspectorTab() !== 'issues'}>
                    <For each={currentFrameIssues()}>
                      {(issue) => {
                        const { author, message } = issueSummary(issue)
                        return (
                          <button type="button" class="viewer-issue-row" disabled={!showIssues()}
                            aria-pressed={showIssues() && activeIssueId() === issue.id}
                            onClick={() => setActiveIssueId((id) => id === issue.id ? null : issue.id)}>
                            <strong>#{issue.id} · {issue.resolved ? 'Resolved' : 'Open'}</strong>
                            <span>{author}</span>
                            <span>{message}</span>
                          </button>
                        )
                      }}
                    </For>
                  </div>
                </div>

                <details class="viewer-appearance" open>
                  <summary>Hiển thị</summary>
                  <div class="color-settings-section">
                    <span>Phân màu theo</span>
                    <div class="appearance-color-by" role="group" aria-label="Color by">
                      {(['label', 'instance', 'group']).map((mode) => (
                        <button
                          type="button"
                          class={appearanceSettings().colorBy === mode ? 'active' : ''}
                          onClick={() => updateAppearanceSetting('colorBy', mode)}
                        >
                          {mode === 'label' ? 'Label' : mode === 'instance' ? 'Instance' : 'Group'}
                        </button>
                      ))}
                    </div>
                    <label class="color-slider-row">
                      <span class="color-slider-label">Độ đậm nền</span>
                      <input
                        type="range"
                        class="color-slider-input viewer-opacity-slider"
                        min={0}
                        max={100}
                        step={1}
                        value={appearanceSettings().opacity}
                        style={{ '--slider-pct': `${appearanceSettings().opacity}%` }}
                        onInput={(e) => updateAppearanceSetting('opacity', Number(e.currentTarget.value))}
                        onDblClick={() => updateAppearanceSetting('opacity', DEFAULT_APPEARANCE_SETTINGS.opacity)}
                        title="Độ đậm nền box & mask (Double click đặt lại)"
                      />
                      <span class="color-slider-value">{appearanceSettings().opacity}%</span>
                    </label>
                    <label class="color-slider-row">
                      <span class="color-slider-label">Khi chọn</span>
                      <input
                        type="range"
                        class="color-slider-input viewer-selected-opacity-slider"
                        min={0}
                        max={100}
                        step={1}
                        value={appearanceSettings().selectedOpacity}
                        style={{ '--slider-pct': `${appearanceSettings().selectedOpacity}%` }}
                        onInput={(e) => updateAppearanceSetting('selectedOpacity', Number(e.currentTarget.value))}
                        onDblClick={() => updateAppearanceSetting('selectedOpacity', DEFAULT_APPEARANCE_SETTINGS.selectedOpacity)}
                        title="Độ đậm nền khi chọn box/mask (Double click đặt lại)"
                      />
                      <span class="color-slider-value">{appearanceSettings().selectedOpacity}%</span>
                    </label>
                  </div>
                </details>
              </aside>

              <div class="viewer-meta">
                <span
                  class={`viewer-load-status viewer-load-status-${imageLoadState()}`}
                  role="status"
                  aria-live="polite"
                >
                  <span class="viewer-status-dot" aria-hidden="true" />
                  {imageLoadState() === 'ready' ? 'Sẵn sàng' : 'Đang tải ảnh…'}
                </span>
                <strong class="viewer-frame-title">Frame {displayedFrameName()}</strong>
                <Show when={isFrameLockedByJob() && workingJob()}>
                  <span class="viewer-job-locked-badge" role="status">
                    {`Khóa · Ngoài Job #${workingJob().id}`}
                  </span>
                </Show>
                <Show when={maskTool() && !editBusy()}>
                  <div class="viewer-annot-hint">
                    {maskTool().startsWith('poly_')
                      ? 'Click để thêm điểm · Enter khép vùng · Esc hủy'
                      : '[ ] đổi cỡ cọ · Alt+Q đổi hình cọ · N hoàn tất'}
                  </div>
                </Show>
                <Show when={canEditAnnotations() && showBoxes() && (!maskTool() || editBusy())}>
                  <div class="viewer-annot-hint">
                    <Show
                      when={!editBusy()}
                      fallback={<span class="viewer-annot-syncing">Đang đồng bộ CVAT…</span>}
                    >
                      <Show
                        when={drawMode()}
                        fallback={
                          <Show
                            when={selectedBoxes().length > 0}
                            fallback={
                              <Show
                                when={marqueeMode()}
                                fallback={
                                  <span>
                                    {`Kéo ảnh tự do · Shift+kéo hoặc nút Khoanh vùng chọn nhiều box · ${
                                      shortcuts().spaceToDraw && shortcuts().drawBox !== ' '
                                        ? `Space / ${formatShortcutKey(shortcuts().drawBox)}`
                                        : formatShortcutKey(shortcuts().drawBox)
                                    } vẽ · ${formatShortcutKey(shortcuts().deleteBox)} xóa`}
                                  </span>
                                }
                              >
                                <span>Khoanh vùng chọn nhiều box · Giữ Ctrl/Shift chọn thêm · Esc thoát</span>
                              </Show>
                            }
                          >
                            <Show
                              when={selectedBoxes().length === 1 && selectedBox()}
                              fallback={<span>{`Đã chọn ${selectedBoxes().length} box · Ctrl+A chọn hết · Ctrl/Shift+kéo chọn thêm`}</span>}
                            >
                              <span>
                                {selectedBox().label} · {Math.round(selectedBox().xbr - selectedBox().xtl)}×{Math.round(selectedBox().ybr - selectedBox().ytl)}px
                              </span>
                            </Show>
                          </Show>
                        }
                      >
                        <Show
                          when={drawDraft()}
                          fallback={<span>Click điểm đầu để vẽ · Giữ Space kéo ảnh · Esc thoát</span>}
                        >
                          <span>Di chuyển chuột và click điểm cuối · Chuột phải hoặc Esc hủy</span>
                        </Show>
                      </Show>
                    </Show>
                  </div>
                </Show>
                <button
                  type="button"
                  class="viewer-zoom-value"
                  onClick={resetViewerZoom}
                  title="Đưa ảnh về vừa khung"
                  aria-label="Đưa ảnh về vừa khung"
                >
                  {Math.round(viewerTx().scale * 100)}%
                </button>
              </div>
            </>
          )}
        </Show>
      </section>
    </main>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. MAIN PAGE COMPONENT
// ─────────────────────────────────────────────────────────────────────────────
