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
// IMAGE SOURCE 'search' — REAL web photos, with ZERO Z.ai anywhere in the
//                         path (the user's strict requirement — the shared
//                         300/day AI quota used to freeze this mode):
//                         keywords are extracted 100% locally, photos come
//                         from a direct-Google engine ladder (official Google
//                         Custom Search API when a key is provided → live
//                         Google browser tab → always-reachable web-photo
//                         index), and every photo is verified LOCALLY
//                         (OCR clean-check · sharpness · exact dimensions)
//                         before being normalized to the exact target size
//                         (1920×1080 Full HD / 3840×2160 4K, 16:9).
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

/** The owner's licensed background-music library (5 real tracks they
 *  supplied, stored as /public/music/<id>.mp3). Every creation mode
 *  (wizard, Google→Video, Flow→Video) offers the SAME catalog. */
export type MusicChoice =
  | 'none'
  | 'ego-chall'
  | 'vibe-check'
  | 'wait-too-long'
  | 'wildfire'
  | 'would-it-matter'

/** Single source of truth for the music UI — every mode renders this. */
export const MUSIC_LIBRARY: { id: MusicChoice; title: string; artist: string }[] = [
  { id: 'ego-chall', title: 'Ego Chall', artist: 'Blue Deer Studio' },
  { id: 'vibe-check', title: 'Vibe Check', artist: 'Blue Deer Studio' },
  { id: 'wait-too-long', title: 'Wait Too Long', artist: 'Anno Domini Beats' },
  { id: 'wildfire', title: 'Wildfire', artist: 'Jessie Villa' },
  { id: 'would-it-matter', title: 'Would It Matter', artist: 'Rose Campbell' }
]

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
  /** OPTIONAL CHARACTER PROMPT ("character lock", owner request). Empty = the
   *  pipeline behaves as before (auto-detected script characters). When the
   *  user fills it, it becomes BINDING: EVERY image of the run must feature
   *  the SAME character/subject exactly as described — flow mode injects the
   *  description verbatim into every image prompt (appearance may never
   *  drift between prompts), search mode anchors every photo query to it. */
  characterPrompt: string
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
  /** OPTIONAL — Google Custom Search JSON API key. When provided (with
   *  googleCx), the search image source fetches photos DIRECTLY from
   *  Google's official Images API. Without it the engine ladder uses the
   *  live Google browser + the always-reachable web-photo index. */
  googleApiKey?: string
  /** OPTIONAL — Programmable Search Engine id (cx) for googleApiKey. */
  googleCx?: string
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
  /** RULE 1 — alternate queries (mirrored for restart-safe revival). */
  altPrompts?: string[]
  /** RULE 1 — the ENTITY each slot's image must depict (index-aligned with
   *  prompts; the relevance-validation anchor). */
  slotEntities?: string[]
  /** PRIMARY_SUBJECT_PROFILE (production rule #4): the video's persistent
   *  main subject — mirrored for restart-safe revival + the SEO pack. */
  primarySubject?: string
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
  /** AUDIO QC (production rule #16): measured loudness of the final mix —
   *  narration-dominance proof + clipping check results. */
  audioQc?: {
    voiceMeanDb?: number
    musicMeanDb?: number
    musicBedGainDb?: number
    duckingRatio?: number
    finalMeanDb?: number
    finalMaxDb?: number
    clipped?: boolean
    fixed?: boolean
  }
  /** AUTO SEO PACKAGE (production rules #17-27): generated for EVERY
   *  completed run whose video was not actually published (not connected /
   *  upload failed / no schedule). Contains the full YouTube-ready pack +
   *  INTERNAL quality scores — never presented as guaranteed YouTube scores. */
  seoPackage?: SeoPackageState
}

// ── Pre-set YouTube publish plan (schedule chosen BEFORE the run starts) ─────
//
// The user's flow: paste script + full settings + pick the upload date/time
// up front → press Start → close the tab / shut the laptop. The run finishes
// server-side; the finalize step then generates the SEO pack + viral
// thumbnail, persists the video file, and creates the ScheduledUpload row —
// the SQLite-driven scheduler uploads it at EXACTLY this moment.

