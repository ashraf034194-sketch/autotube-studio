'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { useSession, signOut } from 'next-auth/react'
import {
  BookOpen,
  Clapperboard,
  Heart,
  FolderOpen,
  LayoutDashboard,
  Loader2,
  LogOut,
  Menu,
  Play,
  ShieldCheck,
  WandSparkles,
  Youtube
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger
} from '@/components/ui/sheet'
import { AuthScreen, AuthSplash } from '@/components/auth-screen'
import { StudioTool, type StudioVariant } from '@/components/studio/studio-tool'
import { BuildView } from '@/components/views/build-view'
import { DashboardView } from '@/components/views/dashboard-view'
import { GuideView } from '@/components/views/guide-view'
import { ProjectsView } from '@/components/views/projects-view'
import { WizardView } from '@/components/views/wizard-view'
import { YoutubeView } from '@/components/views/youtube-view'
import { WhyUsView } from '@/components/views/why-us-view'
import { publishRun, subscribeRun, type RunInfo } from '@/lib/ui/run-store'
import type { AppPage } from '@/lib/ui/pages'

const PAGE_KEY = 'autotube_page'

/** User-scoped localStorage keys — cleared whenever the signed-in account
 *  changes, so a new user never inherits the previous user's run/draft. */
const USER_SCOPED_LS_KEYS = [
  'autotube.wizard.runId',
  'autotube.wizard.draft.v1',
  'autotube.build.runId',
  PAGE_KEY
]

/** Sidebar navigation model. */
const NAV: {
  group: string
  items: {
    key: AppPage
    label: string
    short: string
    icon: typeof LayoutDashboard
    desc: string
  }[]
}[] = [
  {
    group: 'Overview',
    items: [
      { key: 'dashboard', label: 'Dashboard', short: 'Dashboard', icon: LayoutDashboard, desc: 'Status & quick actions' },
      { key: 'projects', label: 'Recent Projects', short: 'Projects', icon: FolderOpen, desc: 'All your videos in one place' },
      { key: 'build', label: 'Video Build', short: 'Build', icon: Clapperboard, desc: 'Watch the live build' }
    ]
  },
  {
    group: 'Create a video',
    items: [
      { key: 'create', label: 'Create — Script → Autopilot', short: 'Create', icon: WandSparkles, desc: '5-step wizard — AI or Google Images' },
      // NOTE (owner request): the separate "Google Images → Video" page is
      // HIDDEN from navigation — its fully-automatic real-photo pipeline is
      // merged into the Create wizard (step 3 → "Real photos · Google
      // Images"). The page itself still exists (deep links keep working);
      // it is simply no longer a sidebar destination.
      { key: 'flow', label: 'Flow Studio → Video', short: 'Flow → Video', icon: WandSparkles, desc: 'AI images, one-time sign-in' }
    ]
  },
  {
    group: 'Publish',
    items: [{ key: 'youtube', label: 'YouTube Connect', short: 'YouTube', icon: Youtube, desc: 'Channel & scheduled uploads' }]
  },
  {
    group: 'Learn',
    items: [
      { key: 'guide', label: 'User Guide', short: 'Guide', icon: BookOpen, desc: 'Complete walkthrough' },
      { key: 'why', label: 'Why AutoTube', short: 'Why us', icon: Heart, desc: 'What makes it different' }
    ]
  }
]

const PAGE_TITLES: Record<AppPage, string> = {
  build: 'Video Build',
  create: 'Create a Video',
  dashboard: 'Dashboard',
  projects: 'Recent Projects',
  google: 'Google Images → Video',
  flow: 'Flow Studio → Video',
  youtube: 'YouTube Connect',
  guide: 'User Guide',
  why: 'Why AutoTube'
}

