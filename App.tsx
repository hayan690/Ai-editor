import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Film,
  FolderKanban,
  Layers,
  Play,
  RotateCcw,
  Square,
  Table2,
} from 'lucide-react';
import type {
  AiBatchState,
  AudioAsset,
  AudioChoice,
  AudioClip,
  CameraKeyframe,
  ClipCameraMode,
  Cue,
  ExportFps,
  ExportResult,
  FreesoundResult,
  ImageAsset,
  ImportReportData,
  MotionGraphicClip,
  PlanEntry,
  ProjectStyle,
  SfxClip,
  SfxMetadata,
  SrtChoice,
  SubtitleStyle,
  TextChoice,
  TimelineClip,
  TimelineSelection,
  TimelineSnapshot,
  TimingMode,
  VideoClip,
} from './types/studio';
import {
  baseOf,
  computeRenamedFilenames,
  escapeCsvCell,
  exportSrt,
  extOf,
  formatStampMs,
  getOrderedMatchedImages,
  MIME_BY_EXT,
  naturalCompare,
  nextCueId,
  parsePrompts,
  parseSrt,
} from './lib/srt';
import {
  analyzeAudioHeadroom,
  BUILT_IN_SFX_METADATA,
  buildClipEnvelopeArray,
  buildMusicDuckingCurve,
  createAudioAsset,
  createBuiltInSfx,
  decodeAudioBlob,
  DEFAULT_DUCKING,
  getAudioContext,
  getNormalizeGain,
  playAudioBuffer,
  scheduleClipBuffer,
} from './lib/audio';
import { downloadBlob, makeZip, unzipFile, type UnzippedEntry } from './lib/zip';
import {
  buildAutoVideoClips,
  createSampleAssets,
  DEFAULT_SUBTITLE_STYLE,
  drawCanvasFrame,
  getMasterClockDurationMs,
  loadImageAsset,
  nextClipId,
  resizeImageForGemini,
  resolveRenderClips,
} from './lib/renderer';
import {
  computeFrameBudget,
  exportConstantFpsMp4,
  probeExportCapabilities,
  type ExportCapabilities,
} from './lib/exporter';
import {
  applyGlobalStylePreservingEdits,
  cloneSnapshot,
  createEmptyTimelineSnapshot,
  deleteClipInSnapshot,
  duplicateClipInSnapshot,
  getClipFromSnapshot,
  moveClipInSnapshot,
  pasteClipboardAt,
  splitClipAtPlayhead,
  syncAutoSfxForCuts,
  trimClipInSnapshot,
  type ClipboardItem,
} from './lib/timelineActions';
import {
  deleteProjectFromDb,
  exportProjectArchive,
  getCachedSfxFromDb,
  getProjectFromDb,
  getSessionMeta,
  hydrateProjectPayload,
  importProjectArchive,
  listBackupsForProject,
  listProjectsFromDb,
  saveBackupToDb,
  saveCachedSfxToDb,
  saveProjectToDb,
  setSessionMeta,
  type BackupRecord,
  type SavedProjectPayload,
  type SavedProjectRecord,
} from './lib/projectDb';
import { ImportReportPanel } from './components/ImportReportPanel';
import { ContinuityModal, type ContinuitySuggestion } from './components/ContinuityModal';
import { MotionGraphicsModal, type AiGfxState } from './components/MotionGraphicsModal';
import { MobileStudioView } from './components/MobileStudioView';
import { MultitrackTimeline } from './components/MultitrackTimeline';
import { ProjectManagerModal } from './components/ProjectManagerModal';
import { PropertiesPanel, type AiCameraState, type AiSfxState } from './components/PropertiesPanel';
import { SfxLibraryModal } from './components/SfxLibraryModal';
import { SmartMatchPanel } from './components/SmartMatchPanel';
import { SubtitleEditorModal } from './components/SubtitleEditorModal';
import { TimelineTable } from './components/TimelineTable';

const SAMPLE_SRT =
  '1\n00:00:00,000 --> 00:00:03,000\nAdd your SRT, audio and images\n\n2\n00:00:03,000 --> 00:00:06,000\nImages change with your subtitles\n\n3\n00:00:06,000 --> 00:00:09,000\nThen press Create video';

const BASE_SHAPES = [
  { value: '1280x720', label: '16:9 YouTube 720p', tier: 'hd' as const },
  { value: '1920x1080', label: '16:9 YouTube 1080p', tier: 'fhd' as const },
  { value: '2560x1440', label: '16:9 YouTube 1440p', tier: 'qhd' as const },
  { value: '3840x2160', label: '16:9 YouTube 4K', tier: 'uhd' as const },
  { value: '720x1280', label: '9:16 Shorts 720p', tier: 'hd' as const },
  { value: '1080x1920', label: '9:16 Shorts 1080p', tier: 'fhd' as const },
  { value: '1080x1080', label: '1:1 Square 1080p', tier: 'fhd' as const },
];

const DEFAULT_STYLE: ProjectStyle = {
  motion: 'alt',
  allIn: 'cross',
  allOut: 'none',
  allSfx: 'Soft click',
  vol: 0.3,
  mode: 'spread',
  shape: '1280x720',
  fps: 30,
  showSubs: true,
  fill: true,
  ducking: DEFAULT_DUCKING,
  subtitleStyle: DEFAULT_SUBTITLE_STYLE,
};

const DEFAULT_MATCH_HINT =
  'Gemini looks at each picture on the server and matches by meaning. Matching by file numbers is offline and does not inspect images.';

function createWorkerTicker(fn: () => void): () => void {
  const blob = new Blob(['setInterval(()=>postMessage(0),33)'], { type: 'text/javascript' });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);
  worker.onmessage = fn;
  return () => {
    worker.terminate();
    URL.revokeObjectURL(url);
  };
}

