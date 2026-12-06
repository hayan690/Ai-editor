# AI Documentary Studio: development log

## Architecture
- Full-stack Vite + React + TypeScript frontend (`src/`) with an Express server (`server.ts`) running on port 3000.
- Server-side `@google/genai` SDK (`gemini-4-hydrogen`) handles all AI vision and semantic matching requests; API keys stay strictly on the server via `process.env.GEMINI_API_KEY`.
- All project timing (`Cue.startMs`, `Cue.endMs`, `VideoClip.startMs/endMs`, `AudioClip.startMs/endMs`, `SfxClip.startMs/endMs`, master clock duration) is stored in exact whole integer milliseconds (`ms`).
- Workspace layout: Media panel (left), Preview monitor (center), Properties & Style panel (right), Multitrack Timeline & Clip Table (bottom).
- Persistence: IndexedDB (`ai-doc-studio-db`) stores full projects (preserving untouched original image, audio, and SFX blobs), rolling auto-backups, manual snapshots, and crash-recovery session metadata, plus full `.avmproj.zip` project export and import.
- Preview uses Web Audio + Canvas (`drawCanvasFrame`) starting from the playhead across Voiceover, Music, and SFX tracks; export uses deterministic frame-by-frame constant-FPS rendering (`src/lib/exporter.ts`) via WebCodecs + `mp4-muxer` (primary) or server FFmpeg `libx264` + `aac` (fallback), followed by automatic `ffprobe` inspection (`POST /api/export/inspect-mp4`).

## Preserved from `auto-video-maker.html`
- SRT, audio, image, SFX, and full `.zip` uploads with import report (voiceover, background music, SRT, prompts selectors; SHA-256 duplicate detection; damaged/unsupported file list).
- SRT-driven image timing (spread / one per line), no black gaps, last image holds until audio ends.
- Alternating zoom in/out, transitions (`cross`, `fade`, `zoomIn`, `zoomOut`, `left`, `right`, `up`, `blur`, `none`), built-in `Soft click` and other SFX (never on image 1), adjustable volume.
- Per-clip timeline edits, replace image keeping timing, subtitle toggle, 16:9 / 9:16 / 1:1 export and standard browser download.

## Done in Step 1: AI Matching with Gemini
- Replaced `window.claude` AI matching with server-side Gemini endpoints (`POST /api/ai/match-images` and `POST /api/ai/match-prompts-to-srt`).
- Replaced `window.claude` downloads with standard browser blob downloads.
- Multimodal visual inspection, semantic prompt-to-SRT alignment, confidence scores, doubtful (`< 65%`) / unmatched flagging, batch Stop/Resume/Retry, and renamed ZIP + `match-report.csv`.

## Done in Step 2: Exact Sync and Export
- Converted all cue and clip timestamps to whole integer milliseconds (`3.02 s` stores and preserves `3020 ms`).
- Voiceover is strictly the master clock (`Math.round((voice.length / voice.sampleRate) * 1000)` ms), never sped up, cut, or altered.
- Replaced real-time `MediaRecorder` capture with deterministic frame-by-frame constant-FPS MP4 encoding (`24`, `25`, `30`, `60` FPS; `720p`/`1080p`/`1440p`/`4K`) and automatic `ffprobe` sync inspection (`avStartOffsetMs: 0 ms`, `avDurationDiffMs: +13 ms` verified on a `3020 ms` sample).

