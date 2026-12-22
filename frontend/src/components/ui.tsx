import { clsx, type ClassValue } from 'clsx'
import { Check, type LucideIcon } from 'lucide-react'
import { useId, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react'
import { Link } from 'react-router'
import { twMerge } from 'tailwind-merge'

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs))

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger' }

export function Button({ variant = 'primary', className, ...props }: ButtonProps) {
  return (
    <button
      className={cn(
        'inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-lg px-3.5 text-[13px] font-medium whitespace-nowrap transition-colors',
        'disabled:cursor-not-allowed',
        variant === 'primary' && 'bg-accent text-white shadow-sm shadow-violet-950/50 hover:bg-accent-strong disabled:bg-line disabled:text-muted disabled:shadow-none',
        variant === 'secondary' && 'border border-line-strong bg-panel-2 text-text hover:border-faint hover:bg-line disabled:opacity-50',
        variant === 'ghost' && 'text-muted hover:bg-panel-2 hover:text-text disabled:opacity-50',
        variant === 'danger' && 'border border-line-strong text-red-300 hover:border-red-900 hover:bg-red-500/10 disabled:opacity-50',
        className,
      )}
      {...props}
    />
  )
}

export function Card({
  title,
  description,
  actions,
  children,
  className,
  bodyClassName,
}: {
  title?: ReactNode
  description?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
  bodyClassName?: string
}) {
  return (
    <section className={cn('flex flex-col rounded-xl border border-line bg-panel', className)}>
      {(title || actions) && (
        <header className="flex items-start justify-between gap-4 px-5 pt-4 pb-3">
          <div className="min-w-0">
            {title && <h2 className="text-[15px] font-semibold tracking-tight">{title}</h2>}
            {description && <p className="mt-0.5 text-[13px] text-muted">{description}</p>}
          </div>
          {actions}
        </header>
      )}
      <div className={cn('flex-1 px-5 pb-5', !(title || actions) && 'pt-5', bodyClassName)}>{children}</div>
    </section>
  )
}

const fieldClass =
  'w-full rounded-lg border border-line-strong bg-bg px-3 text-sm text-text placeholder:text-faint transition-colors hover:border-faint focus:border-accent focus:outline-none disabled:opacity-50'

type FieldShell = { label: string; hint?: ReactNode; error?: string }

function Shell({ id, label, hint, error, children }: FieldShell & { id: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[13px] font-medium text-text/90">
        {label}
      </label>
      {children}
      {error ? <p className="text-xs text-red-300">{error}</p> : hint && <p className="text-xs text-muted">{hint}</p>}
    </div>
  )
}

export function TextField({ label, hint, error, className, ...props }: FieldShell & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId()
  return (
    <Shell id={id} label={label} hint={hint} error={error}>
      <input id={id} className={cn(fieldClass, 'h-9 tabular-nums', className)} {...props} />
    </Shell>
  )
}

export function TextArea({ label, hint, error, className, ...props }: FieldShell & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const id = useId()
  return (
    <Shell id={id} label={label} hint={hint} error={error}>
      <textarea id={id} rows={3} className={cn(fieldClass, 'resize-y py-2 leading-relaxed', className)} {...props} />
    </Shell>
  )
}

export function SelectField({ label, hint, error, children, className, ...props }: FieldShell & SelectHTMLAttributes<HTMLSelectElement>) {
  const id = useId()
  return (
    <Shell id={id} label={label} hint={hint} error={error}>
      <select id={id} className={cn(fieldClass, 'h-9', className)} {...props}>
        {children}
      </select>
    </Shell>
  )
}

type Tone = 'neutral' | 'good' | 'warn' | 'bad' | 'accent'

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap',
        tone === 'neutral' && 'border border-line-strong text-muted',
        tone === 'good' && 'bg-emerald-500/15 text-emerald-300',
        tone === 'warn' && 'bg-amber-500/15 text-amber-300',
        tone === 'bad' && 'bg-red-500/15 text-red-300',
        tone === 'accent' && 'bg-violet-500/15 text-violet-300',
      )}
    >
      {children}
    </span>
  )
}

