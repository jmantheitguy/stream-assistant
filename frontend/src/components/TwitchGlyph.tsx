/** Twitch's logo mark (from Simple Icons, CC0), for Twitch sign-in buttons. */
export default function TwitchGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z" />
    </svg>
  )
}

/** Messages for the ?error= codes Better Auth adds when a Twitch sign-in or link fails. */
export function twitchError(code: string): string {
  switch (code) {
    case 'account_not_linked':
    case 'signup_disabled':
      return 'No Stream Assistant account is linked to that Twitch account. Sign in with your email, then link Twitch from your Account page.'
    case 'account_already_linked_to_different_user':
      return 'That Twitch account is already linked to another Stream Assistant account.'
    case 'access_denied':
      return 'Twitch sign-in was cancelled.'
    default:
      return 'Twitch sign-in didn’t finish. Try again.'
  }
}
