import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { hashPassword } from '@/lib/auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/auth/register — create a new account.
 *
 * Body: { name?, email, password }
 *   • email:    valid format, lower-cased, unique
 *   • password: 6-72 characters
 *   • name:     optional display name (max 60 chars, defaults to email local part)
 *
 * After sign-up the client immediately signs in via NextAuth credentials
 * (signIn from next-auth/react) — no auto-session here, so the SAME endpoint
 * can never be used to mint sessions for other users.
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

export async function POST(req: NextRequest) {
  let body: { name?: string; email?: string; password?: string }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 })
  }

  const email = body.email?.trim().toLowerCase() ?? ''
  const password = body.password ?? ''
  const name = (body.name ?? '').trim().slice(0, 60)

  if (!EMAIL_RE.test(email)) {
    return NextResponse.json(
      { error: 'Please enter a valid email address.' },
      { status: 400 }
    )
  }
  if (password.length < 6 || password.length > 72) {
    return NextResponse.json(
      { error: 'Password must be 6–72 characters.' },
      { status: 400 }
    )
  }

  try {
    const existing = await db.user.findUnique({ where: { email } })
    if (existing) {
      return NextResponse.json(
        { error: 'An account with this email already exists — sign in instead.' },
        { status: 409 }
      )
    }

    await db.user.create({
      data: {
        email,
        name: name || email.split('@')[0],
        passwordHash: hashPassword(password)
      }
    })

    console.log(`[auth] New account created: ${email}`)
    return NextResponse.json({ ok: true })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Sign-up failed — please try again.' },
      { status: 500 }
    )
  }
}
