'use client'

import { motion } from 'framer-motion'
import {
  Bot,
  Clapperboard,
  FileText,
  ImageIcon,
  KeyRound,
  Lightbulb,
  Laptop,
  Mic,
  MoonStar,
  Palette,
  Rocket,
  Sparkles,
  Type,
  WandSparkles,
  Zap
} from 'lucide-react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from '@/components/ui/accordion'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'

const QUICK_START = [
  {
    icon: FileText,
    title: 'Paste your script',
    body: 'Any topic, minimum 50 characters. A 5,000-word script becomes a ~20-minute video. Paste your own script — nothing is pre-filled.'
  },
  {
    icon: Zap,
    title: 'Pick an image engine',
    body: 'In the Create wizard (step 3): “Real photos · Google Images” — real photos, zero sign-in — or Flow Studio (AI images) from its own page. Both run fully automatically.'
  },
  {
    icon: Rocket,
    title: 'Press Start Autopilot',
    body: 'Rewrite, voiceover, prompts, images and video — all five stages run on their own. Watch the live progress panel.'
  },
  {
    icon: Clapperboard,
    title: 'Download or publish',
    body: 'Get the finished MP4 (1080p or 4K), or connect your YouTube channel once and schedule fully automatic uploads.'
  }
]

const STAGES = [
  {
    icon: WandSparkles,
    title: '1 · Rewrite',
    body: 'The AI script doctor rewrites your text into YouTube-style narration — stronger hooks, better pacing, same message. Prefer your exact words? Choose "Use As-Is" in settings and this stage is skipped entirely.'
  },
  {
    icon: Mic,
    title: '2 · Voiceover',
    body: 'A neural voice narrates your script with word-level timing. 8 voices (US/UK, male/female), adjustable speed. The word timings drive the karaoke captions later.'
  },
  {
    icon: Palette,
    title: '3 · Prompts',
    body: 'Your script is split into scenes. Flow mode: one detailed image prompt per scene, steered by your visual style. Google mode: smart search keywords per scene. Fully automatic.'
  },
  {
    icon: ImageIcon,
    title: '4 · Images',
    body: 'Every scene gets its image. Google mode downloads real web photos (ranked, deduplicated, licensed filters). Flow mode generates AI images in your chosen style and lighting.'
  },
  {
    icon: Clapperboard,
    title: '5 · Video',
    body: 'FFmpeg assembles the final MP4: images timed to the narration, word-by-word karaoke captions, smart transitions, optional music, title card and outro. 1080p or 4K.'
  }
]

const SOURCE_CARDS = [
  {
    icon: ImageIcon,
    name: 'Google Images — real photos',
    badge: 'Zero sign-in',
    points: [
      'Real photographs from the open web, matched to every scene',
      'No Google account, no bridge, nothing to connect — works instantly',
      'Best for: documentaries, facts, history, science, listicles',
      'Optional: your own Google Images API key in settings (not required)'
    ]
  },
  {
    icon: WandSparkles,
    name: 'Flow Studio — AI images',
    badge: 'One-time sign-in',
    points: [
      'AI-generated images in a style you choose: cinematic, anime, 3D, watercolor…',
      'Sign in with Google once (email, phone tap or QR code) — remembered forever',
      'Best for: storytelling, mysteries, space, fantasy, atmospheric visuals',
      'Every prompt is written for you — style DNA, lighting and composition included'
    ]
  }
]

const CLOSE_GO_STEPS = [
  {
    icon: Laptop,
    title: 'Close your browser — nothing stops',
    body: 'The moment you press Start, the whole build moves to the server. Every stage — rewrite, voiceover, images, video — keeps running without this tab, so closing the browser (or shutting your laptop) changes nothing.'
  },
  {
    icon: MoonStar,
    title: 'Sleep, travel, come back tomorrow',
    body: 'Your video finishes on its own and uploads to your channel at the time you picked — even overnight, even with the laptop off. Scheduled uploads live in the database and a background scheduler on the server does the upload for you.'
  },
  {
    icon: Clapperboard,
    title: 'Find it again in one click',
    body: 'Come back any time: the sidebar “Run in progress” chip and the Recent Projects page both take you straight back to the live build. Finished and published videos live forever in Recent Projects — thumbnail, YouTube link, and all.'
  }
]

