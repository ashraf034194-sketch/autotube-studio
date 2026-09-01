// ── AutoTube Autopilot — shared types ─────────────────────────────────────────
//
// The Autopilot pipeline (two image sources):
//
//   user script → rewrite → voiceover → [IMAGE SOURCE] → video assembly → MP4
//
// IMAGE SOURCE 'flow'   — Flow Prompt Studio writes full image prompts; the run
//                         pauses ('awaiting_images') and images are AI-generated
//                         in Google Flow (labs.google/fx/tools/flow — no public
//                         API): via the Flow Bridge automation or the manual
//                         copy-paste-upload handoff.
// IMAGE SOURCE 'search' — the agent writes short Google search KEYWORDS (no
//                         image prompts, no generation): a server-side engine
//                         searches the web (ZAI in-house image-search service),
//                         picks REAL PHOTOS matching each narration chunk,
//                         downloads them and normalizes every image to the EXACT
//                         target size (1920×1080 Full HD / 3840×2160 4K, 16:9)
//                         before video assembly. No Google login, no generation
//                         → the fastest hands-off path.
//
// The previous automatic image providers (Pexels / Unsplash / Z.ai) were REMOVED
// at the user's request — Flow (AI) and Google image search (real photos) are
// the only two image sources.

/** The five pipeline stages, in execution order. */
export type AutopilotStageKey = 'rewrite' | 'voiceover' | 'prompts' | 'images' | 'video'

export interface AutopilotStage {
  key: AutopilotStageKey
  label: string
  status: 'pending' | 'active' | 'done' | 'error'
  /** One-line live status for the UI (e.g. "Synthesizing chunk 12/34"). */
  detail: string | null
  /** 0-100 where meaningful (null = indeterminate). */
  progress: number | null
  startedAt?: number
  doneAt?: number
}

export type MusicChoice = 'none' | 'calm' | 'ambient' | 'upbeat'
export type ResolutionChoice = '1080p' | '4k'

/** Which source fills the image slots of a run. */
export type ImageSource = 'flow' | 'search'

/** How the narration script is prepared before the voiceover.
 *  'rewrite' = the script doctor LLM polishes the pasted script (default —
 *  hooks, pacing, YouTube-style narration).
 *  'asis'    = "Skip rewrite" — the pasted script is used VERBATIM: zero LLM
 *  rewrite calls, the run starts at the voiceover instantly (also immune to
 *  provider rate-limits at this stage). */
export type ScriptMode = 'rewrite' | 'asis'

/** User-facing production settings for one autopilot run. */
export interface AutopilotSettings {
  /** Where the images come from: 'flow' = AI-generated in Google Flow
   *  (needs the one-time Google sign-in), 'search' = real photos fetched
   *  from Google search by keyword (no sign-in, no generation — fastest). */
  imageSource: ImageSource
  /** How the script is prepared: 'rewrite' = LLM script doctor polishes it,
   *  'asis' = "Skip rewrite" — use the pasted script verbatim (no LLM calls,
   *  instant voiceover start). */
  scriptMode: ScriptMode
  /** Edge-TTS neural voice id (validated by /api/voiceover). */
  voice: string
  /** Narration speed multiplier. */
  speed: number
  /** Visual direction — Flow Prompt Studio style catalog id. */
  visualStyle: string
  /** Free-text style when visualStyle === 'custom'. */
  customStyle: string
  /** Lighting catalog id (Flow Prompt Studio LIGHTING_OPTIONS). */
  lighting: string
  /** Composition catalog id (Flow Prompt Studio COMPOSITION_OPTIONS). */
  composition: string
  /** Free-text composition when composition === 'custom'. */
  customComposition: string
  /** Background music track. */
  music: MusicChoice
  /** Output resolution. */
  resolution: ResolutionChoice
  /** Burn-in captions. */
  captions: boolean
  /** Smart cross-fade transitions. */
  transitions: boolean
  /** LLM title card at the start. */
  titleCard: boolean
  /** Key-moment text highlights. */
  highlights: boolean
  /** Outro end card. */
  outro: boolean
}

// ── Live sub-states surfaced from the underlying jobs ────────────────────────