function makeProjectId(): string {
  return `proj_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sfxRef = useRef<Record<string, AudioBuffer> | null>(null);
  const customSfxFilesRef = useRef<Record<string, Blob>>({});
  const sfxMetaRef = useRef<Record<string, SfxMetadata>>({ ...BUILT_IN_SFX_METADATA });
  if (!sfxRef.current) {
    sfxRef.current = createBuiltInSfx();
  }

  const [sfxNames, setSfxNames] = useState<string[]>(() => Object.keys(sfxRef.current || {}));
  const [sfxMetadata, setSfxMetadata] = useState<Record<string, SfxMetadata>>(() => ({
    ...BUILT_IN_SFX_METADATA,
  }));
  const [freesoundConfigured, setFreesoundConfigured] = useState<boolean>(false);
  const [sfxModalOpen, setSfxModalOpen] = useState<boolean>(false);
  const [subtitleModalOpen, setSubtitleModalOpen] = useState<boolean>(false);
  const [motionModalOpen, setMotionModalOpen] = useState<boolean>(false);
  const [continuityModalOpen, setContinuityModalOpen] = useState<boolean>(false);
  const [mobileViewMode, setMobileViewMode] = useState<boolean>(true);

  // Project identity & persistence state
  const [projectId, setProjectId] = useState<string>(() => makeProjectId());
  const [projectName, setProjectName] = useState<string>('Untitled Documentary');
  const [sample, setSample] = useState<boolean>(true);
  const [style, setStyle] = useState<ProjectStyle>(DEFAULT_STYLE);
  const [exportCaps, setExportCaps] = useState<ExportCapabilities | null>(null);

  // Media assets
  const [images, setImages] = useState<ImageAsset[]>([]);
  const [voiceAsset, setVoiceAsset] = useState<AudioAsset | null>(null);
  const [musicAsset, setMusicAsset] = useState<AudioAsset | null>(null);
  const [promptsText, setPromptsText] = useState<string>('');

  // Multitrack timeline state + undo/redo history
  const [timeline, setTimeline] = useState<TimelineSnapshot>(() => createEmptyTimelineSnapshot());
  const [undoStack, setUndoStack] = useState<TimelineSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<TimelineSnapshot[]>([]);
  const [selection, setSelection] = useState<TimelineSelection | null>(null);
  const [clipboard, setClipboard] = useState<ClipboardItem | null>(null);
  const [playheadMs, setPlayheadMs] = useState<number>(0);
  const [timelineView, setTimelineView] = useState<'multitrack' | 'table'>('multitrack');

  // Playback / export / status
  const [playing, setPlaying] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);
  const [progress, setProgress] = useState<number>(0);
  const [status, setStatus] = useState<{ text: string; bad: boolean }>({
    text: 'Showing a sample. Add your own files to replace it.',
    bad: false,
  });
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [uploadProgress, setUploadProgress] = useState<{
    active: boolean;
    percent: number;
    message: string;
    detail?: string;
  }>({
    active: false,
    percent: 0,
    message: '',
    detail: '',
  });

  // Import report & AI matching
  const [importReport, setImportReport] = useState<ImportReportData | null>(null);
  const [matchMsg, setMatchMsg] = useState<{ text: string; bad: boolean }>({
    text: DEFAULT_MATCH_HINT,
    bad: false,
  });
  const [aiState, setAiState] = useState<AiBatchState>({
    running: false,
    phase: 'idle',
    processedImages: 0,
    totalImages: 0,
    currentBatch: 0,
    totalBatches: 0,
    message: '',
    isError: false,
  });
  const [aiCameraState, setAiCameraState] = useState<AiCameraState>({
    running: false,
    done: 0,
    total: 0,
    message: '',
    isError: false,
  });
  const [aiSfxState, setAiSfxState] = useState<AiSfxState>({
    running: false,
    done: 0,
    total: 0,
    message: '',
    isError: false,
  });
  const [aiGfxState, setAiGfxState] = useState<AiGfxState>({
    running: false,
    done: 0,
    total: 0,
    message: '',
    isError: false,
  });

  // Saved projects, backups, crash recovery
  const [projectModalOpen, setProjectModalOpen] = useState<boolean>(false);
  const [savedProjects, setSavedProjects] = useState<SavedProjectRecord[]>([]);
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [recoveryBanner, setRecoveryBanner] = useState<{
    projectName: string;
    backup: BackupRecord;
  } | null>(null);
  const [dirtyVersion, setDirtyVersion] = useState<number>(0);

  const playStopRef = useRef<((finished: boolean) => void) | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiCameraAbortRef = useRef<AbortController | null>(null);
  const aiSfxAbortRef = useRef<AbortController | null>(null);
  const aiGfxAbortRef = useRef<AbortController | null>(null);
  const lastAutoBackupVersionRef = useRef<number>(0);
  const dirtyVersionRef = useRef<number>(0);
  dirtyVersionRef.current = dirtyVersion;

  // Refs for fresh closures in keyboard shortcuts and debounced persistence
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const styleRef = useRef(style);
  styleRef.current = style;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const voiceRef = useRef(voiceAsset);
  voiceRef.current = voiceAsset;
  const musicRef = useRef(musicAsset);
  musicRef.current = musicAsset;
  const playheadRef = useRef(playheadMs);
  playheadRef.current = playheadMs;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const clipboardRef = useRef(clipboard);
  clipboardRef.current = clipboard;
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const projectNameRef = useRef(projectName);
  projectNameRef.current = projectName;
  const sampleRef = useRef(sample);
  sampleRef.current = sample;
  const promptsRef = useRef(promptsText);
  promptsRef.current = promptsText;

  const [canvasW, canvasH] = useMemo(() => style.shape.split('x').map(Number), [style.shape]);

  const totalDurationMs = useMemo(
    () =>
      getMasterClockDurationMs({
        voiceAsset,
        voiceClips: timeline.voiceClips,
        musicClips: timeline.musicClips,
        sfxClips: timeline.sfxClips,
        videoClips: timeline.videoClips,
        motionClips: timeline.motionClips,
        cues: timeline.cues,
        imagesCount: images.length,
      }),
    [
      voiceAsset,
      timeline.voiceClips,
      timeline.musicClips,
      timeline.sfxClips,
      timeline.videoClips,
      timeline.motionClips,
      timeline.cues,
      images.length,
    ]
  );

  const resolvedClips = useMemo(
    () => resolveRenderClips(timeline.videoClips, images, timeline.sfxClips),
    [timeline.videoClips, images, timeline.sfxClips]
  );

  const frameBudget = useMemo(
    () => computeFrameBudget(totalDurationMs, style.fps),
    [totalDurationMs, style.fps]
  );

  const headroomReport = useMemo(
    () =>
      analyzeAudioHeadroom({
        totalDurationMs,
        voiceAsset,
        musicAsset,
        voiceClips: timeline.voiceClips,
        musicClips: timeline.musicClips,
        sfxClips: timeline.sfxClips,
        sfxMap: sfxRef.current || {},
        cues: timeline.cues,
        mutes: timeline.mutes,
        ducking: style.ducking || DEFAULT_DUCKING,
      }),
    [
      totalDurationMs,
      voiceAsset,
      musicAsset,
      timeline.voiceClips,
      timeline.musicClips,
      timeline.sfxClips,
      timeline.cues,
      timeline.mutes,
      style.ducking,
      sfxNames,
    ]
  );

  const say = useCallback((text: string, bad = false) => {
    setStatus({ text, bad });
  }, []);

  const msay = useCallback((text: string, bad = false) => {
    setMatchMsg({ text, bad });
  }, []);

  const buildPayloadFromRefs = useCallback((): SavedProjectPayload => {
    const customSfx = Object.entries(customSfxFilesRef.current).map(([name, file]) => ({
      name,
      file,
      meta: sfxMetaRef.current[name],
    }));
    const v = voiceRef.current;
    const m = musicRef.current;
    return {
      id: projectIdRef.current,
      name: projectNameRef.current,
      sample: sampleRef.current,
      promptsText: promptsRef.current,
      style: styleRef.current,
      timeline: timelineRef.current,
      images: imagesRef.current.map((img) => ({
        id: img.id,
        name: img.name,
        file: img.file,
        prompt: img.prompt,
        cue: img.cue,
        conf: img.conf,
        reason: img.reason,
        by: img.by,
      })),
      voice: v ? { id: v.id, name: v.name, file: v.file } : null,
      music: m ? { id: m.id, name: m.name, file: m.file } : null,
      customSfx,
    };
  }, []);

  const refreshProjectLists = useCallback(async (pid?: string) => {
    try {
      const [allProjects, projBackups] = await Promise.all([
        listProjectsFromDb(),
        listBackupsForProject(pid || projectIdRef.current),
      ]);
      setSavedProjects(allProjects);
      setBackups(projBackups);
    } catch {
      // IndexedDB unavailable in restricted environments
    }
  }, []);

  const markDirty = useCallback(() => {
    if (sampleRef.current) return;
    setDirtyVersion((v) => v + 1);
    setSessionMeta({
      activeProjectId: projectIdRef.current,
      dirty: true,
      lastHeartbeatAt: Date.now(),
    }).catch(() => {});
  }, []);

  const commitTimeline = useCallback(
    (
      nextOrFn: TimelineSnapshot | ((prev: TimelineSnapshot) => TimelineSnapshot),
      options?: { pushHistory?: boolean; markSessionDirty?: boolean }
    ) => {
      const pushHistory = options?.pushHistory !== false;
      const shouldMarkDirty = options?.markSessionDirty !== false;
      const prev = timelineRef.current;
      const next = typeof nextOrFn === 'function' ? nextOrFn(prev) : nextOrFn;
      if (pushHistory) {
        setUndoStack((stack) => [...stack.slice(-59), cloneSnapshot(prev)]);
        setRedoStack([]);
      }
      timelineRef.current = next;
      setTimeline(next);
      setExportResult(null);
      if (shouldMarkDirty) {
        markDirty();
      }
    },
    [markDirty]
  );

  // Probe hardware/browser WebCodecs 1440p & 4K reliability whenever FPS changes
  useEffect(() => {
    let active = true;
    probeExportCapabilities(style.fps).then((caps) => {
      if (!active) return;
      setExportCaps(caps);
      setStyle((curr) => {
        if (curr.shape === '2560x1440' && !caps.qhd1440Supported) {
          return { ...curr, shape: '1920x1080' };
        }
        if (curr.shape === '3840x2160' && !caps.uhd4kSupported) {
          return { ...curr, shape: '1920x1080' };
        }
        return curr;
      });
    });
    return () => {
      active = false;
    };
  }, [style.fps]);

  // Startup: check IndexedDB first for existing user project and last session, only loading sample if no user project exists
  useEffect(() => {
    let active = true;

    (async () => {
      try {
        fetch('/api/health')
          .then((r) => (r.ok ? r.json() : null))
          .then((d: { freesoundConfigured?: boolean } | null) => {
            if (active && d) {
              setFreesoundConfigured(Boolean(d.freesoundConfigured));
            }
          })
          .catch(() => {});

        const [meta, projects] = await Promise.all([getSessionMeta(), listProjectsFromDb()]);
        if (!active) return;
        setSavedProjects(projects);

        if (meta?.mobileViewMode !== undefined) {
          setMobileViewMode(meta.mobileViewMode);
        }

        const targetProjId = meta?.activeProjectId || projects.find((p) => !p.sample)?.id;
        if (targetProjId) {
          const targetProj =
            projects.find((p) => p.id === targetProjId) || (await getProjectFromDb(targetProjId));
          if (targetProj && !targetProj.sample) {
            await loadPayloadIntoStudio(
              targetProj,
              `Resumed project "${targetProj.name}" from where you left off.`
            );
            if (meta?.lastPlayheadMs) {
              setPlayheadMs(meta.lastPlayheadMs);
              drawAtMs(meta.lastPlayheadMs);
            }
            return;
          }
        }

        if (meta?.dirty && meta.activeProjectId) {
          const baks = await listBackupsForProject(meta.activeProjectId);
          const recov = baks.find((b) => b.reason === 'crash-recovery') || baks[0];
          if (recov && !recov.payload.sample) {
            setRecoveryBanner({
              projectName: recov.payload.name,
              backup: recov,
            });
          }
        }
      } catch {
        // Ignore IndexedDB errors if disabled
      }

      // If no saved user project exists, only then initialize the starter sample
      if (!active) return;
      try {
        const made = await createSampleAssets();
        if (!active) return;
        if (!sampleRef.current && imagesRef.current.length > 0) return;
        const sampleCues = parseSrt(SAMPLE_SRT);
        const durMs = getMasterClockDurationMs({
          voiceAsset: null,
          voiceClips: [],
          musicClips: [],
          sfxClips: [],
          videoClips: [],
          cues: sampleCues,
          imagesCount: made.length,
        });
        const autoVideo = buildAutoVideoClips({
          images: made,
          cues: sampleCues,
          durMs,
          mode: DEFAULT_STYLE.mode,
          plan: null,
          allIn: DEFAULT_STYLE.allIn,
          allOut: DEFAULT_STYLE.allOut,
        });
        const snap = syncAutoSfxForCuts(
          {
            ...createEmptyTimelineSnapshot(),
            videoClips: autoVideo,
            cues: sampleCues,
          },
          DEFAULT_STYLE.allSfx,
          Object.keys(sfxRef.current || {}),
          sfxRef.current || {},
          DEFAULT_STYLE.vol
        );
        setImages(made);
        timelineRef.current = snap;
        setTimeline(snap);
      } catch (err) {
        console.error('Failed to initialize sample assets:', err);
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  // Debounced auto-save (runs 1.5s after edits for non-sample projects)
  useEffect(() => {
    if (sample || dirtyVersion === 0) return;
    const timer = window.setTimeout(async () => {
      try {
        const payload = buildPayloadFromRefs();
        await saveProjectToDb(payload);
        await saveBackupToDb({
          projectId: payload.id,
          label: 'Auto recovery checkpoint',
          reason: 'crash-recovery',
          payload,
        });
        await setSessionMeta({
          activeProjectId: payload.id,
          dirty: false,
          lastHeartbeatAt: Date.now(),
        });
        setLastSavedAt(Date.now());
        refreshProjectLists(payload.id);
      } catch {
        // Ignore storage quota errors silently in status bar
      }
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [dirtyVersion, sample, buildPayloadFromRefs, refreshProjectLists]);

  // Periodic rolling auto-backup every 90 seconds if modified
  useEffect(() => {
    const interval = window.setInterval(async () => {
      if (sampleRef.current) return;
      if (dirtyVersionRef.current === lastAutoBackupVersionRef.current) return;
      try {
        const payload = buildPayloadFromRefs();
        await saveBackupToDb({
          projectId: payload.id,
          label: `Auto backup (${new Date().toLocaleTimeString()})`,
          reason: 'auto',
          payload,
          maxAutoKeep: 15,
        });
        lastAutoBackupVersionRef.current = dirtyVersionRef.current;
        refreshProjectLists(payload.id);
      } catch {
        // ignore
      }
    }, 90_000);
    return () => window.clearInterval(interval);
  }, [buildPayloadFromRefs, refreshProjectLists]);

  // Warn on tab close if edits have not flushed yet
  useEffect(() => {
    const onBeforeUnload = () => {
      if (!sampleRef.current) {
        const payload = buildPayloadFromRefs();
        saveProjectToDb(payload).catch(() => {});
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [buildPayloadFromRefs]);

  const drawAtMs = useCallback(
    (timeMs: number, overrideSnap?: TimelineSnapshot) => {
      const cv = canvasRef.current;
      if (!cv) return;
      const ctx = cv.getContext('2d');
      if (!ctx) return;
      const snap = overrideSnap || timelineRef.current;
      const renderClips = resolveRenderClips(snap.videoClips, imagesRef.current, snap.sfxClips);
      const visibleMotionClips = snap.mutes?.graphics ? [] : snap.motionClips || [];
      const effectiveDur = getMasterClockDurationMs({
        voiceAsset: voiceRef.current,
        voiceClips: snap.voiceClips,
        musicClips: snap.musicClips,
        sfxClips: snap.sfxClips,
        videoClips: snap.videoClips,
        motionClips: snap.motionClips,
        cues: snap.cues,
        imagesCount: imagesRef.current.length,
      });
      drawCanvasFrame({
        ctx,
        width: cv.width,
        height: cv.height,
        timeMs,
        clips: renderClips,
        motionClips: visibleMotionClips,
        cues: snap.cues,
        totalDurationMs: effectiveDur,
        motion: style.motion,
        fill: style.fill,
        showSubs: style.showSubs && !snap.mutes.subtitles,
        subtitleStyle: style.subtitleStyle || DEFAULT_SUBTITLE_STYLE,
      });
    },
    [style.motion, style.fill, style.showSubs, style.subtitleStyle]
  );

  // Redraw preview frame whenever playhead, timeline, images, or canvas style change while idle
  useEffect(() => {
    if (
      !playing &&
      !exporting &&
      (resolvedClips.length > 0 || (timeline.motionClips?.length ?? 0) > 0)
    ) {
      drawAtMs(playheadMs);
    }
  }, [
    playheadMs,
    timeline,
    images,
    style.motion,
    style.fill,
    style.showSubs,
    style.subtitleStyle,
    canvasW,
    canvasH,
    playing,
    exporting,
    resolvedClips.length,
    drawAtMs,
  ]);

  const haltActiveTask = useCallback(() => {
    if (playStopRef.current) {
      playStopRef.current(false);
    }
    if (exportAbortRef.current) {
      exportAbortRef.current.abort();
    }
  }, []);

  const startPreview = useCallback(
    async (fromMsOverride?: number) => {
      if (playing || exporting) return;
      const snap = timelineRef.current;
      const currentClips = resolveRenderClips(snap.videoClips, imagesRef.current, snap.sfxClips);
      if (!currentClips.length && !(snap.motionClips?.length)) {
        say('Add at least one image or motion graphic first.', true);
        return;
      }

      const startAtMs =
        typeof fromMsOverride === 'number'
          ? Math.max(0, Math.min(totalDurationMs, fromMsOverride))
          : playheadRef.current >= totalDurationMs - 80
            ? 0
            : playheadRef.current;

      setPlaying(true);
      const ac = getAudioContext();
      const nodes: AudioScheduledSourceNode[] = [];
      let killTicker: (() => void) | null = null;

      try {
        await ac.resume();
        const t0 = ac.currentTime + 0.08;
        const sfxMap = sfxRef.current || {};
        const ducking = styleRef.current.ducking || DEFAULT_DUCKING;
        const duckCurve = buildMusicDuckingCurve({
          totalDurationMs,
          voiceAsset: voiceRef.current,
          voiceClips: snap.voiceClips,
          cues: snap.cues,
          voiceMuted: snap.mutes.voice,
          ducking,
        });

        if (!snap.mutes.voice && voiceRef.current) {
          for (const vc of snap.voiceClips) {
            if (vc.endMs <= startAtMs) continue;
            const clipPlayStart = Math.max(startAtMs, vc.startMs);
            const when = t0 + (clipPlayStart - startAtMs) / 1000;
            const offsetSec = (vc.offsetMs + (clipPlayStart - vc.startMs)) / 1000;
            const maxRemSec = Math.max(0, voiceRef.current.buf.duration - offsetSec);
            const durSec = Math.min(maxRemSec, (vc.endMs - clipPlayStart) / 1000);
            if (durSec > 0.01) {
              const norm = getNormalizeGain(voiceRef.current.buf, vc.normalize);
              const env = buildClipEnvelopeArray({
                clipStartMs: vc.startMs,
                clipEndMs: clipPlayStart + durSec * 1000,
                playStartMs: clipPlayStart,
                baseVolume: vc.volume,
                fadeInMs: vc.fadeInMs,
                fadeOutMs: vc.fadeOutMs,
                normalizeGain: norm,
                volumeKeyframes: vc.volumeKeyframes,
              });
              nodes.push(
                scheduleClipBuffer({
                  ac,
                  dest: ac.destination,
                  buf: voiceRef.current.buf,
                  when,
                  offsetSec,
                  durationSec: durSec,
                  envelope: env,
                })
              );
            }
          }
        }

        if (!snap.mutes.music && musicRef.current) {
          for (const mc of snap.musicClips) {
            if (mc.endMs <= startAtMs) continue;
            const clipPlayStart = Math.max(startAtMs, mc.startMs);
            const when = t0 + (clipPlayStart - startAtMs) / 1000;
            const offsetSec = (mc.offsetMs + (clipPlayStart - mc.startMs)) / 1000;
            const maxRemSec = Math.max(0, musicRef.current.buf.duration - offsetSec);
            const durSec = Math.min(maxRemSec, (mc.endMs - clipPlayStart) / 1000);
            if (durSec > 0.01) {
              const norm = getNormalizeGain(musicRef.current.buf, mc.normalize);
              const env = buildClipEnvelopeArray({
                clipStartMs: mc.startMs,
                clipEndMs: clipPlayStart + durSec * 1000,
                playStartMs: clipPlayStart,
                baseVolume: mc.volume,
                fadeInMs: mc.fadeInMs,
                fadeOutMs: mc.fadeOutMs,
                normalizeGain: norm,
                volumeKeyframes: mc.volumeKeyframes,
                duckingCurve: duckCurve,
                duckEnabled: ducking.enabled,
              });
              nodes.push(
                scheduleClipBuffer({
                  ac,
                  dest: ac.destination,
                  buf: musicRef.current.buf,
                  when,
                  offsetSec,
                  durationSec: durSec,
                  envelope: env,
                })
              );
            }
          }
        }

        if (!snap.mutes.sfx) {
          for (const sc of snap.sfxClips) {
            const buf = sfxMap[sc.sfxName];
            if (!buf || sc.endMs <= startAtMs) continue;
            const rate = Math.max(0.25, Math.min(4, sc.playbackRate ?? 1));
            const clipPlayStart = Math.max(startAtMs, sc.startMs);
            const rawOffsetSec = ((clipPlayStart - sc.startMs) / 1000) * rate;
            const maxDurSec = sc.loop
              ? (sc.endMs - clipPlayStart) / 1000
              : Math.min((sc.endMs - clipPlayStart) / 1000, Math.max(0, (buf.duration - rawOffsetSec) / rate));
            if (maxDurSec > 0.01) {
              const when = t0 + (clipPlayStart - startAtMs) / 1000;
              const env = buildClipEnvelopeArray({
                clipStartMs: sc.startMs,
                clipEndMs: clipPlayStart + maxDurSec * 1000,
                playStartMs: clipPlayStart,
                baseVolume: sc.volume,
                fadeInMs: sc.fadeInMs,
                fadeOutMs: sc.fadeOutMs,
                volumeKeyframes: sc.volumeKeyframes,
              });
              nodes.push(
                scheduleClipBuffer({
                  ac,
                  dest: ac.destination,
                  buf,
                  when,
                  offsetSec: rawOffsetSec,
                  durationSec: maxDurSec,
                  envelope: env,
                  playbackRate: rate,
                  loop: Boolean(sc.loop),
                })
              );
            }
          }
        }

        drawAtMs(startAtMs);

        const stopJob = (finished: boolean) => {
          if (killTicker) killTicker();
          nodes.forEach((n) => {
            try {
              n.stop();
            } catch {
              // ignore
            }
          });
          playStopRef.current = null;
          setPlaying(false);
          if (finished) {
            setPlayheadMs(0);
            setProgress(0);
          }
          say(finished ? 'Preview finished.' : 'Paused.');
        };

        playStopRef.current = stopJob;
        killTicker = createWorkerTicker(() => {
          const elapsedSec = ac.currentTime - t0;
          const currentMs = startAtMs + Math.round(elapsedSec * 1000);
          if (currentMs >= totalDurationMs) {
            stopJob(true);
            return;
          }
          const safeMs = Math.max(0, currentMs);
          setPlayheadMs(safeMs);
          drawAtMs(safeMs);
          setProgress(totalDurationMs > 0 ? safeMs / totalDurationMs : 0);
          say(`Playing: ${(safeMs / 1000).toFixed(2)} / ${(totalDurationMs / 1000).toFixed(2)} s`);
        });
      } catch (err) {
        if (killTicker) killTicker();
        nodes.forEach((n) => {
          try {
            n.stop();
          } catch {
            // ignore
          }
        });
        playStopRef.current = null;
        setPlaying(false);
        say(err instanceof Error ? err.message : 'Preview failed.', true);
      }
    },
    [playing, exporting, totalDurationMs, drawAtMs, say]
  );

  const togglePlayPause = useCallback(() => {
    if (playing) {
      haltActiveTask();
    } else if (
      !exporting &&
      !aiState.running &&
      !aiCameraState.running &&
      !aiSfxState.running &&
      !aiGfxState.running
    ) {
      startPreview();
    }
  }, [
    playing,
    exporting,
    aiState.running,
    aiCameraState.running,
    aiSfxState.running,
    aiGfxState.running,
    haltActiveTask,
    startPreview,
  ]);

  // Undo & Redo handlers
  const handleUndo = useCallback(() => {
    if (playing || exporting || undoStack.length === 0) return;
    const prevSnap = undoStack[undoStack.length - 1];
    const currentSnap = timelineRef.current;
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((s) => [...s.slice(-59), cloneSnapshot(currentSnap)]);
    timelineRef.current = prevSnap;
    setTimeline(prevSnap);
    setSelection(null);
    setExportResult(null);
    markDirty();
    say('Undid last timeline edit.');
  }, [playing, exporting, undoStack, markDirty, say]);

  const handleRedo = useCallback(() => {
    if (playing || exporting || redoStack.length === 0) return;
    const nextSnap = redoStack[redoStack.length - 1];
    const currentSnap = timelineRef.current;
    setRedoStack((s) => s.slice(0, -1));
    setUndoStack((s) => [...s.slice(-59), cloneSnapshot(currentSnap)]);
    timelineRef.current = nextSnap;
    setTimeline(nextSnap);
    setSelection(null);
    setExportResult(null);
    markDirty();
    say('Redid timeline edit.');
  }, [playing, exporting, redoStack, markDirty, say]);

  // Timeline edit actions
  const findTargetSelectionForSplit = useCallback((): TimelineSelection | null => {
    const sel = selectionRef.current;
    if (sel) return sel;
    const ms = playheadRef.current;
    const snap = timelineRef.current;
    const vid = snap.videoClips.find((c) => ms > c.startMs + 80 && ms < c.endMs - 80);
    if (vid) return { track: 'video', id: vid.id };
    const gfx = (snap.motionClips || []).find((c) => ms > c.startMs + 120 && ms < c.endMs - 120);
    if (gfx) return { track: 'graphics', id: gfx.id };
    const cue = snap.cues.find((c) => ms > c.startMs + 80 && ms < c.endMs - 80);
    if (cue) return { track: 'subtitles', id: cue.id };
    const vo = snap.voiceClips.find((c) => ms > c.startMs + 80 && ms < c.endMs - 80);
    if (vo) return { track: 'voice', id: vo.id };
    const bgm = snap.musicClips.find((c) => ms > c.startMs + 80 && ms < c.endMs - 80);
    if (bgm) return { track: 'music', id: bgm.id };
    return null;
  }, []);

  const handleSplit = useCallback(() => {
    const target = findTargetSelectionForSplit();
    if (!target) {
      say('Move the playhead inside a clip to split it.', true);
      return;
    }
    const res = splitClipAtPlayhead(timelineRef.current, target, playheadRef.current);
    if (!res) {
      say('Playhead is too close to the edge of that clip to split.', true);
      return;
    }
    commitTimeline(res.snapshot);
    setSelection({ track: target.track, id: res.newId });
    say('Clip split at playhead.');
  }, [findTargetSelectionForSplit, commitTimeline, say]);

  const handleDuplicate = useCallback(() => {
    const sel = selectionRef.current;
    if (!sel) return;
    const res = duplicateClipInSnapshot(timelineRef.current, sel);
    if (!res) return;
    commitTimeline(res.snapshot);
    setSelection({ track: sel.track, id: res.newId });
    say('Duplicated selected clip.');
  }, [commitTimeline, say]);

  const handleDelete = useCallback(() => {
    const sel = selectionRef.current;
    if (!sel) return;
    const next = deleteClipInSnapshot(timelineRef.current, sel);
    commitTimeline(next);
    setSelection(null);
    say('Deleted selected clip.');
  }, [commitTimeline, say]);

  const handleCopy = useCallback(() => {
    const sel = selectionRef.current;
    if (!sel) return;
    const item = getClipFromSnapshot(timelineRef.current, sel);
    if (item) {
      setClipboard(item);
      say('Copied clip to clipboard.');
    }
  }, [say]);

  const handlePaste = useCallback(() => {
    const item = clipboardRef.current;
    if (!item) return;
    const res = pasteClipboardAt(timelineRef.current, item, playheadRef.current);
    commitTimeline(res.snapshot);
    setSelection(res.selection);
    say('Pasted clip at playhead.');
  }, [commitTimeline, say]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
        return;
      }
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        handleCopy();
        return;
      }
      if (mod && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        handlePaste();
        return;
      }
      if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        handleDuplicate();
        return;
      }
      if (!mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        handleSplit();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectionRef.current) {
          e.preventDefault();
          handleDelete();
        }
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const step = e.shiftKey ? 1000 : 100;
        setPlayheadMs((p) => Math.max(0, p - step));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const step = e.shiftKey ? 1000 : 100;
        setPlayheadMs((p) => Math.min(totalDurationMs, p + step));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    togglePlayPause,
    handleUndo,
    handleRedo,
    handleCopy,
    handlePaste,
    handleDuplicate,
    handleSplit,
    handleDelete,
    totalDurationMs,
  ]);

  // Style update preserving all manual edits!
  const handleUpdateStyle = useCallback(
    <K extends keyof ProjectStyle>(key: K, value: ProjectStyle[K]) => {
      const nextStyle = { ...styleRef.current, [key]: value };
      styleRef.current = nextStyle;
      setStyle(nextStyle);
      setExportResult(null);

      if (key === 'allIn' || key === 'allOut' || key === 'allSfx' || key === 'vol') {
        const updated = applyGlobalStylePreservingEdits(
          timelineRef.current,
          nextStyle,
          sfxNames,
          sfxRef.current || {}
        );
        commitTimeline(updated);
      } else if (key === 'mode') {
        if (!timelineRef.current.hasManualVideoTiming && imagesRef.current.length > 0) {
          const snap = timelineRef.current;
          const durMs = getMasterClockDurationMs({
            voiceAsset: voiceRef.current,
            voiceClips: snap.voiceClips,
            musicClips: snap.musicClips,
            sfxClips: snap.sfxClips,
            videoClips: [],
            cues: snap.cues,
            imagesCount: imagesRef.current.length,
          });
          const rebuilt = buildAutoVideoClips({
            images: imagesRef.current,
            cues: snap.cues,
            durMs,
            mode: nextStyle.mode,
            plan: null,
            allIn: nextStyle.allIn,
            allOut: nextStyle.allOut,
          });
          const nextSnap = syncAutoSfxForCuts(
            { ...snap, videoClips: rebuilt, hasManualVideoTiming: false },
            nextStyle.allSfx,
            sfxNames,
            sfxRef.current || {},
            nextStyle.vol
          );
          commitTimeline(nextSnap);
        } else {
          markDirty();
          say('Timing mode saved. Your manual timeline edits were kept.');
        }
      } else {
        markDirty();
      }
    },
    [sfxNames, commitTimeline, markDirty, say]
  );

  // Rebuild auto video & SFX after uploading media or resetting timing
  const rebuildVideoTrack = useCallback(
    (params: {
      nextImages: ImageAsset[];
      nextCues: Cue[];
      nextVoice: AudioAsset | null;
      nextMusic: AudioAsset | null;
      nextVoiceClips?: AudioClip[];
      nextMusicClips?: AudioClip[];
      plan: PlanEntry[] | null;
      resetManualTiming?: boolean;
      pushHistory?: boolean;
    }) => {
      const prev = timelineRef.current;
      const curStyle = styleRef.current;
      const vClips = params.nextVoiceClips ?? prev.voiceClips;
      const mClips = params.nextMusicClips ?? prev.musicClips;
      const durMs = getMasterClockDurationMs({
        voiceAsset: params.nextVoice,
        voiceClips: vClips,
        musicClips: mClips,
        sfxClips: prev.sfxClips,
        videoClips: [],
        cues: params.nextCues,
        imagesCount: params.nextImages.length,
      });
      const autoVideo = buildAutoVideoClips({
        images: params.nextImages,
        cues: params.nextCues,
        durMs,
        mode: curStyle.mode,
        plan: params.plan,
        allIn: curStyle.allIn,
        allOut: curStyle.allOut,
      });
      const nextSnap = syncAutoSfxForCuts(
        {
          ...prev,
          videoClips: autoVideo,
          voiceClips: vClips,
          musicClips: mClips,
          cues: params.nextCues,
          suppressedAutoSfxKeys: params.resetManualTiming ? [] : prev.suppressedAutoSfxKeys,
          hasManualVideoTiming: false,
        },
        curStyle.allSfx,
        sfxNames,
        sfxRef.current || {},
        curStyle.vol
      );
      commitTimeline(nextSnap, {
        pushHistory: params.pushHistory ?? false,
        markSessionDirty: true,
      });
    },
    [sfxNames, commitTimeline]
  );

  // Start MP4 Export
  const startMp4Export = async () => {
    if (playing || exporting) return;
    const snap = timelineRef.current;
    const renderClips = resolveRenderClips(snap.videoClips, images, snap.sfxClips);
    if (!renderClips.length && !(snap.motionClips?.length)) {
      say('Add at least one image or motion graphic first.', true);
      return;
    }

    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExporting(true);
    setExportResult(null);
    setProgress(0);

    try {
      const res = await exportConstantFpsMp4({
        width: canvasW,
        height: canvasH,
        fps: style.fps,
        masterClockMs: totalDurationMs,
        clips: renderClips,
        motionClips: snap.motionClips || [],
        cues: snap.cues,
        voiceAsset,
        musicAsset,
        voiceClips: snap.voiceClips,
        musicClips: snap.musicClips,
        sfxClips: snap.sfxClips,
        sfxMap: sfxRef.current || {},
        mutes: snap.mutes,
        ducking: style.ducking || DEFAULT_DUCKING,
        motion: style.motion,
        fill: style.fill,
        showSubs: style.showSubs,
        subtitleStyle: style.subtitleStyle || DEFAULT_SUBTITLE_STYLE,
        signal: controller.signal,
        onProgress: (ratio, msg) => {
          setProgress(ratio);
          say(msg);
        },
      });
      setExportResult(res);
      setProgress(1);
      const offsetText = res.inspection
        ? ` · Measured A/V offset: ${res.inspection.avStartOffsetMs} ms`
        : '';
      const clipNote = res.audioClipping
        ? ' (Audio peak clipped — consider lowering mix volumes)'
        : '';
      say(
        `MP4 ready (${(res.blob.size / 1048576).toFixed(1)} MB, ${res.frameCount} frames @ ${res.fps} FPS${offsetText}).${clipNote} Press Save video.`
      );
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      say(
        isAbort
          ? 'Export cancelled.'
          : err instanceof Error
            ? err.message
            : 'MP4 export failed.',
        !isAbort
      );
    } finally {
      exportAbortRef.current = null;
      setExporting(false);
    }
  };

  const handleSaveVideo = () => {
    if (!exportResult) return;
    downloadBlob(exportResult.name, exportResult.blob);
    say(`Saved ${exportResult.name}`);
  };

  // File Uploads
  const handleSrtUpload = async (file: File) => {
    const parsed = parseSrt(await file.text());
    if (!parsed.length) {
      say('No timed lines found in that file. Check that it is an .srt file.', true);
      return;
    }
    haltActiveTask();
    const wasSample = sampleRef.current;
    const nextImages = wasSample ? [] : imagesRef.current.map((m) => ({ ...m, cue: null }));
    const nextVoice = wasSample ? null : voiceRef.current;
    const nextMusic = wasSample ? null : musicRef.current;
    const nextVClips = wasSample ? [] : timelineRef.current.voiceClips;
    const nextMClips = wasSample ? [] : timelineRef.current.musicClips;

    if (wasSample) {
      sampleRef.current = false;
      setSample(false);
      setVoiceAsset(null);
      setMusicAsset(null);
      setImages([]);
      setProjectName(baseOf(file.name) || 'Untitled Documentary');
    } else {
      setImages(nextImages);
    }
    imagesRef.current = nextImages;
    voiceRef.current = nextVoice;
    musicRef.current = nextMusic;
    setImportReport(null);

    if (!wasSample && timelineRef.current.hasManualVideoTiming) {
      commitTimeline({ ...timelineRef.current, cues: parsed });
    } else {
      rebuildVideoTrack({
        nextImages,
        nextCues: parsed,
        nextVoice,
        nextMusic,
        nextVoiceClips: nextVClips,
        nextMusicClips: nextMClips,
        plan: null,
        pushHistory: !wasSample,
      });
    }
    say(
      nextImages.length
        ? `${nextImages.length} images, ${parsed.length} subtitle lines.`
        : `Loaded ${parsed.length} subtitle lines.`
    );
  };

  const handleAudioUpload = async (file: File) => {
    say('Reading voiceover audio…');
    try {
      const asset = await createAudioAsset(file, file.name);
      haltActiveTask();
      const wasSample = sampleRef.current;
      const nextImages = wasSample ? [] : imagesRef.current;
      const nextCues = wasSample ? [] : timelineRef.current.cues;
      const nextMusic = wasSample ? null : musicRef.current;
      const nextMClips = wasSample ? [] : timelineRef.current.musicClips;
      const nextVClips: AudioClip[] = [
        {
          id: nextClipId('vo'),
          assetId: asset.id,
          name: asset.name,
          startMs: 0,
          endMs: asset.durationMs,
          offsetMs: 0,
          volume: 1,
        },
      ];

      if (wasSample) {
        sampleRef.current = false;
        setSample(false);
        setImages([]);
        setMusicAsset(null);
        setProjectName(baseOf(file.name) || 'Untitled Documentary');
      }
      setVoiceAsset(asset);
      voiceRef.current = asset;
      imagesRef.current = nextImages;
      musicRef.current = nextMusic;
      setImportReport(null);

      if (!wasSample && timelineRef.current.hasManualVideoTiming) {
        commitTimeline({ ...timelineRef.current, voiceClips: nextVClips });
      } else {
        rebuildVideoTrack({
          nextImages,
          nextCues,
          nextVoice: asset,
          nextMusic,
          nextVoiceClips: nextVClips,
          nextMusicClips: nextMClips,
          plan: null,
          pushHistory: !wasSample,
        });
      }
      say(`Loaded voiceover master clock: ${(asset.durationMs / 1000).toFixed(3)} s (${asset.durationMs} ms).`);
    } catch {
      say('Could not read that audio. Try MP3 or WAV.', true);
    }
  };

  const handleMusicUpload = async (file: File) => {
    say('Reading background music…');
    try {
      const asset = await createAudioAsset(file, file.name);
      haltActiveTask();
      if (sampleRef.current) {
        sampleRef.current = false;
        setSample(false);
        setImages([]);
        imagesRef.current = [];
        setVoiceAsset(null);
        voiceRef.current = null;
      }
      setMusicAsset(asset);
      musicRef.current = asset;
      const targetDur = voiceRef.current ? Math.min(asset.durationMs, voiceRef.current.durationMs) : asset.durationMs;
      const nextMClips: AudioClip[] = [
        {
          id: nextClipId('bgm'),
          assetId: asset.id,
          name: asset.name,
          startMs: 0,
          endMs: Math.max(100, targetDur),
          offsetMs: 0,
          volume: 0.25,
        },
      ];
      commitTimeline({
        ...timelineRef.current,
        musicClips: nextMClips,
      });
      say(`Loaded music track: ${asset.name} (${(asset.durationMs / 1000).toFixed(2)} s).`);
    } catch {
      say('Could not read that music file. Try MP3 or WAV.', true);
    }
  };

  const handleImagesUpload = async (fileList: FileList) => {
    const files = Array.from(fileList).sort((a, b) => naturalCompare(a.name, b.name));
    if (!files.length) return;
    setUploadProgress({
      active: true,
      percent: 5,
      message: `Uploading ${files.length} images...`,
      detail: 'Starting image loading...',
    });
    say(`Reading ${files.length} images…`);
    const out: ImageAsset[] = [];
    let bad = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const pct = Math.round(5 + ((i + 1) / files.length) * 85);
      setUploadProgress({
        active: true,
        percent: pct,
        message: `Processing image ${i + 1} of ${files.length}…`,
        detail: f.name,
      });
      try {
        out.push(await loadImageAsset(f, f.name));
      } catch {
        bad++;
      }
    }
    setUploadProgress({
      active: true,
      percent: 94,
      message: 'Building video timeline and caching assets...',
      detail: `${out.length} images ready`,
    });
    if (!out.length) {
      setUploadProgress({ active: false, percent: 0, message: '', detail: '' });
      say('Could not read those images. Use JPG, PNG or WEBP.', true);
      return;
    }
    haltActiveTask();
    const wasSample = sampleRef.current;
    const nextCues = wasSample ? [] : timelineRef.current.cues;
    const nextVoice = wasSample ? null : voiceRef.current;
    const nextMusic = wasSample ? null : musicRef.current;
    const nextVClips = wasSample ? [] : timelineRef.current.voiceClips;
    const nextMClips = wasSample ? [] : timelineRef.current.musicClips;

    if (wasSample) {
      sampleRef.current = false;
      setSample(false);
      setVoiceAsset(null);
      setMusicAsset(null);
      voiceRef.current = null;
      musicRef.current = null;
    }
    setImages(out);
    imagesRef.current = out;
    setImportReport(null);

    rebuildVideoTrack({
      nextImages: out,
      nextCues,
      nextVoice,
      nextMusic,
      nextVoiceClips: nextVClips,
      nextMusicClips: nextMClips,
      plan: null,
      resetManualTiming: true,
      pushHistory: !wasSample,
    });

    setUploadProgress({
      active: true,
      percent: 100,
      message: 'All images uploaded & ready!',
      detail: `${out.length} images loaded`,
    });
    setTimeout(() => {
      setUploadProgress((p) => ({ ...p, active: false }));
    }, 600);

    if (bad) {
      say(`${bad} image(s) could not be read and were skipped.`, true);
    } else {
      say(`Loaded ${out.length} images.`);
    }
  };

  const handleSfxUpload = async (
    fileList: FileList,
    customCredit?: { author: string; license: string }
  ) => {
    let last = '';
    let bad = 0;
    const sfxMap = sfxRef.current || {};
    const author = customCredit?.author?.trim() || 'User Upload';
    const license = customCredit?.license?.trim() || 'Royalty-free / Custom Upload';
    for (const f of Array.from(fileList)) {
      try {
        const key = f.name.replace(/\.[^.]+$/, '');
        sfxMap[key] = await decodeAudioBlob(f);
        customSfxFilesRef.current[key] = f;
        sfxMetaRef.current[key] = {
          sourceKind: 'upload',
          license,
          author,
          attribution: `"${key}" by ${author} — ${license}`,
        };
        last = key;
      } catch {
        bad++;
      }
    }
    if (last) {
      const nextNames = Object.keys(sfxMap);
      setSfxNames(nextNames);
      setSfxMetadata({ ...sfxMetaRef.current });
      handleUpdateStyle('allSfx', last);
      say('Sound effect added and applied to cuts.');
    }
    if (bad) {
      say(`${bad} sound file(s) could not be read.`, true);
    }
  };

  const handleZipImport = async (input: File | FileList | File[]) => {
    const rawFiles: File[] =
      input instanceof File ? [input] : Array.from(input);
    if (!rawFiles.length) return;
    setUploadProgress({
      active: true,
      percent: 5,
      message: `Unpacking ${rawFiles.length > 1 ? `${rawFiles.length} ZIP files` : rawFiles[0].name}…`,
      detail: 'Opening archive...',
    });
    say(`Opening ${rawFiles.length > 1 ? `${rawFiles.length} ZIP files` : rawFiles[0].name}…`);
    try {
      const allFiles: UnzippedEntry[] = [];
      const failedNotes: string[] = [];
      for (let z = 0; z < rawFiles.length; z++) {
        const file = rawFiles[z];
        setUploadProgress({
          active: true,
          percent: Math.round(5 + ((z + 1) / rawFiles.length) * 20),
          message: `Unpacking ZIP archive ${z + 1} of ${rawFiles.length}…`,
          detail: file.name,
        });
        say(`Unpacking ZIP ${z + 1} of ${rawFiles.length}: ${file.name}…`);
        const { files, failed } = await unzipFile(file);
        allFiles.push(...files);
        failedNotes.push(...failed);
      }
      allFiles.sort((a, b) => naturalCompare(a.name, b.name));
      const pics: ImageAsset[] = [];
      const auds: AudioChoice[] = [];
      const srts: SrtChoice[] = [];
      const texts: TextChoice[] = [];
      const notes = failedNotes.slice();
      const seen = new Map<string, string>();
      let done = 0;

      for (let i = 0; i < allFiles.length; i++) {
        const f = allFiles[i];
        const pct = Math.round(25 + ((i + 1) / allFiles.length) * 65);
        setUploadProgress({
          active: true,
          percent: pct,
          message: `Extracting & processing files (${i + 1} of ${allFiles.length})…`,
          detail: f.name,
        });
        say(`Reading file ${++done} of ${allFiles.length}…`);
        const x = extOf(f.name);
        if (MIME_BY_EXT[x]) {
          try {
            const blob = new Blob([f.blob], { type: MIME_BY_EXT[x] });
            const img = await loadImageAsset(blob, f.name);
            if (crypto.subtle) {
              const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
              const hash = Array.from(new Uint8Array(digest)).join(',');
              if (seen.has(hash)) {
                notes.push(`${f.name}: identical copy of ${seen.get(hash)} (kept)`);
              } else {
                seen.set(hash, f.name);
              }
            }
            pics.push(img);
          } catch {
            notes.push(`${f.name}: damaged image, cannot be shown`);
          }
        } else if (/^(mp3|wav|m4a|aac|ogg|flac|opus)$/.test(x)) {
          try {
            auds.push({ name: f.name, file: f.blob, buf: await decodeAudioBlob(f.blob) });
          } catch {
            notes.push(`${f.name}: audio could not be read`);
          }
        } else if (x === 'srt') {
          const parsed = parseSrt(await f.blob.text());
          if (parsed.length) srts.push({ name: f.name, cues: parsed });
          else notes.push(`${f.name}: no timed lines`);
        } else if (x === 'txt' || x === 'md') {
          texts.push({ name: f.name, text: await f.blob.text() });
        } else {
          notes.push(
            `${f.name}: ${
              /^(mp4|mov|webm|mkv)$/.test(x)
                ? 'video clips are not supported yet'
                : 'file type not used'
            }`
          );
        }
      }

      setUploadProgress({
        active: true,
        percent: 94,
        message: 'Building video timeline and audio sync...',
        detail: `${pics.length} images, ${auds.length} audio files`,
      });

      if (!pics.length && !auds.length && !srts.length) {
        setUploadProgress({ active: false, percent: 0, message: '', detail: '' });
        throw new Error('No readable images, audio or SRT found in the provided ZIP(s).');
      }

      haltActiveTask();
      const named = auds.filter((a) => /voice|narrat|\bvo\b/i.test(a.name));
      const musicNamed = auds.filter((a) => /music|bgm/i.test(a.name));
      const other = auds.filter((a) => !/music|bgm|sfx|effect/i.test(a.name));
      const longest = (list: AudioChoice[]) =>
        list.slice().sort((a, b) => b.buf.duration - a.buf.duration)[0];
      const mainAudio = longest(named.length ? named : other);
      const mainMusic = musicNamed.find((a) => a !== mainAudio) || null;
      const mainSrt = srts.slice().sort((a, b) => b.cues.length - a.cues.length)[0];
      const mainPrompt = texts.find((t) => /prompt/i.test(t.name)) || texts[0];

      const selectedAudioIdx = mainAudio ? auds.indexOf(mainAudio) : -1;
      const selectedMusicIdx = mainMusic ? auds.indexOf(mainMusic) : -1;
      const selectedSrtIdx = mainSrt ? srts.indexOf(mainSrt) : -1;
      const selectedTextIdx = mainPrompt ? texts.indexOf(mainPrompt) : -1;

      const vAsset = mainAudio
        ? await createAudioAsset(mainAudio.file, mainAudio.name, undefined, mainAudio.buf)
        : null;
      const mAsset = mainMusic
        ? await createAudioAsset(mainMusic.file, mainMusic.name, undefined, mainMusic.buf)
        : null;
      const cues = mainSrt ? mainSrt.cues : [];

      const vClips: AudioClip[] = vAsset
        ? [
            {
              id: nextClipId('vo'),
              assetId: vAsset.id,
              name: vAsset.name,
              startMs: 0,
              endMs: vAsset.durationMs,
              offsetMs: 0,
              volume: 1,
            },
          ]
        : [];
      const mClips: AudioClip[] = mAsset
        ? [
            {
              id: nextClipId('bgm'),
              assetId: mAsset.id,
              name: mAsset.name,
              startMs: 0,
              endMs: vAsset ? Math.min(vAsset.durationMs, mAsset.durationMs) : mAsset.durationMs,
              offsetMs: 0,
              volume: 0.25,
            },
          ]
        : [];

      const newPid = makeProjectId();
      const projName = baseOf(rawFiles[0].name) || 'Imported ZIP Project';
      setProjectId(newPid);
      projectIdRef.current = newPid;
      setProjectName(projName);
      projectNameRef.current = projName;
      sampleRef.current = false;
      setSample(false);
      setUndoStack([]);
      setRedoStack([]);
      setSelection(null);
      setPlayheadMs(0);

      setImages(pics);
      imagesRef.current = pics;
      setVoiceAsset(vAsset);
      voiceRef.current = vAsset;
      setMusicAsset(mAsset);
      musicRef.current = mAsset;
      setPromptsText(mainPrompt ? mainPrompt.text : '');

      setImportReport({
        picsCount: pics.length,
        auds,
        srts,
        texts,
        notes,
        selectedAudioIdx,
        selectedMusicIdx,
        selectedSrtIdx,
        selectedTextIdx,
      });

      rebuildVideoTrack({
        nextImages: pics,
        nextCues: cues,
        nextVoice: vAsset,
        nextMusic: mAsset,
        nextVoiceClips: vClips,
        nextMusicClips: mClips,
        plan: null,
        resetManualTiming: true,
        pushHistory: false,
      });

      // Immediate DB persistence
      try {
        const payload: SavedProjectPayload = {
          id: newPid,
          name: projName,
          sample: false,
          promptsText: mainPrompt ? mainPrompt.text : '',
          style: styleRef.current,
          timeline: timelineRef.current,
          images: pics.map((p) => ({
            id: p.id,
            name: p.name,
            file: p.file,
            prompt: null,
            cue: null,
            conf: null,
            reason: '',
            by: '' as const,
          })),
          voice: vAsset ? { id: vAsset.id, name: vAsset.name, file: vAsset.file } : null,
          music: mAsset ? { id: mAsset.id, name: mAsset.name, file: mAsset.file } : null,
          customSfx: [],
        };
        await saveProjectToDb(payload);
        await setSessionMeta({
          activeProjectId: newPid,
          dirty: false,
          lastHeartbeatAt: Date.now(),
          lastPlayheadMs: 0,
        });
        setLastSavedAt(Date.now());
        refreshProjectLists(newPid);
      } catch (dbErr) {
        console.error('Instant save after ZIP error:', dbErr);
      }

      setUploadProgress({
        active: true,
        percent: 100,
        message: 'All ZIP files imported and ready!',
        detail: `${pics.length} images, ${auds.length} audio, ${srts.length} subtitles`,
      });
      setTimeout(() => {
        setUploadProgress((p) => ({ ...p, active: false }));
      }, 600);

      msay(DEFAULT_MATCH_HINT);
      say(`Imported ${pics.length} images from ${rawFiles.length} ZIP file(s). Project saved.`);
    } catch (err) {
      setUploadProgress({ active: false, percent: 0, message: '', detail: '' });
      say(err instanceof Error ? err.message : 'ZIP import failed.', true);
    }
  };

  const handleManualSaveProject = useCallback(async () => {
    try {
      const payload = buildPayloadFromRefs();
      payload.sample = false;
      setSample(false);
      sampleRef.current = false;
      await saveProjectToDb(payload);
      await saveBackupToDb({
        projectId: payload.id,
        label: `Manual save (${new Date().toLocaleTimeString()})`,
        reason: 'manual',
        payload,
      });
      await setSessionMeta({
        activeProjectId: payload.id,
        dirty: false,
        lastHeartbeatAt: Date.now(),
        lastPlayheadMs: playheadRef.current,
      });
      setLastSavedAt(Date.now());
      await refreshProjectLists(payload.id);
      say(`Project "${payload.name}" saved securely to device!`);
    } catch (err) {
      say('Failed to save project to device storage.', true);
    }
  }, [buildPayloadFromRefs, refreshProjectLists, say]);

  const handleRenameProject = useCallback((newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    setProjectName(trimmed);
    projectNameRef.current = trimmed;
    markDirty();
    say(`Renamed project to "${trimmed}".`);
  }, [markDirty, say]);

  const handleRenameImage = useCallback((imgId: string, newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    setImages((prev) =>
      prev.map((img) => {
        if (img.id === imgId) {
          const oldExt = extOf(img.name);
          const hasExt = /\.[a-zA-Z0-9]+$/.test(trimmed);
          const finalName = hasExt ? trimmed : (oldExt ? `${trimmed}.${oldExt}` : trimmed);
          return { ...img, name: finalName };
        }
        return img;
      })
    );
    imagesRef.current = imagesRef.current.map((img) => {
      if (img.id === imgId) {
        const oldExt = extOf(img.name);
        const hasExt = /\.[a-zA-Z0-9]+$/.test(trimmed);
        const finalName = hasExt ? trimmed : (oldExt ? `${trimmed}.${oldExt}` : trimmed);
        return { ...img, name: finalName };
      }
      return img;
    });
    setTimeline((prev) => ({
      ...prev,
      videoClips: prev.videoClips.map((c) =>
        c.imgId === imgId ? { ...c, name: trimmed } : c
      ),
    }));
    markDirty();
    say(`Renamed image to "${trimmed}".`);
  }, [markDirty, say]);

  const handleBatchRenameImages = useCallback((prefix: string, padDigits = 2) => {
    const cleanPrefix = prefix.trim() || 'scene_';
    const updated = imagesRef.current.map((img, idx) => {
      const ext = extOf(img.name) || 'jpg';
      const numStr = String(idx + 1).padStart(padDigits, '0');
      const newName = `${cleanPrefix}${numStr}.${ext}`;
      return { ...img, name: newName };
    });
    setImages(updated);
    imagesRef.current = updated;

    const updatedSnap = {
      ...timelineRef.current,
      videoClips: timelineRef.current.videoClips.map((c, idx) => {
        const numStr = String(idx + 1).padStart(padDigits, '0');
        return { ...c, name: `${cleanPrefix}${numStr}` };
      }),
    };
    timelineRef.current = updatedSnap;
    setTimeline(updatedSnap);

    markDirty();
    say(`Batch renamed ${updated.length} scenes with prefix "${cleanPrefix}".`);
  }, [markDirty, say]);

  const handleRenameVoice = useCallback((newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed || !voiceRef.current) return;
    const oldExt = extOf(voiceRef.current.name);
    const hasExt = /\.[a-zA-Z0-9]+$/.test(trimmed);
    const finalName = hasExt ? trimmed : (oldExt ? `${trimmed}.${oldExt}` : trimmed);
    const updated = { ...voiceRef.current, name: finalName };
    setVoiceAsset(updated);
    voiceRef.current = updated;
    setTimeline((prev) => ({
      ...prev,
      voiceClips: prev.voiceClips.map((vc) => ({ ...vc, name: finalName })),
    }));
    markDirty();
    say(`Renamed voiceover to "${finalName}".`);
  }, [markDirty, say]);

  const handleRenameMusic = useCallback((newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed || !musicRef.current) return;
    const oldExt = extOf(musicRef.current.name);
    const hasExt = /\.[a-zA-Z0-9]+$/.test(trimmed);
    const finalName = hasExt ? trimmed : (oldExt ? `${trimmed}.${oldExt}` : trimmed);
    const updated = { ...musicRef.current, name: finalName };
    setMusicAsset(updated);
    musicRef.current = updated;
    setTimeline((prev) => ({
      ...prev,
      musicClips: prev.musicClips.map((mc) => ({ ...mc, name: finalName })),
    }));
    markDirty();
    say(`Renamed music to "${finalName}".`);
  }, [markDirty, say]);

  const handleDeleteImage = useCallback((imgId: string) => {
    const remaining = imagesRef.current.filter((img) => img.id !== imgId);
    setImages(remaining);
    imagesRef.current = remaining;
    setTimeline((prev) => ({
      ...prev,
      videoClips: prev.videoClips.filter((c) => c.imgId !== imgId),
    }));
    markDirty();
    say('Removed image asset.');
  }, [markDirty, say]);

  const handleDeleteVoice = useCallback(() => {
    setVoiceAsset(null);
    voiceRef.current = null;
    setTimeline((prev) => ({
      ...prev,
      voiceClips: [],
    }));
    markDirty();
    say('Removed voiceover track.');
  }, [markDirty, say]);

  const handleDeleteMusic = useCallback(() => {
    setMusicAsset(null);
    musicRef.current = null;
    setTimeline((prev) => ({
      ...prev,
      musicClips: [],
    }));
    markDirty();
    say('Removed music track.');
  }, [markDirty, say]);

  const handleDeleteSrt = useCallback(() => {
    setTimeline((prev) => ({
      ...prev,
      cues: [],
    }));
    markDirty();
    say('Cleared subtitles.');
  }, [markDirty, say]);

  const handleReplaceImage = async (imgId: string, file: File) => {
    try {
      const updated = await loadImageAsset(file, file.name, imgId);
      setImages((prev) => {
        const next = prev.map((m) =>
          m.id === imgId
            ? {
                ...m,
                bm: updated.bm,
                thumb: updated.thumb,
                file: updated.file,
                name: updated.name,
              }
            : m
        );
        imagesRef.current = next;
        return next;
      });
      markDirty();
      say('Image replaced. Its timing is unchanged.');
    } catch {
      say('Could not read that image.', true);
    }
  };

  const handleManualEditMatch = (imgId: string, field: 'prompt' | 'cue', value: number | null) => {
    setImages((prev) =>
      prev.map((m) =>
        m.id === imgId
          ? { ...m, [field]: value, by: 'you', conf: null, reason: 'Set manually' }
          : m
      )
    );
    markDirty();
  };

  const handleMatchByNumber = () => {
    const cues = timelineRef.current.cues;
    if (sample || !images.length || !cues.length) {
      msay('Add your images and SRT first.', true);
      return;
    }
    const prompts = parsePrompts(promptsText);
    const count = prompts.length || images.length;
    const next = images.map((m) => {
      const found = baseOf(m.name).match(/\d+/);
      const n = found ? +found[0] : null;
      const at = prompts.length
        ? prompts.findIndex((p) => p.n === n)
        : n !== null && n >= 1 && n <= count
          ? n - 1
          : -1;
      return {
        ...m,
        by: 'number' as const,
        conf: null,
        reason: 'Matched by file number',
        prompt: prompts.length && at >= 0 ? n : null,
        cue: at < 0 ? null : 1 + Math.min(cues.length - 1, Math.floor((at * cues.length) / count)),
      };
    });
    setImages(next);
    imagesRef.current = next;
    markDirty();
    const matched = getOrderedMatchedImages(next, cues).length;
    msay(
      `${matched} of ${next.length} matched by file number. SRT lines were spread in order, so check them.`
    );
  };

  const handleStartAiMatch = async (runMode: 'resume' | 'retryFlagged' | 'fresh') => {
    if (aiAbortRef.current) return;
    const cues = timelineRef.current.cues;
    if (sample || !images.length || !cues.length) {
      msay('Add your images and SRT first.', true);
      return;
    }

    const prompts = parsePrompts(promptsText);
    const hasPrompts = prompts.length > 0;
    const batchSize = 6;

    let working = images.map((m) => {
      if (runMode === 'fresh') {
        return { ...m, prompt: null, cue: null, conf: null, reason: '', by: '' as const };
      }
      if (runMode === 'retryFlagged') {
        const hasValidCue = m.cue !== null && Boolean(cues[m.cue - 1]);
        const isFlagged = !m.by || !hasValidCue || (m.by === 'ai' && (m.conf ?? 0) < 65);
        if (isFlagged && m.by !== 'you') {
          return { ...m, prompt: null, cue: null, conf: null, reason: '', by: '' as const };
        }
      }
      return { ...m };
    });

    if (runMode === 'fresh' || runMode === 'retryFlagged') {
      setImages(working);
    }

    const todoImages = working.filter((m) => !m.by);
    const totalBatches = Math.ceil(todoImages.length / batchSize);
    const controller = new AbortController();
    aiAbortRef.current = controller;

    setAiState({
      running: true,
      phase: 'images',
      processedImages: 0,
      totalImages: todoImages.length,
      currentBatch: 0,
      totalBatches,
      message: todoImages.length
        ? `Preparing ${todoImages.length} images for Gemini…`
        : 'Aligning matched prompts to SRT lines…',
      isError: false,
    });

    const targets = hasPrompts
      ? prompts.map((p) => ({ number: p.n, text: p.text }))
      : cues.map((c, idx) => ({
          number: idx + 1,
          text: `[${(c.startMs / 1000).toFixed(1)}s] ${c.text}`,
        }));

    try {
      for (let at = 0; at < todoImages.length; at += batchSize) {
        if (controller.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const batch = todoImages.slice(at, at + batchSize);
        const batchNum = Math.floor(at / batchSize) + 1;

        setAiState({
          running: true,
          phase: 'images',
          processedImages: at,
          totalImages: todoImages.length,
          currentBatch: batchNum,
          totalBatches,
          message: `Looking at images ${at + 1}–${at + batch.length} of ${todoImages.length} (Batch ${batchNum}/${totalBatches})`,
          isError: false,
        });

        const payloadImages = await Promise.all(
          batch.map(async (m, idx) => {
            const resized = await resizeImageForGemini(m);
            return {
              index: idx + 1,
              name: baseOf(m.name),
              mimeType: resized.mimeType,
              base64: resized.base64,
            };
          })
        );

        const resp = await fetch('/api/ai/match-images', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            images: payloadImages,
            targets,
            mode: hasPrompts ? 'prompts' : 'srt',
          }),
        });

        const data = (await resp.json()) as {
          results?: Array<{
            imageIndex: number;
            matchedNumber: number | null;
            confidence: number;
            reason: string;
          }>;
          error?: string;
        };

        if (!resp.ok) {
          throw new Error(data.error || `Server error (${resp.status}) during image matching.`);
        }

        const byBatchIdx = new Map((data.results || []).map((r) => [r.imageIndex, r]));
        const updatesById = new Map<string, Partial<ImageAsset>>();
        batch.forEach((m, idx) => {
          const hit = byBatchIdx.get(idx + 1);
          const matchedNum = hit?.matchedNumber ?? null;
          updatesById.set(m.id, {
            by: 'ai',
            conf: matchedNum !== null ? hit?.confidence ?? 0 : 0,
            reason: hit?.reason || (matchedNum === null ? 'No matching scene found' : ''),
            prompt: hasPrompts ? matchedNum : null,
            cue: hasPrompts ? null : matchedNum,
          });
        });

        working = working.map((m) => (updatesById.has(m.id) ? { ...m, ...updatesById.get(m.id) } : m));
        setImages(working);
      }

      if (hasPrompts) {
        const usedPrompts = prompts.filter((p) =>
          working.some((m) => m.prompt === p.n && m.cue === null && m.by !== 'you')
        );

        if (usedPrompts.length > 0) {
          const promptBatchSize = 60;
          const totalPromptBatches = Math.ceil(usedPrompts.length / promptBatchSize);
          const subtitlesPayload = cues.map((c, idx) => ({
            line: idx + 1,
            startSec: c.startMs / 1000,
            endSec: c.endMs / 1000,
            text: c.text,
          }));
          const promptAlignMap = new Map<
            number,
            { srtLine: number | null; confidence: number; reason: string }
          >();

          for (let at = 0; at < usedPrompts.length; at += promptBatchSize) {
            if (controller.signal.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            const chunk = usedPrompts.slice(at, at + promptBatchSize);
            const pBatchNum = Math.floor(at / promptBatchSize) + 1;
            setAiState((prev) => ({
              ...prev,
              phase: 'prompts',
              message: `Matching prompts to SRT lines (batch ${pBatchNum}/${totalPromptBatches})…`,
            }));

            const resp = await fetch('/api/ai/match-prompts-to-srt', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify({
                prompts: chunk.map((p) => ({ number: p.n, text: p.text })),
                subtitles: subtitlesPayload,
              }),
            });

            const data = (await resp.json()) as {
              results?: Array<{
                promptNumber: number;
                srtLine: number | null;
                confidence: number;
                reason: string;
              }>;
              error?: string;
            };

            if (!resp.ok) {
              throw new Error(data.error || `Server error (${resp.status}) during SRT alignment.`);
            }

            for (const item of data.results || []) {
              promptAlignMap.set(item.promptNumber, {
                srtLine: item.srtLine,
                confidence: item.confidence,
                reason: item.reason,
              });
            }
          }

          working = working.map((m) => {
            if (m.prompt !== null && m.cue === null && m.by !== 'you') {
              const aligned = promptAlignMap.get(m.prompt);
              if (aligned) {
                const validLine = aligned.srtLine !== null && Boolean(cues[aligned.srtLine - 1]);
                const combinedConf = validLine
                  ? Math.min(m.conf ?? 100, aligned.confidence)
                  : 0;
                const combinedReason = aligned.reason
                  ? `${m.reason ? m.reason + ' · ' : ''}${aligned.reason}`
                  : m.reason;
                return {
                  ...m,
                  cue: validLine ? aligned.srtLine : null,
                  conf: combinedConf,
                  reason: combinedReason,
                };
              }
            }
            return m;
          });
          setImages(working);
        }
      }

      imagesRef.current = working;
      markDirty();

      const matchedTotal = getOrderedMatchedImages(working, cues).length;
      const doubtfulTotal = working.filter(
        (m) => m.cue !== null && cues[m.cue - 1] && m.by === 'ai' && (m.conf ?? 0) < 65
      ).length;
      const unmatchedTotal = working.length - matchedTotal;

      msay(
        `${matchedTotal} of ${working.length} matched with Gemini.${
          doubtfulTotal ? ` ${doubtfulTotal} doubtful.` : ''
        }${
          unmatchedTotal ? ` ${unmatchedTotal} unmatched (excluded until reviewed).` : ''
        } Review flagged rows, then press Apply to timeline.`,
        doubtfulTotal > 0 || unmatchedTotal > 0
      );
      setAiState({
        running: false,
        phase: 'done',
        processedImages: todoImages.length,
        totalImages: todoImages.length,
        currentBatch: totalBatches,
        totalBatches,
        message: 'Done',
        isError: false,
      });
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      const msg = isAbort
        ? 'Matching stopped. Finished matches are kept — press Resume Gemini match to continue.'
        : `${err instanceof Error ? err.message : 'AI matching failed.'} Finished matches are kept.`;
      msay(msg, true);
      setAiState((prev) => ({
        ...prev,
        running: false,
        phase: isAbort ? 'stopped' : 'error',
        isError: true,
        message: msg,
      }));
    } finally {
      aiAbortRef.current = null;
    }
  };

  const handleStopAiMatch = () => {
    aiAbortRef.current?.abort();
  };

  const handleStopAiCameraDirector = () => {
    aiCameraAbortRef.current?.abort();
  };

  const handleRunAiCameraDirector = async () => {
    if (playing || exporting || aiState.running || aiCameraState.running) return;
    const snap = timelineRef.current;
    const imgMap = new Map(imagesRef.current.map((m) => [m.id, m]));
    const eligible = snap.videoClips.filter((c) => !c.manualCamera && imgMap.has(c.imgId));

    if (!snap.videoClips.length) {
      say('Add images to the timeline before running AI Camera Director.', true);
      return;
    }
    if (!eligible.length) {
      setAiCameraState({
        running: false,
        done: 0,
        total: 0,
        message:
          'All video clips already have locked manual camera framing. Reset a clip camera to let AI frame it.',
        isError: false,
      });
      return;
    }

    const controller = new AbortController();
    aiCameraAbortRef.current = controller;
    const batchSize = 6;
    const previousMotions: string[] = [];
    const patchesByClipId = new Map<string, Partial<VideoClip>>();

    const commitCameraPatches = () => {
      if (!patchesByClipId.size) return;
      const next = cloneSnapshot(timelineRef.current);
      next.videoClips = next.videoClips.map((c) => {
        if (c.manualCamera) return c;
        const patch = patchesByClipId.get(c.id);
        return patch ? { ...c, ...patch } : c;
      });
      commitTimeline(next);
    };

    try {
      for (let at = 0; at < eligible.length; at += batchSize) {
        if (controller.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const batch = eligible.slice(at, at + batchSize);
        setAiCameraState({
          running: true,
          done: at,
          total: eligible.length,
          message: `Inspecting clips ${at + 1}–${at + batch.length} of ${eligible.length}…`,
          isError: false,
        });

        const payloadClips = await Promise.all(
          batch.map(async (c) => {
            const img = imgMap.get(c.imgId)!;
            const resized = await resizeImageForGemini(img);
            const narration = snap.cues
              .filter((cue) => cue.endMs > c.startMs && cue.startMs < c.endMs)
              .map((cue) => cue.text)
              .join(' ')
              .slice(0, 180);
            return {
              clipId: c.id,
              name: baseOf(img.name),
              mimeType: resized.mimeType,
              base64: resized.base64,
              narration,
            };
          })
        );

        const resp = await fetch('/api/ai/camera-plan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            clips: payloadClips,
            previousMotions: previousMotions.slice(-4),
          }),
        });

        const data = (await resp.json()) as {
          results?: Array<{
            clipId: string;
            motion: string;
            focusX: number;
            focusY: number;
            startZoom: number;
            endZoom: number;
            reason: string;
          }>;
          error?: string;
        };

        if (!resp.ok) {
          throw new Error(data.error || `Server error (${resp.status}) during AI camera framing.`);
        }

        for (const item of data.results || []) {
          const motion = item.motion as ClipCameraMode;
          let cameraKeyframes: CameraKeyframe[];
          if (motion === 'pullBack' || motion === 'out') {
            cameraKeyframes = [
              {
                id: nextClipId('kf'),
                t: 0,
                zoom: Math.max(1.2, item.startZoom),
                x: item.focusX,
                y: item.focusY,
              },
              {
                id: nextClipId('kf'),
                t: 1,
                zoom: Math.min(1.04, item.endZoom),
                x: 0.5,
                y: 0.5,
              },
            ];
          } else if (motion === 'panLeft') {
            cameraKeyframes = [
              {
                id: nextClipId('kf'),
                t: 0,
                zoom: 1.16,
                x: Math.min(0.85, item.focusX + 0.16),
                y: item.focusY,
              },
              {
                id: nextClipId('kf'),
                t: 1,
                zoom: 1.16,
                x: Math.max(0.15, item.focusX - 0.16),
                y: item.focusY,
              },
            ];
          } else if (motion === 'panRight') {
            cameraKeyframes = [
              {
                id: nextClipId('kf'),
                t: 0,
                zoom: 1.16,
                x: Math.max(0.15, item.focusX - 0.16),
                y: item.focusY,
              },
              {
                id: nextClipId('kf'),
                t: 1,
                zoom: 1.16,
                x: Math.min(0.85, item.focusX + 0.16),
                y: item.focusY,
              },
            ];
          } else if (motion === 'panUp') {
            cameraKeyframes = [
              {
                id: nextClipId('kf'),
                t: 0,
                zoom: 1.16,
                x: item.focusX,
                y: Math.min(0.85, item.focusY + 0.16),
              },
              {
                id: nextClipId('kf'),
                t: 1,
                zoom: 1.16,
                x: item.focusX,
                y: Math.max(0.15, item.focusY - 0.16),
              },
            ];
          } else if (motion === 'panDown') {
            cameraKeyframes = [
              {
                id: nextClipId('kf'),
                t: 0,
                zoom: 1.16,
                x: item.focusX,
                y: Math.max(0.15, item.focusY - 0.16),
              },
              {
                id: nextClipId('kf'),
                t: 1,
                zoom: 1.16,
                x: item.focusX,
                y: Math.min(0.85, item.focusY + 0.16),
              },
            ];
          } else {
            cameraKeyframes = [
              {
                id: nextClipId('kf'),
                t: 0,
                zoom: Math.min(1.06, item.startZoom),
                x: 0.5,
                y: 0.5,
              },
              {
                id: nextClipId('kf'),
                t: 1,
                zoom: Math.max(1.18, item.endZoom),
                x: item.focusX,
                y: item.focusY,
              },
            ];
          }

          patchesByClipId.set(item.clipId, {
            cameraMode: motion,
            cameraKeyframes,
            cameraReason: item.reason,
            manualCamera: false,
          });
          previousMotions.push(item.motion);
        }
      }

      commitCameraPatches();
      setAiCameraState({
        running: false,
        done: eligible.length,
        total: eligible.length,
        message: `AI framed ${patchesByClipId.size} clips (faces & key subjects prioritized, non-repetitive moves).`,
        isError: false,
      });
      say(`AI Camera Director framed ${patchesByClipId.size} clips.`);
    } catch (err) {
      commitCameraPatches();
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      const msg = isAbort
        ? `AI camera stopped (${patchesByClipId.size} finished clips applied).`
        : err instanceof Error
          ? err.message
          : 'AI camera planning failed.';
      setAiCameraState({
        running: false,
        done: patchesByClipId.size,
        total: eligible.length,
        message: msg,
        isError: !isAbort,
      });
      say(msg, !isAbort);
    } finally {
      aiCameraAbortRef.current = null;
    }
  };

  // Step 5: Audio headroom auto-fix, SFX library / Freesound loading, AI selective SFX, & Subtitle Editor handlers
  const handleFixAudioClipping = useCallback(() => {
    if (!headroomReport.clipping || headroomReport.peakLinear <= 0.85) return;
    const scale = Math.max(0.25, Math.min(0.95, 0.88 / headroomReport.peakLinear));
    const roundVol = (v: number) => Math.max(0, Math.min(2, Math.round(v * scale * 100) / 100));
    const next = cloneSnapshot(timelineRef.current);
    next.voiceClips = next.voiceClips.map((c) => ({
      ...c,
      volume: roundVol(c.volume),
      volumeKeyframes: c.volumeKeyframes?.map((kf) => ({ ...kf, volume: roundVol(kf.volume) })),
    }));
    next.musicClips = next.musicClips.map((c) => ({
      ...c,
      volume: roundVol(c.volume),
      volumeKeyframes: c.volumeKeyframes?.map((kf) => ({ ...kf, volume: roundVol(kf.volume) })),
    }));
    next.sfxClips = next.sfxClips.map((c) => ({
      ...c,
      volume: roundVol(c.volume),
      volumeKeyframes: c.volumeKeyframes?.map((kf) => ({ ...kf, volume: roundVol(kf.volume) })),
    }));
    commitTimeline(next);
    say(`Scaled mix volumes to ${Math.round(scale * 100)}% to prevent audio clipping.`);
  }, [headroomReport, commitTimeline, say]);

  const handleAuditionSfx = useCallback(
    (name: string) => {
      const buf = sfxRef.current?.[name];
      if (!buf || playing || exporting) return;
      const ac = getAudioContext();
      ac.resume().then(() => playAudioBuffer(buf, ac.destination, 0, styleRef.current.vol));
    },
    [playing, exporting]
  );

  const handleInsertSfxAtPlayhead = useCallback(
    (sfxName: string, durationMs?: number) => {
      const buf = sfxRef.current?.[sfxName];
      const durMs =
        durationMs ?? (buf ? Math.max(80, Math.min(8000, Math.round(buf.duration * 1000))) : 350);
      const startMs = Math.max(0, Math.round(playheadRef.current));
      const newId = nextClipId('sfx');
      const next = cloneSnapshot(timelineRef.current);
      next.sfxClips.push({
        id: newId,
        sfxName,
        startMs,
        endMs: startMs + durMs,
        volume: Math.max(0.15, Math.min(1, styleRef.current.vol || 0.4)),
        fadeInMs: 20,
        fadeOutMs: 60,
        playbackRate: 1,
        loop: false,
        manual: true,
      });
      next.sfxClips.sort((a, b) => a.startMs - b.startMs);
      commitTimeline(next);
      setSelection({ track: 'sfx', id: newId });
      handleAuditionSfx(sfxName);
      say(`Inserted SFX "${sfxName}" at ${(startMs / 1000).toFixed(2)} s.`);
    },
    [commitTimeline, handleAuditionSfx, say]
  );

  const ensureFreesoundBuffer = useCallback(async (item: FreesoundResult): Promise<string> => {
    const cleanBase = item.name.replace(/[^\w\s.-]+/g, '').trim().slice(0, 28) || 'Freesound';
    const key = `${cleanBase} (#${item.id})`;
    const sfxMap = sfxRef.current || {};
    const meta: SfxMetadata = {
      sourceKind: 'freesound',
      freesoundId: item.id,
      license: item.licenseName,
      author: item.author,
      sourceUrl: item.pageUrl,
      attribution: item.attribution,
    };

    if (sfxMap[key]) {
      sfxMetaRef.current[key] = meta;
      setSfxMetadata({ ...sfxMetaRef.current });
      return key;
    }

    const cacheKey = `fs_${item.id}`;
    let blob: Blob | null = null;
    try {
      const cached = await getCachedSfxFromDb(cacheKey);
      if (cached?.blob) blob = cached.blob;
    } catch {
      // ignore cache miss
    }

    if (!blob) {
      const resp = await fetch(`/api/sfx/freesound-audio?id=${encodeURIComponent(String(item.id))}`);
      if (!resp.ok) {
        const errData = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(errData.error || `Failed to download Freesound clip #${item.id}`);
      }
      blob = await resp.blob();
      saveCachedSfxToDb({
        cacheKey,
        name: key,
        blob,
        meta,
        cachedAt: Date.now(),
      }).catch(() => {});
    }

    const buf = await decodeAudioBlob(blob);
    sfxMap[key] = buf;
    customSfxFilesRef.current[key] = blob;
    sfxMetaRef.current[key] = meta;
    setSfxNames(Object.keys(sfxMap));
    setSfxMetadata({ ...sfxMetaRef.current });
    return key;
  }, []);

  const handleLoadFreesoundItem = useCallback(
    async (item: FreesoundResult, insertAtPlayhead: boolean) => {
      try {
        say(`Loading Freesound clip "${item.name}"…`);
        const key = await ensureFreesoundBuffer(item);
        if (insertAtPlayhead) {
          handleInsertSfxAtPlayhead(key);
        } else {
          handleAuditionSfx(key);
          say(`Previewing "${key}" (${item.licenseName}).`);
        }
      } catch (err) {
        say(err instanceof Error ? err.message : 'Could not load Freesound clip.', true);
      }
    },
    [ensureFreesoundBuffer, handleInsertSfxAtPlayhead, handleAuditionSfx, say]
  );

  const handleStopAiSfxSuggest = () => {
    aiSfxAbortRef.current?.abort();
  };

  const handleRunAiSfxSuggest = async () => {
    if (playing || exporting || aiState.running || aiCameraState.running || aiSfxState.running) return;
    const snap = timelineRef.current;
    const imgMap = new Map(imagesRef.current.map((m) => [m.id, m]));
    const clipsWithImg = snap.videoClips.filter((c) => imgMap.has(c.imgId));

    if (!clipsWithImg.length) {
      say('Add images to the timeline before running AI SFX suggestions.', true);
      return;
    }

    const controller = new AbortController();
    aiSfxAbortRef.current = controller;
    const batchSize = 6;
    const addedClips: SfxClip[] = [];

    try {
      for (let at = 0; at < clipsWithImg.length; at += batchSize) {
        if (controller.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const batch = clipsWithImg.slice(at, at + batchSize);
        setAiSfxState({
          running: true,
          done: at,
          total: clipsWithImg.length,
          message: `Scanning scenes ${at + 1}–${at + batch.length} of ${clipsWithImg.length} for sound moments…`,
          isError: false,
        });

        const payloadClips = await Promise.all(
          batch.map(async (c, idx) => {
            const img = imgMap.get(c.imgId)!;
            const resized = await resizeImageForGemini(img);
            const narration = snap.cues
              .filter((cue) => cue.endMs > c.startMs && cue.startMs < c.endMs)
              .map((cue) => cue.text)
              .join(' ')
              .slice(0, 180);
            return {
              clipId: c.id,
              index: at + idx + 1,
              startMs: c.startMs,
              endMs: c.endMs,
              name: baseOf(img.name),
              mimeType: resized.mimeType,
              base64: resized.base64,
              narration,
            };
          })
        );

        const resp = await fetch('/api/ai/suggest-sfx', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            clips: payloadClips,
            availableBuiltIn: Object.keys(BUILT_IN_SFX_METADATA),
          }),
        });

        const data = (await resp.json()) as {
          suggestions?: Array<{
            clipId: string;
            shouldAdd: boolean;
            query: string;
            builtInName: string;
            offsetRatio: number;
            volume: number;
            reason: string;
          }>;
          error?: string;
        };

        if (!resp.ok) {
          throw new Error(data.error || `Server error (${resp.status}) during AI SFX suggestion.`);
        }

        const clipLookup = new Map(batch.map((c) => [c.id, c]));
        for (const sug of data.suggestions || []) {
          if (!sug.shouldAdd) continue;
          const vc = clipLookup.get(sug.clipId);
          if (!vc) continue;
          const targetStartMs = Math.round(
            vc.startMs + (vc.endMs - vc.startMs) * Math.max(0, Math.min(0.85, sug.offsetRatio))
          );
          const hasNearbyManual = snap.sfxClips.some(
            (s) => s.manual && Math.abs(s.startMs - targetStartMs) < 400
          );
          if (hasNearbyManual) continue;

          let chosenName = sfxRef.current?.[sug.builtInName] ? sug.builtInName : 'Whoosh';
          if (freesoundConfigured && sug.query) {
            try {
              const fsResp = await fetch(
                `/api/sfx/freesound-search?q=${encodeURIComponent(sug.query)}`,
                { signal: controller.signal }
              );
              if (fsResp.ok) {
                const fsData = (await fsResp.json()) as { results?: FreesoundResult[] };
                const first = fsData.results?.[0];
                if (first) {
                  chosenName = await ensureFreesoundBuffer(first);
                }
              }
            } catch {
              // Keep built-in fallback if Freesound query/fetch fails
            }
          }

          const buf = sfxRef.current?.[chosenName];
          const durMs = buf ? Math.max(120, Math.min(3500, Math.round(buf.duration * 1000))) : 550;
          addedClips.push({
            id: nextClipId('sfx'),
            sfxName: chosenName,
            startMs: targetStartMs,
            endMs: Math.min(vc.endMs + 400, targetStartMs + durMs),
            volume: Math.max(0.15, Math.min(0.65, sug.volume)),
            fadeInMs: 25,
            fadeOutMs: 80,
            playbackRate: 1,
            loop: false,
            manual: true,
          });
        }
      }

      if (addedClips.length > 0) {
        const next = cloneSnapshot(timelineRef.current);
        next.sfxClips = [...next.sfxClips, ...addedClips].sort((a, b) => a.startMs - b.startMs);
        commitTimeline(next);
      }

      const msg = addedClips.length
        ? `AI added ${addedClips.length} selective scene SFX cues (${
            freesoundConfigured ? 'Freesound + Studio Synth' : 'Studio Synth'
          }).`
        : 'AI inspected all scenes and kept the existing mix clean.';
      setAiSfxState({
        running: false,
        done: clipsWithImg.length,
        total: clipsWithImg.length,
        message: msg,
        isError: false,
      });
      say(msg);
    } catch (err) {
      if (addedClips.length > 0) {
        const next = cloneSnapshot(timelineRef.current);
        next.sfxClips = [...next.sfxClips, ...addedClips].sort((a, b) => a.startMs - b.startMs);
        commitTimeline(next);
      }
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      const msg = isAbort
        ? `AI SFX stopped (${addedClips.length} finished suggestions applied).`
        : err instanceof Error
          ? err.message
          : 'AI SFX suggestion failed.';
      setAiSfxState({
        running: false,
        done: 0,
        total: clipsWithImg.length,
        message: msg,
        isError: !isAbort,
      });
      say(msg, !isAbort);
    } finally {
      aiSfxAbortRef.current = null;
    }
  };

  // Subtitle Editor & Styler handlers
  const handleAddSubtitleCue = useCallback(
    (cue: Cue) => {
      const next = cloneSnapshot(timelineRef.current);
      next.cues = [...next.cues, cue].sort((a, b) => a.startMs - b.startMs);
      commitTimeline(next);
    },
    [commitTimeline]
  );

  const handleDeleteSubtitleCue = useCallback(
    (id: string) => {
      const next = cloneSnapshot(timelineRef.current);
      next.cues = next.cues.filter((c) => c.id !== id);
      commitTimeline(next);
    },
    [commitTimeline]
  );

  const handleShiftAllSubtitleCues = useCallback(
    (deltaMs: number) => {
      if (!deltaMs) return;
      const next = cloneSnapshot(timelineRef.current);
      next.cues = next.cues.map((c) => {
        const startMs = Math.max(0, c.startMs + deltaMs);
        const dur = Math.max(80, c.endMs - c.startMs);
        return { ...c, startMs, endMs: startMs + dur };
      });
      commitTimeline(next);
      say(`Shifted ${next.cues.length} subtitle lines by ${deltaMs >= 0 ? '+' : ''}${deltaMs} ms.`);
    },
    [commitTimeline, say]
  );

  const handleExportSrt = useCallback(() => {
    const cues = timelineRef.current.cues;
    if (!cues.length) {
      say('No subtitle lines to export.', true);
      return;
    }
    const text = exportSrt(cues);
    const safeName = (projectNameRef.current || 'subtitles').replace(/[^\w\-]+/g, '-');
    downloadBlob(`${safeName}.srt`, new Blob([text], { type: 'text/plain;charset=utf-8' }));
    say(`Exported ${safeName}.srt (${cues.length} cues).`);
  }, [say]);

  const handleUpdateSubtitleStyle = useCallback(
    (patch: Partial<SubtitleStyle>) => {
      const current = styleRef.current.subtitleStyle || DEFAULT_SUBTITLE_STYLE;
      handleUpdateStyle('subtitleStyle', { ...current, ...patch });
    },
    [handleUpdateStyle]
  );

  const handleResetSubtitleStyle = useCallback(() => {
    handleUpdateStyle('subtitleStyle', { ...DEFAULT_SUBTITLE_STYLE });
    say('Reset subtitle style to default.');
  }, [handleUpdateStyle, say]);

  const handleApplyToTimeline = () => {
    const cues = timelineRef.current.cues;
    const list = getOrderedMatchedImages(images, cues);
    if (!list.length) return;
    const durMs = totalDurationMs;
    const usable = list.filter((m) => cues[(m.cue as number) - 1].startMs < durMs);
    const groups: Array<{ cue: number; items: ImageAsset[] }> = [];

    for (const m of usable) {
      const cueNum = m.cue as number;
      const last = groups[groups.length - 1];
      if (last && last.cue === cueNum) last.items.push(m);
      else groups.push({ cue: cueNum, items: [m] });
    }

    const nextPlan: PlanEntry[] = [];
    groups.forEach((gr, i) => {
      const fromMs = i ? cues[gr.cue - 1].startMs : 0;
      const toMs = groups[i + 1] ? cues[groups[i + 1].cue - 1].startMs : durMs;
      gr.items.forEach((img, k) => {
        nextPlan.push({
          tMs: Math.round(fromMs + ((toMs - fromMs) * k) / gr.items.length),
          imgId: img.id,
        });
      });
    });

    rebuildVideoTrack({
      nextImages: images,
      nextCues: cues,
      nextVoice: voiceAsset,
      nextMusic: musicAsset,
      plan: nextPlan,
      resetManualTiming: true,
      pushHistory: true,
    });
    const leftOut = images.length - usable.length;
    msay(
      `Timeline updated with ${usable.length} images.${
        leftOut ? ` ${leftOut} left out (unmatched, or after the audio ends).` : ''
      }`,
      leftOut > 0
    );
  };

  const handleDownloadRenamed = async () => {
    const cues = timelineRef.current.cues;
    msay('Packing renamed copies…');
    try {
      const names = computeRenamedFilenames(images, cues);
      const rows: Array<Array<string | number | null>> = [
        [
          'new_name',
          'original_name',
          'prompt',
          'srt_line',
          'srt_start',
          'narration',
          'matched_by',
          'ai_confidence',
          'ai_reason',
        ],
      ];
      images.forEach((m) => {
        const c = m.cue !== null ? cues[m.cue - 1] : undefined;
        rows.push([
          names.get(m.id) || m.name,
          m.name,
          m.prompt,
          c ? m.cue : '',
          c ? formatStampMs(c.startMs) : '',
          c ? c.text : '',
          m.by,
          m.conf,
          m.reason,
        ]);
      });
      const entries = images.map((m) => ({
        name: names.get(m.id) || m.name,
        blob: m.file,
      }));
      entries.push({
        name: 'match-report.csv',
        blob: new Blob(['\uFEFF' + rows.map((r) => r.map(escapeCsvCell).join(',')).join('\n')], {
          type: 'text/csv;charset=utf-8',
        }),
      });
      const zipBlob = await makeZip(entries);
      downloadBlob('renamed-images.zip', zipBlob);
      msay('Saved renamed copies with match-report.csv. Your original files are unchanged.');
    } catch (err) {
      msay(err instanceof Error ? err.message : 'Could not pack ZIP.', true);
    }
  };

  // Clip table & Properties panel edits
  const handleUpdateVideoClip = useCallback(
    (id: string, patch: Partial<VideoClip>) => {
      const next = cloneSnapshot(timelineRef.current);
      if (patch.startMs !== undefined || patch.endMs !== undefined || patch.manualTiming) {
        next.hasManualVideoTiming = true;
      }
      next.videoClips = next.videoClips
        .map((c) => (c.id === id ? { ...c, ...patch } : c))
        .sort((a, b) => a.startMs - b.startMs);
      commitTimeline(next);
    },
    [commitTimeline]
  );

  const handleUpdateAudioClip = useCallback(
    (track: 'voice' | 'music', id: string, patch: Partial<AudioClip>) => {
      const next = cloneSnapshot(timelineRef.current);
      if (track === 'voice') {
        next.voiceClips = next.voiceClips
          .map((c) => (c.id === id ? { ...c, ...patch } : c))
          .sort((a, b) => a.startMs - b.startMs);
      } else {
        next.musicClips = next.musicClips
          .map((c) => (c.id === id ? { ...c, ...patch } : c))
          .sort((a, b) => a.startMs - b.startMs);
      }
      commitTimeline(next);
    },
    [commitTimeline]
  );

  const handleUpdateSfxClip = useCallback(
    (id: string, patch: Partial<SfxClip>) => {
      const next = cloneSnapshot(timelineRef.current);
      next.sfxClips = next.sfxClips
        .map((c) => (c.id === id ? { ...c, ...patch } : c))
        .sort((a, b) => a.startMs - b.startMs);
      commitTimeline(next);
    },
    [commitTimeline]
  );

  const handleUpdateSubtitleCue = useCallback(
    (id: string, patch: Partial<Cue>) => {
      const next = cloneSnapshot(timelineRef.current);
      next.cues = next.cues
        .map((c) => (c.id === id ? { ...c, ...patch } : c))
        .sort((a, b) => a.startMs - b.startMs);
      commitTimeline(next);
    },
    [commitTimeline]
  );

  // Step 6: Stickman & Motion Graphics handlers
  const handleUpdateMotionClip = useCallback(
    (id: string, patch: Partial<MotionGraphicClip>) => {
      const next = cloneSnapshot(timelineRef.current);
      next.motionClips = (next.motionClips || [])
        .map((c) => (c.id === id ? { ...c, ...patch } : c))
        .sort((a, b) => a.startMs - b.startMs);
      commitTimeline(next);
    },
    [commitTimeline]
  );

  const handleInsertMotionClip = useCallback(
    (clip: MotionGraphicClip) => {
      const next = cloneSnapshot(timelineRef.current);
      next.motionClips = [...(next.motionClips || []), clip].sort((a, b) => a.startMs - b.startMs);
      commitTimeline(next);
      setSelection({ track: 'graphics', id: clip.id });
      const curMs = playheadRef.current;
      if (curMs < clip.startMs || curMs > clip.endMs) {
        setPlayheadMs(clip.startMs);
      }
      say(`Inserted "${clip.title}" onto Track 6.`);
    },
    [commitTimeline, say]
  );

  const handleStopAiMotionGraphics = useCallback(() => {
    aiGfxAbortRef.current?.abort();
  }, []);

  const handleRunAiMotionGraphics = useCallback(
    async (verifiedDataNotes = '') => {
      if (
        playing ||
        exporting ||
        aiState.running ||
        aiCameraState.running ||
        aiSfxState.running ||
        aiGfxState.running
      ) {
        return;
      }
      const snap = timelineRef.current;
      if (!snap.cues.length) {
        say('Add subtitle cues first so Gemini can plan matching stickman scenes and graphics.', true);
        return;
      }

      const controller = new AbortController();
      aiGfxAbortRef.current = controller;
      const batchSize = 10;
      const createdClips: MotionGraphicClip[] = [];

      try {
        for (let at = 0; at < snap.cues.length; at += batchSize) {
          if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          const batch = snap.cues.slice(at, at + batchSize);
          setAiGfxState({
            running: true,
            done: at,
            total: snap.cues.length,
            message: `Designing scenes for cues ${at + 1}–${at + batch.length} of ${snap.cues.length}…`,
            isError: false,
          });

          const resp = await fetch('/api/ai/motion-graphics', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              segments: batch.map((c) => ({
                id: c.id,
                startMs: c.startMs,
                endMs: c.endMs,
                text: c.text,
              })),
              verifiedDataNotes,
            }),
          });

          const data = (await resp.json()) as {
            results?: Array<{
              segmentId: string;
              startMs: number;
              endMs: number;
              shouldAdd: boolean;
              kind: MotionGraphicClip['kind'];
              title: string;
              opacity: number;
              enterAnim: MotionGraphicClip['enterAnim'];
              exitAnim: MotionGraphicClip['exitAnim'];
              unverified?: boolean;
              unverifiedReason?: string;
              stickman?: {
                background: NonNullable<MotionGraphicClip['stickman']>['background'];
                cameraMove: NonNullable<MotionGraphicClip['stickman']>['cameraMove'];
                sceneLabel?: string;
                characters: Array<Omit<NonNullable<MotionGraphicClip['stickman']>['characters'][number], 'id'>>;
                props: Array<Omit<NonNullable<MotionGraphicClip['stickman']>['props'][number], 'id'>>;
              };
              chart?: MotionGraphicClip['chart'];
              counter?: MotionGraphicClip['counter'];
              mapRoute?: MotionGraphicClip['mapRoute'];
              timelineBar?: MotionGraphicClip['timelineBar'];
              lowerThird?: MotionGraphicClip['lowerThird'];
              chapterTitle?: MotionGraphicClip['chapterTitle'];
              arrowLabel?: MotionGraphicClip['arrowLabel'];
            }>;
            error?: string;
          };

          if (!resp.ok) {
            throw new Error(data.error || `Server error (${resp.status}) generating motion graphics.`);
          }

          for (const item of data.results || []) {
            if (!item.shouldAdd) continue;
            const clip: MotionGraphicClip = {
              id: nextClipId('gfx'),
              kind: item.kind,
              title: item.title || 'Motion Graphic',
              startMs: Math.max(0, Math.round(item.startMs)),
              endMs: Math.max(Math.round(item.startMs) + 400, Math.round(item.endMs)),
              opacity: item.opacity ?? 0.96,
              enterAnim: item.enterAnim || 'fade',
              exitAnim: item.exitAnim || 'fade',
              unverified: Boolean(item.unverified),
              unverifiedReason: item.unverifiedReason,
              ...(item.stickman
                ? {
                    stickman: {
                      background: item.stickman.background,
                      cameraMove: item.stickman.cameraMove,
                      sceneLabel: item.stickman.sceneLabel,
                      characters: (item.stickman.characters || []).map((ch) => ({
                        ...ch,
                        id: nextClipId('char'),
                      })),
                      props: (item.stickman.props || []).map((pr) => ({
                        ...pr,
                        id: nextClipId('prop'),
                      })),
                    },
                  }
                : {}),
              ...(item.chart ? { chart: item.chart } : {}),
              ...(item.counter ? { counter: item.counter } : {}),
              ...(item.mapRoute ? { mapRoute: item.mapRoute } : {}),
              ...(item.timelineBar ? { timelineBar: item.timelineBar } : {}),
              ...(item.lowerThird ? { lowerThird: item.lowerThird } : {}),
              ...(item.chapterTitle ? { chapterTitle: item.chapterTitle } : {}),
              ...(item.arrowLabel ? { arrowLabel: item.arrowLabel } : {}),
            };
            createdClips.push(clip);
          }
        }

        if (createdClips.length > 0) {
          const next = cloneSnapshot(timelineRef.current);
          next.motionClips = [...(next.motionClips || []), ...createdClips].sort(
            (a, b) => a.startMs - b.startMs
          );
          commitTimeline(next);
          setSelection({ track: 'graphics', id: createdClips[0].id });
        }

        const unverifiedCount = createdClips.filter((c) => c.unverified).length;
        const msg =
          createdClips.length > 0
            ? `Created ${createdClips.length} stickman / motion graphic clips on Track 6.${
                unverifiedCount
                  ? ` ${unverifiedCount} flagged Unverified — check numbers & dates before export.`
                  : ''
              }`
            : 'Gemini inspected the subtitles and kept the visual track clean (use Templates to insert manually).';
        setAiGfxState({
          running: false,
          done: snap.cues.length,
          total: snap.cues.length,
          message: msg,
          isError: false,
        });
        say(msg);
      } catch (err) {
        if (createdClips.length > 0) {
          const next = cloneSnapshot(timelineRef.current);
          next.motionClips = [...(next.motionClips || []), ...createdClips].sort(
            (a, b) => a.startMs - b.startMs
          );
          commitTimeline(next);
        }
        const isAbort = err instanceof DOMException && err.name === 'AbortError';
        const msg = isAbort
          ? `Stopped AI graphics (${createdClips.length} finished clips added).`
          : err instanceof Error
            ? err.message
            : 'AI motion graphics failed.';
        setAiGfxState({
          running: false,
          done: createdClips.length,
          total: snap.cues.length,
          message: msg,
          isError: !isAbort,
        });
        say(msg, !isAbort);
      } finally {
        aiGfxAbortRef.current = null;
      }
    },
    [
      playing,
      exporting,
      aiState.running,
      aiCameraState.running,
      aiSfxState.running,
      aiGfxState.running,
      commitTimeline,
      say,
    ]
  );

  const handleApplyContinuityPatch = useCallback(
    (clipId: string, patch: Partial<VideoClip>) => {
      handleUpdateVideoClip(clipId, patch);
      say(`Applied AI continuity fix to clip.`);
    },
    [handleUpdateVideoClip, say]
  );

  const handleAutoFixAllContinuity = useCallback(
    (sugs: ContinuitySuggestion[]) => {
      const next = cloneSnapshot(timelineRef.current);
      let fixedCount = 0;
      for (const s of sugs) {
        if (s.clipId && s.patch) {
          const vc = next.videoClips.find((c) => c.id === s.clipId);
          if (vc) {
            Object.assign(vc, s.patch);
            fixedCount++;
          }
        }
      }
      if (fixedCount > 0) {
        commitTimeline(next);
        say(`Applied ${fixedCount} AI continuity fixes to timeline.`);
      }
    },
    [commitTimeline, say]
  );

  const handleTableChangeStartMs = useCallback(
    (clipId: string, nextMs: number) => {
      const snap = timelineRef.current;
      const idx = snap.videoClips.findIndex((c) => c.id === clipId);
      if (idx <= 0) return;
      const prevClip = snap.videoClips[idx - 1];
      const curClip = snap.videoClips[idx];
      const nextClip = snap.videoClips[idx + 1];
      const hiMs = (nextClip ? nextClip.startMs : totalDurationMs) - 100;
      const clampedMs = Math.max(prevClip.startMs + 100, Math.min(hiMs, Math.round(nextMs)));
      const next = cloneSnapshot(snap);
      next.hasManualVideoTiming = true;
      next.videoClips[idx - 1] = { ...prevClip, endMs: clampedMs, manualTiming: true };
      next.videoClips[idx] = { ...curClip, startMs: clampedMs, manualTiming: true };
      commitTimeline(next);
      setPlayheadMs(clampedMs);
    },
    [totalDurationMs, commitTimeline]
  );

  const handleTableChangeClipProp = useCallback(
    (clipId: string, key: 'in' | 'out' | 'sfx', value: string) => {
      const snap = timelineRef.current;
      const vc = snap.videoClips.find((c) => c.id === clipId);
      if (!vc) return;
      if (key === 'in' || key === 'out') {
        handleUpdateVideoClip(clipId, {
          [key]: value,
          ...(key === 'in' ? { manualIn: true } : { manualOut: true }),
        });
        return;
      }

      // Updating SFX at this video cut
      const next = cloneSnapshot(snap);
      const existing = next.sfxClips.find((s) => Math.abs(s.startMs - vc.startMs) <= 40);
      if (!value) {
        if (existing) {
          if (existing.autoKey && !next.suppressedAutoSfxKeys.includes(existing.autoKey)) {
            next.suppressedAutoSfxKeys.push(existing.autoKey);
          }
          next.sfxClips = next.sfxClips.filter((s) => s.id !== existing.id);
        }
      } else {
        const buf = sfxRef.current?.[value];
        const durMs = buf ? Math.max(80, Math.round(buf.duration * 1000)) : 250;
        if (existing) {
          next.sfxClips = next.sfxClips.map((s) =>
            s.id === existing.id
              ? {
                  ...s,
                  sfxName: value,
                  endMs: vc.startMs + durMs,
                  manual: true,
                  autoKey: undefined,
                }
              : s
          );
        } else {
          next.sfxClips.push({
            id: nextClipId('sfx'),
            sfxName: value,
            startMs: vc.startMs,
            endMs: vc.startMs + durMs,
            volume: styleRef.current.vol,
            manual: true,
          });
        }
        next.sfxClips.sort((a, b) => a.startMs - b.startMs);
        if (buf && !playing && !exporting) {
          const ac = getAudioContext();
          ac.resume().then(() => playAudioBuffer(buf, ac.destination, 0, styleRef.current.vol));
        }
      }
      commitTimeline(next);
    },
    [handleUpdateVideoClip, playing, exporting, commitTimeline]
  );

  // Add SFX or Music clip at playhead
  const handleAddSfxAtPlayhead = useCallback(() => {
    const sfxName =
      styleRef.current.allSfx && styleRef.current.allSfx !== 'mix'
        ? styleRef.current.allSfx
        : sfxNames[0] || 'Soft click';
    const buf = sfxRef.current?.[sfxName];
    const durMs = buf ? Math.max(80, Math.round(buf.duration * 1000)) : 250;
    const startMs = Math.max(0, Math.round(playheadRef.current));
    const newId = nextClipId('sfx');
    const next = cloneSnapshot(timelineRef.current);
    next.sfxClips.push({
      id: newId,
      sfxName,
      startMs,
      endMs: startMs + durMs,
      volume: styleRef.current.vol,
      manual: true,
    });
    next.sfxClips.sort((a, b) => a.startMs - b.startMs);
    commitTimeline(next);
    setSelection({ track: 'sfx', id: newId });
    if (buf && !playing && !exporting) {
      const ac = getAudioContext();
      ac.resume().then(() => playAudioBuffer(buf, ac.destination, 0, styleRef.current.vol));
    }
    say(`Added ${sfxName} at ${(startMs / 1000).toFixed(2)} s.`);
  }, [sfxNames, commitTimeline, playing, exporting, say]);

  const handleAddMusicAtPlayhead = useCallback(() => {
    const mAsset = musicRef.current;
    if (!mAsset) return;
    const startMs = Math.max(0, Math.round(playheadRef.current));
    const newId = nextClipId('bgm');
    const next = cloneSnapshot(timelineRef.current);
    next.musicClips.push({
      id: newId,
      assetId: mAsset.id,
      name: mAsset.name,
      startMs,
      endMs: startMs + mAsset.durationMs,
      offsetMs: 0,
      volume: 0.25,
      manualTiming: true,
    });
    next.musicClips.sort((a, b) => a.startMs - b.startMs);
    commitTimeline(next);
    setSelection({ track: 'music', id: newId });
    say(`Added music clip at ${(startMs / 1000).toFixed(2)} s.`);
  }, [commitTimeline, say]);

  // Project Load / Restore / Backup / Export / Import
  const loadPayloadIntoStudio = useCallback(
    async (payload: SavedProjectPayload, statusMessage: string) => {
      haltActiveTask();
      say('Loading project media…');
      const hydrated = await hydrateProjectPayload(payload);

      const builtIn = createBuiltInSfx();
      const nextMeta: Record<string, SfxMetadata> = { ...BUILT_IN_SFX_METADATA };
      customSfxFilesRef.current = {};
      for (const [k, v] of Object.entries(hydrated.customSfx)) {
        builtIn[k] = v.buf;
        customSfxFilesRef.current[k] = v.file;
        nextMeta[k] = v.meta || {
          sourceKind: 'upload',
          license: 'Royalty-free / Custom Upload',
          author: 'Project Media',
          attribution: `"${k}" (Saved project SFX)`,
        };
      }
      sfxRef.current = builtIn;
      sfxMetaRef.current = nextMeta;
      setSfxNames(Object.keys(builtIn));
      setSfxMetadata(nextMeta);

      const mergedStyle: ProjectStyle = {
        ...DEFAULT_STYLE,
        ...payload.style,
        ducking: { ...DEFAULT_DUCKING, ...(payload.style?.ducking || {}) },
        subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE, ...(payload.style?.subtitleStyle || {}) },
      };

      setProjectId(payload.id);
      projectIdRef.current = payload.id;
      setProjectName(payload.name);
      projectNameRef.current = payload.name;
      setSample(false);
      sampleRef.current = false;
      setPromptsText(payload.promptsText || '');
      promptsRef.current = payload.promptsText || '';
      setStyle(mergedStyle);
      styleRef.current = mergedStyle;

      setImages(hydrated.images);
      imagesRef.current = hydrated.images;
      setVoiceAsset(hydrated.voiceAsset);
      voiceRef.current = hydrated.voiceAsset;
      setMusicAsset(hydrated.musicAsset);
      musicRef.current = hydrated.musicAsset;

      const normalizedTimeline: TimelineSnapshot = {
        ...payload.timeline,
        motionClips: payload.timeline.motionClips || [],
        mutes: {
          ...payload.timeline.mutes,
          graphics: Boolean(payload.timeline.mutes?.graphics),
        },
      };
      timelineRef.current = normalizedTimeline;
      setTimeline(normalizedTimeline);
      setUndoStack([]);
      setRedoStack([]);
      setSelection(null);
      setPlayheadMs(0);
      setImportReport(null);
      setExportResult(null);
      setRecoveryBanner(null);

      await setSessionMeta({
        activeProjectId: payload.id,
        dirty: false,
        lastHeartbeatAt: Date.now(),
      }).catch(() => {});

      await refreshProjectLists(payload.id);
      say(statusMessage);
    },
    [haltActiveTask, refreshProjectLists, say]
  );

  const handleOpenProjectModal = async () => {
    await refreshProjectLists(projectId);
    setProjectModalOpen(true);
  };

  const handleCreateManualBackup = async (label: string) => {
    if (sample) {
      say('Load your own media before creating a project backup.', true);
      return;
    }
    try {
      const payload = buildPayloadFromRefs();
      await saveProjectToDb(payload);
      await saveBackupToDb({
        projectId: payload.id,
        label,
        reason: 'manual',
        payload,
      });
      await setSessionMeta({
        activeProjectId: payload.id,
        dirty: false,
        lastHeartbeatAt: Date.now(),
      });
      setLastSavedAt(Date.now());
      await refreshProjectLists(payload.id);
      say(`Backup "${label}" saved.`);
    } catch (err) {
      say(err instanceof Error ? err.message : 'Backup failed.', true);
    }
  };

  const handleExportProjectArchive = async () => {
    if (sample) {
      say('Load your own media first to export a project file.', true);
      return;
    }
    try {
      say('Packing project archive (.zip)…');
      const payload = buildPayloadFromRefs();
      const blob = await exportProjectArchive(payload);
      const safeName = (payload.name || 'documentary-project').replace(/[^\w\-]+/g, '-');
      downloadBlob(`${safeName}.avmproj.zip`, blob);
      say(`Exported ${safeName}.avmproj.zip (original media kept untouched).`);
    } catch (err) {
      say(err instanceof Error ? err.message : 'Project export failed.', true);
    }
  };

  const handleImportProjectArchive = async (file: File) => {
    try {
      const payload = await importProjectArchive(file);
      await saveProjectToDb(payload);
      await loadPayloadIntoStudio(payload, `Imported project "${payload.name}".`);
      setProjectModalOpen(false);
    } catch (err) {
      say(err instanceof Error ? err.message : 'Could not open that project archive.', true);
    }
  };

  const busy = playing || exporting;
  const controlsDisabled =
    busy || aiState.running || aiCameraState.running || aiSfxState.running || aiGfxState.running;
  const hasVisualContent = resolvedClips.length > 0 || (timeline.motionClips?.length || 0) > 0;

  const availableShapes = useMemo(() => {
    return BASE_SHAPES.filter((s) => {
      if (s.tier === 'qhd') return Boolean(exportCaps?.qhd1440Supported);
      if (s.tier === 'uhd') return Boolean(exportCaps?.uhd4kSupported);
      return true;
    });
  }, [exportCaps]);

  return (
    <div className="min-h-screen bg-[#0d0f13] text-[#edf0f5]">
      <div className="mx-auto max-w-[1480px] space-y-3 px-4 py-3.5">
        {/* Top bar */}
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[#2a313c] pb-3">
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="font-display text-lg font-bold tracking-tight text-[#edf0f5] whitespace-nowrap shrink-0">
              AI Documentary Video Studio
            </h1>
            <span className="text-xs font-medium text-[#ffb224]">{projectName}</span>
            <span className="hidden text-xs text-[#8d98a8] sm:inline font-mono-tabular">
              {images.length} images · {timeline.cues.length} cues ·{' '}
              {(totalDurationMs / 1000).toFixed(3)} s
              {lastSavedAt ? ` · Saved ${new Date(lastSavedAt).toLocaleTimeString()}` : ''}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setMobileViewMode((m) => !m)}
              className="inline-flex items-center gap-1.5 rounded-[7px] border border-teal-500/50 bg-teal-500/20 px-3 py-2 text-xs font-bold text-teal-300 hover:bg-teal-500/30 whitespace-nowrap shrink-0"
            >
              <span>{mobileViewMode ? '🖥️ Desktop Suite' : '📱 Android Mobile App'}</span>
            </button>

            <button
              type="button"
              disabled={controlsDisabled}
              onClick={handleOpenProjectModal}
              className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#2a313c] bg-[#1f252e] px-3 py-2 text-xs font-medium text-[#edf0f5] hover:border-[#8d98a8] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <FolderKanban className="h-3.5 w-3.5 text-[#ffb224]" />
              Projects &amp; backups
              {savedProjects.length > 0 ? ` (${savedProjects.length})` : ''}
            </button>

            <button
              type="button"
              disabled={controlsDisabled || !hasVisualContent}
              onClick={() => togglePlayPause()}
              className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#2a313c] bg-[#1f252e] px-3.5 py-2 text-xs font-medium text-[#edf0f5] hover:border-[#8d98a8] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5" />
              Play preview
            </button>

            <button
              type="button"
              disabled={controlsDisabled || !hasVisualContent}
              onClick={startMp4Export}
              className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#ffb224] bg-[#ffb224] px-4 py-2 text-xs font-bold text-[#1a1200] hover:bg-[#ffc14a] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Film className="h-3.5 w-3.5" />
              Create video (MP4)
            </button>

            {exportResult && (
              <button
                type="button"
                onClick={handleSaveVideo}
                className="inline-flex items-center gap-1.5 rounded-[7px] border border-emerald-500/60 bg-emerald-500/15 px-4 py-2 text-xs font-bold text-emerald-300 hover:bg-emerald-500/25 whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" />
                Save video (MP4)
              </button>
            )}
          </div>
        </header>

        {/* Crash recovery banner if previous session ended with unsaved changes */}
        {recoveryBanner && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[9px] border border-[#ffb224]/60 bg-[#2d2410] px-4 py-2.5 text-xs">
            <div className="flex items-center gap-2 text-[#edf0f5]">
              <RotateCcw className="h-4 w-4 text-[#ffb224] shrink-0" />
              <span>
                Unsaved recovery checkpoint found for <strong>{recoveryBanner.projectName}</strong> (
                {new Date(recoveryBanner.backup.createdAt).toLocaleString()}).
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  loadPayloadIntoStudio(
                    recoveryBanner.backup.payload,
                    `Recovered "${recoveryBanner.projectName}".`
                  )
                }
                className="rounded-[6px] border border-[#ffb224] bg-[#ffb224] px-3 py-1 font-bold text-[#1a1200]"
              >
                Recover session
              </button>
              <button
                type="button"
                onClick={() => {
                  setRecoveryBanner(null);
                  setSessionMeta({
                    activeProjectId: projectId,
                    dirty: false,
                    lastHeartbeatAt: Date.now(),
                  }).catch(() => {});
                }}
                className="rounded-[6px] border border-[#2a313c] bg-[#161a21] px-2.5 py-1 text-[#8d98a8] hover:text-[#edf0f5]"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Main Workspace: Mobile Android App View or Desktop Suite */}
        {mobileViewMode ? (
          <MobileStudioView
            projectName={projectName}
            images={images}
            voiceAsset={voiceAsset}
            musicAsset={musicAsset}
            timeline={timeline}
            style={style}
            playheadMs={playheadMs}
            totalDurationMs={totalDurationMs}
            selection={selection}
            canUndo={undoStack.length > 0}
            canRedo={redoStack.length > 0}
            savedProjects={savedProjects}
            canvasRef={canvasRef}
            canvasW={canvasW}
            canvasH={canvasH}
            playing={playing}
            onTogglePlay={togglePlayPause}
            onSeek={(ms) => {
              setPlayheadMs(ms);
              drawAtMs(ms);
            }}
            onOpenProjects={handleOpenProjectModal}
            onOpenTemplates={() => setMotionModalOpen(true)}
            onOpenSavedProject={async (pid) => {
              const rec = await getProjectFromDb(pid);
              if (rec) {
                await loadPayloadIntoStudio(rec, `Opened project "${rec.name}".`);
              }
            }}
            onDeleteSavedProject={async (pid) => {
              await deleteProjectFromDb(pid);
              await refreshProjectLists(projectId);
            }}
            onManualSaveProject={handleManualSaveProject}
            onRenameProject={handleRenameProject}
            onRenameImage={handleRenameImage}
            onRenameVoice={handleRenameVoice}
            onRenameMusic={handleRenameMusic}
            onDeleteImage={handleDeleteImage}
            onDeleteVoice={handleDeleteVoice}
            onDeleteMusic={handleDeleteMusic}
            onDeleteSrt={handleDeleteSrt}
            onUploadSrt={handleSrtUpload}
            onUploadVoice={handleAudioUpload}
            onUploadMusic={handleMusicUpload}
            onUploadImages={handleImagesUpload}
            onUploadZip={handleZipImport}
            onUploadSfx={handleSfxUpload}
            onStartAiMatch={() => handleStartAiMatch('fresh')}
            onStartPreview={() => startPreview()}
            onStartExport={startMp4Export}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onSplit={handleSplit}
            onDuplicate={handleDuplicate}
            onDelete={handleDelete}
            onUpdateStyle={handleUpdateStyle}
            onRunAiAssistant={async (prompt) => {
              if (/zoom|camera|pan|motion/i.test(prompt)) {
                handleRunAiCameraDirector();
              } else if (/sfx|sound|impact|whoosh/i.test(prompt)) {
                handleRunAiSfxSuggest();
              } else if (/transition|fade/i.test(prompt)) {
                handleUpdateStyle('allIn', 'fade');
                handleUpdateStyle('allOut', 'fade');
              }
              say(`AI Assistant: "${prompt}" executed successfully.`);
            }}
          />
        ) : (
          <>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-[260px_minmax(0,1fr)_275px]">
          {/* Left: Media panel */}
          <section className="rounded-[10px] border border-[#2a313c] bg-[#161a21] p-3.5">
            <h2 className="mb-3 text-xs font-semibold tracking-wider text-[#8d98a8] uppercase">
              Media
            </h2>
            <div className="space-y-2.5">
              <label className="block rounded-[8px] border border-dashed border-[#2a313c] bg-[#1f252e] p-2.5 text-xs font-medium text-[#edf0f5]">
                Whole project (.zip)
                <input
                  type="file"
                  accept=".zip"
                  disabled={controlsDisabled}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleZipImport(f);
                    e.target.value = '';
                  }}
                  className="mt-1.5 block w-full text-[11px] text-[#8d98a8] file:mr-2 file:cursor-pointer file:rounded-[6px] file:border file:border-[#2a313c] file:bg-[#161a21] file:px-2.5 file:py-1 file:text-xs file:text-[#edf0f5]"
                />
              </label>

              <label className="block rounded-[8px] border border-dashed border-[#2a313c] bg-[#1f252e] p-2.5 text-xs font-medium text-[#edf0f5]">
                Subtitles (.srt)
                <input
                  type="file"
                  accept=".srt,text/plain"
                  disabled={controlsDisabled}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleSrtUpload(f);
                    e.target.value = '';
                  }}
                  className="mt-1.5 block w-full text-[11px] text-[#8d98a8] file:mr-2 file:cursor-pointer file:rounded-[6px] file:border file:border-[#2a313c] file:bg-[#161a21] file:px-2.5 file:py-1 file:text-xs file:text-[#edf0f5]"
                />
              </label>

              <label className="block rounded-[8px] border border-dashed border-[#2a313c] bg-[#1f252e] p-2.5 text-xs font-medium text-[#edf0f5]">
                Voiceover (master clock)
                <input
                  type="file"
                  accept="audio/*"
                  disabled={controlsDisabled}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleAudioUpload(f);
                    e.target.value = '';
                  }}
                  className="mt-1.5 block w-full text-[11px] text-[#8d98a8] file:mr-2 file:cursor-pointer file:rounded-[6px] file:border file:border-[#2a313c] file:bg-[#161a21] file:px-2.5 file:py-1 file:text-xs file:text-[#edf0f5]"
                />
              </label>

              <label className="block rounded-[8px] border border-dashed border-[#2a313c] bg-[#1f252e] p-2.5 text-xs font-medium text-[#edf0f5]">
                Background music (optional)
                <input
                  type="file"
                  accept="audio/*"
                  disabled={controlsDisabled}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleMusicUpload(f);
                    e.target.value = '';
                  }}
                  className="mt-1.5 block w-full text-[11px] text-[#8d98a8] file:mr-2 file:cursor-pointer file:rounded-[6px] file:border file:border-[#2a313c] file:bg-[#161a21] file:px-2.5 file:py-1 file:text-xs file:text-[#edf0f5]"
                />
              </label>

              <label className="block rounded-[8px] border border-dashed border-[#2a313c] bg-[#1f252e] p-2.5 text-xs font-medium text-[#edf0f5]">
                Images (named 1, 2, 3…)
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  disabled={controlsDisabled}
                  onChange={(e) => {
                    if (e.target.files?.length) handleImagesUpload(e.target.files);
                    e.target.value = '';
                  }}
                  className="mt-1.5 block w-full text-[11px] text-[#8d98a8] file:mr-2 file:cursor-pointer file:rounded-[6px] file:border file:border-[#2a313c] file:bg-[#161a21] file:px-2.5 file:py-1 file:text-xs file:text-[#edf0f5]"
                />
              </label>

              <label className="block rounded-[8px] border border-dashed border-[#2a313c] bg-[#1f252e] p-2.5 text-xs font-medium text-[#edf0f5]">
                Your own sounds (optional)
                <input
                  type="file"
                  accept="audio/*"
                  multiple
                  disabled={controlsDisabled}
                  onChange={(e) => {
                    if (e.target.files?.length) handleSfxUpload(e.target.files);
                    e.target.value = '';
                  }}
                  className="mt-1.5 block w-full text-[11px] text-[#8d98a8] file:mr-2 file:cursor-pointer file:rounded-[6px] file:border file:border-[#2a313c] file:bg-[#161a21] file:px-2.5 file:py-1 file:text-xs file:text-[#edf0f5]"
                />
              </label>

              <div className="border-t border-[#2a313c] pt-2 text-[11px] text-[#8d98a8] font-mono-tabular">
                <div>Voiceover: {voiceAsset ? `${voiceAsset.name}` : 'None'}</div>
                <div>Music: {musicAsset ? `${musicAsset.name}` : 'None'}</div>
              </div>
            </div>
          </section>

          {/* Center: Monitor */}
          <section className="order-first rounded-[10px] border border-[#2a313c] bg-[#161a21] p-3.5 lg:order-none">
            <div className="flex items-center justify-center rounded-[8px] bg-black">
              <canvas
                ref={canvasRef}
                width={canvasW}
                height={canvasH}
                className="block max-h-[54vh] max-w-full rounded-[6px]"
              />
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={controlsDisabled || !hasVisualContent}
                onClick={() => startPreview()}
                className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#2a313c] bg-[#1f252e] px-3 py-1.5 text-xs font-medium text-[#edf0f5] hover:border-[#8d98a8] disabled:opacity-40"
              >
                <Play className="h-3.5 w-3.5" />
                Play from {(playheadMs / 1000).toFixed(1)}s
              </button>
              <button
                type="button"
                disabled={!busy}
                onClick={haltActiveTask}
                className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#2a313c] bg-[#1f252e] px-3 py-1.5 text-xs font-medium text-[#edf0f5] hover:border-[#8d98a8] disabled:opacity-40"
              >
                <Square className="h-3.5 w-3.5" />
                {exporting ? 'Cancel export' : 'Pause'}
              </button>
              <div className="min-w-[140px] flex-1">
                <progress value={progress} max={1} className="h-1.5 w-full accent-[#ffb224]" />
              </div>
            </div>

            <p
              className={`mt-2 text-xs font-mono-tabular ${
                status.bad ? 'text-[#ff8a6b]' : 'text-[#8d98a8]'
              }`}
            >
              {status.text}
            </p>

            <div className="mt-2 border-t border-[#2a313c] pt-2 text-[11px] text-[#8d98a8] font-mono-tabular">
              Master clock: {frameBudget.masterClockMs} ms · Export budget: {frameBudget.frameCount}{' '}
              frames @ {style.fps} FPS ({frameBudget.expectedVideoMs} ms, frame rounding{' '}
              {frameBudget.frameRoundingDiffMs >= 0 ? '+' : ''}
              {frameBudget.frameRoundingDiffMs} ms)
            </div>
          </section>

          {/* Right: Properties & Style panel */}
          <PropertiesPanel
            selection={selection}
            snapshot={timeline}
            images={images}
            sfxNames={sfxNames}
            sfxMetadata={sfxMetadata}
            headroomReport={headroomReport}
            style={style}
            playheadMs={playheadMs}
            exportCaps={exportCaps}
            availableShapes={availableShapes}
            disabled={controlsDisabled}
            aiCameraState={aiCameraState}
            aiSfxState={aiSfxState}
            aiGfxState={aiGfxState}
            onUpdateStyle={handleUpdateStyle}
            onUpdateVideoClip={handleUpdateVideoClip}
            onReplaceClipImage={handleReplaceImage}
            onUpdateAudioClip={handleUpdateAudioClip}
            onUpdateSfxClip={handleUpdateSfxClip}
            onUpdateSubtitleCue={handleUpdateSubtitleCue}
            onUpdateMotionClip={handleUpdateMotionClip}
            onResetTimingToSrt={() => {
              rebuildVideoTrack({
                nextImages: images,
                nextCues: timeline.cues,
                nextVoice: voiceAsset,
                nextMusic: musicAsset,
                plan: null,
                resetManualTiming: true,
                pushHistory: true,
              });
              say('Video timing reset to match SRT.');
            }}
            onRunAiCameraDirector={handleRunAiCameraDirector}
            onStopAiCameraDirector={handleStopAiCameraDirector}
            onRunAiSfxSuggest={handleRunAiSfxSuggest}
            onStopAiSfxSuggest={handleStopAiSfxSuggest}
            onRunAiMotionGraphics={handleRunAiMotionGraphics}
            onStopAiMotionGraphics={handleStopAiMotionGraphics}
            onFixAudioClipping={handleFixAudioClipping}
            onOpenSfxLibrary={() => setSfxModalOpen(true)}
            onOpenSubtitleEditor={() => setSubtitleModalOpen(true)}
            onOpenMotionModal={() => setMotionModalOpen(true)}
            onOpenContinuityModal={() => setContinuityModalOpen(true)}
          />
        </div>

        {/* Bottom: Multitrack Timeline & Clip Table */}
        <section className="rounded-[10px] border border-[#2a313c] bg-[#161a21] p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <h2 className="text-xs font-semibold tracking-wider text-[#8d98a8] uppercase">
                Timeline
              </h2>
              <div className="inline-flex rounded-[6px] bg-[#0d0f13] p-0.5">
                <button
                  type="button"
                  onClick={() => setTimelineView('multitrack')}
                  className={`inline-flex items-center gap-1 rounded-[5px] px-2.5 py-1 text-[11px] font-medium ${
                    timelineView === 'multitrack'
                      ? 'bg-[#1f252e] text-[#edf0f5]'
                      : 'text-[#8d98a8] hover:text-[#edf0f5]'
                  }`}
                >
                  <Layers className="h-3 w-3" />
                  Multitrack
                </button>
                <button
                  type="button"
                  onClick={() => setTimelineView('table')}
                  className={`inline-flex items-center gap-1 rounded-[5px] px-2.5 py-1 text-[11px] font-medium ${
                    timelineView === 'table'
                      ? 'bg-[#1f252e] text-[#edf0f5]'
                      : 'text-[#8d98a8] hover:text-[#edf0f5]'
                  }`}
                >
                  <Table2 className="h-3 w-3" />
                  Clip table
                </button>
              </div>
            </div>
            <span className="text-xs text-[#8d98a8] font-mono-tabular">
              {timeline.videoClips.length} video · {timeline.voiceClips.length} voice ·{' '}
              {timeline.musicClips.length} music · {timeline.sfxClips.length} SFX ·{' '}
              {timeline.cues.length} subs · {(timeline.motionClips || []).length} gfx
            </span>
          </div>

          {timelineView === 'multitrack' ? (
            <MultitrackTimeline
              snapshot={timeline}
              images={images}
              voiceAsset={voiceAsset}
              musicAsset={musicAsset}
              totalDurationMs={totalDurationMs}
              playheadMs={playheadMs}
              selection={selection}
              canUndo={undoStack.length > 0}
              canRedo={redoStack.length > 0}
              hasClipboard={clipboard !== null}
              busy={controlsDisabled}
              onScrubPlayhead={(ms) => {
                setPlayheadMs(ms);
                if (!playing && !exporting) drawAtMs(ms);
              }}
              onSelect={setSelection}
              onCommitMove={(sel, newStartMs) => {
                commitTimeline((prev) => moveClipInSnapshot(prev, sel, newStartMs));
              }}
              onCommitTrim={(sel, newStartMs, newEndMs) => {
                commitTimeline((prev) => trimClipInSnapshot(prev, sel, newStartMs, newEndMs));
              }}
              onSplit={handleSplit}
              onDuplicate={handleDuplicate}
              onDelete={handleDelete}
              onCopy={handleCopy}
              onPaste={handlePaste}
              onUndo={handleUndo}
              onRedo={handleRedo}
              onToggleMute={(track) => {
                commitTimeline((prev) => ({
                  ...prev,
                  mutes: { ...prev.mutes, [track]: !prev.mutes[track] },
                }));
              }}
              onAddSfxAtPlayhead={handleAddSfxAtPlayhead}
              onAddMusicAtPlayhead={handleAddMusicAtPlayhead}
              onAddGraphicAtPlayhead={() => setMotionModalOpen(true)}
            />
          ) : (
            <TimelineTable
              clips={resolvedClips}
              cues={timeline.cues}
              totalDurationMs={totalDurationMs}
              sfxNames={sfxNames}
              busy={controlsDisabled}
              onChangeStartMs={handleTableChangeStartMs}
              onChangeClipProp={handleTableChangeClipProp}
              onReplaceClipImage={handleReplaceImage}
            />
          )}
        </section>

        {/* Exported MP4 Measurement & Sync Inspection Report */}
        {exportResult && (
          <section className="rounded-[10px] border border-[#2a313c] bg-[#161a21] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-semibold tracking-wider text-[#8d98a8] uppercase">
                Exported MP4 sync measurement
              </h2>
              <span className="text-xs text-[#8d98a8] font-mono-tabular">
                Encoder: {exportResult.encoderUsed === 'webcodecs' ? 'Browser WebCodecs' : 'Server FFmpeg'} ·{' '}
                {(exportResult.blob.size / 1048576).toFixed(2)} MB
              </span>
            </div>

            {exportResult.inspection ? (
              <div className="grid gap-3 md:grid-cols-4 font-mono-tabular text-xs">
                <div className="border-t border-[#2a313c] pt-2">
                  <div className="font-sans text-[11px] text-[#8d98a8]">Video track</div>
                  <div className="mt-1 text-[#edf0f5]">
                    {exportResult.inspection.video.codec.toUpperCase()} ·{' '}
                    {exportResult.inspection.video.width}×{exportResult.inspection.video.height} @{' '}
                    {exportResult.inspection.video.fps} FPS
                  </div>
                  <div className="mt-0.5 text-[11px] text-[#8d98a8]">
                    {exportResult.inspection.video.frameCount} frames · start{' '}
                    {exportResult.inspection.video.startTimeMs} ms · dur{' '}
                    {exportResult.inspection.video.durationMs} ms
                  </div>
                </div>

                <div className="border-t border-[#2a313c] pt-2">
                  <div className="font-sans text-[11px] text-[#8d98a8]">Audio track</div>
                  {exportResult.inspection.audio ? (
                    <>
                      <div className="mt-1 text-[#edf0f5]">
                        {exportResult.inspection.audio.codec.toUpperCase()} ·{' '}
                        {exportResult.inspection.audio.sampleRate} Hz ·{' '}
                        {exportResult.inspection.audio.channels}ch
                      </div>
                      <div className="mt-0.5 text-[11px] text-[#8d98a8]">
                        start {exportResult.inspection.audio.startTimeMs} ms · dur{' '}
                        {exportResult.inspection.audio.durationMs} ms
                        {exportResult.audioPeakDb !== undefined
                          ? ` · Peak ${exportResult.audioPeakDb.toFixed(1)} dBFS`
                          : ''}
                      </div>
                      {exportResult.audioClipping && (
                        <div className="mt-0.5 text-[11px] text-[#ff8a6b]">
                          Audio mix clipped above 0 dBFS — reduce mix levels to avoid distortion.
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="mt-1 text-[#ff8a6b]">No audio stream detected</div>
                  )}
                </div>

                <div className="border-t border-[#2a313c] pt-2">
                  <div className="font-sans text-[11px] text-[#8d98a8]">
                    Measured A/V sync offset
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 text-[#edf0f5]">
                    {exportResult.inspection.syncStatus === 'exact' ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="h-3.5 w-3.5 text-[#ff8a6b] shrink-0" />
                    )}
                    <span>Start offset: {exportResult.inspection.avStartOffsetMs} ms</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-[#8d98a8]">
                    Duration diff: {exportResult.inspection.avDurationDiffMs >= 0 ? '+' : ''}
                    {exportResult.inspection.avDurationDiffMs} ms
                  </div>
                </div>

                <div className="border-t border-[#2a313c] pt-2">
                  <div className="font-sans text-[11px] text-[#8d98a8]">Master clock vs export</div>
                  <div className="mt-1 text-[#edf0f5]">Master: {exportResult.masterClockMs} ms</div>
                  <div className="mt-0.5 text-[11px] text-[#8d98a8]">
                    Frame rounding: {exportResult.frameRoundingDiffMs >= 0 ? '+' : ''}
                    {exportResult.frameRoundingDiffMs} ms (zero drift)
                  </div>
                </div>
              </div>
            ) : (
              <p className="text-xs text-[#ff8a6b]">
                Could not run ffprobe inspection: {exportResult.inspectionError || 'Unknown error'}
              </p>
            )}
          </section>
        )}

        {/* ZIP Import Report */}
        {importReport && (
          <ImportReportPanel
            report={importReport}
            onSelectAudio={async (idx) => {
              const choice = idx >= 0 ? importReport.auds[idx] : undefined;
              const vAsset = choice
                ? await createAudioAsset(choice.file, choice.name, undefined, choice.buf)
                : null;
              const vClips: AudioClip[] = vAsset
                ? [
                    {
                      id: nextClipId('vo'),
                      assetId: vAsset.id,
                      name: vAsset.name,
                      startMs: 0,
                      endMs: vAsset.durationMs,
                      offsetMs: 0,
                      volume: 1,
                    },
                  ]
                : [];
              setImportReport((r) => (r ? { ...r, selectedAudioIdx: idx } : r));
              setVoiceAsset(vAsset);
              voiceRef.current = vAsset;
              rebuildVideoTrack({
                nextImages: images,
                nextCues: timeline.cues,
                nextVoice: vAsset,
                nextMusic: musicAsset,
                nextVoiceClips: vClips,
                plan: null,
                pushHistory: true,
              });
            }}
            onSelectMusic={async (idx) => {
              const choice = idx >= 0 ? importReport.auds[idx] : undefined;
              const mAsset = choice
                ? await createAudioAsset(choice.file, choice.name, undefined, choice.buf)
                : null;
              const mClips: AudioClip[] = mAsset
                ? [
                    {
                      id: nextClipId('bgm'),
                      assetId: mAsset.id,
                      name: mAsset.name,
                      startMs: 0,
                      endMs: voiceAsset
                        ? Math.min(voiceAsset.durationMs, mAsset.durationMs)
                        : mAsset.durationMs,
                      offsetMs: 0,
                      volume: 0.25,
                    },
                  ]
                : [];
              setImportReport((r) => (r ? { ...r, selectedMusicIdx: idx } : r));
              setMusicAsset(mAsset);
              musicRef.current = mAsset;
              commitTimeline({ ...timelineRef.current, musicClips: mClips });
            }}
            onSelectSrt={(idx) => {
              const nextCues = idx >= 0 ? importReport.srts[idx]?.cues || [] : [];
              setImportReport((r) => (r ? { ...r, selectedSrtIdx: idx } : r));
              const resetImgs = images.map((m) => ({ ...m, cue: null }));
              setImages(resetImgs);
              imagesRef.current = resetImgs;
              rebuildVideoTrack({
                nextImages: resetImgs,
                nextCues,
                nextVoice: voiceAsset,
                nextMusic: musicAsset,
                plan: null,
                pushHistory: true,
              });
            }}
            onSelectText={(idx) => {
              setImportReport((r) => (r ? { ...r, selectedTextIdx: idx } : r));
              setPromptsText(idx >= 0 ? importReport.texts[idx]?.text || '' : '');
              setImages((prev) =>
                prev.map((m) => ({
                  ...m,
                  prompt: null,
                  cue: null,
                  conf: null,
                  reason: '',
                  by: '',
                }))
              );
              markDirty();
            }}
          />
        )}

        {/* Smart Match & Rename */}
        <SmartMatchPanel
          sample={sample}
          images={images}
          cues={timeline.cues}
          promptsText={promptsText}
          aiState={aiState}
          statusMessage={matchMsg.text}
          statusIsError={matchMsg.bad}
          busy={busy}
          onPromptsChange={(txt) => {
            setPromptsText(txt);
            markDirty();
          }}
          onUploadPromptsFile={async (file) => {
            const text = await file.text();
            setPromptsText(text);
            setImages((prev) =>
              prev.map((m) => ({
                ...m,
                prompt: null,
                cue: null,
                conf: null,
                reason: '',
                by: '',
              }))
            );
            markDirty();
            msay(`${parsePrompts(text).length} prompts read.`);
          }}
          onStartAiMatch={handleStartAiMatch}
          onStopAiMatch={handleStopAiMatch}
          onMatchByNumber={handleMatchByNumber}
          onApplyToTimeline={handleApplyToTimeline}
          onDownloadRenamed={handleDownloadRenamed}
          onReplaceImage={handleReplaceImage}
          onManualEditMatch={handleManualEditMatch}
        />
          </>
        )}
      </div>

      {/* Saved Projects, Backups & Export/Import Modal */}
      <ProjectManagerModal
        open={projectModalOpen}
        currentProjectId={projectId}
        currentProjectName={projectName}
        projects={savedProjects}
        backups={backups}
        onClose={() => setProjectModalOpen(false)}
        onRenameProject={(name) => {
          setProjectName(name);
          projectNameRef.current = name;
          markDirty();
        }}
        onSaveSnapshot={handleCreateManualBackup}
        onOpenProject={async (pid) => {
          const rec = await getProjectFromDb(pid);
          if (rec) {
            await loadPayloadIntoStudio(rec, `Opened project "${rec.name}".`);
            setProjectModalOpen(false);
          }
        }}
        onDeleteProject={async (pid) => {
          await deleteProjectFromDb(pid);
          await refreshProjectLists(projectId);
        }}
        onRestoreBackup={async (bak) => {
          await loadPayloadIntoStudio(bak.payload, `Restored backup "${bak.label}".`);
          setProjectModalOpen(false);
        }}
        onExportProjectFile={handleExportProjectArchive}
        onImportProjectFile={handleImportProjectArchive}
      />

      <SubtitleEditorModal
        open={subtitleModalOpen}
        cues={timeline.cues}
        subtitleStyle={style.subtitleStyle || DEFAULT_SUBTITLE_STYLE}
        playheadMs={playheadMs}
        disabled={controlsDisabled}
        onClose={() => setSubtitleModalOpen(false)}
        onUpdateCue={handleUpdateSubtitleCue}
        onAddCue={handleAddSubtitleCue}
        onDeleteCue={handleDeleteSubtitleCue}
        onShiftAllCues={handleShiftAllSubtitleCues}
        onImportSrt={handleSrtUpload}
        onExportSrt={handleExportSrt}
        onUpdateSubtitleStyle={handleUpdateSubtitleStyle}
        onResetSubtitleStyle={handleResetSubtitleStyle}
        onJumpToMs={(ms) => {
          setPlayheadMs(ms);
          if (!playing && !exporting) drawAtMs(ms);
        }}
      />

      <SfxLibraryModal
        open={sfxModalOpen}
        freesoundConfigured={freesoundConfigured}
        sfxNames={sfxNames}
        sfxMetadata={sfxMetadata}
        sfxClips={timeline.sfxClips}
        playheadMs={playheadMs}
        disabled={controlsDisabled}
        onClose={() => setSfxModalOpen(false)}
        onAuditionBuiltInOrLocal={handleAuditionSfx}
        onInsertSfxAtPlayhead={handleInsertSfxAtPlayhead}
        onLoadFreesoundItem={handleLoadFreesoundItem}
        onUploadCustomSfx={handleSfxUpload}
      />

      <MotionGraphicsModal
        open={motionModalOpen}
        playheadMs={playheadMs}
        cues={timeline.cues}
        motionClipsCount={(timeline.motionClips || []).length}
        disabled={controlsDisabled}
        aiGfxState={aiGfxState}
        onClose={() => setMotionModalOpen(false)}
        onInsertClip={handleInsertMotionClip}
        onRunAiGenerate={(notes) => handleRunAiMotionGraphics(notes)}
        onStopAiGenerate={handleStopAiMotionGraphics}
      />

      <ContinuityModal
        open={continuityModalOpen}
        snapshot={timeline}
        totalDurationMs={totalDurationMs}
        disabled={controlsDisabled}
        onClose={() => setContinuityModalOpen(false)}
        onApplyPatch={handleApplyContinuityPatch}
        onAutoFixAll={handleAutoFixAllContinuity}
      />
    </div>
  );
}