export interface PublishPlan {
  /** Absolute epoch-ms when the video should go live on YouTube. */
  scheduledAt: number
  /** Visibility of the uploaded video. */
  privacy: 'public' | 'unlisted' | 'private'
  /** Epoch-ms when the user set the plan (display only). */
  createdAt: number
}

/** Live state of the automatic publish (mirrored into the snapshot). */
export interface PublishState {
  status: 'pending' | 'seo' | 'thumbnail' | 'scheduled' | 'failed'
  scheduledAt: number
  /** ScheduledUpload row id once scheduled. */
  uploadId?: string
  /** The auto-generated title (shown while scheduling + after). */
  title?: string
  error?: string
}

// ── AUTO SEO PACKAGE (production rules #19-27) ──────────────────────────────
//
// When publishing is NOT completed (channel not connected / upload failed /
// not scheduled), the system AUTOMATICALLY creates the complete YouTube SEO
// package — the user never has to request it. All scores are INTERNAL quality
// targets computed from measurable criteria; they are explicitly NOT claimed
// to be real-world YouTube scores.

export interface SeoQualityScores {
  /** 0-100 — topic relevance, main keyword presence, clarity, curiosity,
   *  length, accuracy. Internal quality target: 95. */
  title: number
  /** 0-100 — relevance, keyword coverage, readability, structure.
   *  Internal quality target: 90. */
  description: number
  /** 0-100 — relevance, topic coverage, variations, specificity.
   *  Internal quality target: 93. */
  tags: number
  /** 0-100 — subject clarity, readability, hierarchy, contrast, simplicity,
   *  topic relevance, mobile visibility. Internal quality target: 97. */
  thumbnail: number
}

export interface SeoPackageState {
  status: 'pending' | 'ready' | 'failed'
  generatedAt?: number
  /** 'llm' = the SEO strategist LLM wrote it; 'fallback' = local heuristic. */
  source?: 'llm' | 'fallback'
  /** The video's persistent PRIMARY subject (thumbnail + title anchor). */
  primarySubject?: string
  title?: string
  description?: string
  tags?: string[]
  hashtags?: string[]
  chapters?: { time: string; label: string }[]
  categoryId?: string
  thumbnailText?: string
  /** /api/youtube/thumbnail?jobId=<videoJobId>&v=<version> — browser URL. */
  thumbnailUrl?: string
  thumbnailVersion?: string
  /** Absolute path on disk (server-side upload use). */
  thumbnailPath?: string
  scores?: SeoQualityScores
  /** True when the video was actually uploaded/scheduled on YouTube (the
   *  package was then generated for reference/archive only). */
  published?: boolean
  reason?: string
  error?: string
}

export interface AutopilotJob {
  id: string
  /** 'awaiting_images' = paused at the Flow handoff (uploads pending).
   *  'waiting_quota' = the daily AI quota ran out mid-run; the run SLEEPS
   *  (resumeAt) and the recovery scheduler re-drives it automatically when
   *  the quota resets — the "close the laptop" promise survives the night.
   *  'cancelled' = RULE 5 — the user deleted the run (engines halt, the row
   *  and its artifacts are purged; terminal, never re-driven). */
  status: 'running' | 'awaiting_images' | 'waiting_quota' | 'completed' | 'failed' | 'cancelled'
  createdAt: number
  doneAt?: number
  settings: AutopilotSettings
  /** Set at start time when the user pre-scheduled the upload. */
  publishPlan?: PublishPlan
  /** Live state once the run completed with a publishPlan. */
  publish?: PublishState
  /** Agent-Office activity feed (see OfficeEvent below). */
  office?: OfficeEvent[]
  stages: AutopilotStage[]
  live: {
    voiceover: VoiceoverLive
    images: ImagesLive
    video: VideoLive
  }
  artifacts: AutopilotArtifacts
  failedStage?: AutopilotStageKey
  error?: string
  /** waiting_quota only: epoch-ms when the recovery scheduler re-drives. */
  resumeAt?: number
  /** waiting_quota only: how many quota-sleep cycles so far (honest cap). */
  quotaWaits?: number
}

