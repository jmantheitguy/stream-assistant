import { Activity, BarChart3, Bot, ChevronsUpDown, Cpu, KeyRound, LayoutDashboard, LogOut, MessagesSquare, Mic, Sparkles, Tv, UserCog, Users } from 'lucide-react'
import { Link, NavLink, Outlet, useLocation, useNavigate, useOutletContext } from 'react-router'
import { roleLabel, type Permission } from '../lib/api'
import { useAuth } from '../lib/auth'
import { useHasAIKey } from '../lib/setup'
import { cn } from './ui'

// Pages without `needs` are open to everyone with access (read-only without the permission);
// the others need one of the listed permissions.
const nav: { to: string; label: string; icon: typeof Bot; needs?: Permission[] | 'owner' | 'admin' }[] = [
  { to: '/', label: 'Overview', icon: LayoutDashboard },
  { to: '/personality', label: 'Personality', icon: Bot },
  { to: '/playground', label: 'Chat playground', icon: MessagesSquare, needs: ['playground'] },
  { to: '/usage', label: 'Usage & costs', icon: BarChart3 },
  { to: '/twitch', label: 'Twitch', icon: Tv },
  { to: '/voice', label: 'Voice', icon: Mic },
  { to: '/ai', label: 'AI & budget', icon: Cpu, needs: ['ai_budget', 'api_keys'] },
  { to: '/team', label: 'Team access', icon: Users, needs: 'owner' },
  { to: '/activity', label: 'Activity log', icon: Activity, needs: ['activity'] },
  { to: '/users', label: 'Users', icon: UserCog, needs: 'admin' },
]

const NEW_CHANNEL = '__new'

/** Picks which channel the dashboard shows: your own, or one you were given access to. */
function ChannelSwitcher() {
  const { me, channel, channels, ownsChannel, switchChannel } = useAuth()
  const navigate = useNavigate()
  if (!me || !channel) return null
  return (
    <div className="mx-3 mb-4">
      <label htmlFor="channel" className="mb-1 block px-1 text-[11px] font-medium tracking-wide text-faint uppercase">
        Channel
      </label>
      <div className="relative">
        <select
          id="channel"
          value={channel.tenant_id}
          onChange={(e) => {
            if (e.target.value === NEW_CHANNEL) return navigate('/new-channel')
            switchChannel(e.target.value)
            // The new channel may not allow the current page.
            navigate('/')
          }}
          className="h-10 w-full appearance-none rounded-lg border border-line-strong bg-panel-2 pr-8 pl-3 text-[13px] font-medium text-text hover:border-faint focus:border-accent focus:outline-none"
        >
          {channels.map((m) => (
            <option key={m.tenant_id} value={m.tenant_id}>
              {m.tenant_name} · {m.team_role ?? roleLabel[m.role]}
            </option>
          ))}
          {!ownsChannel && <option value={NEW_CHANNEL}>+ Create your own channel</option>}
        </select>
        <ChevronsUpDown size={14} className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted" />
      </div>
    </div>
  )
}

export interface LayoutContext {
  hasKey: boolean | null
}

export const useLayout = () => useOutletContext<LayoutContext>()

function SetupBanner() {
  return (
    <div className="mb-6 flex h-12 items-center gap-3 rounded-lg border border-amber-500/25 bg-amber-500/[0.07] pr-2 pl-3.5">
      <KeyRound size={16} className="shrink-0 text-amber-300" />
      <p className="min-w-0 flex-1 truncate text-[13px] text-amber-100">
        <span className="font-medium">Your Stream Assistant can’t reply yet.</span>
        <span className="text-amber-200/70"> Add an OpenAI API key to turn on replies.</span>
      </p>
      <Link to="/ai#api-key" className="inline-flex h-8 shrink-0 items-center rounded-md border border-amber-500/30 bg-amber-500/15 px-3 text-[13px] font-medium text-amber-200 hover:bg-amber-500/25">
        Add API key
      </Link>
    </div>
  )
}

export default function Layout() {
  const { me, tenantId, can, isOwner, signOut } = useAuth()
  const items = nav.filter((n) => !n.needs || (n.needs === 'admin' ? !!me?.is_platform_admin : n.needs === 'owner' ? isOwner : n.needs.some(can)))
  const hasKey = useHasAIKey(tenantId)
  const { pathname } = useLocation()
  const initials = (me?.display_name || me?.email || '?').slice(0, 1).toUpperCase()
  return (
    <div className="flex min-h-full">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-line bg-panel md:flex">
        <div className="flex items-center gap-2.5 px-5 pt-5 pb-5">
          <div className="grid size-8 place-items-center rounded-lg bg-gradient-to-br from-violet-500 to-violet-700 text-white shadow-sm shadow-violet-950">
            <Bot size={17} />
          </div>
          <p className="text-sm font-semibold">Stream Assistant</p>
        </div>
        <ChannelSwitcher />
        <nav className="flex-1 space-y-0.5 px-3" aria-label="Main">
          {items.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                cn(
                  'relative flex h-9 items-center gap-2.5 rounded-lg px-3 text-[13px] font-medium transition-colors',
                  isActive
                    ? 'bg-line text-text before:absolute before:inset-y-2.5 before:left-0 before:w-[3px] before:rounded-full before:bg-accent'
                    : 'text-muted hover:bg-panel-2 hover:text-text',
                )
              }
            >
              <Icon size={16} />
              {label}
            </NavLink>
          ))}
        </nav>
        <div className="mx-3 mb-3 rounded-lg border border-line bg-panel-2/60 px-3 py-2.5">
          <p className="flex items-center gap-1.5 text-xs font-medium text-text/90">
            <Sparkles size={13} className="text-violet-300" /> Coming soon
          </p>
          <p className="mt-0.5 text-xs text-muted">OBS scene control is coming.</p>
        </div>
        <div className="flex items-center gap-1 border-t border-line px-2 py-2">
          <NavLink
            to="/account"
            title="Account settings"
            className={({ isActive }) => cn('flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-panel-2', isActive && 'bg-line')}
          >
            <div className="grid size-8 shrink-0 place-items-center rounded-full bg-violet-500/20 text-xs font-semibold text-violet-200">{initials}</div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px] font-medium">{me?.display_name}</p>
              <p className="truncate text-xs text-muted">{me?.email}</p>
            </div>
          </NavLink>
          <button onClick={signOut} aria-label="Sign out" title="Sign out" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-panel-2 hover:text-text">
            <LogOut size={15} />
          </button>
        </div>
      </aside>
      <div className="min-w-0 flex-1">
        <div className="bg-panel pt-3 md:hidden">
          <ChannelSwitcher />
        </div>
        <nav className="flex gap-1 overflow-x-auto border-b border-line bg-panel px-3 py-2 md:hidden" aria-label="Main">
          {[...items, { to: '/account', label: 'Account' }].map(({ to, label }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) => cn('shrink-0 rounded-md px-3 py-1.5 text-[13px]', isActive ? 'bg-line text-text' : 'text-muted')}
            >
              {label}
            </NavLink>
          ))}
        </nav>
        <main className="mx-auto max-w-6xl px-4 py-8 md:px-10">
          {can('api_keys') && hasKey === false && pathname !== '/ai' && <SetupBanner />}
          <Outlet context={{ hasKey } satisfies LayoutContext} />
        </main>
      </div>
    </div>
  )
}