export function Dot({ tone }: { tone: Tone }) {
  return (
    <span
      aria-hidden
      className={cn(
        'size-1.5 rounded-full',
        tone === 'good' && 'bg-emerald-400',
        tone === 'warn' && 'bg-amber-400',
        tone === 'bad' && 'bg-red-400',
        tone === 'neutral' && 'bg-faint',
        tone === 'accent' && 'bg-violet-400',
      )}
    />
  )
}

export function Stat({ label, value, sub, children }: { label: string; value: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="rounded-xl border border-line bg-panel px-5 py-4">
      <p className="text-xs font-medium text-muted">{label}</p>
      <p className="mt-1.5 text-[26px] leading-tight font-semibold tracking-tight tabular-nums">{value}</p>
      {sub && <p className="mt-1 text-xs text-muted tabular-nums">{sub}</p>}
      {children}
    </div>
  )
}

export function CardLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="text-[13px] font-medium text-violet-300 hover:text-violet-200">
      {children}
    </Link>
  )
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'error' | 'success' | 'warn'; children: ReactNode }) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'rounded-lg border px-3.5 py-2.5 text-[13px]',
        tone === 'info' && 'border-line bg-panel-2 text-muted',
        tone === 'error' && 'border-red-500/30 bg-red-500/10 text-red-200',
        tone === 'success' && 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200',
        tone === 'warn' && 'border-amber-500/30 bg-amber-500/10 text-amber-100',
      )}
    >
      {children}
    </div>
  )
}

export function EmptyState({ icon: Icon, title, children, action }: { icon: LucideIcon; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
      <div className="grid size-10 place-items-center rounded-full border border-line-strong bg-panel-2 text-muted">
        <Icon size={18} />
      </div>
      <p className="mt-3 text-sm font-medium">{title}</p>
      {children && <p className="mt-1 max-w-sm text-[13px] text-muted">{children}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  )
}

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-sm text-muted">{description}</p>}
      </div>
      {actions}
    </div>
  )
}

/** Header indicator so people can always tell whether their edits are saved. */
export function SavedStatus({ dirty, saving }: { dirty: boolean; saving: boolean }) {
  if (saving) return <span className="text-[13px] text-muted">Saving…</span>
  if (dirty) return <span className="flex items-center gap-2 text-[13px] text-amber-300"><Dot tone="warn" /> Unsaved changes</span>
  return <span className="flex items-center gap-1.5 text-[13px] text-muted"><Check size={14} className="text-emerald-400" /> All changes saved</span>
}

/** Sticky bar that appears while a page has unsaved changes. */
export function SaveBar({ dirty, saving, onSave, onReset, message }: { dirty: boolean; saving: boolean; onSave: () => void; onReset: () => void; message?: ReactNode }) {
  if (!dirty && !message) return null
  return (
    <div className="sticky bottom-4 z-20 mt-6 flex items-center justify-between gap-4 rounded-xl border border-line-strong bg-panel-2/95 px-4 py-3 shadow-xl shadow-black/40 backdrop-blur">
      <p className="text-[13px] text-muted">{message ?? 'You have unsaved changes.'}</p>
      {dirty && (
        <div className="flex gap-2">
          <Button variant="ghost" onClick={onReset} disabled={saving}>
            Discard
          </Button>
          <Button onClick={onSave} disabled={saving}>
            {saving ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      )}
    </div>
  )
}

/** An on/off switch. The label is for screen readers when no visible label sits beside it. */
export function Switch({ checked, onChange, disabled, label }: { checked: boolean; onChange: (next: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'border-accent bg-accent' : 'border-line-strong bg-panel-2 hover:border-faint',
      )}
    >
      <span className={cn('inline-block size-4.5 rounded-full bg-white shadow transition-transform', checked ? 'translate-x-[22px]' : 'translate-x-[3px]')} />
    </button>
  )
}