function formatElapsed(seconds: number): string {
  const s = Math.max(0, seconds)
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

export function AppShell() {
  const { data: session, status } = useSession()
  // DIRECT DASHBOARD (owner request): after sign-in / sign-up the app opens
  // straight on the Dashboard page — no onboarding detour, no wizard-first.
  const [page, setPage] = useState<AppPage>('dashboard')
  const [studioVariant, setStudioVariant] = useState<StudioVariant>('search')
  const [mobileOpen, setMobileOpen] = useState(false)
  const user = session?.user

  // Account switch hygiene: whenever the signed-in user id CHANGES (sign-in,
  // sign-out), wipe the previous account's client-side residue — the live-run
  // indicator, the wizard's saved run id + script draft, the build page's run
  // pointer. Server data is already per-user (every API is scoped).
  const lastUserId = useRef<string | null>(null)
  useEffect(() => {
    const id = user?.id ?? null
    if (lastUserId.current === null && id === null) return // initial logged-out state
    if (lastUserId.current === id) return
    lastUserId.current = id
    // External-store + storage cleanup is safe synchronously; the React
    // state resets are deferred to the frame before paint (no cascading
    // renders, no flash — the same pattern as the page-restore effect).
    publishRun(null)
    try {
      for (const key of USER_SCOPED_LS_KEYS) window.localStorage.removeItem(key)
    } catch {
      /* private mode */
    }
    const raf = requestAnimationFrame(() => {
      // Fresh sign-in (or account switch) → land on the DASHBOARD (owner
      // request: “sign in / sign up k baad direct dashboard page khule”).
      setPage('dashboard')
      setMobileOpen(false)
    })
    return () => cancelAnimationFrame(raf)
  }, [user?.id])

  const navigate = useCallback((next: AppPage) => {
    setPage(next)
    if (next === 'google') setStudioVariant('search')
    if (next === 'flow') setStudioVariant('flow')
    // NOTE: the page is intentionally NOT persisted anymore — every fresh
    // session / reload lands on the Dashboard (owner request). PAGE_KEY only
    // remains in the cleanup list above to wipe legacy residue.
    setMobileOpen(false)
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 })
  }, [])

  // The studio instance stays mounted across page switches (hidden via CSS)
  // so an active run keeps polling + reporting even while you read the guide.
  const onStudioPage = page === 'google' || page === 'flow'

  // ── Session gate ──
  // The ONLY user-visible route is "/" — so the auth gate lives here: a
  // splash while the session restores, the sign-in/sign-up screen when
  // logged out, and the studio only for authenticated accounts.
  if (status === 'loading') return <AuthSplash />
  if (!user) return <AuthScreen />

  return (
    <div className="flex min-h-screen w-full bg-background text-foreground">
      {/* ── Desktop sidebar ── */}
      <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-r border-neon/15 bg-sidebar lg:flex">
        <SidebarContent page={page} onNavigate={navigate} user={user} />
      </aside>

      {/* ── Right column: mobile topbar + content + footer ── */}
      <div className="flex min-h-screen w-full min-w-0 flex-1 flex-col">
        {/* Mobile top bar */}
        <header className="sticky top-0 z-40 flex items-center justify-between gap-3 border-b border-neon/15 bg-background/85 px-4 py-3 backdrop-blur-sm lg:hidden">
          <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
            <SheetTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label="Open navigation"
                className="h-10 w-10 border-neon/30 text-neon hover:bg-neon/10"
              >
                <Menu className="h-5 w-5" aria-hidden="true" />
              </Button>
            </SheetTrigger>
            <SheetContent
              side="left"
              className="w-72 overflow-y-auto border-neon/15 bg-sidebar p-0"
            >
              <SheetHeader className="sr-only">
                <SheetTitle>AutoTube navigation</SheetTitle>
              </SheetHeader>
              <div className="h-full">
                <SidebarContent page={page} onNavigate={navigate} user={user} mobile />
              </div>
            </SheetContent>
          </Sheet>
          <div className="min-w-0 text-center">
            <p className="truncate text-sm font-semibold">{PAGE_TITLES[page]}</p>
          </div>
          <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-neon/30 bg-neon/10">
            <Play className="h-4 w-4 text-neon" aria-hidden="true" />
          </span>
        </header>

        {/* Content */}
        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
          {/* Studio (always mounted; hidden off-page) */}
          <div className={onStudioPage ? '' : 'hidden'} aria-hidden={!onStudioPage}>
            <StudioTool variant={studioVariant} onNavigate={navigate} />
          </div>

          {/* Other views (mount/unmount on switch) */}
          {!onStudioPage && (
            <motion.div
              key={page}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.25 }}
            >
              {page === 'create' && <WizardView onNavigate={navigate} />}
              {page === 'build' && <BuildView onNavigate={navigate} />}
              {page === 'dashboard' && <DashboardView onNavigate={navigate} />}
              {page === 'projects' && <ProjectsView onNavigate={navigate} />}
              {page === 'guide' && <GuideView />}
              {page === 'youtube' && <YoutubeView />}
              {page === 'why' && <WhyUsView onNavigate={navigate} />}
            </motion.div>
          )}
        </main>

        {/* Sticky footer — pinned to the bottom, pushed down by long content */}
        <footer className="mt-auto border-t border-neon/15 bg-background/90">
          <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-4 py-4 text-center text-xs text-muted-foreground sm:flex-row sm:px-6 sm:text-left">
            <p className="flex items-center gap-1.5">
              <Clapperboard className="h-3.5 w-3.5 text-neon" aria-hidden="true" />
              AutoTube Studio — script to finished video, automatically.
            </p>
            <p className="text-muted-foreground/70">
              Zero API keys · runs kept 4 hours · Flow handoffs 12 hours
            </p>
          </div>
        </footer>
      </div>
    </div>
  )
}