/** What GET /api/autopilot?id= returns (JSON-safe, lean). */
export interface AutopilotSnapshot {
  id: string
  status: AutopilotJob['status']
  createdAt: number
  doneAt?: number
  settings: AutopilotSettings
  publishPlan?: PublishPlan
  publish?: PublishState
  /** Agent-Office activity feed (kept newest-last; UI renders newest-first). */
  office?: OfficeEvent[]
  stages: AutopilotStage[]
  live: AutopilotJob['live']
  artifacts: AutopilotArtifacts
  failedStage?: AutopilotStageKey
  error?: string
  /** waiting_quota only: epoch-ms when the run auto-resumes. */
  resumeAt?: number
  /** waiting_quota only: quota-sleep cycles so far. */
  quotaWaits?: number
  /** RULE 4 — step-level recovery state for reconnect/resume UI + tests. */
  recovery?: {
    generationJobId: string
    currentStep: AutopilotStageKey | null
    completedSteps: AutopilotStageKey[]
    pendingSteps: AutopilotStageKey[]
    generatedAssets: number
    totalAssets: number
    /** 0-based index of the NEXT image slot to generate (null before the
     *  image stage exists). A resumed run continues from HERE — never 0. */
    nextAssetIndex: number | null
    voiceoverStatus: string
    renderStatus: string
    connectionStatus: 'connected' | 'paused' | 'closed'
  }
}

export const STAGE_LABELS: Record<AutopilotStageKey, string> = {
  rewrite: 'Rewriting script',
  voiceover: 'Generating voiceover',
  prompts: 'Flow Studio · writing image prompts',
  images: 'Google Flow · image handoff',
  video: 'Assembling final video'
}

/** Search-mode overrides for STAGE_LABELS (keywords instead of prompts,
 *  real web photos instead of AI generation). Applied per-job at creation. */
export const STAGE_LABELS_SEARCH: Record<AutopilotStageKey, string> = {
  rewrite: 'Rewriting script',
  voiceover: 'Generating voiceover',
  prompts: 'Search keywords · local extraction',
  images: 'Real photos · direct web fetch',
  video: 'Assembling final video'
}

// ── The Agent Office (live studio floor) ──────────────────────────────────────
//
// Every pipeline step is personified as a named studio specialist who sits
// at a desk with a computer (the UI renders them side by side — parallel
// work is visible, and one agent handing work to the next is an EVENT the
// user can watch). The server keeps an honest, append-only feed of what
// each agent started / finished / handed over / failed — the office floor
// in the browser just replays it live.

/** Which agent (desk) an office event belongs to. Stage keys map 1:1 to
 *  desks; 'publish' is the post-video publisher; 'system' is the studio
 *  itself (job opened / delivered lines). */
export type OfficeAgentKey = AutopilotStageKey | 'publish' | 'system'

export interface OfficeEvent {
  /** Monotonic id (events arrive in id order; the UI tracks the last seen). */
  id: number
  /** Epoch-ms when it happened. */
  t: number
  agent: OfficeAgentKey
  kind: 'start' | 'handoff' | 'done' | 'error' | 'info'
  /** Human one-liner (no agent name inside — the UI adds the name plate). */
  text: string
}

/** Execution order of the desks — used to attribute handoffs (the event is
 *  logged on the RECEIVING agent; the giver is the previous desk that just
 *  finished). 'publish' follows 'video'. */
export const OFFICE_CHAIN: OfficeAgentKey[] = [
  'rewrite',
  'voiceover',
  'prompts',
  'images',
  'video',
  'publish'
]
