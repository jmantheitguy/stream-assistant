// Who can do what, on the dashboard and in Twitch chat.
//
// Dashboard: everyone with access can see the overview, personality, usage, and Twitch
// status. Each delegate also gets permissions, either directly or from a custom role.
// Managing the team and transferring the channel stay with the owner, so nobody can give
// themselves more access.
//
// Chat: each bot command has a rule, a Twitch audience (everyone up to streamer only)
// plus any custom roles. Commands can share a group's rule instead of their own. A custom
// role lists Twitch usernames, and also covers the linked Twitch accounts of the dashboard
// members who hold it.

import { z } from 'zod'

export const PERMISSIONS = ['personality', 'ai_budget', 'playground', 'live_chat', 'activity', 'api_keys', 'twitch', 'discord'] as const
export type Permission = (typeof PERMISSIONS)[number]
export const PermissionList = z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length).transform((l) => PERMISSIONS.filter((p) => l.includes(p)))

/** Starting points in the dashboard. A set that matches neither shows as "Custom". */
export const PRESETS = {
  manager: ['personality', 'ai_budget', 'playground', 'live_chat', 'activity'] as Permission[],
  moderator: [] as Permission[],
}

/** The stored role follows the permissions: "manager" when they can change anything. */
export const roleFor = (permissions: Permission[]) => (permissions.length ? 'manager' : 'moderator')

/** Things people in chat can make the bot do. "replies" is talking with it at all. */
export const COMMANDS = ['replies', 'title', 'category', 'clip', 'shoutout', 'vts'] as const
export type Command = (typeof COMMANDS)[number]

/** Twitch audiences, from narrowest to widest. Each includes the narrower ones. */
export const LEVELS = ['broadcaster', 'moderator', 'vip', 'subscriber', 'everyone'] as const
export type Level = (typeof LEVELS)[number]

export interface ChatRule {
  level: Level
  roles: string[] // custom role IDs whose people are allowed too
}
export interface ChatGroup {
  id: string
  name: string
  rule: ChatRule
}
export interface ChatAccess {
  groups: ChatGroup[]
  commands: Record<Command, { group: string | null; rule: ChatRule }>
}

const rule = (level: Level): ChatRule => ({ level, roles: [] })
export const DEFAULT_CHAT_ACCESS: ChatAccess = {
  groups: [{ id: 'stream', name: 'Stream control', rule: rule('moderator') }],
  commands: {
    replies: { group: null, rule: rule('everyone') },
    title: { group: 'stream', rule: rule('moderator') },
    category: { group: 'stream', rule: rule('moderator') },
    clip: { group: 'stream', rule: rule('moderator') },
    shoutout: { group: 'stream', rule: rule('moderator') },
    vts: { group: 'stream', rule: rule('moderator') },
  },
}

const RuleBody = z.object({ level: z.enum(LEVELS), roles: z.array(z.uuid()).max(20) })
export const ChatAccessBody = z
  .object({
    groups: z
      .array(z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/), name: z.string().trim().min(1).max(40), rule: RuleBody }))
      .max(20),
    commands: z.object(Object.fromEntries(COMMANDS.map((c) => [c, z.object({ group: z.string().nullable(), rule: RuleBody })])) as Record<
      Command,
      z.ZodObject<{ group: z.ZodNullable<z.ZodString>; rule: typeof RuleBody }>
    >),
  })
  .superRefine((a, ctx) => {
    const ids = new Set(a.groups.map((g) => g.id))
    if (ids.size !== a.groups.length) ctx.addIssue({ code: 'custom', message: 'Group IDs must be unique', path: ['groups'] })
    for (const c of COMMANDS) {
      const g = a.commands[c].group
      if (g !== null && !ids.has(g)) ctx.addIssue({ code: 'custom', message: `Unknown group "${g}"`, path: ['commands', c, 'group'] })
    }
  })

/** Every custom role ID a chat access setting refers to, for checking they belong to the channel. */
export const referencedRoles = (a: ChatAccess) => new Set([...a.groups.map((g) => g.rule), ...COMMANDS.map((c) => a.commands[c].rule)].flatMap((r) => r.roles))

/** The rule that applies to a command: its group's when it is in one. */
export function ruleFor(access: ChatAccess, command: Command): ChatRule {
  const entry = access.commands[command]
  return access.groups.find((g) => g.id === entry.group)?.rule ?? entry.rule
}

export interface Chatter {
  isBroadcaster: boolean
  badges: string[]
  login: string
  userId: string
}

/** People in each custom role: Twitch usernames typed in, and Twitch IDs of linked dashboard accounts. */
export type RolePeople = Map<string, { logins: Set<string>; twitchIds: Set<string> }>

const BADGES: Record<Exclude<Level, 'everyone'>, string[]> = {
  broadcaster: ['broadcaster'],
  moderator: ['moderator', 'lead_moderator'],
  vip: ['vip'],
  subscriber: ['subscriber', 'founder'],
}

export function allowedBy(r: ChatRule, who: Chatter, people: RolePeople): boolean {
  if (who.isBroadcaster || r.level === 'everyone') return true
  const levels = LEVELS.slice(0, LEVELS.indexOf(r.level) + 1) as Exclude<Level, 'everyone'>[]
  if (levels.some((l) => BADGES[l].some((b) => who.badges.includes(b)))) return true
  return r.roles.some((id) => {
    const p = people.get(id)
    return !!p && (p.logins.has(who.login.toLowerCase()) || p.twitchIds.has(who.userId))
  })
}
