// ── AutoTube Studio — per-user authentication (NextAuth v4, credentials) ─────
//
// Every user has their OWN studio: own projects, own YouTube channel, own
// Groq API key. Sign-up/sign-in is email + password (scrypt-hashed — no
// external auth provider, no leaking accounts to third parties). Sessions
// are JWT cookies, so the server-side autopilot pipeline stays fully
// headless — the session only gates DATA ACCESS, never background work.

import { randomBytes, scryptSync, timingSafeEqual } from 'crypto'
import type { NextAuthOptions } from 'next-auth'
import { getServerSession } from 'next-auth'
import CredentialsProvider from 'next-auth/providers/credentials'
import { db } from '@/lib/db'

// ── Password hashing (node:crypto scrypt — zero extra dependencies) ─────────

/** Hash format: "scrypt:<saltHex>:<hashHex>" (64-byte derived key). */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 64).toString('hex')
  return `scrypt:${salt}:${hash}`
}

/** Constant-time verification; false for malformed stored hashes. */
export function verifyPassword(password: string, stored: string): boolean {
  try {
    const [scheme, salt, hash] = stored.split(':')
    if (scheme !== 'scrypt' || !salt || !hash) return false
    const candidate = scryptSync(password, salt, 64)
    const expected = Buffer.from(hash, 'hex')
    return candidate.length === expected.length && timingSafeEqual(candidate, expected)
  } catch {
    return false
  }
}

// ── NextAuth options ─────────────────────────────────────────────────────────

// STABLE FALLBACK SECRET (restart-proof).
// WHY: this sandbox reprovisions `.env` on every environment restart (it
// gets rewritten to just DATABASE_URL — verified 2026-09-08). Without an
// explicit secret NextAuth v4 derives a fallback via
// sha256(JSON.stringify({...url, ...authOptions})) — and the NextAuth route
// handler hashes the REAL providers array while getServerSession() hashes
// `{ providers: [] }`, so the two paths derive DIFFERENT secrets: every
// session-gated API route 401s after sign-in. A hardcoded stable fallback
// keeps both paths on one secret AND survives `.env` resets; the env var
// (same value, kept in `.env` too) still takes precedence when present.
const STABLE_SESSION_SECRET =
  process.env.NEXTAUTH_SECRET ??
  'JgDqGJMtZipxa5IA3kYTV0zCSVNm6hhmv0+ZgYql47oSInboaQbupEtVYhYsQRjo'

export const authOptions: NextAuthOptions = {
  // Credentials provider requires the JWT session strategy.
  session: {
    strategy: 'jwt',
    maxAge: 30 * 24 * 60 * 60 // 30 days — "close the laptop" friendly
  },
  secret: STABLE_SESSION_SECRET,
  providers: [
    CredentialsProvider({
      name: 'Email & password',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' }
      },
      async authorize(credentials) {
        const email = credentials?.email?.trim().toLowerCase()
        const password = credentials?.password ?? ''
        if (!email || !password) return null
        try {
          const user = await db.user.findUnique({ where: { email } })
          if (!user) return null
          if (!verifyPassword(password, user.passwordHash)) return null
          return { id: user.id, email: user.email, name: user.name }
        } catch {
          return null
        }
      }
    })
  ],
  callbacks: {
    jwt({ token, user }) {
      if (user?.id) token.sub = user.id
      return token
    },
    session({ session, token }) {
      if (session.user && token.sub) session.user.id = token.sub
      return session
    }
  }
}

// ── Route-handler helpers ────────────────────────────────────────────────────

/** The signed-in user's id, or null. Use in route handlers to scope data. */
export async function requireUserId(): Promise<string | null> {
  try {
    const session = await getServerSession(authOptions)
    return (session?.user as { id?: string } | undefined)?.id ?? null
  } catch {
    return null
  }
}

/** Standard 401 body for unauthenticated API calls. */
export const UNAUTHORIZED_JSON = { error: 'Please sign in first — your studio is per-account.' } as const
