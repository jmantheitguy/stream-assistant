import { Navigate, Route, Routes } from 'react-router'
import Layout from './components/Layout'
import { useAuth } from './lib/auth'
import Activity from './pages/Activity'
import AISettingsPage from './pages/AISettings'
import Login from './pages/Login'
import Overview from './pages/Overview'
import PersonalityPage from './pages/Personality'
import Playground from './pages/Playground'
import TwitchPage from './pages/Twitch'
import Usage from './pages/Usage'

export default function App() {
  const { me, loading } = useAuth()
  if (loading) return <div className="grid h-full place-items-center text-sm text-muted">Loading…</div>
  if (!me) return <Login />
  if (!me.memberships.length) {
    return <div className="grid h-full place-items-center text-sm text-muted">Your account is not linked to a channel yet.</div>
  }
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Overview />} />
        <Route path="personality" element={<PersonalityPage />} />
        <Route path="playground" element={<Playground />} />
        <Route path="usage" element={<Usage />} />
        <Route path="twitch" element={<TwitchPage />} />
        <Route path="ai" element={<AISettingsPage />} />
        <Route path="activity" element={<Activity />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
