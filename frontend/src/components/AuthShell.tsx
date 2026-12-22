import { Bot } from 'lucide-react'
import type { ReactNode } from 'react'

/** The centered card used by sign-in, invite, and password reset pages. */
export default function AuthShell({ title, description, children }: { title: string; description: ReactNode; children: ReactNode }) {
  return (
    <div className="grid min-h-full place-items-center px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="grid size-11 place-items-center rounded-xl bg-accent text-white">
            <Bot size={22} />
          </div>
          <h1 className="mt-4 text-xl font-semibold">{title}</h1>
          <p className="mt-1 text-sm text-muted">{description}</p>
        </div>
        {children}
      </div>
    </div>
  )
}
