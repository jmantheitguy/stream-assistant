import type { ReactNode } from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router'
import Layout from './components/Layout'
import type { Permission } from './lib/api'
import { useAuth } from './lib/auth'
import AccountPage from './pages/Account'
import Activity from './pages/Activity'
import AISettingsPage from './pages/AISettings'
import InvitePage from './pages/Invite'
import Login from './pages/Login'
import NewChannelPage from './pages/NewChannel'
import Overview from './pages/Overview'
import PersonalityPage from './pages/Personality'
import Playground from './pages/Playground'
import ResetPasswordPage from './pages/ResetPassword'
import TeamPage from './pages/Team'
import TwitchPage from './pages/Twitch'
import Usage from './pages/Usage'
import UsersPage from './pages/Users'
import VoicePage from './pages/Voice'

/** Pages someone has no permission for send them to the overview instead. */
function Allow({ when, children }: { when: Permission[] | 'owner'; children: ReactNode }) {
  const { can, isOwner } = useAuth()
  return (when === 'owner' ? isOwner : when.some(can)) ? children : <Navigate to="/" replace />
}

export default function App() {
  const { me, loading } = useAuth()
  const { pathname } = useLocation()
  if (loading) return <div className="grid h-full place-items-center text-sm text-muted">Loading…</div>
  // Invite links work signed in or out; the page handles both.
  if (pathname.startsWith('/invite/')) return <InvitePage token={decodeURIComponent(pathname.slice('/invite/'.length))} />
  // Password reset pages work signed in or out, too.
  if (pathname === '/reset-password') return <ResetPasswordPage token={new URLSearchParams(window.location.search).get('token') ?? ''} />
  if (pathname === '/forgot-password') return <Login forgot />
  if (!me) return <Login />
  // An account with no channels yet starts by creating its own.
  if (!me.memberships.length) return <NewChannelPage />
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Overview />} />
        <Route path="personality" element={<PersonalityPage />} />
        <Route path="playground" element={<Allow when={['playground']}><Playground /></Allow>} />
        <Route path="usage" element={<Usage />} />
        <Route path="twitch" element={<TwitchPage />} />
        <Route path="voice" element={<VoicePage />} />
        <Route path="ai" element={<Allow when={['ai_budget', 'api_keys']}><AISettingsPage /></Allow>} />
        <Route path="team" element={<Allow when="owner"><TeamPage /></Allow>} />
        <Route path="activity" element={<Allow when={['activity']}><Activity /></Allow>} />
        <Route path="users" element={me.is_platform_admin ? <UsersPage /> : <Navigate to="/" replace />} />
        <Route path="account" element={<AccountPage />} />
        <Route path="new-channel" element={<NewChannelPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
