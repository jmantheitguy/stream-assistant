import { Activity, BarChart3, Bot, Cpu, Gamepad2, LayoutDashboard, LogOut, MessagesSquare, Mic, Plug, Tv } from 'lucide-react'
import { NavLink, Outlet } from 'react-router'
import { useAuth } from '../lib/auth'
import { cn } from './ui'

const live = [
  { to: '/', label: 'Overview', icon: LayoutDashboard },
  { to: '/personality', label: 'Personality', icon: Bot },
  { to: '/playground', label: 'Chat playground', icon: MessagesSquare },
  { to: '/usage', label: 'Usage & costs', icon: BarChart3 },
  { to: '/twitch', label: 'Twitch', icon: Tv },
  { to: '/ai', label: 'AI & budget', icon: Cpu },
  { to: '/activity', label: 'Activity log', icon: Activity },
]

// Shown so the roadmap is visible, but not clickable until each phase ships.
const upcoming = [
  { label: 'Twitch chat', icon: MessagesSquare, phase: 'Phase 3' },
  { label: 'Voice', icon: Mic, phase: 'Phase 5' },
  { label: 'Integrations', icon: Plug, phase: 'Phase 6' },
  { label: 'OBS', icon: Gamepad2, phase: 'Phase 6' },
]

export default function Layout() {
  const { me, signOut } = useAuth()
  return (
    <div className="flex min-h-full">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-line bg-panel md:flex">
        <div className="flex items-center gap-2 px-5 py-5">
          <div className="grid size-8 place-items-center rounded-lg bg-accent text-white">
            <Bot size={18} />
          </div>
          <div>
            <p className="text-sm font-semibold">Stream Assistant</p>
            <p className="text-xs text-muted">{me?.memberships[0]?.tenant_name}</p>
          </div>
        </div>
        <nav className="flex-1 space-y-0.5 px-3" aria-label="Main">
          {live.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                cn(
                  'flex items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors',
                  isActive ? 'bg-panel-2 font-medium text-text' : 'text-muted hover:bg-panel-2 hover:text-text',
                )
              }
            >
              <Icon size={16} />
              {label}
            </NavLink>
          ))}
          <p className="px-3 pt-5 pb-1 text-xs font-medium tracking-wide text-muted/70 uppercase">Coming later</p>
          {upcoming.map(({ label, icon: Icon, phase }) => (
            <div key={label} className="flex items-center gap-2.5 px-3 py-2 text-sm text-muted/50" aria-disabled="true">
              <Icon size={16} />
              {label}
              <span className="ml-auto text-[10px]">{phase}</span>
            </div>
          ))}
        </nav>
        <div className="border-t border-line p-3">
          <p className="truncate px-3 text-xs text-muted">{me?.email}</p>
          <button
            onClick={signOut}
            className="mt-1 flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-sm text-muted hover:bg-panel-2 hover:text-text"
          >
            <LogOut size={16} /> Sign out
          </button>
        </div>
      </aside>
      <div className="min-w-0 flex-1">
        <nav className="flex gap-1 overflow-x-auto border-b border-line bg-panel px-3 py-2 md:hidden" aria-label="Main">
          {live.map(({ to, label }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) => cn('shrink-0 rounded-md px-3 py-1.5 text-sm', isActive ? 'bg-panel-2 text-text' : 'text-muted')}
            >
              {label}
            </NavLink>
          ))}
        </nav>
        <main className="mx-auto max-w-6xl px-4 py-8 md:px-8">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
