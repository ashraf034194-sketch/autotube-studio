'use client'

import { motion } from 'framer-motion'
import {
  Check,
  Clapperboard,
  Clock3,
  ImageIcon,
  Mic,
  Palette,
  ShieldCheck,
  Sparkles,
  Type,
  WandSparkles,
  X,
  Youtube,
  Zap
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import type { AppPage } from '@/lib/ui/pages'

const FEATURES = [
  {
    icon: Zap,
    title: 'True autopilot',
    body: 'Paste a script, press start, walk away. Rewrite, narration, images, karaoke captions and the final MP4 happen without a single click from you.'
  },
  {
    icon: ShieldCheck,
    title: 'Zero API keys',
    body: 'No OpenAI key, no ElevenLabs key, no stock-photo subscription. The whole pipeline runs free on the server with nothing to configure.'
  },
  {
    icon: ImageIcon,
    title: 'Two image engines',
    body: 'Google Images for real photographs, or Flow Studio for AI art in your chosen style. Switch engines per video — both are first-class.'
  },
  {
    icon: Type,
    title: 'Word-by-word karaoke captions',
    body: 'Captions that light up each word exactly as it is spoken — because the voiceover timing is word-accurate. Retention gold, built automatically.'
  },
  {
    icon: Mic,
    title: '8 neural voices',
    body: 'US and UK, male and female, warm to news-anchor energy — with adjustable speed. No robotic TTS, no per-character fees.'
  },
  {
    icon: Palette,
    title: 'Style-directed visuals',
    body: 'Cinematic, anime, watercolor, 3D — with lighting and composition steering every generated image through a written Style DNA.'
  },
  {
    icon: Sparkles,
    title: 'Auto SEO + thumbnails',
    body: 'A viral title, timestamped description, 18+ tags and a bold 1280×720 thumbnail — generated from your actual script, one click.'
  },
  {
    icon: Youtube,
    title: 'Scheduled YouTube uploads',
    body: 'Connect your channel once. Uploads run from the server at the times you pick — your laptop can be switched off.'
  }
]

const COMPARISON: [string, boolean, boolean][] = [
  ['Script → finished video, one paste', true, false],
  ['Word-by-word karaoke captions', true, false],
  ['Images matched to every scene', true, false],
  ['Auto SEO title, tags and chapters', true, false],
  ['Thumbnail generated for you', true, false],
  ['Uploads while your laptop is off', true, false],
  ['Zero API keys and zero subscriptions', true, false],
  ['Needs manual editing in Premiere / CapCut', false, true],
  ['Per-minute render costs or credits', false, true],
  ['Copy-paste titles, tags and chapters by hand', false, true]
]

const STATS = [
  { icon: Type, value: '5,000', label: 'words per script → a 20-minute video' },
  { icon: Clapperboard, value: '5', label: 'automatic stages, zero clicks between them' },
  { icon: Clock3, value: '1-click', label: 'publishing once your channel is connected' }
]

export function WhyUsView({ onNavigate }: { onNavigate: (page: AppPage) => void }) {
  return (
    <div className="space-y-8">
      {/* Header */}
      <motion.header
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="text-center sm:text-left"
      >
        <Badge variant="outline" className="mb-3 border-neon/30 bg-neon/10 text-neon">
          <Sparkles className="mr-1 h-3 w-3" aria-hidden="true" />
          Why AutoTube
        </Badge>
        <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">
          Faceless-video channels, <span className="neon-text">without the editing grind</span>
        </h2>
        <p className="mx-auto mt-2 max-w-2xl text-sm text-muted-foreground sm:mx-0">
          A traditional faceless video costs hours of editing and a stack of subscriptions. AutoTube
          runs the whole factory for free — and keeps every promise on this page.
        </p>
        <div className="mt-4 flex justify-center gap-2.5 sm:justify-start">
          <Button type="button" onClick={() => onNavigate('create')} className="neon-glow h-10">
            <Zap className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Make my first video
          </Button>
          <Button type="button" variant="outline" onClick={() => onNavigate('guide')} className="h-10">
            See how it works
          </Button>
        </div>
      </motion.header>

      {/* Features */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.05 }}
        aria-label="Features"
      >
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {FEATURES.map((f) => (
            <Card key={f.title} className="transition-colors hover:border-neon/40">
              <CardContent className="p-4">
                <span className="mb-3 flex h-9 w-9 items-center justify-center rounded-lg border border-neon/25 bg-neon/10 text-neon">
                  <f.icon className="h-4.5 w-4.5" aria-hidden="true" />
                </span>
                <h3 className="text-sm font-semibold">{f.title}</h3>
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{f.body}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      </motion.section>

      {/* Stats band */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.1 }}
        aria-label="Numbers"
        className="grid gap-4 rounded-xl border border-neon/20 bg-gradient-to-r from-neon/[0.08] via-card to-neon/[0.08] p-5 sm:grid-cols-3"
      >
        {STATS.map((s) => (
          <div key={s.value} className="flex items-center gap-3">
            <s.icon className="h-5 w-5 shrink-0 text-neon" aria-hidden="true" />
            <div>
              <p className="text-xl font-bold tracking-tight text-neon">{s.value}</p>
              <p className="text-xs text-muted-foreground">{s.label}</p>
            </div>
          </div>
        ))}
      </motion.section>

      {/* Comparison */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.15 }}
        aria-labelledby="compare-heading"
      >
        <h3 id="compare-heading" className="mb-3 text-sm font-semibold uppercase tracking-wider text-muted-foreground">
          AutoTube vs the old way
        </h3>
        <Card>
          <CardHeader className="pb-2">
            <div className="grid grid-cols-[1fr_auto_auto] items-center gap-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <span />
              <span className="px-3 text-center text-neon">AutoTube</span>
              <span className="px-3 text-center">Manual pipeline</span>
            </div>
          </CardHeader>
          <CardContent className="pt-0">
            <ul className="divide-y">
              {COMPARISON.map(([label, mine, old]) => (
                <li key={label} className="grid grid-cols-[1fr_auto_auto] items-center gap-3 py-2.5">
                  <span className="text-xs leading-relaxed text-muted-foreground">{label}</span>
                  <span className="px-3 text-center">
                    {mine ? (
                      <Check className="mx-auto h-4 w-4 text-emerald-500" aria-label="Yes" />
                    ) : (
                      <X className="mx-auto h-4 w-4 text-muted-foreground/40" aria-label="No" />
                    )}
                  </span>
                  <span className="px-3 text-center">
                    {old ? (
                      <Check className="mx-auto h-4 w-4 text-emerald-500" aria-label="Yes" />
                    ) : (
                      <X className="mx-auto h-4 w-4 text-muted-foreground/40" aria-label="No" />
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      </motion.section>

      {/* Closing CTA */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, delay: 0.2 }}
        aria-label="Get started"
      >
        <Card className="border-neon/25 bg-neon/[0.05]">
          <CardHeader>
            <CardTitle className="text-base">
              <WandSparkles className="mr-2 inline h-4 w-4 text-neon" aria-hidden="true" />
              Ready when you are
            </CardTitle>
            <CardDescription>
              The fastest route: paste a script on the Create page and pick “Real photos ·
              Google Images” — zero sign-in, a finished video before you finish your coffee.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button type="button" onClick={() => onNavigate('create')} className="neon-glow">
              Open the wizard
            </Button>
          </CardContent>
        </Card>
      </motion.section>
    </div>
  )
}
