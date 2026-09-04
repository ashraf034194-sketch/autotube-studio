'use client'

import { SessionProvider } from 'next-auth/react'
import type { ReactNode } from 'react'

/** App-wide NextAuth session provider (client fetches /api/auth/session). */
export function Providers({ children }: { children: ReactNode }) {
  return <SessionProvider refetchOnWindowFocus={false}>{children}</SessionProvider>
}