export interface VoiceoverLive {
  status: 'processing' | 'done' | 'error'
  completedChunks: number
  totalChunks: number
  currentLabel: string | null
  error?: string
  // present when done:
  durationSeconds?: number
  chunkCount?: number
  sizeBytes?: number
}

export interface ImageSlotLive {
  index: number
  status: 'pending' | 'done' | 'error'
  /** The narration chunk this slot's image visualizes (Flow handoff proof). */
  chunkText?: string
  error?: string
}

export interface ImagesLive {
  jobId: string | null
  /** 'awaiting' = prompts/keywords ready, waiting for images (generation in
   *  Google Flow for the 'flow' source, or the server-side Google-search
   *  fetch engine for the 'search' source). */
  status: 'idle' | 'styling' | 'prompting' | 'awaiting' | 'done' | 'error'
  /** Which image source this run uses ('search' = real Google photos). */
  source?: ImageSource
  total: number
  completed: number
  failed: number
  progress: number
  currentLabel: string | null
  promptBatchesTotal: number | null
  promptBatchesDone: number | null
  /** The Flow-Prompt-Studio-derived Style DNA steering every image. */
  styleDna: string | null
  slots: ImageSlotLive[]
  /** Full prompt list ('flow' source) or search-keyword list ('search'
   *  source) — present once ready (handoff / keyword UI). */
  prompts?: string[]
  error?: string
}

export interface VideoLive {
  jobId: string | null
  status: 'idle' | 'processing' | 'done' | 'error'
  stage: string | null
  progress: number
  etaSeconds?: number
  error?: string
  // present when done:
  videoDuration?: number
  fileSize?: number
  videoWidth?: number
  videoHeight?: number
  titleCardText?: string
  outroCtaText?: string
}

// ── Artifacts kept on the job for the final report ───────────────────────────

export interface AutopilotArtifacts {
  originalWordCount?: number
  rewrittenScript?: string
  rewrittenWordCount?: number
  vocabularyOverlap?: number
  voiceover?: {
    voice: string
    speed: number
    durationSeconds: number
    chunkCount: number
    sizeBytes: number
  }
  imageJobId?: string
  imageCount?: number
  imageFailed?: number
  styleDna?: string
  promptsSample?: string[]
  video?: {
    jobId: string
    fileUrl: string
    downloadUrl: string
    videoDuration?: number
    fileSize?: number
    videoWidth?: number
    videoHeight?: number
    titleCardText?: string
    outroCtaText?: string
    featuresApplied: string[]
  }
}

export interface AutopilotJob {
  id: string
  /** 'awaiting_images' = paused at the Flow handoff (uploads pending). */
  status: 'running' | 'awaiting_images' | 'completed' | 'failed'
  createdAt: number
  doneAt?: number
  settings: AutopilotSettings
  stages: AutopilotStage[]
  live: {
    voiceover: VoiceoverLive
    images: ImagesLive
    video: VideoLive
  }
  artifacts: AutopilotArtifacts
  failedStage?: AutopilotStageKey
  error?: string
}

/** What GET /api/autopilot?id= returns (JSON-safe, lean). */
export interface AutopilotSnapshot {
  id: string
  status: AutopilotJob['status']
  createdAt: number
  doneAt?: number
  settings: AutopilotSettings
  stages: AutopilotStage[]
  live: AutopilotJob['live']
  artifacts: AutopilotArtifacts
  failedStage?: AutopilotStageKey
  error?: string
}

export const STAGE_LABELS: Record<AutopilotStageKey, string> = {
  rewrite: 'Rewriting script',
  voiceover: 'Generating voiceover',
  prompts: 'Flow Studio · writing image prompts',
  images: 'Google Flow · image handoff',
  video: 'Assembling final video'
}

/** Search-mode overrides for STAGE_LABELS (keywords instead of prompts,
 *  real Google photos instead of AI generation). Applied per-job at creation. */
export const STAGE_LABELS_SEARCH: Record<AutopilotStageKey, string> = {
  rewrite: 'Rewriting script',
  voiceover: 'Generating voiceover',
  prompts: 'Google Images · writing search keywords',
  images: 'Google Images · fetching real photos',
  video: 'Assembling final video'
}