const FAQ = [
  {
    q: 'How long can my script be?',
    a: 'Anything from 50 characters up to about 5,000 words (≈ 20 minutes of video). The script card shows live word, character, voiceover-length and image-count estimates as you type.'
  },
  {
    q: 'Do I need any API keys or accounts for the video itself?',
    a: 'No. The whole pipeline — rewrite, voiceover, Google Images, assembly — runs with zero keys and zero sign-in. Only Flow Studio (AI images) needs a one-time Google sign-in, and only YouTube publishing needs a one-time channel connection.'
  },
  {
    q: 'What are karaoke captions?',
    a: 'Captions that highlight each word exactly as it is spoken, karaoke-style — the voiceover timing is word-accurate, so every word lights up on beat. This is built automatically; no SRT files needed.'
  },
  {
    q: 'Does publishing upload my video even if I close the browser?',
    a: 'Yes — the entire pipeline, not just publishing, runs on the server. Close the browser or shut your laptop right after pressing Start: the video still gets made (rewrite, voiceover, images, assembly) and uploads at the time you picked. Scheduled uploads are stored in the database and a background scheduler uploads them — your laptop can be off. Come back any time via Recent Projects → “Watch build”, or the sidebar “Run in progress” chip.'
  },
  {
    q: 'I navigated to another page during a build — where is my video?',
    a: 'Open “Video Build” in the sidebar (or click the “Run in progress” chip, or “Watch build” on any Recent Projects card). The dedicated build page reattaches to the live run and shows the full studio floor — agents, handoffs, and the current stage — no matter where you went in between.'
  },
  {
    q: 'What is the difference between 1080p and 4K?',
    a: 'Same pipeline, different encode. 1080p Full HD is fast; 4K Ultra HD takes longer to render but looks sharper on big screens. You choose it per video in the settings.'
  },
  {
    q: 'Can I use my exact script without AI rewriting?',
    a: 'Yes — pick "Use As-Is" under Script preparation. Your words become the narration word-for-word and the voiceover starts instantly with zero AI calls.'
  },
  {
    q: 'How do I make my video rank on YouTube?',
    a: 'When your video finishes, the publish card offers Auto SEO: an AI-generated viral title, a description with real chapter timestamps, 15-20 tags, hashtags and a 1280×720 thumbnail with bold outlined text. One click fills everything in.'
  }
]