## Done in Step 3: Real Timeline and Project Saving
- **Multitrack Timeline (`src/components/MultitrackTimeline.tsx`)**:
  - 5 tracks: **Video**, **Voiceover** (live peak waveform), **Music** (live peak waveform), **Sound FX**, and **Subtitles**, plus per-track mute/visibility toggles and Clip Table view toggle.
  - Full non-destructive editing (`src/lib/timelineActions.ts`): drag-to-move with toggleable snapping, left/right trim handles, split at playhead (`S`), duplicate (`Ctrl+D`), copy/paste (`Ctrl+C`/`Ctrl+V`), delete (`Del`/`Backspace`), add SFX / Music at playhead, timeline zoom slider / `Ctrl+Wheel` / `Fit`, play/pause (`Space`), nudge playhead (`Left`/`Right`), and 60-step Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`).
  - Preview and MP4 export (`renderMasterAudioBuffer`) play from the active playhead and mix Voiceover, Music, and SFX tracks respecting clip offsets, volumes, and mute states.
- **Properties & Protected Edits (`src/components/PropertiesPanel.tsx`)**:
  - Inspect and edit exact ms timing, clip transitions, clip audio volume, SFX sound, and subtitle text on selected clips.
  - Changing general style (`motion`, `allIn`, `allOut`, `allSfx`, `vol`, `mode`) preserves manual transitions (`manualIn`/`manualOut`), manual clip timing (`hasManualVideoTiming`), manual SFX (`manual`), and deleted auto-SFX (`suppressedAutoSfxKeys`). Includes an explicit `"Reset video timing to SRT"` option when manual timing is active.
- **Auto-Save, Backups, Crash Recovery & Archive Export/Import (`src/lib/projectDb.ts`, `src/components/ProjectManagerModal.tsx`)**:
  - Automatic IndexedDB saving (~1.5s debounce after edits), periodic rolling auto-backups (keeps last 15), manual named snapshots, crash-recovery detection banner on reload after interrupted edits, and `.avmproj.zip` archive export/import keeping original media blobs untouched.

## Done in Step 4: Camera, Transitions & Image Editing
- **Expanded Camera Motions & Keyframes (`src/types/studio.ts`, `src/lib/renderer.ts`)**:
  - Added per-clip camera presets (`in`, `out`, `panLeft`, `panRight`, `panUp`, `panDown`, `kenBurns`, `pushIn`, `pullBack`, `shake`, `none`) plus full custom keyframe trajectories (`cameraKeyframes` interpolated smoothly across start `S`, intermediate keyframes at the playhead, and end `E` using interactive Focus Pad coordinates `0..1`), deterministic handheld shake (`cameraShake`), and default alternating zoom in/out (`alt`) preserved out of the box.
- **Cinematic Transitions (`src/lib/renderer.ts`, `src/components/PropertiesPanel.tsx`, `src/components/TimelineTable.tsx`)**:
  - Added `dissolveWarm`, `wipeLeft`, `wipeRight`, `wipeUp`, and `iris` alongside cuts (`none`), `cross`, `fade`, `zoomIn`, `zoomOut`, `left`, `right`, `up`, and `blur`. Preview and MP4 export render identical transition paths.
- **Non-Destructive Image Editing (`src/components/PropertiesPanel.tsx`, `src/lib/renderer.ts`)**:
  - Added `Image` inspector tab on video clips with `cropX`, `cropY`, `scale`, `rotationDeg`, `opacity`, `brightness`, `contrast`, `saturation`, `temperature` (warm/cool tint), cached 3x3 `sharpness` convolution filter, `blur`, and radial `vignette`, plus one-click `Restore original`. Original `ImageAsset.file` blobs remain 100% untouched, and all edits persist in IndexedDB & `.avmproj.zip` with Undo/Redo support.
- **AI Camera Director (`server.ts`, `src/App.tsx`, `src/components/PropertiesPanel.tsx`)**:
  - Added `POST /api/ai/camera-plan` (Gemini structured JSON analysis in batches up to 8 clips) that inspects images + overlapping narration to frame human faces and focal subjects, avoids repeating consecutive moves, skips clips locked with `manualCamera: true`, and supports live Stop/Abort while applying partial batches cleanly.

## Done in Step 5: Sound and Subtitles
- **Audio Mixing, Ducking, Fades, Keyframes & Clipping Guard (`src/lib/audio.ts`, `src/lib/exporter.ts`, `src/components/PropertiesPanel.tsx`)**:
  - Separate clip volumes, fade-in/fade-out (`fadeInMs`, `fadeOutMs`), `-1 dBFS` peak normalization toggle (`normalize`), and per-clip volume keyframes (`volumeKeyframes`) applied identically in live Web Audio preview and constant-FPS MP4 audio rendering.
  - Energy-based automatic music ducking (`buildMusicDuckingCurve` with hangover, lookahead, attack/release smoothing): lowers music to ~10–18% (`14%` default) during voiceover speech and raises to ~25–40% (`32%` default) in pauses, adjustable in the Sound Mix panel.
  - Real-time peak headroom analysis (`analyzeAudioHeadroom`) & post-export peak dBFS reporting (`audioPeakDb`, `audioClipping`), flagging clipped mixes (`> 0.99`) and providing one-click `"Reduce mix to safe headroom"` scaling.
- **Selective AI SFX Suggestions, Freesound Library & Licensing (`server.ts`, `src/components/SfxLibraryModal.tsx`, `src/lib/projectDb.ts`)**:
  - `POST /api/ai/suggest-sfx` uses Gemini to suggest selective SFX (`~20–40%` of scenes) from image + narration rather than adding SFX to every image, preserving manual SFX clips.
  - `GET /api/sfx/freesound-search` & `GET /api/sfx/freesound-audio` proxy Freesound API v2 with `process.env.FREESOUND_API_KEY` kept strictly on the server, HTTPS `*.freesound.org` SSRF URL validation, path-confined disk caching, and IndexedDB blob caching (`sfxCache`).
  - When `FREESOUND_API_KEY` is not configured, `/api/health` reports `freesoundConfigured: false` and the SFX modal clearly directs users to configure `FREESOUND_API_KEY` while providing built-in synth SFX and custom SFX upload with licence & author metadata, attribution tracking, and copyable credits.
  - SFX clips support `startMs`, `endMs`, `volume`, `fadeInMs`, `fadeOutMs`, `playbackRate` (`0.5x–2.0x`), `loop`, and `volumeKeyframes`.
- **Dedicated Subtitle Editor & Styler (`src/components/SubtitleEditorModal.tsx`, `src/lib/renderer.ts`, `src/lib/srt.ts`)**:
  - Batch `.srt` editor: add cue at playhead, edit start/end/text, jump to cue, delete, bulk time shift (`+/- ms`), import `.srt`, and export `.srt` (`exportSrt`).
  - Visual style & animation controls: font family, weight, size, text/outline/highlight colours, background box & corner radius, drop shadow, vertical position & margin, entrance/exit animations (`none`, `fade`, `pop`, `slideUp`), and word highlighting (`none`, `highlight`, `karaoke`) rendered identically in preview and MP4 export (honestly noting that word-level timing is estimated proportionally by word length).

## Done in Step 6: Stickman and Motion Graphics
- **Canvas2D Vector Stickman & Motion Graphics Engine (`src/types/studio.ts`, `src/lib/motionGraphics.ts`, `src/lib/renderer.ts`, `src/lib/exporter.ts`)**:
  - Added Track 6 (`graphics` / `motionClips`) rendered deterministically in both live Canvas2D preview and constant-FPS MP4 exports (WebCodecs & FFmpeg), composited cleanly over video clips and beneath subtitles, with track visibility toggle (`mutes.graphics`).
  - Supports **8 motion graphic kinds**: **Stickman Scenes** (multi-character procedural stickmen with 12 poses, 6 expressions, ties/hats, speech bubbles, camera moves, 8 backgrounds including transparent overlay, and 12 props including `wallet`, `money_flying`, `chart_falling`, `chart_rising`, `laptop`, `briefcase`, `megaphone`, `lightbulb`, `clock`, `magnifying_glass`, `contract`, `shield`), **Bar / Line Charts**, **Number Counters**, **Schematic Route Maps** (coordinate grid point-to-point routes—never invents political map borders), **Milestone Timelines**, **Lower Thirds**, **Chapter Titles**, and **Callout Arrows & Labels**.
- **Zero-Fabrication Guardrails & Server AI Scene Generator (`server.ts`, `src/components/MotionGraphicsModal.tsx`, `src/components/PropertiesPanel.tsx`)**:
  - Added `POST /api/ai/motion-graphics` using Gemini (`gemini-4-hydrogen`) structured output to plan matching stickman scenes and overlays from timed SRT narration segments and optional user-supplied verified facts (`verifiedDataNotes`).
  - Enforces strict anti-fabrication rules on both server and client: any chart, counter, timeline, or route generated without user-provided verified numbers/dates (as well as sample templates) is automatically flagged `unverified: true` with visible warnings on Track 6 clips, in the Canvas overlay, and in the Inspector until the user enters verified figures or confirms them.
- **Stickman Studio Modal, Timeline Integration & Full Inspector (`src/components/MotionGraphicsModal.tsx`, `src/components/MultitrackTimeline.tsx`, `src/components/PropertiesPanel.tsx`, `src/lib/timelineActions.ts`, `src/App.tsx`)**:
  - Added live animated Canvas2D preset preview modal (`+ Stickman / GFX` button on Track 6 and Style panel), including the `"Worried Businessman (Losing Money)"` scene, preset templates, duration control, insert-at-playhead, and batch AI scene generation with Stop/Abort support.
  - Added full non-destructive editing on Track 6 (drag move, trim handles, split at playhead, duplicate, copy/paste, delete, undo/redo, and IndexedDB / `.avmproj.zip` persistence) plus per-clip inspector controls for characters, poses, expressions, props, charts, counters, waypoints, milestones, lower thirds, chapters, and arrows.

## Done in Step 7: AI Editing Assistant & Continuity
- **AI Editing Assistant & Continuity Modal (`server.ts`, `src/components/ContinuityModal.tsx`, `src/components/PropertiesPanel.tsx`, `src/App.tsx`)**:
  - Added `POST /api/ai/continuity-assist` using Gemini structured JSON analysis (`gemini-4-hydrogen`) to inspect storyboard rhythm, clip pacing, transitions, and audio balance.
  - Added the **AI Continuity Assistant** modal and Properties panel card (`Check Rhythm & Continuity`), providing actionable recommendations (e.g. adjusting clip timing or adding cinematic transitions) with one-click individual or bulk `Apply Fix` support.

## Tested (Steps 3–7)
- Verified TypeScript (`lint_applet`) and production build compilation (`compile_applet`).
- Verified server endpoints (`/api/health`, `/`, and `/api/ai/continuity-assist`).

## Known limits (to be addressed in Step 8)
- Freesound search & streaming require setting `FREESOUND_API_KEY` in Secrets; built-in studio synth SFX, local licensed uploads, and Gemini scene SFX suggestions work out of the box without it.

## Next task
Step 8: Quality check & performance (final end-to-end polish, responsive layout tuning, and performance optimization).
