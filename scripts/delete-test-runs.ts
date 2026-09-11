import { db } from '../src/lib/db'

const BASE = 'http://localhost:3000'
const PASSWORD = 'test-password-123'

const ACCOUNTS: Array<{ email: string; runId: string }> = [
  { email: 'rules-test-59e2293f@autotube.test', runId: '56c72c37-e8e8-44ea-a9a1-6f716af457da' },
  { email: 'rules-test-21401b28@autotube.test', runId: '7e60421d-830d-499f-a82d-f347d9245ff9' },
  { email: 'rules-test-1e3a4536@autotube.test', runId: '59610947-c30e-4620-b0b7-29c970c2ffc0' },
  { email: 'rules-test-caed29f4@autotube.test', runId: '33b55167-061b-4a0a-9429-af381a5155c3' }
]

async function loginCookie(email: string): Promise<string> {
  const jar: string[] = []
  const absorb = (res: Response) => {
    const sc = res.headers.getSetCookie?.() ?? []
    for (const c of sc) jar.push(c.split(';')[0])
  }
  const csrfRes = await fetch(`${BASE}/api/auth/csrf`)
  absorb(csrfRes)
  const cookie1 = jar.join('; ')
  const csrf = (await csrfRes.json()) as { csrfToken: string }
  const login = await fetch(`${BASE}/api/auth/callback/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie1 },
    body: new URLSearchParams({ csrfToken: csrf.csrfToken, email, password: PASSWORD, json: 'true' }).toString(),
    redirect: 'manual'
  })
  absorb(login)
  return jar.join('; ')
}

for (const acct of ACCOUNTS) {
  try {
    const cookie = await loginCookie(acct.email)
    const del = await fetch(`${BASE}/api/autopilot?id=${acct.runId}`, {
      method: 'DELETE',
      headers: { Cookie: cookie }
    })
    const body = await del.text()
    console.log(acct.runId.slice(0, 8), '→ HTTP', del.status, body.slice(0, 100))
  } catch (err) {
    console.log(acct.runId.slice(0, 8), '→ ERROR', err instanceof Error ? err.message : String(err))
  }
}
await db.$disconnect()