export function GuideView() {
  return (
    <div className="space-y-8">
      {/* Header */}
      <motion.header
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
      >
        <Badge variant="outline" className="mb-3 border-neon/30 bg-neon/10 text-neon">
          <Sparkles className="mr-1 h-3 w-3" aria-hidden="true" />
          Complete walkthrough
        </Badge>
        <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">
          How to use <span className="neon-text">AutoTube</span>
        </h2>
        <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
          From a raw script to a published YouTube video — every step, both image engines, and the
          answers to common questions.
        </p>
      </motion.header>

      {/* Quick start */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.05 }}
        aria-labelledby="quickstart-heading"
      >
        <h3 id="quickstart-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          Quick start — 4 steps
        </h3>
        <ol className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {QUICK_START.map((s, i) => (
            <li key={s.title}>
              <Card className="h-full">
                <CardHeader className="pb-2">
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-neon/25 bg-neon/10 text-xs font-bold text-neon">
                      {i + 1}
                    </span>
                    {s.title}
                  </CardTitle>
                </CardHeader>
                <CardContent className="pt-0">
                  <p className="text-xs leading-relaxed text-muted-foreground">{s.body}</p>
                </CardContent>
              </Card>
            </li>
          ))}
        </ol>
      </motion.section>

      {/* Pipeline stages */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.1 }}
        aria-labelledby="stages-heading"
      >
        <h3 id="stages-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          The five automatic stages
        </h3>
        <div className="space-y-3">
          {STAGES.map((s) => (
            <Card key={s.title}>
              <CardContent className="flex gap-4 p-4">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-neon/25 bg-neon/10 text-neon">
                  <s.icon className="h-4.5 w-4.5" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h4 className="text-sm font-semibold">{s.title}</h4>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{s.body}</p>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      </motion.section>

      {/* Image engines */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.15 }}
        aria-labelledby="engines-heading"
      >
        <h3 id="engines-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          Choosing your image engine
        </h3>
        <div className="grid gap-4 lg:grid-cols-2">
          {SOURCE_CARDS.map((c) => (
            <Card key={c.name}>
              <CardHeader className="pb-3">
                <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                  <c.icon className="h-5 w-5 text-neon" aria-hidden="true" />
                  {c.name}
                  <Badge variant="outline" className="border-neon/30 bg-neon/10 text-neon">
                    {c.badge}
                  </Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <ul className="space-y-2">
                  {c.points.map((p) => (
                    <li key={p} className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
                      <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-neon" aria-hidden="true" />
                      {p}
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          ))}
        </div>
      </motion.section>

      {/* Script tips */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.2 }}
        aria-labelledby="tips-heading"
      >
        <h3 id="tips-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          Script tips
        </h3>
        <Card>
          <CardContent className="space-y-4 p-4">
            <div className="flex items-start gap-3">
              <Type className="mt-0.5 h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
              <p className="text-xs leading-relaxed text-muted-foreground">
                <span className="font-semibold text-foreground">Length math:</span> the voice reads
                at ~150 words per minute. 750 words ≈ 5 minutes, 5,000 words ≈ 20 minutes — the
                sweet spot for YouTube watch time.
              </p>
            </div>
            <div className="flex items-start gap-3">
              <Bot className="mt-0.5 h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
              <p className="text-xs leading-relaxed text-muted-foreground">
                <span className="font-semibold text-foreground">Let the AI rewrite it:</span> raw
                notes are fine — the script doctor turns them into spoken-style narration with
                hooks and pacing. Keep "Use As-Is" only when the wording is already perfect.
              </p>
            </div>
            <div className="flex items-start gap-3">
              <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-neon" aria-hidden="true" />
              <p className="text-xs leading-relaxed text-muted-foreground">
                <span className="font-semibold text-foreground">Scene-friendly writing:</span>{' '}
                concrete visual sentences ("a lighthouse in a storm") become beautiful image
                prompts; abstract filler becomes weak visuals either way.
              </p>
            </div>
          </CardContent>
        </Card>
      </motion.section>

      {/* Close & Go — you can walk away */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.2 }}
        aria-labelledby="closego-heading"
      >
        <h3 id="closego-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          Close & Go — it finishes without you
        </h3>
        <Card className="border-emerald-500/30 bg-emerald-500/[0.04]">
          <CardHeader className="pb-3">
            <CardTitle className="text-base text-emerald-500">
              Start the video, close the laptop — it still gets made & published
            </CardTitle>
            <CardDescription>
              The build is not tied to your browser or your laptop — here is exactly how it works.
            </CardDescription>
          </CardHeader>
          <CardContent className="pt-0">
            <ol className="space-y-2.5">
              {CLOSE_GO_STEPS.map((s, i) => (
                <li key={s.title} className="flex gap-3 rounded-lg border border-emerald-500/20 bg-background/60 p-3">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-500">
                    <s.icon className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold">
                      {i + 1} · {s.title}
                    </p>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{s.body}</p>
                  </div>
                </li>
              ))}
            </ol>
            <p className="mt-3 rounded-lg bg-background/80 p-3 text-xs leading-relaxed text-muted-foreground">
              <span className="font-semibold text-foreground">Good to know:</span> the live build
              view is kept in memory for 4 hours after the run (so you can watch the replay), while
              the finished MP4 and its YouTube upload record are permanent — Recent Projects keeps
              them even after a restart. If a build ever needs attention, the failed stage tells
              you exactly what happened, and “Retry with the same settings” restarts it in one
              click.
            </p>
          </CardContent>
        </Card>
      </motion.section>

      {/* Publishing */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.25 }}
        aria-labelledby="publish-heading"
      >
        <h3 id="publish-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          Publishing to YouTube
        </h3>
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Connect once, publish forever</CardTitle>
            <CardDescription>
              The whole chain runs on the server — you never re-enter anything.
            </CardDescription>
          </CardHeader>
          <CardContent className="pt-0">
            <ol className="space-y-2.5">
              {[
                'Open the YouTube Connect page and paste your channel link — the public lookup shows exactly which channel it is.',
                'Allow uploads with your Google account (Google requires one "Allow" — only the channel owner can grant it). No bank card, no Cloud Console.',
                'When a video finishes, the publish card offers Auto SEO: viral title, timestamped description, 18+ tags and a bold 1280×720 thumbnail — all generated from your script.',
                'Schedule "now" or pick a time. The server uploads it even if your laptop is off. Find every upload on the YouTube page with live status.'
              ].map((t, i) => (
                <li key={t} className="flex gap-3 rounded-lg border bg-background/60 p-3">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-neon/25 bg-neon/10 text-[11px] font-semibold text-neon">
                    {i + 1}
                  </span>
                  <p className="text-xs leading-relaxed text-muted-foreground">{t}</p>
                </li>
              ))}
            </ol>
          </CardContent>
        </Card>
      </motion.section>

      {/* FAQ */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.3 }}
        aria-labelledby="faq-heading"
      >
        <h3 id="faq-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          Frequently asked questions
        </h3>
        <Card>
          <CardContent className="p-2 sm:p-4">
            <Accordion type="single" collapsible className="w-full">
              {FAQ.map((f, i) => (
                <AccordionItem key={f.q} value={`faq-${i}`}>
                  <AccordionTrigger className="text-left text-sm font-medium hover:text-neon hover:no-underline">
                    {f.q}
                  </AccordionTrigger>
                  <AccordionContent className="text-xs leading-relaxed text-muted-foreground">
                    {f.a}
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          </CardContent>
        </Card>
      </motion.section>

      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <KeyRound className="h-3.5 w-3.5 text-neon" aria-hidden="true" />
        Stuck? Every panel in the studio has a "Details" link with the exact technical story.
      </p>
    </div>
  )
}
