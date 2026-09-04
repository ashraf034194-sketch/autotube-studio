'use client'

/**
 * The studio gate — sign in / create account.
 *
 * Every account gets its OWN studio: projects, uploads, connected YouTube
 * channel and AI engine are per-user. The screen replaces the whole app
 * until a session exists (the "/" route is the only user-visible route, so
 * the gate lives inside the app shell).
 */

import { useState } from 'react'
import { motion } from 'framer-motion'
import { signIn } from 'next-auth/react'
import {
  Clapperboard,
  Eye,
  EyeOff,
  FolderLock,
  KeyRound,
  Loader2,
  LogIn,
  Mail,
  ShieldCheck,
  UserPlus,
  Youtube
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

type Mode = 'signin' | 'signup'

function GoogleIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 11v2.88h4.7c-.2 1.24-1.44 3.64-4.7 3.64-2.83 0-5.14-2.34-5.14-5.22S9.17 7.08 12 7.08c1.61 0 2.69.69 3.3 1.28l2.25-2.16C16.27 4.95 14.36 4.2 12 4.2c-4.55 0-8.24 3.69-8.24 8.24S7.45 20.68 12 20.68c4.76 0 7.91-3.34 7.91-8.04 0-.54-.06-.95-.13-1.36H12z"
      />
    </svg>
  )
}

export function AuthScreen() {
  const [mode, setMode] = useState<Mode>('signin')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  async function submit(): Promise<void> {
    setError(null)
    setNotice(null)
    setBusy(true)
    try {
      if (mode === 'signup') {
        if (password !== confirm) {
          setError('Passwords do not match.')
          return
        }
        const res = await fetch('/api/auth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, email, password })
        })
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        if (!res.ok) {
          setError(data.error ?? 'Sign-up failed — please try again.')
          return
        }
        setNotice('Account created — signing you in…')
      }

      // Sign in with NextAuth credentials (both modes end here).
      const result = await signIn('credentials', {
        redirect: false,
        email,
        password
      })
      if (result?.error) {
        setError(
          mode === 'signup'
            ? 'Account was created but sign-in failed — try signing in now.'
            : 'Wrong email or password — please try again.'
        )
        setMode('signin')
        return
      }
      // Session cookie is set; useSession in the shell picks it up and the
      // studio mounts. No manual navigation needed.
    } catch {
      setError('Could not reach the studio server — please try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="relative flex min-h-screen w-full items-center justify-center overflow-hidden bg-background px-4 py-8 sm:px-6">
      {/* Ambient neon backdrop */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0">
        <div className="absolute -top-24 left-1/2 h-64 w-[36rem] -translate-x-1/2 rounded-full bg-neon/10 blur-3xl" />
        <div className="absolute -bottom-32 -left-24 h-72 w-72 rounded-full bg-neon/[0.07] blur-3xl" />
        <div className="absolute -right-24 top-1/3 h-72 w-72 rounded-full bg-neon/[0.05] blur-3xl" />
      </div>

      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.45 }}
        className="relative z-10 w-full max-w-md"
      >
        {/* Brand header */}
        <div className="mb-6 text-center">
          <span className="neon-glow mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl border border-neon/40 bg-neon/10">
            <Youtube className="h-7 w-7 text-neon" aria-hidden="true" />
          </span>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
            AutoTube <span className="neon-text">Studio</span>
          </h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            Script to finished video, automatically — in your own private studio.
          </p>
        </div>

        <Card className="border-neon/20 bg-card/95 backdrop-blur-sm">
          <CardHeader className="pb-4">
            <Tabs
              value={mode}
              onValueChange={(v) => {
                setMode(v as Mode)
                setError(null)
                setNotice(null)
              }}
            >
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="signin" className="gap-1.5">
                  <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
                  Sign in
                </TabsTrigger>
                <TabsTrigger value="signup" className="gap-1.5">
                  <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
                  Create account
                </TabsTrigger>
              </TabsList>

              <TabsContent value="signin" className="mt-0">
                <CardTitle className="text-base">Welcome back</CardTitle>
                <CardDescription className="mt-1">
                  Sign in to your projects, uploads and channel.
                </CardDescription>
              </TabsContent>
              <TabsContent value="signup" className="mt-0">
                <CardTitle className="text-base">Create your studio</CardTitle>
                <CardDescription className="mt-1">
                  Your projects, channel and AI engine — all yours, all private.
                </CardDescription>
              </TabsContent>
            </Tabs>
          </CardHeader>

          <CardContent>
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault()
                if (!busy) void submit()
              }}
            >
              {mode === 'signup' && (
                <div className="space-y-1.5">
                  <Label htmlFor="auth-name">Name</Label>
                  <Input
                    id="auth-name"
                    type="text"
                    autoComplete="name"
                    placeholder="Your name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={busy}
                    maxLength={60}
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="auth-email">Email</Label>
                <Input
                  id="auth-email"
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={busy}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="auth-password">Password</Label>
                <div className="relative">
                  <Input
                    id="auth-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                    placeholder={mode === 'signup' ? 'At least 6 characters' : 'Your password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    disabled={busy}
                    required
                    minLength={6}
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((s) => !s)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                    tabIndex={-1}
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              {mode === 'signup' && (
                <div className="space-y-1.5">
                  <Label htmlFor="auth-confirm">Confirm password</Label>
                  <Input
                    id="auth-confirm"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder="Repeat your password"
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                    disabled={busy}
                    required
                    minLength={6}
                  />
                </div>
              )}

              {error && (
                <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {error}
                </p>
              )}
              {notice && !error && (
                <p role="status" className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-500">
                  {notice}
                </p>
              )}

              <Button
                type="submit"
                disabled={busy}
                className="neon-glow h-11 w-full text-sm font-semibold"
              >
                {busy ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                    {mode === 'signup' ? 'Creating your studio…' : 'Signing in…'}
                  </>
                ) : (
                  <>
                    <LogIn className="mr-2 h-4 w-4" aria-hidden="true" />
                    {mode === 'signup' ? 'Create my studio' : 'Sign in to my studio'}
                  </>
                )}
              </Button>
            </form>
          </CardContent>
        </Card>

        {/* Per-user privacy promise */}
        <div className="mt-6 grid grid-cols-3 gap-2.5 text-center">
          {[
            { icon: FolderLock, label: 'Own projects' },
            { icon: GoogleIcon, label: 'Own channel' },
            { icon: KeyRound, label: 'Own AI key' }
          ].map((f) => (
            <div
              key={f.label}
              className="flex flex-col items-center gap-1.5 rounded-lg border border-neon/15 bg-neon/[0.04] px-2 py-3"
            >
              <f.icon className="h-4 w-4 text-neon" aria-hidden="true" />
              <span className="text-[11px] font-medium text-muted-foreground">{f.label}</span>
            </div>
          ))}
        </div>
        <p className="mt-4 flex items-center justify-center gap-1.5 text-center text-[11px] text-muted-foreground/70">
          <ShieldCheck className="h-3 w-3" aria-hidden="true" />
          Passwords are scrypt-hashed server-side — nobody can read them.
        </p>
      </motion.div>
    </div>
  )
}

/** Full-screen splash while the session is being restored (no flicker). */
export function AuthSplash() {
  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center gap-4 bg-background">
      <span className="neon-glow flex h-14 w-14 items-center justify-center rounded-2xl border border-neon/40 bg-neon/10">
        <Clapperboard className="h-7 w-7 animate-pulse text-neon" aria-hidden="true" />
      </span>
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Opening your studio…
      </p>
    </div>
  )
}