/** Sidebar interior — shared by the desktop rail and the mobile sheet. */
function SidebarContent({
  page,
  onNavigate,
  user,
  mobile = false
}: {
  page: AppPage
  onNavigate: (page: AppPage) => void
  user: { id: string; name?: string | null; email?: string | null }
  mobile?: boolean
}) {
  const [run, setRun] = useState<RunInfo | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  useEffect(() => subscribeRun(setRun), [])

  const runLive = run !== null && (run.status === 'running' || run.status === 'awaiting_images')
  useEffect(() => {
    if (!runLive) return
    const id = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [runLive])

  const elapsed = run ? Math.max(0, Math.round(((run.doneAt ?? nowTick) - run.createdAt) / 1000)) : 0

  return (
    <div className="flex h-full flex-col">
      {/* Logo */}
      <div className="flex items-center gap-2.5 border-b border-neon/15 px-4 py-4">
        <span className="neon-glow flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-neon/40 bg-neon/10">
          <Youtube className="h-5 w-5 text-neon" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-bold leading-tight">
            AutoTube <span className="text-neon">Studio</span>
          </p>
          <p className="truncate text-[11px] text-muted-foreground">Script → finished video</p>
        </div>
      </div>

      {/* Nav */}
      <nav aria-label="Main navigation" className="flex-1 overflow-y-auto scrollbar-thin px-3 py-4">
        {NAV.map((group) => (
          <div key={group.group} className="mb-4 last:mb-0">
            <p className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground/70">
              {group.group}
            </p>
            <ul className="space-y-1">
              {group.items.map((item) => {
                const active = page === item.key
                return (
                  <li key={item.key}>
                    <button
                      type="button"
                      onClick={() => onNavigate(item.key)}
                      aria-current={active ? 'page' : undefined}
                      className={`group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-all ${
                        active
                          ? 'border border-neon/35 bg-neon/10 text-foreground shadow-[0_0_18px_rgba(0,194,255,0.15)]'
                          : 'border border-transparent text-muted-foreground hover:border-neon/20 hover:bg-neon/5 hover:text-foreground'
                      }`}
                    >
                      <span
                        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors ${
                          active ? 'bg-neon/15 text-neon' : 'text-muted-foreground group-hover:text-neon'
                        }`}
                      >
                        <item.icon className="h-4 w-4" aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{mobile ? item.label : item.short}</span>
                        <span className="block truncate text-[10px] text-muted-foreground/80">{item.desc}</span>
                      </span>
                      {active && (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-neon shadow-[0_0_8px_rgba(0,194,255,0.8)]" aria-hidden="true" />
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        ))}

        {/* Live run indicator */}
        {run && (
          <button
            type="button"
            onClick={() => onNavigate('build')}
            className="mt-2 flex w-full items-center gap-2.5 rounded-lg border border-neon/30 bg-neon/[0.06] px-2.5 py-2 text-left transition-colors hover:bg-neon/10"
            aria-label="Active run — open the live build page"
          >
            {runLive ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-neon" aria-hidden="true" />
            ) : (
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${run.status === 'completed' ? 'bg-emerald-500' : 'bg-destructive'}`}
                aria-hidden="true"
              />
            )}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-semibold">
                {run.status === 'completed' ? 'Video ready' : run.status === 'failed' ? 'Run failed' : 'Run in progress'}
              </span>
              <span className="block truncate text-[10px] text-muted-foreground">
                {runLive ? (run.stageLabel ?? 'Working…') : run.imageSource === 'search' ? 'Google Images' : 'Flow Studio'}
              </span>
            </span>
            {runLive && (
              <span className="shrink-0 text-[10px] font-medium tabular-nums text-neon">
                {formatElapsed(elapsed)}
              </span>
            )}
          </button>
        )}
      </nav>

      {/* Bottom: account chip + sign out */}
      <div className="space-y-2.5 border-t border-neon/15 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-neon/30 bg-neon/10 text-xs font-bold text-neon"
          >
            {(user.name || user.email || '?')
              .split(/\s+/)
              .filter(Boolean)
              .slice(0, 2)
              .map((w) => w[0]?.toUpperCase())
              .join('') || '?'}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold" title={user.name ?? user.email ?? ''}>
              {user.name || user.email}
            </p>
            <p className="truncate text-[10px] text-muted-foreground" title={user.email ?? ''}>
              {user.email}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Sign out of your studio"
            title="Sign out"
            className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
            onClick={() => void signOut({ callbackUrl: '/' })}
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
        <Badge variant="outline" className="w-full justify-center border-neon/25 bg-neon/10 text-neon">
          <ShieldCheck className="mr-1 h-3 w-3" aria-hidden="true" />
          Private studio
        </Badge>
      </div>
    </div>
  )
}
