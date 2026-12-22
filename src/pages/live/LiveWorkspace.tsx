/* =============================================================================
 * src/pages/live/LiveWorkspace.tsx
 *
 * The screens that run on the REAL backend (shown only when the app is connected
 * to the API; demo mode keeps its sample screens). One file on purpose:
 *
 *   LiveProjectsPage   projects you can see, and creating a project
 *   LiveProjectPage    one project: people, escrow, milestones and the whole
 *                      work -> evidence -> verify -> approve & pay workflow
 *   LiveWalletPage     wallet balance, adding money, withdrawing, activity
 *   LiveLedgerPage     admin: are the books balanced, recent money movements,
 *                      payouts to mark as paid
 *
 * Which buttons a person sees depends on how they relate to the project
 * (owner, contractor, project manager, admin); the server enforces the same rules.
 * ========================================================================== */

import { useEffect, useRef, useState, type DependencyList, type FormEvent, type ReactNode } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  ArrowRight,
  BadgeCheck,
  Banknote,
  Bell,
  CheckCircle2,
  ClipboardCheck,
  FileText,
  FolderKanban,
  Landmark,
  Plus,
  ShieldCheck,
  Upload,
  UserPlus,
  Wallet,
  X,
  XCircle,
} from 'lucide-react'

import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { Modal } from '@/components/ui/Modal'
import { FormField, SelectField, TextAreaField } from '@/components/forms/FormField'
import { NOTIFICATIONS_CHANGED } from '@/components/feedback/NotificationBell'
import { MetricChart, type MetricChartSpec } from '@/components/charts/MetricChart'
import { StatCard } from '@/components/ui/StatCard'
import { roleHomePath } from '@/config/roleUi'
import { useAuth } from '@/context/AuthContext'
import { toast } from '@/context/ToastContext'
import { ApiError, apiClient, errorMessage, formatKobo, nairaToKobo } from '@/lib/api'

/* ------------------------------------------------------------------ types */

interface Person {
  id: string
  fullName: string
  company: string | null
}

interface DirectoryPerson extends Person {
  country?: string
  role: string
  professionalType: string | null
  verificationStatus: string
  trustScore: number
}

interface Project {
  id: string
  ownerId: string
  name: string
  description: string | null
  location: string | null
  stage: string
  status: string
  budgetKobo: number | null
  contractorId: string | null
  pmId: string | null
  milestoneCount?: number
  totalKobo?: number
  approvedKobo?: number
  relations?: string[]
}

type MilestoneStatus = 'pending' | 'in_progress' | 'submitted' | 'under_review' | 'approved' | 'rejected' | 'disputed'

interface Milestone {
  id: string
  position: number
  title: string
  description: string | null
  amountKobo: number
  dueDate: string | null
  status: MilestoneStatus
  rejectedReason: string | null
}

interface Evidence {
  id: string
  kind: string
  title: string
  note: string | null
  fileName: string | null
  fileSize: number | null
  fileUrl: string | null
  status: 'submitted' | 'verified' | 'rejected'
  reviewNote: string | null
}

interface Escrow {
  balanceKobo: number
  fundedKobo: number
  releasedKobo: number
  refundedKobo: number
  plannedKobo: number
  approvedKobo: number
  shortfallKobo: number
}

interface Activity {
  id: number
  amountKobo: number
  kind: string
  description: string | null
  createdAt: string
}

interface Payment {
  id: string
  /** Who takes the payment: "paystack" for real money, "mock" for test mode. */
  provider?: string
  reference: string
  amountKobo: number
  status: 'pending' | 'succeeded' | 'failed'
  createdAt: string
}

interface Payout {
  id: string
  userId: string
  amountKobo: number
  bankName: string
  accountLast4: string
  accountName: string
  status: 'pending' | 'paid' | 'failed'
  /** Saved with Paystack, so an admin can send it from the app. */
  viaProvider?: boolean
  /** Handed to Paystack; waiting for the bank. */
  processing?: boolean
  createdAt: string
}

/* ---------------------------------------------------------------- helpers */

/** Loads data, keeps the old data on screen while reloading, and exposes reload(). */
function useLoad<T>(load: () => Promise<T>, deps: DependencyList) {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true })
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let alive = true
    setState((s) => ({ ...s, loading: true, error: null }))
    load()
      .then((data) => alive && setState({ data, error: null, loading: false }))
      .catch((error) => alive && setState((s) => ({ ...s, error: errorMessage(error), loading: false })))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick])

  return { ...state, reload: () => setTick((n) => n + 1) }
}

/** Runs one action at a time, tells the person what happened, and reports whether it worked. */
function useAction() {
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<unknown>, success?: string): Promise<boolean> => {
    setBusy(true)
    try {
      await fn()
      if (success) toast.success(success)
      return true
    } catch (error) {
      toast.error('That did not work', errorMessage(error))
      return false
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
}

function usePaths() {
  const { pathname } = useLocation()
  const { role } = useAuth()
  const base = pathname.split('/').slice(0, 3).join('/') // e.g. /app/contractor
  const worker = role === 'contractor' || role === 'professional'
  const earner = role === 'contractor' || role === 'professional' || role === 'market_place'
  return {
    base,
    projects: worker ? `${base}/work` : `${base}/projects`,
    wallet: earner ? `${base}/payments` : `${base}/escrow`,
  }
}

const MILESTONE_STATUS: Record<MilestoneStatus, { label: string; tone: 'neutral' | 'amber' | 'teal' | 'brick' }> = {
  pending: { label: 'Not started', tone: 'neutral' },
  in_progress: { label: 'In progress', tone: 'amber' },
  submitted: { label: 'Awaiting verification', tone: 'amber' },
  under_review: { label: 'Awaiting client approval', tone: 'amber' },
  approved: { label: 'Approved and paid', tone: 'teal' },
  rejected: { label: 'Sent back', tone: 'brick' },
  disputed: { label: 'Disputed', tone: 'brick' },
}

const shortDate = (value: string) => new Date(value).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })

function Panel({ title, action, children }: { title?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-line bg-white p-5 shadow-sm">
      {(title || action) && (
        <div className="mb-4 flex items-center justify-between gap-3">
          {title && <h2 className="text-sm font-semibold text-ink">{title}</h2>}
          {action}
        </div>
      )}
      {children}
    </section>
  )
}

function Stat({ label, value, tone = 'ink' }: { label: string; value: string; tone?: 'ink' | 'teal' | 'brick' }) {
  const color = tone === 'teal' ? 'text-teal' : tone === 'brick' ? 'text-brick' : 'text-ink'
  return (
    <div className="rounded-xl border border-line bg-paper px-4 py-3">
      <dd className={`text-lg font-semibold ${color}`}>{value}</dd>
      <dt className="mt-0.5 text-[11px] font-medium text-ink/45">{label}</dt>
    </div>
  )
}

function LoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="rounded-2xl border border-brick/20 bg-brick/5 p-6 text-center">
      <p className="text-sm font-semibold text-ink">We could not load this.</p>
      <p className="mt-1 text-sm text-ink/55">{message}</p>
      <Button size="sm" variant="secondary" className="mt-4" onClick={onRetry}>
        Try again
      </Button>
    </div>
  )
}

const Loading = ({ what = 'Loading…' }: { what?: string }) => (
  <div role="status" className="py-16 text-center text-sm text-ink/45">
    {what}
  </div>
)

/** Modal that asks for a reason (rejecting, sending back). */
function ReasonModal({ title, label, confirm, onClose, onSubmit, minLength = 3, placeholder = 'Be specific so they can fix it.' }: { title: string; label: string; confirm: string; onClose: () => void; onSubmit: (reason: string) => Promise<boolean>; minLength?: number; placeholder?: string }) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const valid = reason.trim().length >= minLength
  return (
    <Modal title={title} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={async (event) => {
          event.preventDefault()
          if (!valid) return
          setBusy(true)
          if (await onSubmit(reason.trim())) onClose()
          setBusy(false)
        }}
      >
        <TextAreaField label={label} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={placeholder} autoFocus />
        <div className="flex justify-end gap-3">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={!valid || busy}>
            {busy ? 'Sending…' : confirm}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/* =============================================================================
 * PROJECTS LIST
 * ========================================================================== */

export function LiveProjectsPage() {
  const { role } = useAuth()
  const paths = usePaths()
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  const canCreate = role === 'client' || role === 'diaspora_client'
  const [creating, setCreating] = useState(canCreate && (pathname.endsWith('/new') || search.includes('new=1')))

  const { data, error, loading, reload } = useLoad(() => apiClient.get<{ projects: Project[] }>('/projects', { params: { limit: 50 } }), [])
  const projects = data?.projects ?? []

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-ink/55">
          {loading && !data ? 'Loading projects…' : `${projects.length} project${projects.length === 1 ? '' : 's'}`}
        </p>
        {canCreate && (
          <Button icon={<Plus className="h-4 w-4" />} onClick={() => setCreating(true)}>
            New project
          </Button>
        )}
      </div>

      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && !error && <Loading />}

      {data && projects.length === 0 && (
        <EmptyState
          icon={FolderKanban}
          title={canCreate ? 'Start your first project' : 'No projects yet'}
          description={
            canCreate
              ? 'Create a project, add its milestones, fund the escrow and invite a contractor.'
              : role === 'contractor'
                ? 'Projects appear here once a client assigns you to them.'
                : 'Projects you are part of will appear here.'
          }
          action={canCreate ? <Button onClick={() => setCreating(true)}>Create a project</Button> : undefined}
        />
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {projects.map((project) => {
          const total = project.totalKobo ?? 0
          const percent = total > 0 ? Math.round(((project.approvedKobo ?? 0) / total) * 100) : 0
          return (
            <Link key={project.id} to={`${paths.projects}/${project.id}`} className="group rounded-2xl border border-line bg-white p-5 shadow-sm transition hover:shadow-md">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate text-base font-semibold text-ink">{project.name}</h3>
                  <p className="mt-0.5 text-sm text-ink/50">{project.location || 'No location yet'}</p>
                </div>
                <Badge tone={project.status === 'active' ? 'teal' : 'neutral'}>{project.status.replace('_', ' ')}</Badge>
              </div>
              <div className="mt-4 flex items-center justify-between text-xs text-ink/55">
                <span>
                  {project.milestoneCount ?? 0} milestone{project.milestoneCount === 1 ? '' : 's'} · {percent}% paid
                </span>
                <span className="font-semibold text-ink/70">{project.budgetKobo !== null ? formatKobo(project.budgetKobo) : 'No budget set'}</span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-ink/[0.06]" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label="Share of milestones paid">
                <div className="h-full rounded-full bg-teal" style={{ width: `${percent}%` }} />
              </div>
              <span className="mt-4 inline-flex items-center gap-1 text-xs font-semibold text-ink/60 transition group-hover:text-ink">
                Open project <ArrowRight className="h-3.5 w-3.5" />
              </span>
            </Link>
          )
        })}
      </div>

      {creating && (
        <CreateProjectModal
          onClose={() => {
            setCreating(false)
            if (pathname.endsWith('/new')) navigate(paths.projects, { replace: true })
          }}
          onCreated={(id) => navigate(`${paths.projects}/${id}`)}
        />
      )}
    </div>
  )
}

function CreateProjectModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState('')
  const [location, setLocation] = useState('')
  const [budget, setBudget] = useState('')
  const [stage, setStage] = useState('idea')
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()

  const nameError = name.trim().length >= 2 ? undefined : 'Give the project a name.'
  const budgetKobo = budget.trim() ? nairaToKobo(budget) : undefined
  const budgetError = budget.trim() && !(budgetKobo! > 0) ? 'Enter a budget in naira, or leave it blank.' : undefined

  return (
    <Modal title="New project" subtitle="You can change all of this later." onClose={onClose}>
      <form
        className="space-y-4"
        noValidate
        onSubmit={async (event: FormEvent) => {
          event.preventDefault()
          setTouched(true)
          if (nameError || budgetError) return
          let id = ''
          const ok = await run(async () => {
            const res = await apiClient.post<{ project: Project }>('/projects', {
              name: name.trim(),
              location: location.trim() || undefined,
              budgetKobo,
              stage,
            })
            id = res.project.id
          }, 'Project created')
          if (ok) onCreated(id)
        }}
      >
        <FormField label="Project name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Maitama duplex" error={touched ? nameError : undefined} autoFocus />
        <FormField label="Location" value={location} onChange={(e) => setLocation(e.target.value)} placeholder="e.g. Maitama, Abuja" />
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Budget (₦)" value={budget} onChange={(e) => setBudget(e.target.value)} inputMode="decimal" placeholder="50,000,000" error={touched ? budgetError : undefined} />
          <SelectField label="Stage" value={stage} onChange={(e) => setStage(e.target.value)}>
            {['idea', 'design', 'construction', 'finishing'].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </SelectField>
        </div>
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? 'Creating…' : 'Create project'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/* =============================================================================
 * ONE PROJECT
 * ========================================================================== */

interface ProjectResponse {
  project: Project
  people: { owner: Person | null; contractor: Person | null; pm: Person | null }
  milestones: Milestone[]
}

export function LiveProjectPage() {
  const { projectId = '' } = useParams()
  const paths = usePaths()
  const [fundOpen, setFundOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [picking, setPicking] = useState<'contractor' | 'pm' | null>(null)

  const { data, error, loading, reload } = useLoad(() => apiClient.get<ProjectResponse>(`/projects/${projectId}`), [projectId])
  const relations = data?.project.relations ?? []
  const isOwner = relations.includes('owner')
  const isAdmin = relations.includes('admin')
  const canSeeMoney = relations.some((r) => ['owner', 'contractor', 'pm', 'admin'].includes(r))

  const escrow = useLoad(
    () => (canSeeMoney ? apiClient.get<{ escrow: Escrow }>(`/projects/${projectId}/escrow`).then((r) => r.escrow) : Promise.resolve(null)),
    [projectId, canSeeMoney],
  )
  const refreshAll = () => {
    reload()
    escrow.reload()
  }

  if (error && !data) {
    return (
      <div className="space-y-4">
        <Link to={paths.projects} className="text-sm font-semibold text-ink/55 hover:text-ink">
          ← All projects
        </Link>
        <LoadError message={error} onRetry={reload} />
      </div>
    )
  }
  if (!data) return <Loading what={loading ? 'Loading project…' : ''} />

  const { project, people, milestones } = data
  const planned = milestones.reduce((sum, m) => sum + m.amountKobo, 0)

  return (
    <div className="space-y-5">
      <Link to={paths.projects} className="text-sm font-semibold text-ink/55 hover:text-ink">
        ← All projects
      </Link>

      <Panel>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-semibold text-ink">{project.name}</h2>
            <p className="mt-1 text-sm text-ink/55">{project.location || 'No location yet'}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Badge tone={project.status === 'active' ? 'teal' : 'neutral'}>{project.status.replace('_', ' ')}</Badge>
            <Badge tone="neutral">{project.stage}</Badge>
          </div>
        </div>

        <dl className="mt-5 grid gap-3 sm:grid-cols-3">
          <Stat label="Budget" value={project.budgetKobo !== null ? formatKobo(project.budgetKobo) : 'Not set'} />
          <Stat label="Planned in milestones" value={formatKobo(planned)} />
          <Stat label="Paid out so far" value={formatKobo(milestones.filter((m) => m.status === 'approved').reduce((s, m) => s + m.amountKobo, 0))} tone="teal" />
        </dl>

        <div className="mt-5 grid gap-3 border-t border-line pt-5 sm:grid-cols-3">
          <PersonRow label="Client" person={people.owner} />
          <PersonRow
            label="Contractor"
            person={people.contractor}
            action={(isOwner || isAdmin) && <Button size="sm" variant="secondary" icon={<UserPlus className="h-3.5 w-3.5" />} onClick={() => setPicking('contractor')}>{people.contractor ? 'Change' : 'Assign'}</Button>}
          />
          <PersonRow
            label="Project manager"
            person={people.pm}
            action={isAdmin && <Button size="sm" variant="secondary" icon={<UserPlus className="h-3.5 w-3.5" />} onClick={() => setPicking('pm')}>{people.pm ? 'Change' : 'Assign'}</Button>}
          />
        </div>
      </Panel>

      {canSeeMoney && (
        <Panel
          title="Escrow"
          action={
            isOwner && (
              <Button size="sm" icon={<Banknote className="h-4 w-4" />} onClick={() => setFundOpen(true)}>
                Fund escrow
              </Button>
            )
          }
        >
          {escrow.data ? (
            <>
              <dl className="grid gap-3 sm:grid-cols-4">
                <Stat label="Held in escrow" value={formatKobo(escrow.data.balanceKobo)} tone="teal" />
                <Stat label="Funded in total" value={formatKobo(escrow.data.fundedKobo)} />
                <Stat label="Released to contractor" value={formatKobo(escrow.data.releasedKobo)} />
                <Stat label="Still to cover" value={formatKobo(escrow.data.shortfallKobo)} tone={escrow.data.shortfallKobo > 0 ? 'brick' : 'ink'} />
              </dl>
              <p className="mt-3 text-xs text-ink/50">
                Money in escrow is released to the contractor only when you approve a milestone that the project manager has verified.
                {escrow.data.shortfallKobo > 0 && ` Add ${formatKobo(escrow.data.shortfallKobo)} so every unpaid milestone is covered.`}
              </p>
            </>
          ) : (
            <Loading />
          )}
        </Panel>
      )}

      <Panel
        title={`Milestones (${milestones.length})`}
        action={
          (isOwner || isAdmin) && (
            <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={() => setAdding(true)}>
              Add milestone
            </Button>
          )
        }
      >
        {milestones.length === 0 ? (
          <p className="py-6 text-center text-sm text-ink/50">
            {isOwner ? 'Break the project into milestones. Each one is paid when its work is verified and you approve it.' : 'No milestones yet.'}
          </p>
        ) : (
          <div className="space-y-3">
            {milestones.map((milestone) => (
              <MilestoneCard
                key={milestone.id}
                milestone={milestone}
                projectId={projectId}
                relations={relations}
                escrow={escrow.data ?? null}
                onChanged={refreshAll}
                onFund={() => setFundOpen(true)}
              />
            ))}
          </div>
        )}
      </Panel>

      {fundOpen && <FundEscrowModal projectId={project.id} shortfallKobo={escrow.data?.shortfallKobo ?? 0} onClose={() => setFundOpen(false)} onDone={refreshAll} />}
      {adding && <AddMilestoneModal projectId={project.id} onClose={() => setAdding(false)} onDone={refreshAll} />}
      {picking && <PickPersonModal kind={picking} onClose={() => setPicking(null)} onPick={async (id) => {
        const ok = await apiClient
          .put(`/projects/${project.id}/${picking === 'pm' ? 'pm' : 'contractor'}`, picking === 'pm' ? { pmId: id } : { contractorId: id })
          .then(() => true)
          .catch((e) => (toast.error('Could not assign', errorMessage(e)), false))
        if (ok) {
          toast.success(picking === 'pm' ? 'Project manager assigned' : 'Contractor assigned')
          setPicking(null)
          refreshAll()
        }
      }} />}
    </div>
  )
}

function PersonRow({ label, person, action }: { label: string; person: Person | null; action?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-ink/40">{label}</p>
        <p className="mt-0.5 truncate text-sm font-semibold text-ink">{person ? person.fullName : 'Not assigned'}</p>
        {person?.company && <p className="truncate text-xs text-ink/50">{person.company}</p>}
      </div>
      {action || null}
    </div>
  )
}

/* ---------------------------------------------------------------- modals */

function PickPersonModal({ kind, onClose, onPick }: { kind: 'contractor' | 'pm'; onClose: () => void; onPick: (id: string) => Promise<void> }) {
  const [query, setQuery] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const { data, error, loading } = useLoad(async () => {
    if (kind === 'pm') {
      const res = await apiClient.get<{ users: { id: string; fullName: string; email: string }[] }>('/admin/users', { params: { role: 'project_manager', q: query, limit: 25 } })
      return res.users.map((u): DirectoryPerson => ({ id: u.id, fullName: u.fullName, company: u.email, role: 'project_manager', professionalType: null, verificationStatus: 'verified', trustScore: 0 }))
    }
    const res = await apiClient.get<{ people: DirectoryPerson[] }>('/directory', { params: { role: 'contractor', q: query, limit: 25 } })
    return res.people
  }, [kind, query])

  return (
    <Modal title={kind === 'pm' ? 'Assign a project manager' : 'Assign a contractor'} subtitle={kind === 'pm' ? 'Project managers verify the work before payment.' : 'Verified contractors with the highest trust scores are listed first.'} onClose={onClose}>
      <FormField label="Search by name" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Start typing…" autoFocus />
      <div className="mt-4 max-h-80 space-y-2 overflow-y-auto">
        {error && <p className="text-sm text-brick">{error}</p>}
        {loading && !data && <Loading />}
        {data && data.length === 0 && <p className="py-6 text-center text-sm text-ink/50">No one found.</p>}
        {data?.map((person) => (
          <button
            key={person.id}
            type="button"
            disabled={busyId !== null}
            onClick={async () => {
              setBusyId(person.id)
              await onPick(person.id)
              setBusyId(null)
            }}
            className="flex w-full items-center justify-between gap-3 rounded-xl border border-line p-3 text-left transition hover:bg-paper disabled:opacity-60"
          >
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-sm font-semibold text-ink">
                {person.fullName}
                {person.verificationStatus === 'verified' && <BadgeCheck className="h-4 w-4 text-teal" aria-label="Verified" />}
              </span>
              <span className="block truncate text-xs text-ink/50">{person.company ?? person.country}</span>
            </span>
            {kind !== 'pm' && <span className="shrink-0 text-xs font-semibold text-ink/55">Trust {person.trustScore}</span>}
          </button>
        ))}
      </div>
    </Modal>
  )
}

function AddMilestoneModal({ projectId, onClose, onDone }: { projectId: string; onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState('')
  const [amount, setAmount] = useState('')
  const [due, setDue] = useState('')
  const [description, setDescription] = useState('')
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()
  const amountKobo = nairaToKobo(amount)
  const titleError = title.trim().length >= 2 ? undefined : 'Name the milestone.'
  const amountError = amountKobo > 0 ? undefined : 'Enter the amount to pay for this milestone.'

  return (
    <Modal title="Add a milestone" subtitle="Paid from escrow once the work is verified and you approve it." onClose={onClose}>
      <form
        className="space-y-4"
        noValidate
        onSubmit={async (event) => {
          event.preventDefault()
          setTouched(true)
          if (titleError || amountError) return
          const ok = await run(
            () => apiClient.post(`/projects/${projectId}/milestones`, { title: title.trim(), amountKobo, dueDate: due || undefined, description: description.trim() || undefined }),
            'Milestone added',
          )
          if (ok) {
            onDone()
            onClose()
          }
        }}
      >
        <FormField label="Milestone" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Foundation and slab" error={touched ? titleError : undefined} autoFocus />
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Amount (₦)" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="10,000,000" error={touched ? amountError : undefined} />
          <FormField label="Due date (optional)" type="date" value={due} onChange={(e) => setDue(e.target.value)} />
        </div>
        <TextAreaField label="What is included (optional)" value={description} onChange={(e) => setDescription(e.target.value)} />
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? 'Adding…' : 'Add milestone'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function FundEscrowModal({ projectId, shortfallKobo, onClose, onDone }: { projectId: string; shortfallKobo: number; onClose: () => void; onDone: () => void }) {
  const paths = usePaths()
  const [amount, setAmount] = useState(shortfallKobo > 0 ? String(shortfallKobo / 100) : '')
  const [problem, setProblem] = useState<string | null>(null)
  const wallet = useLoad(() => apiClient.get<{ balanceKobo: number }>('/wallet').then((r) => r.balanceKobo), [])
  const [busy, setBusy] = useState(false)
  const amountKobo = nairaToKobo(amount)
  // One key per opening of this window: a double click or a retry can never move the money twice.
  const idempotencyKey = useRef(crypto.randomUUID())

  return (
    <Modal title="Fund escrow" subtitle="Moves money from your wallet into this project's escrow." onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={async (event) => {
          event.preventDefault()
          setProblem(null)
          if (!(amountKobo > 0)) return setProblem('Enter an amount.')
          setBusy(true)
          try {
            await apiClient.post(`/projects/${projectId}/escrow/fund`, { amountKobo }, { headers: { 'Idempotency-Key': idempotencyKey.current } })
            toast.success('Escrow funded', formatKobo(amountKobo))
            onDone()
            onClose()
          } catch (error) {
            setProblem(error instanceof ApiError && error.code === 'insufficient_funds' ? 'Your wallet does not have enough money. Add money to your wallet first.' : errorMessage(error))
          } finally {
            setBusy(false)
          }
        }}
      >
        <p className="rounded-xl bg-paper px-4 py-3 text-sm text-ink/70">
          Wallet balance: <strong className="text-ink">{wallet.data !== null ? formatKobo(wallet.data) : '…'}</strong>{' '}
          <Link to={paths.wallet} className="ml-1 font-semibold text-teal underline-offset-2 hover:underline" onClick={onClose}>
            Add money
          </Link>
        </p>
        <FormField label="Amount to put in escrow (₦)" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" error={problem ?? undefined} autoFocus />
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            Fund escrow
          </Button>
        </div>
      </form>
    </Modal>
  )
}

const FILE_ACCEPT: Record<string, string> = { photo: 'image/jpeg,image/png,image/webp', video: 'video/mp4,video/quicktime', document: 'application/pdf', note: '' }
const MAX_FILE = 15 * 1024 * 1024

function AddEvidenceModal({ milestoneId, onClose, onDone }: { milestoneId: string; onClose: () => void; onDone: () => void }) {
  const [kind, setKind] = useState('photo')
  const [title, setTitle] = useState('')
  const [note, setNote] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()
  const titleError = title.trim().length >= 2 ? undefined : 'Describe what this shows.'

  return (
    <Modal title="Add evidence" subtitle="Show the work that was done. The project manager checks it before the milestone can be paid." onClose={onClose}>
      <form
        className="space-y-4"
        noValidate
        onSubmit={async (event) => {
          event.preventDefault()
          setTouched(true)
          setProblem(null)
          if (titleError) return
          if (file && file.size > MAX_FILE) return setProblem('That file is larger than 15 MB.')
          if (kind !== 'note' && !file) return setProblem('Choose the file to upload, or pick "Note" for text only.')

          const ok = await run(async () => {
            const created = await apiClient.post<{ evidence: { id: string } }>(`/milestones/${milestoneId}/evidence`, {
              kind,
              title: title.trim(),
              note: note.trim() || undefined,
              fileName: file?.name,
            })
            if (file && kind !== 'note') await apiClient.putFile(`/evidence/${created.evidence.id}/file`, file)
          }, 'Evidence added')
          if (ok) {
            onDone()
            onClose()
          }
        }}
      >
        <SelectField
          label="Type"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value)
            setFile(null)
          }}
        >
          <option value="photo">Photo</option>
          <option value="video">Video</option>
          <option value="document">Document (PDF)</option>
          <option value="note">Note (text only)</option>
        </SelectField>
        <FormField label="What does this show?" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Slab poured and cured" error={touched ? titleError : undefined} autoFocus />
        <TextAreaField label="Notes (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        {kind !== 'note' && (
          <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-dashed border-line p-4 text-sm text-ink/60 transition hover:bg-paper">
            <Upload className="h-4 w-4 shrink-0" />
            <span className="min-w-0 truncate">{file ? file.name : 'Choose a file (up to 15 MB)'}</span>
            <input type="file" accept={FILE_ACCEPT[kind]} className="sr-only" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
        )}
        {problem && <p role="alert" className="text-sm text-brick">{problem}</p>}
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? 'Uploading…' : 'Add evidence'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/* ------------------------------------------------------- milestone + actions */

function MilestoneCard({
  milestone,
  projectId,
  relations,
  escrow,
  onChanged,
  onFund,
}: {
  milestone: Milestone
  projectId: string
  relations: string[]
  escrow: Escrow | null
  onChanged: () => void
  onFund: () => void
}) {
  const isOwner = relations.includes('owner')
  const isAdmin = relations.includes('admin')
  const isContractor = relations.includes('contractor') || isAdmin
  const isReviewer = relations.includes('pm') || isAdmin
  const status = MILESTONE_STATUS[milestone.status]
  const { busy, run } = useAction()
  const [evidenceOpen, setEvidenceOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [reasonFor, setReasonFor] = useState<null | { evidenceId?: string }>(null)
  const [fundHint, setFundHint] = useState<string | null>(null)
  const [disputing, setDisputing] = useState(false)
  const paths = usePaths()
  const canDispute = (isOwner || relations.includes('contractor')) && ['submitted', 'under_review', 'rejected'].includes(milestone.status)
  // A disputed milestone points to its dispute, and says how it ended once it is decided.
  const caseFile = useLoad(
    () => (milestone.status === 'disputed' ? apiClient.get<{ disputes: DisputeSummary[] }>(`/projects/${projectId}/disputes`).then((r) => r.disputes.find((d) => d.milestoneId === milestone.id) ?? null) : Promise.resolve(null)),
    [milestone.id, milestone.status, projectId],
  )

  const showEvidence = milestone.status !== 'pending'
  const evidence = useLoad(
    () => (showEvidence ? apiClient.get<{ evidence: Evidence[] }>(`/milestones/${milestone.id}/evidence`).then((r) => r.evidence) : Promise.resolve([] as Evidence[])),
    [milestone.id, milestone.status, showEvidence],
  )
  const items = evidence.data ?? []
  const usable = items.filter((e) => e.status !== 'rejected')
  const verified = items.filter((e) => e.status === 'verified')

  const post = (path: string, body?: unknown, success?: string) =>
    run(async () => {
      await apiClient.post(path, body)
      onChanged()
      evidence.reload()
    }, success)

  const approve = async () => {
    setFundHint(null)
    try {
      const res = await apiClient.post<{ release: { paidKobo: number } }>(`/milestones/${milestone.id}/approve`)
      toast.success('Milestone approved and paid', `${formatKobo(res.release.paidKobo)} went to the contractor.`)
      onChanged()
    } catch (error) {
      if (error instanceof ApiError && error.code === 'escrow_underfunded') {
        const shortfall = (error.details as { shortfallKobo?: number } | undefined)?.shortfallKobo ?? 0
        setFundHint(`The escrow is short by ${formatKobo(shortfall)}. Fund it, then approve again.`)
      } else {
        toast.error('Could not approve', errorMessage(error))
      }
    }
  }

  const openFile = async (item: Evidence) => {
    try {
      const blob = await apiClient.get<Blob>(`/evidence/${item.id}/file`, { responseType: 'blob' })
      window.open(URL.createObjectURL(blob), '_blank', 'noopener')
    } catch (error) {
      toast.error('Could not open the file', errorMessage(error))
    }
  }

  return (
    <article className="rounded-xl border border-line p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-ink/40">Milestone {milestone.position}</p>
          <h3 className="text-sm font-semibold text-ink">{milestone.title}</h3>
          {milestone.description && <p className="mt-0.5 text-xs text-ink/55">{milestone.description}</p>}
        </div>
        <div className="text-right">
          <p className="text-sm font-semibold text-ink">{formatKobo(milestone.amountKobo)}</p>
          <div className="mt-1">
            <Badge tone={status.tone} dot>
              {status.label}
            </Badge>
          </div>
        </div>
      </div>

      {milestone.dueDate && <p className="mt-2 text-xs text-ink/45">Due {shortDate(milestone.dueDate)}</p>}
      {milestone.status === 'rejected' && milestone.rejectedReason && (
        <p className="mt-3 rounded-lg bg-brick/5 px-3 py-2 text-xs text-brick">
          <strong>Sent back:</strong> {milestone.rejectedReason}
        </p>
      )}

      {/* Evidence */}
      {showEvidence && (
        <div className="mt-3">
          <button type="button" onClick={() => setEvidenceOpen((open) => !open)} aria-expanded={evidenceOpen} className="text-xs font-semibold text-ink/60 hover:text-ink">
            {evidenceOpen ? 'Hide' : 'Show'} evidence ({items.length})
          </button>
          {evidenceOpen && (
            <ul className="mt-2 space-y-2">
              {items.length === 0 && <li className="text-xs text-ink/45">No evidence yet.</li>}
              {items.map((item) => (
                <li key={item.id} className="rounded-lg bg-paper px-3 py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-ink">
                      <FileText className="h-4 w-4 shrink-0 text-ink/40" />
                      <span className="truncate">{item.title}</span>
                    </span>
                    <Badge tone={item.status === 'verified' ? 'teal' : item.status === 'rejected' ? 'brick' : 'amber'}>{item.status}</Badge>
                  </div>
                  {item.note && <p className="mt-1 text-xs text-ink/55">{item.note}</p>}
                  {item.reviewNote && <p className="mt-1 text-xs text-brick">Reviewer: {item.reviewNote}</p>}
                  <div className="mt-2 flex flex-wrap gap-2">
                    {item.fileUrl && (
                      <Button size="sm" variant="secondary" onClick={() => openFile(item)}>
                        View file
                      </Button>
                    )}
                    {isReviewer && milestone.status === 'submitted' && item.status === 'submitted' && (
                      <>
                        <Button size="sm" icon={<CheckCircle2 className="h-3.5 w-3.5" />} disabled={busy} onClick={() => run(async () => { await apiClient.patch(`/evidence/${item.id}/review`, { status: 'verified' }); evidence.reload() }, 'Evidence verified')}>
                          Verify
                        </Button>
                        <Button size="sm" variant="danger" disabled={busy} onClick={() => setReasonFor({ evidenceId: item.id })}>
                          Reject
                        </Button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {fundHint && (
        <p role="alert" className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-brick/5 px-3 py-2 text-xs text-brick">
          {fundHint}
          <button type="button" onClick={onFund} className="font-semibold underline underline-offset-2">
            Fund escrow
          </button>
        </p>
      )}

      {/* Actions for this person at this stage */}
      <div className="mt-4 flex flex-wrap gap-2">
        {isContractor && milestone.status === 'pending' && (
          <Button size="sm" disabled={busy} onClick={() => post(`/milestones/${milestone.id}/start`, undefined, 'Work started')}>
            Start work
          </Button>
        )}
        {isContractor && (milestone.status === 'in_progress' || milestone.status === 'rejected') && (
          <>
            <Button size="sm" variant="secondary" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => setAdding(true)}>
              Add evidence
            </Button>
            <Button size="sm" disabled={busy || usable.length === 0} title={usable.length === 0 ? 'Add evidence first' : undefined} onClick={() => post(`/milestones/${milestone.id}/submit`, undefined, 'Submitted for verification')}>
              Submit for verification
            </Button>
          </>
        )}
        {isReviewer && milestone.status === 'submitted' && (
          <>
            <Button size="sm" icon={<ShieldCheck className="h-3.5 w-3.5" />} disabled={busy || verified.length === 0} title={verified.length === 0 ? 'Verify at least one piece of evidence first' : undefined} onClick={() => post(`/milestones/${milestone.id}/verify`, undefined, 'Milestone verified. The client can now approve it.')}>
              Verify milestone
            </Button>
            <Button size="sm" variant="danger" icon={<XCircle className="h-3.5 w-3.5" />} disabled={busy} onClick={() => setReasonFor({})}>
              Send back
            </Button>
          </>
        )}
        {(isOwner || isAdmin) && milestone.status === 'under_review' && (
          <>
            <Button size="sm" icon={<ClipboardCheck className="h-3.5 w-3.5" />} disabled={busy} onClick={approve}>
              Approve and pay {formatKobo(milestone.amountKobo)}
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => setReasonFor({})}>
              Send back
            </Button>
          </>
        )}
      </div>
      {(isOwner || isAdmin) && milestone.status === 'under_review' && escrow && escrow.balanceKobo < milestone.amountKobo && (
        <p className="mt-2 text-xs text-ink/50">Escrow holds {formatKobo(escrow.balanceKobo)}, so this payment needs more funding first.</p>
      )}

      {canDispute && (
        <p className="mt-3 text-xs text-ink/50">
          Not happy with how this is going?{' '}
          <button type="button" className="font-semibold text-ink underline underline-offset-2" onClick={() => setDisputing(true)}>
            Raise a dispute
          </button>
        </p>
      )}
      {milestone.status === 'disputed' && (
        <p className="mt-3 rounded-lg bg-brick/5 px-3 py-2 text-xs text-brick">
          {caseFile.data?.status === 'resolved' ? 'This milestone was closed by a dispute decision.' : 'This milestone is in dispute. Payment is paused until an admin decides.'}{' '}
          {caseFile.data && (
            <Link to={`${paths.base}/disputes/${caseFile.data.id}`} className="font-semibold underline underline-offset-2">
              View the dispute
            </Link>
          )}
        </p>
      )}

      {disputing && (
        <ReasonModal
          title="Raise a dispute"
          label="What is the problem?"
          confirm="Raise dispute"
          minLength={10}
          placeholder="Explain what went wrong, in a few sentences. An admin will review it."
          onClose={() => setDisputing(false)}
          onSubmit={(reason) => run(async () => { await apiClient.post(`/milestones/${milestone.id}/disputes`, { reason }); onChanged() }, 'Dispute raised. Payment for this milestone is paused.')}
        />
      )}

      {adding && <AddEvidenceModal milestoneId={milestone.id} onClose={() => setAdding(false)} onDone={() => { onChanged(); evidence.reload() }} />}
      {reasonFor && (
        <ReasonModal
          title={reasonFor.evidenceId ? 'Reject this evidence' : 'Send this milestone back'}
          label={reasonFor.evidenceId ? 'Why is it rejected?' : 'What needs to change?'}
          confirm={reasonFor.evidenceId ? 'Reject evidence' : 'Send back'}
          onClose={() => setReasonFor(null)}
          onSubmit={(reason) =>
            run(async () => {
              if (reasonFor.evidenceId) await apiClient.patch(`/evidence/${reasonFor.evidenceId}/review`, { status: 'rejected', note: reason })
              else await apiClient.post(`/milestones/${milestone.id}/reject`, { reason })
              onChanged()
              evidence.reload()
            }, reasonFor.evidenceId ? 'Evidence rejected' : 'Milestone sent back')
          }
        />
      )}
    </article>
  )
}

/* =============================================================================
 * WALLET
 * ========================================================================== */

export function LiveWalletPage() {
  const wallet = useLoad(() => apiClient.get<{ balanceKobo: number; activity: Activity[] }>('/wallet', { params: { limit: 25 } }), [])
  const payments = useLoad(() => apiClient.get<{ payments: Payment[] }>('/payments', { params: { limit: 10 } }).then((r) => r.payments), [])
  const payouts = useLoad(() => apiClient.get<{ payouts: Payout[] }>('/payouts', { params: { limit: 10 } }).then((r) => r.payouts), [])
  const { role } = useAuth()
  const [topUp, setTopUp] = useState(false)
  const [withdraw, setWithdraw] = useState(false)
  const { busy, run } = useAction()
  const canTopUp = role !== 'project_manager'

  const refreshAll = () => {
    wallet.reload()
    payments.reload()
    payouts.reload()
  }

  if (wallet.error && !wallet.data) return <LoadError message={wallet.error} onRetry={wallet.reload} />
  if (!wallet.data) return <Loading />

  const pending = (payments.data ?? []).filter((p) => p.status === 'pending')

  return (
    <div className="space-y-5">
      <Panel>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wide text-ink/40">Wallet balance</p>
            <p className="mt-1 text-3xl font-semibold tracking-tight text-ink">{formatKobo(wallet.data.balanceKobo)}</p>
            <p className="mt-1 text-xs text-ink/50">Money you can fund escrow with or withdraw.</p>
          </div>
          {canTopUp && (
            <div className="flex flex-wrap gap-3">
              <Button icon={<Plus className="h-4 w-4" />} onClick={() => setTopUp(true)}>
                Add money
              </Button>
              <Button variant="secondary" icon={<Landmark className="h-4 w-4" />} onClick={() => setWithdraw(true)} disabled={wallet.data.balanceKobo <= 0}>
                Withdraw
              </Button>
            </div>
          )}
        </div>
      </Panel>

      {pending.length > 0 && (
        <Panel title="Payments waiting to finish">
          <ul className="space-y-3">
            {pending.map((payment) => (
              <li key={payment.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-paper px-4 py-3">
                <span className="text-sm text-ink/70">
                  Top-up of <strong className="text-ink">{formatKobo(payment.amountKobo)}</strong> is waiting for payment
                </span>
                {payment.provider === 'mock' || payment.provider === undefined ? (
                  /* Test mode: nobody pays anywhere, so the person finishes the payment here. */
                  <span className="flex gap-2">
                    <Button size="sm" disabled={busy} onClick={() => run(async () => { await apiClient.post(`/payments/${payment.id}/mock-complete`, { outcome: 'success' }); refreshAll() }, 'Payment received')}>
                      Simulate payment
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(async () => { await apiClient.post(`/payments/${payment.id}/mock-complete`, { outcome: 'failed' }); refreshAll() })}>
                      Simulate failure
                    </Button>
                  </span>
                ) : (
                  /* Real payment: the server asks the provider what happened, so this is safe to press at any time. */
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(async () => { await apiClient.post(`/payments/${payment.id}/verify`); refreshAll() })}>
                    Check payment status
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-ink/45">
            {pending.some((p) => p.provider === 'mock' || p.provider === undefined)
              ? 'Online payments are in test mode, so you finish them here. No real money moves.'
              : 'Already paid? It can take a minute to show up. Press "Check payment status" to refresh it.'}
          </p>
        </Panel>
      )}

      <Panel title="Activity">
        {wallet.data.activity.length === 0 ? (
          <p className="py-6 text-center text-sm text-ink/50">Nothing yet. Add money to get started.</p>
        ) : (
          <ul className="divide-y divide-line">
            {wallet.data.activity.map((entry) => (
              <li key={entry.id} className="flex items-center justify-between gap-3 py-3">
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-ink">{entry.description ?? entry.kind.replace(/_/g, ' ')}</span>
                  <span className="text-xs text-ink/45">{shortDate(entry.createdAt)}</span>
                </span>
                <span className={`shrink-0 text-sm font-semibold ${entry.amountKobo >= 0 ? 'text-teal' : 'text-ink'}`}>
                  {entry.amountKobo >= 0 ? '+' : '−'}
                  {formatKobo(Math.abs(entry.amountKobo))}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {(payouts.data ?? []).length > 0 && (
        <Panel title="Withdrawals">
          <ul className="divide-y divide-line">
            {payouts.data!.map((payout) => (
              <li key={payout.id} className="flex items-center justify-between gap-3 py-3">
                <span className="text-sm text-ink/70">
                  {formatKobo(payout.amountKobo)} to {payout.bankName} ****{payout.accountLast4}
                  <span className="block text-xs text-ink/45">{shortDate(payout.createdAt)}</span>
                </span>
                <Badge tone={payout.status === 'paid' ? 'teal' : payout.status === 'failed' ? 'brick' : 'amber'}>{payout.status}</Badge>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {topUp && <TopUpModal onClose={() => setTopUp(false)} onDone={refreshAll} />}
      {withdraw && <WithdrawModal balanceKobo={wallet.data.balanceKobo} onClose={() => setWithdraw(false)} onDone={refreshAll} />}
    </div>
  )
}

/**
 * Where the payment provider sends the customer after paying (set PAYSTACK_CALLBACK_URL to <site>/payment-return).
 * The address carries our payment reference; we ask the server to confirm it with the provider, then show the wallet.
 */
export function PaymentReturn() {
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const { role } = useAuth()
  const [problem, setProblem] = useState<string | null>(null)
  const started = useRef(false)

  const home = roleHomePath[role] ?? '/app/client'
  const earner = role === 'contractor' || role === 'professional' || role === 'market_place'
  const walletPath = role === 'admin' || role === 'project_manager' ? home : earner ? `${home}/payments` : `${home}/escrow`

  useEffect(() => {
    if (started.current) return // development mode runs effects twice; confirm only once
    started.current = true
    const reference = params.get('reference') ?? params.get('trxref') ?? ''
    if (!reference.startsWith('bos-')) {
      navigate(walletPath, { replace: true })
      return
    }
    apiClient
      .post<{ payment: Payment }>(`/payments/${encodeURIComponent(reference.slice('bos-'.length))}/verify`)
      .then(({ payment }) => {
        if (payment.status === 'succeeded') toast.success('Payment received', 'Your wallet has been topped up.')
        else if (payment.status === 'failed') toast.error('Payment did not go through', 'Nothing was added to your wallet.')
        else toast.info('Payment still processing', 'It will show in your wallet as soon as your bank confirms it.')
        navigate(walletPath, { replace: true })
      })
      .catch((error) => setProblem(errorMessage(error)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (problem) {
    return (
      <div className="mx-auto max-w-md p-8 text-center">
        <p className="text-sm text-ink/70">We could not confirm your payment just now: {problem}</p>
        <p className="mt-2 text-xs text-ink/50">If you were charged, your wallet will update automatically within a few minutes.</p>
        <Link to={walletPath} className="mt-4 inline-block text-sm font-semibold text-teal underline-offset-2 hover:underline">
          Go to my wallet
        </Link>
      </div>
    )
  }
  return <Loading what="Confirming your payment…" />
}

function TopUpModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const { busy, run } = useAction()
  const kobo = nairaToKobo(amount)

  return (
    <Modal title="Add money" subtitle="The smallest top-up is ₦100." onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={async (event) => {
          event.preventDefault()
          setProblem(null)
          if (kobo < 10_000) return setProblem('The smallest top-up is ₦100.')
          let redirecting = false
          const ok = await run(async () => {
            const res = await apiClient.post<{ checkoutUrl: string }>('/wallet/fund', { amountKobo: kobo })
            // A real provider gives a full web address to pay at. Test mode gives a local marker we handle on this page.
            if (/^https?:\/\//.test(res.checkoutUrl)) {
              redirecting = true
              window.location.href = res.checkoutUrl
            }
          })
          if (ok && !redirecting) {
            toast.info('Payment started', 'Finish it in "Payments waiting to finish".')
            onDone()
            onClose()
          }
        }}
      >
        <FormField label="Amount (₦)" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="500,000" error={problem ?? undefined} autoFocus />
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            Continue
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function WithdrawModal({ balanceKobo, onClose, onDone }: { balanceKobo: number; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState('')
  const [bank, setBank] = useState('')
  const [bankCode, setBankCode] = useState('')
  const [number, setNumber] = useState('')
  const [holder, setHolder] = useState('')
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()
  const kobo = nairaToKobo(amount)
  // With real payments the bank must come from Paystack's list, so its code is always valid.
  const bankList = useLoad(() => apiClient.get<{ providerBanks: boolean; banks: { name: string; code: string }[] }>('/banks'), [])
  const pickFromList = Boolean(bankList.data?.providerBanks)

  const errors = {
    amount: kobo >= 10_000 ? (kobo > balanceKobo ? `You can withdraw up to ${formatKobo(balanceKobo)}.` : undefined) : 'The smallest withdrawal is ₦100.',
    bank: pickFromList ? (bankCode ? undefined : 'Choose your bank.') : bank.trim().length >= 2 ? undefined : 'Enter the bank name.',
    number: /^\d{10}$/.test(number.trim()) ? undefined : 'A Nigerian account number has 10 digits.',
    holder: holder.trim().length >= 2 ? undefined : 'Enter the name on the account.',
  }

  return (
    <Modal title="Withdraw to your bank" subtitle={`Available: ${formatKobo(balanceKobo)}`} onClose={onClose}>
      <form
        className="space-y-4"
        noValidate
        onSubmit={async (event) => {
          event.preventDefault()
          setTouched(true)
          if (Object.values(errors).some(Boolean)) return
          const chosen = bankList.data?.banks.find((b) => b.code === bankCode)
          const ok = await run(
            () =>
              apiClient.post('/wallet/withdraw', {
                amountKobo: kobo,
                bankName: pickFromList ? (chosen?.name ?? '') : bank.trim(),
                ...(pickFromList ? { bankCode } : {}),
                accountNumber: number.trim(),
                accountName: holder.trim(),
              }),
            'Withdrawal requested',
          )
          if (ok) {
            onDone()
            onClose()
          }
        }}
      >
        <FormField label="Amount (₦)" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" error={touched ? errors.amount : undefined} autoFocus />
        {pickFromList ? (
          <SelectField label="Bank" value={bankCode} onChange={(e) => setBankCode(e.target.value)} error={touched ? errors.bank : undefined}>
            <option value="">Choose your bank</option>
            {bankList.data!.banks.map((b) => (
              <option key={b.code} value={b.code}>
                {b.name}
              </option>
            ))}
          </SelectField>
        ) : (
          <FormField label="Bank" value={bank} onChange={(e) => setBank(e.target.value)} placeholder="e.g. GTBank" error={touched ? errors.bank : undefined} />
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Account number" value={number} onChange={(e) => setNumber(e.target.value)} inputMode="numeric" maxLength={10} error={touched ? errors.number : undefined} />
          <FormField label="Account name" value={holder} onChange={(e) => setHolder(e.target.value)} error={touched ? errors.holder : undefined} />
        </div>
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            Request withdrawal
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/* =============================================================================
 * ADMIN: THE BOOKS
 * ========================================================================== */

export function LiveLedgerPage() {
  const summary = useLoad(
    () => apiClient.get<{ ok: boolean; checks: { unbalancedEntries: number; balanceMismatches: number; totalOfAllAccountsKobo: number }; accounts: { kind: string; accounts: number; totalKobo: number }[] }>('/admin/ledger/summary'),
    [],
  )
  const entries = useLoad(
    () => apiClient.get<{ entries: { id: string; kind: string; description: string | null; createdAt: string; postings: { amountKobo: number; accountKind: string }[] }[] }>('/admin/ledger/entries', { params: { limit: 15 } }).then((r) => r.entries),
    [],
  )
  const payouts = useLoad(() => apiClient.get<{ payouts: Payout[] }>('/payouts', { params: { limit: 25 } }).then((r) => r.payouts), [])
  const { busy, run } = useAction()

  if (summary.error && !summary.data) return <LoadError message={summary.error} onRetry={summary.reload} />
  if (!summary.data) return <Loading />
  const { ok, checks, accounts } = summary.data
  const pending = (payouts.data ?? []).filter((p) => p.status === 'pending')

  return (
    <div className="space-y-5">
      <Panel>
        <div className="flex items-center gap-3">
          {ok ? <CheckCircle2 className="h-6 w-6 text-teal" /> : <XCircle className="h-6 w-6 text-brick" />}
          <div>
            <h2 className="text-base font-semibold text-ink">{ok ? 'The books balance' : 'The books do not balance. Investigate now.'}</h2>
            <p className="text-xs text-ink/50">Every movement of money must add up to exactly zero, and every stored balance must match its records.</p>
          </div>
        </div>
        <dl className="mt-4 grid gap-3 sm:grid-cols-3">
          <Stat label="Unbalanced entries" value={String(checks.unbalancedEntries)} tone={checks.unbalancedEntries ? 'brick' : 'teal'} />
          <Stat label="Balance mismatches" value={String(checks.balanceMismatches)} tone={checks.balanceMismatches ? 'brick' : 'teal'} />
          <Stat label="Total of all accounts" value={formatKobo(checks.totalOfAllAccountsKobo)} tone={checks.totalOfAllAccountsKobo ? 'brick' : 'teal'} />
        </dl>
        <Button size="sm" variant="secondary" className="mt-4" onClick={() => { summary.reload(); entries.reload(); payouts.reload() }}>
          Check again
        </Button>
      </Panel>

      <Panel title="Where the money is">
        <dl className="grid gap-3 sm:grid-cols-3">
          {accounts.map((account) => (
            <Stat key={account.kind} label={`${account.kind.replace(/_/g, ' ')} (${account.accounts})`} value={formatKobo(account.totalKobo)} />
          ))}
        </dl>
      </Panel>

      <Panel title={`Withdrawals waiting (${pending.length})`}>
        {pending.length === 0 ? (
          <p className="py-4 text-center text-sm text-ink/50">No withdrawals are waiting.</p>
        ) : (
          <ul className="space-y-3">
            {pending.map((payout) => (
              <li key={payout.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-paper px-4 py-3">
                <span className="text-sm text-ink/70">
                  <strong className="text-ink">{formatKobo(payout.amountKobo)}</strong> to {payout.accountName}, {payout.bankName} ****{payout.accountLast4}
                </span>
                {payout.viaProvider ? (
                  payout.processing ? (
                    /* Handed to Paystack: the bank is working on it. The webhook normally closes it by itself. */
                    <span className="flex items-center gap-3">
                      <span className="text-xs text-ink/50">Waiting for the bank</span>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() =>
                          run(async () => {
                            const res = await apiClient.post<{ note?: string }>(`/payouts/${payout.id}/refresh`)
                            if (res.note) toast.info(res.note)
                            payouts.reload()
                            summary.reload()
                          })
                        }
                      >
                        Check status
                      </Button>
                    </span>
                  ) : (
                    <span className="flex gap-2">
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          if (!window.confirm(`Send ${formatKobo(payout.amountKobo)} to ${payout.accountName} (${payout.bankName}) now?`)) return
                          void run(async () => {
                            const res = await apiClient.post<{ note?: string }>(`/payouts/${payout.id}/send`)
                            if (res.note) toast.info(res.note)
                            payouts.reload()
                            summary.reload()
                          }, 'Sent to Paystack')
                        }}
                      >
                        Send with Paystack
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => {
                          const reason = window.prompt('Why are you turning this withdrawal down? The person gets their money back.')
                          if (!reason || reason.trim().length < 3) return
                          void run(async () => {
                            await apiClient.post(`/payouts/${payout.id}/reject`, { reason: reason.trim() })
                            payouts.reload()
                            summary.reload()
                          }, 'Rejected. The money went back to the wallet.')
                        }}
                      >
                        Reject
                      </Button>
                    </span>
                  )
                ) : (
                  /* Test mode: there is no real bank, so the admin settles it by hand. */
                  <span className="flex gap-2">
                    <Button size="sm" disabled={busy} onClick={() => run(async () => { await apiClient.post(`/payouts/${payout.id}/mock-complete`, { outcome: 'success' }); payouts.reload(); summary.reload() }, 'Marked as paid')}>
                      Mark paid
                    </Button>
                    <Button size="sm" variant="danger" disabled={busy} onClick={() => run(async () => { await apiClient.post(`/payouts/${payout.id}/mock-complete`, { outcome: 'failed' }); payouts.reload(); summary.reload() }, 'Marked as failed. The money went back to the wallet.')}>
                      Mark failed
                    </Button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title="Recent money movements">
        {(entries.data ?? []).length === 0 ? (
          <p className="py-4 text-center text-sm text-ink/50">No money has moved yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {entries.data!.map((entry) => (
              <li key={entry.id} className="py-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-medium text-ink">{entry.description ?? entry.kind.replace(/_/g, ' ')}</span>
                  <span className="text-xs text-ink/45">{shortDate(entry.createdAt)}</span>
                </div>
                <p className="mt-1 text-xs text-ink/50">
                  {entry.postings.map((p) => `${p.accountKind.replace(/_/g, ' ')} ${p.amountKobo >= 0 ? '+' : '−'}${formatKobo(Math.abs(p.amountKobo))}`).join('  ·  ')}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  )
}

// Kept so the file's icon imports stay meaningful if sections are reordered.
export const LIVE_ICONS = { Wallet }

/* =============================================================================
 * ADMIN: PEOPLE
 * ========================================================================== */

interface AdminUser {
  id: string
  email: string
  fullName: string
  role: string
  status: 'active' | 'suspended'
  verificationStatus: string
  trustScore: number
  emailVerified?: boolean
  createdAt: string
}

const ROLE_LABEL: Record<string, string> = {
  client: 'Client',
  diaspora_client: 'Diaspora client',
  contractor: 'Contractor',
  market_place: 'Supplier',
  project_manager: 'Project manager',
  professional: 'Professional',
  admin: 'Admin',
}
const VERIFICATION_LABEL: Record<string, string> = {
  unverified: 'Not verified',
  pending: 'Waiting for review',
  verified: 'Verified',
  rejected: 'Rejected',
  resubmission_required: 'Needs new documents',
}
const USERS_PAGE_SIZE = 25

/** A strong temporary password the admin can hand over. Letters and numbers, no look-alike characters. */
function temporaryPassword() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length])
  return `${chars.join('')}7a`
}

export function LiveUsersPage() {
  const { user: me } = useAuth()
  const [search, setSearch] = useState('')
  const [q, setQ] = useState('')
  const [role, setRole] = useState('')
  const [status, setStatus] = useState('')
  const [offset, setOffset] = useState(0)
  const [creating, setCreating] = useState(false)
  const { busy, run } = useAction()

  const { data, error, loading, reload } = useLoad(
    () => apiClient.get<{ users: AdminUser[]; total: number }>('/admin/users', { params: { q, role, status, limit: USERS_PAGE_SIZE, offset } }),
    [q, role, status, offset],
  )
  const users = data?.users ?? []
  const total = data?.total ?? 0

  const change = (target: AdminUser, patch: Record<string, unknown>, success: string) =>
    run(async () => {
      await apiClient.patch(`/admin/users/${target.id}`, patch)
      reload()
    }, success)

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            setOffset(0)
            setQ(search.trim())
          }}
        >
          <FormField label="Search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name or email" />
          <SelectField label="Role" value={role} onChange={(e) => { setOffset(0); setRole(e.target.value) }}>
            <option value="">Everyone</option>
            {Object.entries(ROLE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </SelectField>
          <SelectField label="Status" value={status} onChange={(e) => { setOffset(0); setStatus(e.target.value) }}>
            <option value="">Any</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
          </SelectField>
          <Button type="submit" variant="secondary">Search</Button>
        </form>
        <Button icon={<UserPlus className="h-4 w-4" />} onClick={() => setCreating(true)}>
          Add a person
        </Button>
      </div>

      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && !error && <Loading />}

      {data && users.length === 0 && <EmptyState icon={UserPlus} title="No one matches that" description="Try a different search or clear the filters." />}

      {users.length > 0 && (
        <Panel title={`${total} ${total === 1 ? 'person' : 'people'}`}>
          <ul className="divide-y divide-line">
            {users.map((person) => {
              const isMe = person.id === me.id
              return (
                <li key={person.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-ink">
                      {person.fullName} {isMe && <span className="text-xs font-normal text-ink/45">(you)</span>}
                    </p>
                    <p className="truncate text-xs text-ink/50">{person.email}</p>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      <Badge tone="neutral">{ROLE_LABEL[person.role] ?? person.role}</Badge>
                      <Badge tone={person.status === 'active' ? 'teal' : 'brick'}>{person.status === 'active' ? 'Active' : 'Suspended'}</Badge>
                      <Badge tone={person.emailVerified ? 'teal' : 'amber'}>{person.emailVerified ? 'Email confirmed' : 'Email not confirmed'}</Badge>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label={`Verification for ${person.fullName}`}
                      className="rounded-md border border-line bg-white px-2 py-1.5 text-xs text-ink"
                      value={person.verificationStatus}
                      disabled={busy}
                      onChange={(e) => void change(person, { verificationStatus: e.target.value }, 'Verification updated')}
                    >
                      {Object.entries(VERIFICATION_LABEL).map(([value, label]) => (
                        <option key={value} value={value}>{label}</option>
                      ))}
                    </select>
                    <select
                      aria-label={`Role for ${person.fullName}`}
                      className="rounded-md border border-line bg-white px-2 py-1.5 text-xs text-ink"
                      value={person.role}
                      disabled={busy || isMe}
                      onChange={(e) => {
                        if (!window.confirm(`Change ${person.fullName} to ${ROLE_LABEL[e.target.value]}? They will be signed out everywhere.`)) return
                        void change(person, { role: e.target.value }, 'Role updated')
                      }}
                    >
                      {Object.entries(ROLE_LABEL).map(([value, label]) => (
                        <option key={value} value={value}>{label}</option>
                      ))}
                    </select>
                    {!person.emailVerified && (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void change(person, { emailVerified: true }, 'Email confirmed')}>
                        Confirm email
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant={person.status === 'active' ? 'danger' : 'secondary'}
                      disabled={busy || isMe}
                      onClick={() => {
                        const suspending = person.status === 'active'
                        if (suspending && !window.confirm(`Suspend ${person.fullName}? They will be signed out everywhere and cannot log in.`)) return
                        void change(person, { status: suspending ? 'suspended' : 'active' }, suspending ? 'Account suspended' : 'Account reactivated')
                      }}
                    >
                      {person.status === 'active' ? 'Suspend' : 'Reactivate'}
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>

          <div className="mt-4 flex items-center justify-between text-xs text-ink/50">
            <span>
              Showing {offset + 1} to {Math.min(offset + USERS_PAGE_SIZE, total)} of {total}
            </span>
            <span className="flex gap-2">
              <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - USERS_PAGE_SIZE))}>
                Previous
              </Button>
              <Button size="sm" variant="ghost" disabled={offset + USERS_PAGE_SIZE >= total} onClick={() => setOffset(offset + USERS_PAGE_SIZE)}>
                Next
              </Button>
            </span>
          </div>
        </Panel>
      )}

      {creating && <CreateUserModal onClose={() => setCreating(false)} onDone={reload} />}
    </div>
  )
}

function CreateUserModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [fullName, setFullName] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('project_manager')
  const [password, setPassword] = useState(temporaryPassword)
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()

  const errors = {
    fullName: fullName.trim().length >= 2 ? undefined : 'Enter their full name.',
    email: /^\S+@\S+\.\S+$/.test(email.trim()) ? undefined : 'Enter a valid email address.',
    password: password.length >= 8 && /[A-Za-z]/.test(password) && /\d/.test(password) ? undefined : 'Use at least 8 characters with letters and numbers.',
  }

  return (
    <Modal title="Add a person" subtitle="They can log in straight away. Share the temporary password safely and ask them to change it." onClose={onClose}>
      <form
        className="space-y-4"
        noValidate
        onSubmit={async (event) => {
          event.preventDefault()
          setTouched(true)
          if (Object.values(errors).some(Boolean)) return
          const ok = await run(() => apiClient.post('/admin/users', { fullName: fullName.trim(), email: email.trim().toLowerCase(), role, password }), 'Account created')
          if (ok) {
            onDone()
            onClose()
          }
        }}
      >
        <FormField label="Full name" value={fullName} onChange={(e) => setFullName(e.target.value)} error={touched ? errors.fullName : undefined} autoFocus />
        <FormField label="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} error={touched ? errors.email : undefined} />
        <SelectField label="Role" value={role} onChange={(e) => setRole(e.target.value)}>
          {Object.entries(ROLE_LABEL).map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </SelectField>
        <FormField label="Temporary password" value={password} onChange={(e) => setPassword(e.target.value)} error={touched ? errors.password : undefined} />
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy}>Create account</Button>
        </div>
      </form>
    </Modal>
  )
}

/* =============================================================================
 * ADMIN: AUDIT LOG
 * ========================================================================== */

interface AuditEntry {
  id: number
  actorId: string | null
  action: string
  entityType: string
  entityId: string | null
  details: Record<string, unknown> | null
  ip: string | null
  createdAt: string
}
const AUDIT_PAGE_SIZE = 50
const shortId = (value: string | null) => (value ? value.slice(0, 8) : 'system')

export function LiveAuditPage() {
  const [actionInput, setActionInput] = useState('')
  const [action, setAction] = useState('')
  const [entityType, setEntityType] = useState('')
  const [offset, setOffset] = useState(0)
  const [open, setOpen] = useState<number | null>(null)

  const { data, error, loading, reload } = useLoad(
    () => apiClient.get<{ entries: AuditEntry[] }>('/admin/audit', { params: { action, entityType, limit: AUDIT_PAGE_SIZE, offset } }).then((r) => r.entries),
    [action, entityType, offset],
  )
  const entries = data ?? []

  return (
    <div className="space-y-5">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          setOffset(0)
          setAction(actionInput.trim())
        }}
      >
        <FormField label="Action" value={actionInput} onChange={(e) => setActionInput(e.target.value)} placeholder="e.g. payout.paid" />
        <SelectField label="About" value={entityType} onChange={(e) => { setOffset(0); setEntityType(e.target.value) }}>
          <option value="">Everything</option>
          {['user', 'project', 'milestone', 'evidence', 'payout', 'payment', 'escrow'].map((type) => (
            <option key={type} value={type}>{type}</option>
          ))}
        </SelectField>
        <Button type="submit" variant="secondary">Filter</Button>
        <Button type="button" variant="ghost" onClick={reload}>Refresh</Button>
      </form>

      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && !error && <Loading />}
      {data && entries.length === 0 && <EmptyState icon={ClipboardCheck} title="Nothing recorded" description="No events match those filters." />}

      {entries.length > 0 && (
        <Panel title="What happened, newest first">
          <ul className="divide-y divide-line">
            {entries.map((entry) => (
              <li key={entry.id} className="py-2.5">
                <button type="button" className="flex w-full flex-wrap items-center justify-between gap-2 text-left" onClick={() => setOpen(open === entry.id ? null : entry.id)}>
                  <span className="text-sm font-medium text-ink">{entry.action.replace(/[._]/g, ' ')}</span>
                  <span className="text-xs text-ink/50">
                    {new Date(entry.createdAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })} · by {shortId(entry.actorId)} · {entry.entityType} {shortId(entry.entityId)}
                  </span>
                </button>
                {open === entry.id && (
                  <pre className="mt-2 overflow-x-auto rounded-lg bg-paper p-3 text-xs text-ink/70">
                    {JSON.stringify({ actor: entry.actorId, entity: entry.entityId, ip: entry.ip, details: entry.details }, null, 2)}
                  </pre>
                )}
              </li>
            ))}
          </ul>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - AUDIT_PAGE_SIZE))}>
              Newer
            </Button>
            <Button size="sm" variant="ghost" disabled={entries.length < AUDIT_PAGE_SIZE} onClick={() => setOffset(offset + AUDIT_PAGE_SIZE)}>
              Older
            </Button>
          </div>
        </Panel>
      )}
    </div>
  )
}

/* =============================================================================
 * NOTIFICATIONS
 * ========================================================================== */

interface AppNotification {
  id: string
  type: string
  title: string
  body: string | null
  entityType: 'project' | 'wallet' | 'payout' | 'dispute' | 'verification' | 'conversation' | 'tender' | 'material_request' | null
  entityId: string | null
  read: boolean
  createdAt: string
}
const NOTIFICATIONS_PAGE_SIZE = 30

function timeAgo(iso: string) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`
  return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}

export function LiveNotificationsPage() {
  const navigate = useNavigate()
  const paths = usePaths()
  const [onlyUnread, setOnlyUnread] = useState(false)
  const [offset, setOffset] = useState(0)
  const { busy, run } = useAction()

  const { data, error, loading, reload } = useLoad(
    () => apiClient.get<{ notifications: AppNotification[]; unreadCount: number }>('/notifications', { params: { unread: onlyUnread ? 'true' : undefined, limit: NOTIFICATIONS_PAGE_SIZE, offset } }),
    [onlyUnread, offset],
  )
  const items = data?.notifications ?? []
  const changed = () => {
    reload()
    window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED))
  }

  const linkFor = (item: AppNotification) => {
    if (item.entityType === 'project' && item.entityId) return `${paths.projects}/${item.entityId}`
    if (item.entityType === 'wallet' || item.entityType === 'payout') return paths.wallet
    if (item.entityType === 'dispute' && item.entityId) return `${paths.base}/disputes/${item.entityId}`
    if (item.entityType === 'verification') return `${paths.base}/verification`
    if (item.entityType === 'tender' && item.entityId) return `${paths.base}/bids/${item.entityId}`
    if (item.entityType === 'material_request' && item.entityId) return `${paths.base}/procurement/${item.entityId}`
    if (item.entityType === 'conversation' && item.entityId) return `${paths.base}/messages?c=${encodeURIComponent(item.entityId)}`
    return null
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2">
          <Button size="sm" variant={onlyUnread ? 'ghost' : 'secondary'} onClick={() => { setOffset(0); setOnlyUnread(false) }}>
            All
          </Button>
          <Button size="sm" variant={onlyUnread ? 'secondary' : 'ghost'} onClick={() => { setOffset(0); setOnlyUnread(true) }}>
            Unread{data && data.unreadCount > 0 ? ` (${data.unreadCount})` : ''}
          </Button>
        </div>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || !data || data.unreadCount === 0}
          onClick={() => run(async () => { await apiClient.patch('/notifications/read-all'); changed() })}
        >
          Mark all as read
        </Button>
      </div>

      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && !error && <Loading />}
      {data && items.length === 0 && (
        <EmptyState icon={Bell} title={onlyUnread ? 'You are all caught up' : 'Nothing yet'} description="When something happens on your projects or your wallet, you will see it here." />
      )}

      {items.length > 0 && (
        <Panel title="Your notifications">
          <ul className="divide-y divide-line">
            {items.map((item) => {
              const link = linkFor(item)
              return (
                <li key={item.id} className="flex items-start gap-3 py-3">
                  <span aria-hidden className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${item.read ? 'bg-transparent' : 'bg-teal'}`} />
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left"
                    onClick={() =>
                      void run(async () => {
                        if (!item.read) await apiClient.patch(`/notifications/${item.id}/read`)
                        changed()
                        if (link) navigate(link)
                      })
                    }
                  >
                    <p className={`text-sm ${item.read ? 'text-ink/70' : 'font-semibold text-ink'}`}>{item.title}</p>
                    {item.body && <p className="mt-0.5 text-xs text-ink/55">{item.body}</p>}
                    <p className="mt-1 text-[11px] text-ink/40">{timeAgo(item.createdAt)}</p>
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss"
                    disabled={busy}
                    className="shrink-0 text-ink/35 hover:text-ink"
                    onClick={() => run(async () => { await apiClient.delete(`/notifications/${item.id}`); changed() })}
                  >
                    <X className="h-4 w-4" />
                  </button>
                </li>
              )
            })}
          </ul>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - NOTIFICATIONS_PAGE_SIZE))}>
              Newer
            </Button>
            <Button size="sm" variant="ghost" disabled={items.length < NOTIFICATIONS_PAGE_SIZE} onClick={() => setOffset(offset + NOTIFICATIONS_PAGE_SIZE)}>
              Older
            </Button>
          </div>
        </Panel>
      )}
    </div>
  )
}

/* =============================================================================
 * DISPUTES
 * ========================================================================== */

interface DisputeSummary {
  id: string
  projectId: string
  projectName: string
  milestoneId: string
  milestoneTitle: string
  amountKobo: number
  raisedBy: { id: string; fullName: string; role: 'owner' | 'contractor' }
  reason: string
  status: 'open' | 'resolved'
  resolution: 'release' | 'refund' | 'split' | 'dismiss' | null
  resolutionNote: string | null
  contractorBps: number | null
  payKobo: number | null
  refundKobo: number | null
  createdAt: string
  resolvedAt: string | null
}

interface DisputeMessage {
  id: string
  authorId: string
  authorName: string
  authorRole: string
  body: string
  createdAt: string
}

const RESOLUTION_LABEL: Record<string, string> = {
  release: 'Paid to the contractor',
  refund: 'Refunded to the client',
  split: 'Split between both',
  dismiss: 'Dismissed',
}

function outcomeLine(d: DisputeSummary) {
  if (d.status !== 'resolved' || !d.resolution) return null
  if (d.resolution === 'release') return `The contractor was paid ${formatKobo(d.payKobo ?? 0)}.`
  if (d.resolution === 'refund') return `${formatKobo(d.refundKobo ?? 0)} was returned to the client.`
  if (d.resolution === 'split') return `${formatKobo(d.payKobo ?? 0)} went to the contractor and ${formatKobo(d.refundKobo ?? 0)} back to the client.`
  return 'No money moved. The milestone went back to where it was.'
}

export function LiveDisputesPage() {
  const paths = usePaths()
  const [status, setStatus] = useState<'' | 'open' | 'resolved'>('')
  const [offset, setOffset] = useState(0)
  const { data, error, loading, reload } = useLoad(
    () => apiClient.get<{ disputes: DisputeSummary[] }>('/disputes', { params: { status, limit: 25, offset } }).then((r) => r.disputes),
    [status, offset],
  )
  const items = data ?? []

  return (
    <div className="space-y-5">
      <div className="flex gap-2">
        {(['', 'open', 'resolved'] as const).map((value) => (
          <Button key={value || 'all'} size="sm" variant={status === value ? 'secondary' : 'ghost'} onClick={() => { setOffset(0); setStatus(value) }}>
            {value === '' ? 'All' : value === 'open' ? 'Open' : 'Decided'}
          </Button>
        ))}
      </div>

      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && !error && <Loading />}
      {data && items.length === 0 && (
        <EmptyState icon={ShieldCheck} title="No disputes" description="If you and the other side disagree about a milestone, you can raise a dispute from that milestone on the project page." />
      )}

      {items.length > 0 && (
        <Panel title="Disputes">
          <ul className="divide-y divide-line">
            {items.map((item) => (
              <li key={item.id}>
                <Link to={`${paths.base}/disputes/${item.id}`} className="flex flex-wrap items-center justify-between gap-3 py-3 hover:bg-paper/60">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-ink">{item.milestoneTitle}</span>
                    <span className="block truncate text-xs text-ink/50">
                      {item.projectName} · {formatKobo(item.amountKobo)} · raised by {item.raisedBy.fullName}
                    </span>
                  </span>
                  <Badge tone={item.status === 'open' ? 'amber' : 'teal'}>{item.status === 'open' ? 'Open' : RESOLUTION_LABEL[item.resolution ?? ''] ?? 'Decided'}</Badge>
                </Link>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}>
              Newer
            </Button>
            <Button size="sm" variant="ghost" disabled={items.length < 25} onClick={() => setOffset(offset + 25)}>
              Older
            </Button>
          </div>
        </Panel>
      )}
    </div>
  )
}

export function LiveDisputePage() {
  const { disputeId = '' } = useParams()
  const { user: me, role } = useAuth()
  const paths = usePaths()
  const [text, setText] = useState('')
  const [deciding, setDeciding] = useState(false)
  const { busy, run } = useAction()
  const { data, error, loading, reload } = useLoad(
    () => apiClient.get<{ dispute: DisputeSummary; messages: DisputeMessage[] }>(`/disputes/${disputeId}`),
    [disputeId],
  )

  if (error && !data) return <LoadError message={error} onRetry={reload} />
  if (loading && !data) return <Loading />
  if (!data) return null
  const { dispute, messages } = data
  const isAdmin = role === 'admin'
  const outcome = outcomeLine(dispute)

  return (
    <div className="space-y-5">
      <Link to={`${paths.base}/disputes`} className="text-sm text-ink/60 hover:text-ink">
        ← All disputes
      </Link>

      <Panel title={dispute.milestoneTitle}>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={dispute.status === 'open' ? 'amber' : 'teal'}>{dispute.status === 'open' ? 'Open' : 'Decided'}</Badge>
          <span className="text-sm text-ink/60">
            {dispute.projectName} · {formatKobo(dispute.amountKobo)} in question
          </span>
        </div>
        <p className="mt-3 text-xs font-semibold uppercase tracking-wide text-ink/40">
          Raised by {dispute.raisedBy.fullName} ({dispute.raisedBy.role === 'owner' ? 'client' : 'contractor'}) · {timeAgo(dispute.createdAt)}
        </p>
        <p className="mt-1 whitespace-pre-wrap text-sm text-ink">{dispute.reason}</p>
        <p className="mt-3 text-sm">
          <Link to={`${paths.projects}/${dispute.projectId}`} className="font-semibold text-ink underline underline-offset-2">
            Open the project
          </Link>
        </p>
      </Panel>

      {outcome && (
        <Panel title={`Decision: ${RESOLUTION_LABEL[dispute.resolution ?? ''] ?? 'Decided'}`}>
          <p className="text-sm text-ink">{outcome}</p>
          {dispute.resolutionNote && <p className="mt-2 whitespace-pre-wrap text-sm text-ink/70">{dispute.resolutionNote}</p>}
        </Panel>
      )}

      <Panel title="Discussion">
        {messages.length === 0 ? (
          <p className="text-sm text-ink/50">No messages yet.{dispute.status === 'open' ? ' Explain your side so the admin has what they need to decide.' : ''}</p>
        ) : (
          <ul className="space-y-3">
            {messages.map((message) => (
              <li key={message.id} className={`rounded-lg px-3 py-2 ${message.authorId === me.id ? 'bg-teal/10' : 'bg-paper'}`}>
                <p className="text-xs text-ink/50">
                  <span className="font-semibold text-ink">{message.authorName}</span>
                  {message.authorRole === 'admin' ? ' (admin)' : ''} · {timeAgo(message.createdAt)}
                </p>
                <p className="mt-0.5 whitespace-pre-wrap text-sm text-ink">{message.body}</p>
              </li>
            ))}
          </ul>
        )}

        {dispute.status === 'open' && (
          <form
            className="mt-4 space-y-3"
            onSubmit={async (event) => {
              event.preventDefault()
              if (!text.trim()) return
              const ok = await run(async () => { await apiClient.post(`/disputes/${dispute.id}/messages`, { body: text.trim() }); reload() })
              if (ok) setText('')
            }}
          >
            <TextAreaField label="Add a message" value={text} onChange={(e) => setText(e.target.value)} placeholder="Say what happened, or answer the other side." />
            <div className="flex justify-end">
              <Button type="submit" disabled={busy || !text.trim()}>
                Send
              </Button>
            </div>
          </form>
        )}
      </Panel>

      {isAdmin && dispute.status === 'open' && (
        <div className="flex justify-end">
          <Button onClick={() => setDeciding(true)}>Decide this dispute</Button>
        </div>
      )}
      {deciding && <DecideDisputeModal dispute={dispute} onClose={() => setDeciding(false)} onDone={reload} />}
    </div>
  )
}

function DecideDisputeModal({ dispute, onClose, onDone }: { dispute: DisputeSummary; onClose: () => void; onDone: () => void }) {
  const [outcome, setOutcome] = useState<'release' | 'refund' | 'split' | 'dismiss'>('release')
  const [percent, setPercent] = useState('50')
  const [note, setNote] = useState('')
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()

  const share = Number(percent)
  const shareOk = Number.isFinite(share) && share > 0 && share < 100
  const errors = {
    note: note.trim().length >= 3 ? undefined : 'Explain your decision. Both sides will see it.',
    percent: outcome !== 'split' || shareOk ? undefined : 'Enter a share between 1 and 99.',
  }
  const preview =
    outcome === 'release'
      ? `The contractor is paid the whole ${formatKobo(dispute.amountKobo)} (less any platform fee).`
      : outcome === 'refund'
        ? `${formatKobo(dispute.amountKobo)} goes back to the client, and this milestone is closed.`
        : outcome === 'split'
          ? shareOk
            ? `The contractor gets ${formatKobo(Math.floor((dispute.amountKobo * Math.round(share * 100)) / 10_000))} (less any fee); ${formatKobo(dispute.amountKobo - Math.floor((dispute.amountKobo * Math.round(share * 100)) / 10_000))} goes back to the client.`
            : ''
          : 'No money moves. The milestone goes back to where it was, and the client decides as usual.'

  return (
    <Modal title="Decide this dispute" subtitle="This moves money and cannot be undone. Both sides will be told." onClose={onClose}>
      <form
        className="space-y-4"
        noValidate
        onSubmit={async (event) => {
          event.preventDefault()
          setTouched(true)
          if (errors.note || errors.percent) return
          const ok = await run(
            () => apiClient.post(`/disputes/${dispute.id}/resolve`, { outcome, note: note.trim(), ...(outcome === 'split' ? { contractorBps: Math.round(share * 100) } : {}) }),
            'Dispute decided',
          )
          if (ok) {
            onDone()
            onClose()
          }
        }}
      >
        <SelectField label="Decision" value={outcome} onChange={(e) => setOutcome(e.target.value as typeof outcome)}>
          <option value="release">Pay the contractor in full</option>
          <option value="refund">Refund the client in full</option>
          <option value="split">Split the money</option>
          <option value="dismiss">Dismiss (no money moves)</option>
        </SelectField>
        {outcome === 'split' && <FormField label="Contractor's share (%)" type="number" value={percent} onChange={(e) => setPercent(e.target.value)} error={touched ? errors.percent : undefined} />}
        {preview && <p className="rounded-lg bg-paper px-3 py-2 text-sm text-ink/70">{preview}</p>}
        <TextAreaField label="Reason for your decision" value={note} onChange={(e) => setNote(e.target.value)} error={touched ? errors.note : undefined} />
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={busy}>
            {busy ? 'Deciding…' : 'Confirm decision'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/* =============================================================================
 * VERIFICATION (KYC)
 * ========================================================================== */

interface VerificationDoc {
  docType: string
  label: string
  fileType: string
  fileSize: number
  status: 'uploaded' | 'approved' | 'rejected'
  updatedAt: string
}
interface VerificationRequirement {
  key: string
  label: string
  required: boolean
  accepts: string[]
  acceptsLabels: { docType: string; label: string }[]
}
interface VerificationOverview {
  status: string
  note: string | null
  submittedAt: string | null
  canEdit: boolean
  canSubmit: boolean
  requirements: VerificationRequirement[]
  missing: string[]
  documents: VerificationDoc[]
  person?: { id: string; fullName: string; email: string; role: string }
}

const VERIFICATION_TONE: Record<string, 'neutral' | 'amber' | 'teal' | 'brick'> = {
  unverified: 'neutral',
  pending: 'amber',
  verified: 'teal',
  rejected: 'brick',
  resubmission_required: 'amber',
}
const VERIFICATION_HELP: Record<string, string> = {
  unverified: 'Upload your documents and send them for review. Verified accounts can withdraw money.',
  pending: 'Your documents are with our team. This usually takes a short while, and you will be told here when it is done.',
  verified: 'Your account is verified. Thank you.',
  rejected: 'Your documents were not approved. Read the note below, fix the problem and send them again.',
  resubmission_required: 'We need a little more from you. Read the note below, update your documents and send them again.',
}

const DOC_ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf'
const MAX_DOC = 10 * 1024 * 1024

/** Opens a private document in a new tab. The file needs the person's login, so it is fetched, not linked. */
async function openPrivateFile(path: string) {
  try {
    const blob = await apiClient.get<Blob>(path, { responseType: 'blob' })
    window.open(URL.createObjectURL(blob), '_blank', 'noopener')
  } catch (error) {
    toast.error('Could not open the document', errorMessage(error))
  }
}

export function LiveVerificationPage() {
  const { data, error, loading, reload } = useLoad(() => apiClient.get<VerificationOverview>('/verification'), [])
  const { busy, run } = useAction()
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const [problem, setProblem] = useState<string | null>(null)

  if (error && !data) return <LoadError message={error} onRetry={reload} />
  if (loading && !data) return <Loading />
  if (!data) return null

  if (data.requirements.length === 0) {
    return <EmptyState icon={ShieldCheck} title="Nothing to verify" description="Admin accounts do not need to be verified." />
  }

  const have = (type: string) => data.documents.find((d) => d.docType === type)
  const upload = async (docType: string, file: File | undefined) => {
    setProblem(null)
    if (!file) return
    if (file.size > MAX_DOC) return setProblem('That file is larger than 10 MB.')
    await run(async () => {
      await apiClient.putFile(`/verification/documents/${docType}`, file)
      reload()
    }, 'Document uploaded')
  }

  return (
    <div className="space-y-5">
      <Panel title="Your verification">
        <div className="flex flex-wrap items-center gap-3">
          <Badge tone={VERIFICATION_TONE[data.status] ?? 'neutral'} dot>
            {VERIFICATION_LABEL[data.status] ?? data.status}
          </Badge>
          <p className="text-sm text-ink/60">{VERIFICATION_HELP[data.status]}</p>
        </div>
        {data.note && (
          <p className="mt-3 rounded-lg bg-brick/5 px-3 py-2 text-sm text-brick">
            <span className="font-semibold">From our team:</span> {data.note}
          </p>
        )}
      </Panel>

      <Panel title="Documents">
        <ul className="divide-y divide-line">
          {data.requirements.map((req) => {
            const type = chosen[req.key] ?? req.accepts.find(have) ?? req.accepts[0]!
            const current = have(type)
            return (
              <li key={req.key} className="py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-ink">
                      {req.label} {!req.required && <span className="text-xs font-normal text-ink/45">(optional)</span>}
                    </p>
                    {req.accepts.length > 1 && (
                      <div className="mt-2 max-w-xs">
                        <SelectField label="Which document?" value={type} disabled={!data.canEdit} onChange={(e) => setChosen({ ...chosen, [req.key]: e.target.value })}>
                          {req.acceptsLabels.map((option) => (
                            <option key={option.docType} value={option.docType}>
                              {option.label}
                            </option>
                          ))}
                        </SelectField>
                      </div>
                    )}
                    {current ? (
                      <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-ink/60">
                        <CheckCircle2 className="h-4 w-4 text-teal" aria-hidden />
                        Uploaded ({Math.max(1, Math.round(current.fileSize / 1024))} KB)
                        <Badge tone={current.status === 'approved' ? 'teal' : current.status === 'rejected' ? 'brick' : 'neutral'}>
                          {current.status === 'approved' ? 'Approved' : current.status === 'rejected' ? 'Not approved' : 'Waiting'}
                        </Badge>
                      </p>
                    ) : (
                      <p className="mt-2 text-xs text-ink/45">{req.required ? 'Not uploaded yet' : 'Not uploaded'}</p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {current && (
                      <Button size="sm" variant="secondary" onClick={() => openPrivateFile(`/verification/documents/${type}/file`)}>
                        View
                      </Button>
                    )}
                    {data.canEdit && (
                      <>
                        <label className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-white px-3 py-1.5 text-xs font-medium text-ink transition hover:bg-paper ${busy ? 'pointer-events-none opacity-50' : ''}`}>
                          <Upload className="h-3.5 w-3.5" />
                          {current ? 'Replace' : 'Upload'}
                          <input type="file" accept={DOC_ACCEPT} className="sr-only" onChange={(e) => { void upload(type, e.target.files?.[0]); e.target.value = '' }} />
                        </label>
                        {current && (
                          <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(async () => { await apiClient.delete(`/verification/documents/${type}`); reload() }, 'Document removed')}>
                            Remove
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
        {problem && <p role="alert" className="mt-2 text-sm text-brick">{problem}</p>}
        <p className="mt-3 text-xs text-ink/45">JPG, PNG, WebP or PDF, up to 10 MB each. Your documents are private: only you and our verification team can open them.</p>

        {data.canEdit && (
          <div className="mt-4 flex justify-end">
            <Button disabled={busy || !data.canSubmit} title={data.canSubmit ? undefined : 'Upload the required documents first'} onClick={() => run(async () => { await apiClient.post('/verification/submit'); reload() }, 'Sent for review')}>
              Send for review
            </Button>
          </div>
        )}
      </Panel>
    </div>
  )
}

interface QueuePerson {
  id: string
  fullName: string
  email: string
  role: string
  status: string
  submittedAt: string | null
  documents: number
}

export function LiveVerificationQueuePage() {
  const [status, setStatus] = useState('pending')
  const [offset, setOffset] = useState(0)
  const [reviewing, setReviewing] = useState<string | null>(null)
  const { data, error, loading, reload } = useLoad(
    () => apiClient.get<{ people: QueuePerson[] }>('/admin/verification', { params: { status, limit: 25, offset } }).then((r) => r.people),
    [status, offset],
  )
  const people = data ?? []

  return (
    <div className="space-y-5">
      <SelectField label="Show" value={status} onChange={(e) => { setOffset(0); setStatus(e.target.value) }}>
        {['pending', 'resubmission_required', 'rejected', 'verified', 'unverified'].map((value) => (
          <option key={value} value={value}>
            {VERIFICATION_LABEL[value]}
          </option>
        ))}
      </SelectField>

      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && !error && <Loading />}
      {data && people.length === 0 && <EmptyState icon={BadgeCheck} title={status === 'pending' ? 'Nothing to review' : 'No one here'} description={status === 'pending' ? 'New submissions will appear here and in your notifications.' : 'No accounts have this status.'} />}

      {people.length > 0 && (
        <Panel title={VERIFICATION_LABEL[status] ?? status}>
          <ul className="divide-y divide-line">
            {people.map((person) => (
              <li key={person.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink">{person.fullName}</p>
                  <p className="truncate text-xs text-ink/50">
                    {person.email} · {ROLE_LABEL[person.role] ?? person.role} · {person.documents} document{person.documents === 1 ? '' : 's'}
                    {person.submittedAt ? ` · sent ${timeAgo(person.submittedAt)}` : ''}
                  </p>
                </div>
                <Button size="sm" onClick={() => setReviewing(person.id)}>
                  {status === 'pending' ? 'Review' : 'Open'}
                </Button>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}>
              Previous
            </Button>
            <Button size="sm" variant="ghost" disabled={people.length < 25} onClick={() => setOffset(offset + 25)}>
              Next
            </Button>
          </div>
        </Panel>
      )}

      {reviewing && <ReviewVerificationModal userId={reviewing} onClose={() => setReviewing(null)} onDone={reload} />}
    </div>
  )
}

function ReviewVerificationModal({ userId, onClose, onDone }: { userId: string; onClose: () => void; onDone: () => void }) {
  const { data, error, loading, reload } = useLoad(() => apiClient.get<VerificationOverview>(`/admin/verification/${userId}`), [userId])
  const [note, setNote] = useState('')
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()

  const decide = async (decision: 'approve' | 'reject' | 'request_changes') => {
    setTouched(true)
    if (decision !== 'approve' && note.trim().length < 3) return
    const ok = await run(
      () => apiClient.post(`/admin/verification/${userId}/decision`, { decision, ...(note.trim() ? { note: note.trim() } : {}) }),
      decision === 'approve' ? 'Approved. The person is now verified.' : 'Decision sent to the person',
    )
    if (ok) {
      onDone()
      onClose()
    }
  }

  return (
    <Modal title={data?.person?.fullName ?? 'Verification'} subtitle={data?.person ? `${data.person.email} · ${ROLE_LABEL[data.person.role] ?? data.person.role}` : undefined} onClose={onClose}>
      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <div className="space-y-4">
          <Badge tone={VERIFICATION_TONE[data.status] ?? 'neutral'} dot>
            {VERIFICATION_LABEL[data.status] ?? data.status}
          </Badge>

          <ul className="divide-y divide-line rounded-lg border border-line">
            {data.documents.length === 0 && <li className="px-3 py-3 text-sm text-ink/50">No documents uploaded.</li>}
            {data.documents.map((doc) => (
              <li key={doc.docType} className="flex items-center justify-between gap-3 px-3 py-2.5">
                <span className="min-w-0 truncate text-sm text-ink">{doc.label}</span>
                <Button size="sm" variant="secondary" onClick={() => openPrivateFile(`/admin/verification/${userId}/documents/${doc.docType}/file`)}>
                  View
                </Button>
              </li>
            ))}
          </ul>
          <p className="text-xs text-ink/45">Opening a document is recorded in the audit log.</p>

          {data.missing.length > 0 && <p className="rounded-lg bg-amber/10 px-3 py-2 text-xs text-ink/70">Still missing: {data.requirements.filter((r) => data.missing.includes(r.key)).map((r) => r.label).join('; ')}.</p>}

          {data.status === 'pending' ? (
            <>
              <TextAreaField label="Note to the person (required to reject or ask for changes)" value={note} onChange={(e) => setNote(e.target.value)} error={touched && note.trim().length < 3 ? 'Tell them what is wrong, so they can fix it.' : undefined} />
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="ghost" disabled={busy} onClick={() => decide('request_changes')}>
                  Ask for changes
                </Button>
                <Button variant="danger" disabled={busy} onClick={() => decide('reject')}>
                  Reject
                </Button>
                <Button disabled={busy} onClick={() => decide('approve')}>
                  Approve
                </Button>
              </div>
            </>
          ) : (
            data.note && <p className="text-sm text-ink/60">Last note: {data.note}</p>
          )}
        </div>
      )}
    </Modal>
  )
}

/* =============================================================================
 * MESSAGES
 * ========================================================================== */

interface Conversation {
  id: string
  projectId: string
  projectName: string
  kind: 'team' | 'direct'
  peer: { id: string; fullName: string; role: string } | null
  memberCount: number
  lastMessage: string | null
  lastAt: string | null
  unread: number
}
interface ChatMessage {
  id: string
  senderId: string
  senderName: string
  mine: boolean
  body: string
  createdAt: string
}

const conversationTitle = (c: Conversation) => (c.kind === 'team' ? `${c.projectName} (team)` : (c.peer?.fullName ?? 'Private chat'))
const conversationSubtitle = (c: Conversation) => (c.kind === 'team' ? `Everyone on the project · ${c.memberCount} people` : `${ROLE_LABEL[c.peer?.role ?? ''] ?? 'Team member'} · ${c.projectName}`)

export function LiveMessagesPage() {
  const [params, setParams] = useSearchParams()
  const [activeId, setActiveId] = useState<string | null>(params.get('c'))
  const list = useLoad(() => apiClient.get<{ conversations: Conversation[]; unreadTotal: number }>('/conversations'), [])

  // New messages arrive without a page refresh: check the list every 15 seconds.
  useEffect(() => {
    const timer = window.setInterval(() => document.visibilityState === 'visible' && list.reload(), 15_000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (list.error && !list.data) return <LoadError message={list.error} onRetry={list.reload} />
  if (list.loading && !list.data) return <Loading />
  const conversations = list.data?.conversations ?? []
  if (conversations.length === 0) {
    return <EmptyState icon={ShieldCheck} title="No conversations yet" description="When you are on a project, its team chat and your private chats with the people on it appear here." />
  }
  const active = conversations.find((c) => c.id === activeId) ?? null
  const choose = (id: string | null) => {
    setActiveId(id)
    setParams(id ? { c: id } : {}, { replace: true })
  }

  return (
    <div className="grid gap-4 md:grid-cols-[300px_1fr]">
      <aside className={`${active ? 'hidden md:block' : ''} rounded-2xl border border-line bg-white shadow-sm`}>
        <ul className="divide-y divide-line">
          {conversations.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => choose(c.id)} className={`flex w-full items-start gap-3 px-4 py-3 text-left transition hover:bg-paper/70 ${c.id === activeId ? 'bg-paper' : ''}`}>
                <span className="min-w-0 flex-1">
                  <span className={`block truncate text-sm ${c.unread > 0 ? 'font-semibold text-ink' : 'font-medium text-ink/80'}`}>{conversationTitle(c)}</span>
                  <span className="block truncate text-xs text-ink/50">{c.lastMessage ?? (c.kind === 'team' ? 'No messages yet' : c.projectName)}</span>
                </span>
                <span className="flex shrink-0 flex-col items-end gap-1">
                  {c.lastAt && <span className="text-[10px] text-ink/40">{timeAgo(c.lastAt)}</span>}
                  {c.unread > 0 && <span className="rounded-full bg-teal px-1.5 text-[10px] font-semibold leading-4 text-white">{c.unread}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <section className={`${active ? '' : 'hidden md:flex'} min-h-[24rem] flex-col rounded-2xl border border-line bg-white shadow-sm`}>
        {active ? (
          <ChatThread key={active.id} conversation={active} onBack={() => choose(null)} onRead={list.reload} />
        ) : (
          <p className="m-auto px-6 text-sm text-ink/45">Choose a conversation to start.</p>
        )}
      </section>
    </div>
  )
}

function ChatThread({ conversation, onBack, onRead }: { conversation: Conversation; onBack: () => void; onRead: () => void }) {
  const { data, error, loading, reload } = useLoad(() => apiClient.get<{ messages: ChatMessage[] }>(`/conversations/${conversation.id}/messages`), [conversation.id])
  const [text, setText] = useState('')
  const { busy, run } = useAction()
  const bottom = useRef<HTMLDivElement>(null)
  const messages = data?.messages ?? []

  // Check for new messages every 8 seconds while the chat is open.
  useEffect(() => {
    const timer = window.setInterval(() => document.visibilityState === 'visible' && reload(), 8_000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.id])

  // Show the newest message, and tell the server (and the bell) that everything has been read.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
    if (!data) return
    apiClient
      .post(`/conversations/${conversation.id}/read`)
      .then(() => {
        onRead()
        window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED))
      })
      .catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, conversation.id])

  const send = async () => {
    const body = text.trim()
    if (!body) return
    const ok = await run(async () => {
      await apiClient.post(`/conversations/${conversation.id}/messages`, { body })
      reload()
    })
    if (ok) setText('')
  }

  return (
    <>
      <header className="flex items-center gap-3 border-b border-line px-4 py-3">
        <button type="button" onClick={onBack} className="text-sm text-ink/60 hover:text-ink md:hidden" aria-label="Back to conversations">
          ←
        </button>
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-ink">{conversationTitle(conversation)}</p>
          <p className="truncate text-xs text-ink/50">{conversationSubtitle(conversation)}</p>
        </div>
      </header>

      <div className="max-h-[28rem] min-h-[14rem] flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {error && !data && <LoadError message={error} onRetry={reload} />}
        {loading && !data && !error && <Loading />}
        {data && messages.length === 0 && <p className="py-8 text-center text-sm text-ink/45">No messages yet. Say hello.</p>}
        {messages.map((message) => (
          <div key={message.id} className={`flex ${message.mine ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[80%] rounded-2xl px-3.5 py-2 ${message.mine ? 'bg-teal text-white' : 'bg-paper text-ink'}`}>
              {!message.mine && conversation.kind === 'team' && <p className="text-[11px] font-semibold opacity-70">{message.senderName}</p>}
              <p className="whitespace-pre-wrap break-words text-sm">{message.body}</p>
              <p className={`mt-1 text-[10px] ${message.mine ? 'text-white/70' : 'text-ink/40'}`}>{timeAgo(message.createdAt)}</p>
            </div>
          </div>
        ))}
        <div ref={bottom} />
      </div>

      <form
        className="flex items-end gap-2 border-t border-line p-3"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send()
            }
          }}
          rows={1}
          maxLength={2000}
          placeholder="Write a message"
          aria-label="Write a message"
          className="max-h-32 min-h-[2.5rem] flex-1 resize-none rounded-xl border border-line bg-white px-3 py-2 text-sm text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-teal/50"
        />
        <Button type="submit" disabled={busy || !text.trim()}>
          Send
        </Button>
      </form>
    </>
  )
}

/* =============================================================================
 * DECISIONS: what needs my attention
 * ========================================================================== */

interface DecisionItem {
  id: string
  kind: string
  title: string
  description: string
  priority: 'high' | 'normal'
  entityType: 'project' | 'dispute' | 'verification' | 'wallet' | 'tender'
  entityId: string | null
  createdAt: string
}

export function LiveDecisionsPage() {
  const paths = usePaths()
  const { data, error, loading, reload } = useLoad(() => apiClient.get<{ decisions: DecisionItem[] }>('/decisions').then((r) => r.decisions), [])

  const linkFor = (item: DecisionItem) => {
    if (item.entityType === 'project' && item.entityId) return `${paths.projects}/${item.entityId}`
    if (item.entityType === 'dispute' && item.entityId) return `${paths.base}/disputes/${item.entityId}`
    if (item.entityType === 'verification') return `${paths.base}/verification`
    if (item.entityType === 'tender' && item.entityId) return `${paths.base}/bids/${item.entityId}`
    return paths.wallet
  }

  if (error && !data) return <LoadError message={error} onRetry={reload} />
  if (loading && !data) return <Loading />
  const items = data ?? []
  if (items.length === 0) return <EmptyState icon={CheckCircle2} title="You are all caught up" description="Nothing needs your attention right now. New tasks will appear here." />

  return (
    <Panel title={`${items.length} ${items.length === 1 ? 'thing needs' : 'things need'} your attention`} action={<Button size="sm" variant="ghost" onClick={reload}>Refresh</Button>}>
      <ul className="divide-y divide-line">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-sm font-medium text-ink">
                {item.title}
                {item.priority === 'high' && <Badge tone="amber">Needs action</Badge>}
              </p>
              <p className="mt-0.5 text-xs text-ink/55">{item.description}</p>
            </div>
            <Link to={linkFor(item)} className="shrink-0 rounded-lg border border-line bg-white px-3 py-1.5 text-xs font-semibold text-ink transition hover:bg-paper">
              Open
            </Link>
          </li>
        ))}
      </ul>
    </Panel>
  )
}

/* =============================================================================
 * BIDDING
 * ========================================================================== */

interface Tender {
  id: string
  projectId: string
  projectName: string
  description: string | null
  location: string | null
  stage: string
  brief: string | null
  budgetKobo: number | null
  deadline: string | null
  status: 'open' | 'awarded' | 'closed'
  bidCount: number
  awardedBidId: string | null
  owner: { id: string; fullName: string }
  openedAt: string
  myBid: { id: string; status: string; amountKobo: number } | null
}
interface Bid {
  id: string
  tenderId: string
  contractor: { id: string; fullName: string; company: string | null; trustScore: number; verificationStatus: string }
  amountKobo: number
  durationDays: number
  proposal: string
  status: 'submitted' | 'shortlisted' | 'withdrawn' | 'awarded' | 'rejected'
  createdAt: string
  updatedAt: string
  projectName?: string
  tenderStatus?: string
  deadline?: string | null
}

const BID_STATUS: Record<string, { label: string; tone: 'neutral' | 'amber' | 'teal' | 'brick' }> = {
  submitted: { label: 'Submitted', tone: 'neutral' },
  shortlisted: { label: 'Shortlisted', tone: 'amber' },
  awarded: { label: 'Won', tone: 'teal' },
  rejected: { label: 'Not selected', tone: 'brick' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral' },
}
const TENDER_STATUS: Record<string, { label: string; tone: 'neutral' | 'amber' | 'teal' | 'brick' }> = {
  open: { label: 'Open for bids', tone: 'teal' },
  awarded: { label: 'Awarded', tone: 'neutral' },
  closed: { label: 'Closed', tone: 'neutral' },
}
const deadlineLabel = (deadline: string | null) => (deadline ? `Bids close ${new Date(`${deadline}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}` : 'No deadline')

/** Client: my tenders, and a button to open a project for bids. */
export function LiveTendersPage() {
  const paths = usePaths()
  const [opening, setOpening] = useState(false)
  const { data, error, loading, reload } = useLoad(() => apiClient.get<{ tenders: Tender[] }>('/tenders/mine', { params: { limit: 50 } }).then((r) => r.tenders), [])
  const tenders = data ?? []

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-ink/60">Open a project for bids, compare what contractors offer, and choose the best one.</p>
        <Button icon={<Plus className="h-4 w-4" />} onClick={() => setOpening(true)}>
          Open a project for bids
        </Button>
      </div>

      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && !error && <Loading />}
      {data && tenders.length === 0 && <EmptyState icon={Landmark} title="No projects open for bids" description="Open a project that has no contractor yet, and verified builders can send you their offers." />}

      {tenders.length > 0 && (
        <Panel title="Your tenders">
          <ul className="divide-y divide-line">
            {tenders.map((tender) => (
              <li key={tender.id}>
                <Link to={`${paths.base}/bids/${tender.id}`} className="flex flex-wrap items-center justify-between gap-3 py-3 hover:bg-paper/60">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-ink">{tender.projectName}</span>
                    <span className="block truncate text-xs text-ink/50">
                      {tender.bidCount} {tender.bidCount === 1 ? 'bid' : 'bids'} · {tender.budgetKobo !== null ? formatKobo(tender.budgetKobo) : 'No budget'} · {tender.status === 'open' ? deadlineLabel(tender.deadline) : TENDER_STATUS[tender.status]?.label}
                    </span>
                  </span>
                  <Badge tone={TENDER_STATUS[tender.status]?.tone ?? 'neutral'}>{TENDER_STATUS[tender.status]?.label ?? tender.status}</Badge>
                </Link>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {opening && <OpenTenderModal onClose={() => setOpening(false)} onDone={reload} />}
    </div>
  )
}

function OpenTenderModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const projects = useLoad(() => apiClient.get<{ projects: Project[] }>('/projects', { params: { limit: 100 } }).then((r) => r.projects), [])
  const open = (projects.data ?? []).filter((p) => !p.contractorId && !['completed', 'cancelled'].includes(p.status) && (p.relations ?? []).includes('owner'))
  const [projectId, setProjectId] = useState('')
  const [brief, setBrief] = useState('')
  const [deadline, setDeadline] = useState('')
  const [budget, setBudget] = useState('')
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()
  const chosen = projectId || open[0]?.id || ''
  const today = new Date().toISOString().slice(0, 10)
  const errors = { deadline: !deadline || deadline >= today ? undefined : 'The deadline cannot be in the past.', budget: !budget.trim() || nairaToKobo(budget) > 0 ? undefined : 'Enter an amount, or leave it blank.' }

  return (
    <Modal title="Open a project for bids" subtitle="Contractors will see the project name, location and your brief. They cannot see your messages or documents." onClose={onClose}>
      {projects.loading && !projects.data ? (
        <Loading />
      ) : open.length === 0 ? (
        <p className="text-sm text-ink/60">You have no projects waiting for a contractor. Create a project first, or note that a project that already has a contractor cannot be opened for bids.</p>
      ) : (
        <form
          className="space-y-4"
          noValidate
          onSubmit={async (event) => {
            event.preventDefault()
            setTouched(true)
            if (errors.deadline || errors.budget) return
            const ok = await run(
              () => apiClient.post(`/projects/${chosen}/tender`, { ...(brief.trim() ? { brief: brief.trim() } : {}), ...(deadline ? { deadline } : {}), ...(budget.trim() ? { budgetKobo: nairaToKobo(budget) } : {}) }),
              'Your project is open for bids',
            )
            if (ok) {
              onDone()
              onClose()
            }
          }}
        >
          <SelectField label="Project" value={chosen} onChange={(e) => setProjectId(e.target.value)}>
            {open.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectField>
          <TextAreaField label="What do you need built?" value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="Describe the work, materials, quality you expect, and anything bidders should know." />
          <FormField label="Last day for bids" type="date" min={today} value={deadline} onChange={(e) => setDeadline(e.target.value)} error={touched ? errors.deadline : undefined} />
          <FormField label="Budget for bidders to see (₦, optional)" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} error={touched ? errors.budget : undefined} />
          <div className="flex justify-end gap-3 pt-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              Open for bids
            </Button>
          </div>
        </form>
      )}
    </Modal>
  )
}

/** Contractor: open tenders to bid on, and my own bids. */
export function LiveContractorBidsPage() {
  const paths = usePaths()
  const [search, setSearch] = useState('')
  const [q, setQ] = useState('')
  const tenders = useLoad(() => apiClient.get<{ tenders: Tender[] }>('/tenders', { params: { q, limit: 50 } }).then((r) => r.tenders), [q])
  const mine = useLoad(() => apiClient.get<{ bids: Bid[] }>('/bids/mine', { params: { limit: 50 } }).then((r) => r.bids), [])

  return (
    <div className="space-y-6">
      <Panel title="My bids">
        {mine.error && !mine.data && <LoadError message={mine.error} onRetry={mine.reload} />}
        {mine.loading && !mine.data && <Loading />}
        {mine.data && mine.data.length === 0 && <p className="text-sm text-ink/50">You have not bid on anything yet. Open projects are listed below.</p>}
        {mine.data && mine.data.length > 0 && (
          <ul className="divide-y divide-line">
            {mine.data.map((bid) => (
              <li key={bid.id}>
                <Link to={`${paths.base}/bids/${bid.tenderId}`} className="flex flex-wrap items-center justify-between gap-3 py-3 hover:bg-paper/60">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-ink">{bid.projectName}</span>
                    <span className="block text-xs text-ink/50">
                      {formatKobo(bid.amountKobo)} · {bid.durationDays} days
                    </span>
                  </span>
                  <Badge tone={BID_STATUS[bid.status]?.tone ?? 'neutral'}>{BID_STATUS[bid.status]?.label ?? bid.status}</Badge>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <div className="space-y-4">
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            setQ(search.trim())
          }}
        >
          <FormField label="Find projects to bid on" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Project name or location" />
          <Button type="submit" variant="secondary">
            Search
          </Button>
        </form>

        {tenders.error && !tenders.data && <LoadError message={tenders.error} onRetry={tenders.reload} />}
        {tenders.loading && !tenders.data && <Loading />}
        {tenders.data && tenders.data.length === 0 && <EmptyState icon={Landmark} title="No open projects right now" description="New projects open for bids appear here. You will also get a notification." />}
        {tenders.data && tenders.data.length > 0 && (
          <Panel title="Open for bids">
            <ul className="divide-y divide-line">
              {tenders.data.map((tender) => (
                <li key={tender.id}>
                  <Link to={`${paths.base}/bids/${tender.id}`} className="flex flex-wrap items-center justify-between gap-3 py-3 hover:bg-paper/60">
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-ink">{tender.projectName}</span>
                      <span className="block truncate text-xs text-ink/50">
                        {tender.location ?? 'Location not given'} · {tender.budgetKobo !== null ? formatKobo(tender.budgetKobo) : 'Budget not shown'} · {deadlineLabel(tender.deadline)}
                      </span>
                    </span>
                    {tender.myBid ? <Badge tone={BID_STATUS[tender.myBid.status]?.tone ?? 'neutral'}>You bid {formatKobo(tender.myBid.amountKobo)}</Badge> : <span className="text-xs font-semibold text-teal">Bid now</span>}
                  </Link>
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </div>
    </div>
  )
}

/** One tender: the client compares and awards; a contractor reads it and bids. */
export function LiveTenderPage() {
  const { tenderId = '' } = useParams()
  const paths = usePaths()
  const { data, error, loading, reload } = useLoad(() => apiClient.get<{ tender: Tender; bids?: Bid[]; myBid?: Bid | null; canManage: boolean; canBid?: boolean }>(`/tenders/${tenderId}`), [tenderId])
  const { busy, run } = useAction()
  const [awarding, setAwarding] = useState<Bid | null>(null)

  if (error && !data) return <LoadError message={error} onRetry={reload} />
  if (loading && !data) return <Loading />
  if (!data) return null
  const { tender } = data
  const status = TENDER_STATUS[tender.status]

  return (
    <div className="space-y-5">
      <Link to={`${paths.base}/bids`} className="text-sm text-ink/60 hover:text-ink">
        ← Back to bids
      </Link>

      <Panel title={tender.projectName}>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={status?.tone ?? 'neutral'}>{status?.label ?? tender.status}</Badge>
          <span className="text-sm text-ink/60">
            {tender.location ?? 'Location not given'} · {tender.budgetKobo !== null ? `Budget ${formatKobo(tender.budgetKobo)}` : 'Budget not shown'} · {deadlineLabel(tender.deadline)}
          </span>
        </div>
        {tender.description && <p className="mt-3 whitespace-pre-wrap text-sm text-ink/70">{tender.description}</p>}
        {tender.brief && (
          <>
            <p className="mt-3 text-xs font-semibold uppercase tracking-wide text-ink/40">What is needed</p>
            <p className="mt-1 whitespace-pre-wrap text-sm text-ink">{tender.brief}</p>
          </>
        )}
        {!data.canManage && <p className="mt-3 text-xs text-ink/50">Posted by {tender.owner.fullName}</p>}
      </Panel>

      {data.canManage ? (
        <>
          <Panel title={`${data.bids?.length ?? 0} ${data.bids?.length === 1 ? 'bid' : 'bids'}, lowest first`}>
            {(data.bids ?? []).length === 0 ? (
              <p className="text-sm text-ink/50">No bids yet. Contractors will be told when you open a project, and you will be notified of every bid.</p>
            ) : (
              <ul className="space-y-4">
                {(data.bids ?? []).map((bid) => (
                  <li key={bid.id} className="rounded-xl border border-line p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-ink">
                          {bid.contractor.fullName}
                          {bid.contractor.company ? <span className="font-normal text-ink/50"> · {bid.contractor.company}</span> : null}
                        </p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          <Badge tone={BID_STATUS[bid.status]?.tone ?? 'neutral'}>{BID_STATUS[bid.status]?.label ?? bid.status}</Badge>
                          <Badge tone={bid.contractor.verificationStatus === 'verified' ? 'teal' : 'neutral'}>{bid.contractor.verificationStatus === 'verified' ? 'Verified' : 'Not verified'}</Badge>
                          <span className="text-xs text-ink/50">Trust score {bid.contractor.trustScore}</span>
                        </div>
                      </div>
                      <div className="text-right">
                        <p className="text-lg font-semibold text-ink">{formatKobo(bid.amountKobo)}</p>
                        <p className="text-xs text-ink/50">{bid.durationDays} days</p>
                      </div>
                    </div>
                    <p className="mt-3 whitespace-pre-wrap text-sm text-ink/80">{bid.proposal}</p>
                    {tender.status === 'open' && ['submitted', 'shortlisted'].includes(bid.status) && (
                      <div className="mt-3 flex flex-wrap justify-end gap-2">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => run(async () => { await apiClient.post(`/bids/${bid.id}/shortlist`, { shortlisted: bid.status !== 'shortlisted' }); reload() })}
                        >
                          {bid.status === 'shortlisted' ? 'Remove from shortlist' : 'Shortlist'}
                        </Button>
                        <Button size="sm" disabled={busy} onClick={() => setAwarding(bid)}>
                          Award this bid
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          {tender.status === 'open' && (
            <div className="flex justify-end">
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  if (!window.confirm('Close this tender without choosing anyone? Every bidder will be told their bid was not selected.')) return
                  void run(async () => { await apiClient.post(`/tenders/${tender.id}/close`); reload() }, 'Tender closed')
                }}
              >
                Close without choosing
              </Button>
            </div>
          )}
          {tender.status === 'awarded' && (
            <p className="text-sm text-ink/60">
              The contract was awarded and the winner is now the contractor.{' '}
              <Link to={`${paths.projects}/${tender.projectId}`} className="font-semibold text-ink underline underline-offset-2">
                Open the project
              </Link>
            </p>
          )}
        </>
      ) : (
        <BidForm tender={tender} myBid={data.myBid ?? null} canBid={Boolean(data.canBid)} onChanged={reload} />
      )}

      {awarding && (
        <Modal title="Award this bid?" subtitle={`${awarding.contractor.fullName} offered ${formatKobo(awarding.amountKobo)} over ${awarding.durationDays} days.`} onClose={() => setAwarding(null)}>
          <p className="text-sm text-ink/70">
            They become the contractor on <span className="font-semibold">{tender.projectName}</span>, and every other bidder is told they were not selected. You can plan milestones and fund escrow next.
          </p>
          <div className="mt-5 flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setAwarding(null)}>
              Cancel
            </Button>
            <Button
              disabled={busy}
              onClick={async () => {
                const ok = await run(async () => { await apiClient.post(`/tenders/${tender.id}/award`, { bidId: awarding.id }); reload() }, 'Contract awarded')
                if (ok) setAwarding(null)
              }}
            >
              Award contract
            </Button>
          </div>
        </Modal>
      )}
    </div>
  )
}

function BidForm({ tender, myBid, canBid, onChanged }: { tender: Tender; myBid: Bid | null; canBid: boolean; onChanged: () => void }) {
  const [amount, setAmount] = useState(myBid ? String(myBid.amountKobo / 100) : '')
  const [days, setDays] = useState(myBid ? String(myBid.durationDays) : '')
  const [proposal, setProposal] = useState(myBid?.proposal ?? '')
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()

  const locked = myBid ? ['shortlisted', 'awarded', 'rejected'].includes(myBid.status) : false
  const errors = {
    amount: nairaToKobo(amount) > 0 ? undefined : 'Enter your price in naira.',
    days: Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 3650 ? undefined : 'Enter how many days the work will take.',
    proposal: proposal.trim().length >= 20 ? undefined : 'Explain your approach in at least a couple of sentences.',
  }

  return (
    <Panel title={myBid ? 'Your bid' : 'Place your bid'}>
      {myBid && (
        <p className="mb-3 flex items-center gap-2 text-sm text-ink/70">
          <Badge tone={BID_STATUS[myBid.status]?.tone ?? 'neutral'}>{BID_STATUS[myBid.status]?.label ?? myBid.status}</Badge>
          {myBid.status === 'awarded' && 'Congratulations, you are now the contractor on this project.'}
          {myBid.status === 'shortlisted' && 'The client is considering you. Your bid can no longer be changed.'}
          {myBid.status === 'rejected' && 'The client chose another contractor.'}
        </p>
      )}

      {!canBid && !myBid && <p className="text-sm text-ink/60">This tender is no longer taking bids.</p>}

      {(canBid || myBid) && !locked && canBid && (
        <form
          className="space-y-4"
          noValidate
          onSubmit={async (event) => {
            event.preventDefault()
            setTouched(true)
            if (Object.values(errors).some(Boolean)) return
            await run(async () => { await apiClient.put(`/tenders/${tender.id}/bid`, { amountKobo: nairaToKobo(amount), durationDays: Number(days), proposal: proposal.trim() }); onChanged() }, myBid ? 'Bid updated' : 'Bid sent')
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="Your price (₦)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} error={touched ? errors.amount : undefined} />
            <FormField label="Days to finish" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} error={touched ? errors.days : undefined} />
          </div>
          <TextAreaField label="Your approach" value={proposal} onChange={(e) => setProposal(e.target.value)} placeholder="Say how you would do the work, who would supervise it, what materials you would use, and why you are the right builder." error={touched ? errors.proposal : undefined} />
          <div className="flex flex-wrap justify-end gap-2">
            {myBid && myBid.status === 'submitted' && (
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  if (!window.confirm('Withdraw your bid? You can bid again before the deadline.')) return
                  void run(async () => { await apiClient.delete(`/tenders/${tender.id}/bid`); onChanged() }, 'Bid withdrawn')
                }}
              >
                Withdraw bid
              </Button>
            )}
            <Button type="submit" disabled={busy}>
              {myBid ? 'Update bid' : 'Send bid'}
            </Button>
          </div>
        </form>
      )}

      {myBid && locked && (
        <p className="text-sm text-ink/70">
          {formatKobo(myBid.amountKobo)} over {myBid.durationDays} days.
        </p>
      )}
    </Panel>
  )
}

/* =============================================================================
 * DOCUMENT VAULT
 * ========================================================================== */

interface VaultDocument {
  id: string
  projectId: string
  projectName: string
  title: string
  category: string
  visibility: 'team' | 'management'
  version: number
  fileName: string
  fileType: string
  fileSize: number
  uploadedBy: { id: string; fullName: string }
  createdAt: string
  updatedAt: string
}
interface DocumentVersion {
  version: number
  fileName: string
  fileType: string
  fileSize: number
  note: string | null
  uploadedBy: string
  createdAt: string
}

const DOCUMENT_CATEGORY: Record<string, string> = {
  land_ownership: 'Land ownership',
  contracts: 'Contracts',
  design: 'Designs',
  approvals: 'Approvals and permits',
  procurement: 'Procurement',
  inspection: 'Inspections',
  reports: 'Reports',
  payments: 'Payments',
  insurance: 'Insurance',
  warranties: 'Warranties',
  handover: 'Handover',
  compliance: 'Compliance',
  other: 'Other',
}
const DOC_FILE_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
const DOC_ACCEPT_ATTR = Object.keys(DOC_FILE_TYPES).map((ext) => `.${ext}`).join(',')
const MAX_VAULT_FILE = 15 * 1024 * 1024

/** The type the server expects, taken from the file name when the browser does not know it. */
function documentMime(file: File): string | null {
  const known = Object.values(DOC_FILE_TYPES)
  if (known.includes(file.type)) return file.type
  return DOC_FILE_TYPES[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? null
}
const fileSizeLabel = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)

export function LiveDocumentsPage() {
  const [projectId, setProjectId] = useState('')
  const [category, setCategory] = useState('')
  const [search, setSearch] = useState('')
  const [q, setQ] = useState('')
  const [offset, setOffset] = useState(0)
  const [uploading, setUploading] = useState(false)
  const [historyOf, setHistoryOf] = useState<VaultDocument | null>(null)
  const { busy, run } = useAction()

  const projects = useLoad(() => apiClient.get<{ projects: Project[] }>('/projects', { params: { limit: 100 } }).then((r) => r.projects), [])
  const { data, error, loading, reload } = useLoad(
    () => apiClient.get<{ documents: VaultDocument[] }>('/documents', { params: { projectId, category, q, limit: 25, offset } }).then((r) => r.documents),
    [projectId, category, q, offset],
  )
  const items = data ?? []

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            setOffset(0)
            setQ(search.trim())
          }}
        >
          <FormField label="Search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Title or file name" />
          <SelectField label="Project" value={projectId} onChange={(e) => { setOffset(0); setProjectId(e.target.value) }}>
            <option value="">All projects</option>
            {(projects.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </SelectField>
          <SelectField label="Type" value={category} onChange={(e) => { setOffset(0); setCategory(e.target.value) }}>
            <option value="">All types</option>
            {Object.entries(DOCUMENT_CATEGORY).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </SelectField>
          <Button type="submit" variant="secondary">Search</Button>
        </form>
        <Button icon={<Upload className="h-4 w-4" />} onClick={() => setUploading(true)}>
          Upload a document
        </Button>
      </div>

      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && !error && <Loading />}
      {data && items.length === 0 && <EmptyState icon={FileText} title="No documents here" description="Upload contracts, designs, permits and reports so everyone on the project can find them." />}

      {items.length > 0 && (
        <Panel title="Documents">
          <ul className="divide-y divide-line">
            {items.map((doc) => (
              <li key={doc.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-ink">{doc.title}</p>
                  <p className="truncate text-xs text-ink/50">
                    {doc.projectName} · {doc.fileName} · {fileSizeLabel(doc.fileSize)} · version {doc.version} · {doc.uploadedBy.fullName}, {timeAgo(doc.updatedAt)}
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    <Badge tone="neutral">{DOCUMENT_CATEGORY[doc.category] ?? doc.category}</Badge>
                    {doc.visibility === 'management' && <Badge tone="amber">Client and manager only</Badge>}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={() => openPrivateFile(`/documents/${doc.id}/file`)}>
                    Open
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setHistoryOf(doc)}>
                    Versions
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm(`Remove "${doc.title}"? It will disappear for everyone on the project.`)) return
                      void run(async () => { await apiClient.delete(`/documents/${doc.id}`); reload() }, 'Document removed')
                    }}
                  >
                    Remove
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}>
              Previous
            </Button>
            <Button size="sm" variant="ghost" disabled={items.length < 25} onClick={() => setOffset(offset + 25)}>
              Next
            </Button>
          </div>
        </Panel>
      )}

      {uploading && <UploadDocumentModal projects={projects.data ?? []} defaultProjectId={projectId} onClose={() => setUploading(false)} onDone={reload} />}
      {historyOf && <DocumentVersionsModal doc={historyOf} onClose={() => setHistoryOf(null)} onDone={reload} />}
    </div>
  )
}

function UploadDocumentModal({ projects, defaultProjectId, onClose, onDone }: { projects: Project[]; defaultProjectId: string; onClose: () => void; onDone: () => void }) {
  const [projectId, setProjectId] = useState(defaultProjectId || projects[0]?.id || '')
  const [title, setTitle] = useState('')
  const [category, setCategory] = useState('other')
  const [visibility, setVisibility] = useState<'team' | 'management'>('team')
  const [file, setFile] = useState<File | null>(null)
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()

  const project = projects.find((p) => p.id === projectId)
  const canChoose = (project?.relations ?? []).some((r) => ['owner', 'pm', 'admin'].includes(r))
  const mime = file ? documentMime(file) : null
  const errors = {
    project: projectId ? undefined : 'Choose a project.',
    title: title.trim().length >= 2 ? undefined : 'Give the document a title.',
    file: !file ? 'Choose a file.' : !mime ? 'Use a PDF, image, Word, Excel or PowerPoint file.' : file.size > MAX_VAULT_FILE ? 'That file is larger than 15 MB.' : undefined,
  }

  return (
    <Modal title="Upload a document" subtitle="Everyone on the project can see it unless you limit it to the client and project manager." onClose={onClose}>
      <form
        className="space-y-4"
        noValidate
        onSubmit={async (event) => {
          event.preventDefault()
          setTouched(true)
          if (Object.values(errors).some(Boolean) || !file || !mime) return
          const ok = await run(
            () => apiClient.postFile(`/projects/${projectId}/documents`, file, { title: title.trim(), category, ...(canChoose ? { visibility } : {}), fileName: file.name }, mime),
            'Document uploaded',
          )
          if (ok) {
            onDone()
            onClose()
          }
        }}
      >
        <SelectField label="Project" value={projectId} onChange={(e) => setProjectId(e.target.value)} error={touched ? errors.project : undefined}>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </SelectField>
        <FormField label="Title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Building contract" error={touched ? errors.title : undefined} />
        <SelectField label="Type" value={category} onChange={(e) => setCategory(e.target.value)}>
          {Object.entries(DOCUMENT_CATEGORY).map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </SelectField>
        {canChoose && (
          <SelectField label="Who can see it?" value={visibility} onChange={(e) => setVisibility(e.target.value as 'team' | 'management')}>
            <option value="team">Everyone on the project</option>
            <option value="management">Only the client and project manager</option>
          </SelectField>
        )}
        <div>
          <label className="block text-sm font-medium text-ink">File</label>
          <input type="file" accept={DOC_ACCEPT_ATTR} className="mt-1.5 block w-full text-sm text-ink/70" onChange={(e) => { setFile(e.target.files?.[0] ?? null); if (!title.trim() && e.target.files?.[0]) setTitle(e.target.files[0].name.replace(/\.[^.]+$/, '')) }} />
          {touched && errors.file && <p role="alert" className="mt-1 text-xs text-brick">{errors.file}</p>}
          <p className="mt-1 text-xs text-ink/45">PDF, image, Word, Excel or PowerPoint, up to 15 MB.</p>
        </div>
        <div className="flex justify-end gap-3 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy ? 'Uploading…' : 'Upload'}</Button>
        </div>
      </form>
    </Modal>
  )
}

function DocumentVersionsModal({ doc, onClose, onDone }: { doc: VaultDocument; onClose: () => void; onDone: () => void }) {
  const { data, error, loading, reload } = useLoad(() => apiClient.get<{ versions: DocumentVersion[]; canUpload: boolean }>(`/documents/${doc.id}`), [doc.id])
  const [note, setNote] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const { busy, run } = useAction()

  const addVersion = async (file: File | undefined) => {
    setProblem(null)
    if (!file) return
    const mime = documentMime(file)
    if (!mime) return setProblem('Use a PDF, image, Word, Excel or PowerPoint file.')
    if (file.size > MAX_VAULT_FILE) return setProblem('That file is larger than 15 MB.')
    await run(async () => {
      await apiClient.postFile(`/documents/${doc.id}/versions`, file, { ...(note.trim() ? { note: note.trim() } : {}), fileName: file.name }, mime)
      setNote('')
      reload()
      onDone()
    }, 'New version uploaded')
  }

  return (
    <Modal title={doc.title} subtitle="Every version is kept, so you can always go back." onClose={onClose}>
      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && (
        <div className="space-y-4">
          <ul className="divide-y divide-line rounded-lg border border-line">
            {data.versions.map((v) => (
              <li key={v.version} className="flex items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-sm text-ink">
                    Version {v.version} {v.version === doc.version && <span className="text-xs text-teal">(current)</span>}
                  </p>
                  <p className="truncate text-xs text-ink/50">
                    {v.fileName} · {fileSizeLabel(v.fileSize)} · {v.uploadedBy}, {timeAgo(v.createdAt)}
                    {v.note ? ` · ${v.note}` : ''}
                  </p>
                </div>
                <Button size="sm" variant="secondary" onClick={() => openPrivateFile(`/documents/${doc.id}/file?version=${v.version}`)}>
                  Open
                </Button>
              </li>
            ))}
          </ul>
          {data.canUpload && (
            <div className="space-y-2">
              <FormField label="What changed? (optional)" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Moved the kitchen wall" />
              <label className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-white px-3 py-2 text-sm font-medium text-ink transition hover:bg-paper ${busy ? 'pointer-events-none opacity-50' : ''}`}>
                <Upload className="h-4 w-4" />
                Upload a new version
                <input type="file" accept={DOC_ACCEPT_ATTR} className="sr-only" onChange={(e) => { void addVersion(e.target.files?.[0]); e.target.value = '' }} />
              </label>
              {problem && <p role="alert" className="text-sm text-brick">{problem}</p>}
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}

/* =============================================================================
 * DASHBOARD AND REPORTS
 * ========================================================================== */

interface DashKpi {
  key: string
  label: string
  value: number
  format: 'kobo' | 'count' | 'percent'
  hint?: string
  tone?: 'ink' | 'teal' | 'amber' | 'brick'
}
interface DashTable {
  id: string
  title: string
  columns: { key: string; label: string; format?: 'kobo' | 'count' | 'percent' }[]
  rows: Record<string, string | number | null>[]
}
interface DashboardData {
  role: string
  title: string
  kpis: DashKpi[]
  charts: (MetricChartSpec & { id: string; title: string; subtitle?: string })[]
  tables: DashTable[]
}

const cellValue = (format: 'kobo' | 'count' | 'percent' | undefined, value: string | number | null) => {
  if (value === null || value === undefined) return ''
  if (format === 'kobo') return formatKobo(Number(value))
  if (format === 'percent') return `${value}%`
  return String(value)
}

export function LiveDashboardPage() {
  const paths = usePaths()
  const { role } = useAuth()
  const { data, error, loading, reload } = useLoad(() => apiClient.get<DashboardData>('/dashboard'), [])

  if (error && !data) return <LoadError message={error} onRetry={reload} />
  if (loading && !data) return <Loading />
  if (!data) return null

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-ink">{data.title}</h2>
        <Button size="sm" variant="ghost" onClick={reload}>
          Refresh
        </Button>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {data.kpis.map((k) => (
          <StatCard
            key={k.key}
            label={k.label}
            value={k.format === 'kobo' ? formatKobo(k.value) : k.format === 'percent' ? `${k.value}%` : k.value.toLocaleString('en-US')}
            icon={k.format === 'kobo' ? Banknote : k.format === 'percent' ? BadgeCheck : ClipboardCheck}
            hint={k.hint}
            tone={k.tone ?? 'ink'}
          />
        ))}
      </div>

      {data.charts.length > 0 && (
        <div className="grid gap-4 lg:grid-cols-2">
          {data.charts.map((chart) => (
            <Panel key={chart.id} title={chart.title}>
              {chart.subtitle && <p className="-mt-1 mb-2 text-xs text-ink/45">{chart.subtitle}</p>}
              <MetricChart spec={chart} />
            </Panel>
          ))}
        </div>
      )}

      {data.tables.map((table) => (
        <Panel key={table.id} title={table.title}>
          {table.rows.length === 0 ? (
            <p className="text-sm text-ink/50">Nothing here yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs uppercase tracking-wide text-ink/45">
                    {table.columns.map((col) => (
                      <th key={col.key} className={`py-2 pr-4 font-medium ${col.format ? 'text-right' : ''}`}>
                        {col.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {table.rows.map((row, index) => (
                    <tr key={String(row.projectId ?? index)}>
                      {table.columns.map((col, i) => (
                        <td key={col.key} className={`py-2.5 pr-4 ${col.format ? 'text-right font-mono text-xs text-ink/80' : 'text-ink'}`}>
                          {i === 0 && row.projectId ? (
                            <Link to={`${paths.projects}/${row.projectId}`} className="font-medium underline-offset-2 hover:underline">
                              {cellValue(col.format, row[col.key] ?? null)}
                            </Link>
                          ) : col.format === 'percent' ? (
                            <span className="inline-flex items-center gap-2">
                              <span className="h-1.5 w-16 overflow-hidden rounded-full bg-ink/10">
                                <span className="block h-full rounded-full bg-teal" style={{ width: `${Math.min(100, Number(row[col.key] ?? 0))}%` }} />
                              </span>
                              {cellValue(col.format, row[col.key] ?? null)}
                            </span>
                          ) : (
                            cellValue(col.format, row[col.key] ?? null)
                          )}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      ))}

      {role !== 'admin' && <StatementDownload />}
    </div>
  )
}

/** Wallet statement as a spreadsheet. The file needs the person's login, so it is fetched and then saved. */
function StatementDownload() {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const { busy, run } = useAction()

  const download = () =>
    run(async () => {
      const blob = await apiClient.get<Blob>('/reports/statement.csv', { params: { from: from || undefined, to: to || undefined }, responseType: 'blob' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'build-os-statement.csv'
      link.click()
      URL.revokeObjectURL(url)
    })

  return (
    <Panel title="Wallet statement">
      <p className="text-sm text-ink/60">Download everything that went in and out of your wallet as a spreadsheet, for your records or your accountant.</p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <FormField label="From (optional)" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <FormField label="To (optional)" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        <Button variant="secondary" disabled={busy} onClick={download}>
          Download CSV
        </Button>
      </div>
    </Panel>
  )
}

/* =============================================================================
 * ADMIN: SYSTEM CHECK AND TEST EMAIL
 * ========================================================================== */

interface SystemCheck {
  key: string
  label: string
  status: 'ok' | 'warn' | 'fail'
  detail: string
}
interface EmailTestResult {
  ok: boolean
  status?: number
  error?: string
  to: string
  from: string | null
  hint: string
}

export function LiveSystemPage() {
  const { data, error, loading, reload } = useLoad(() => apiClient.get<{ ok: boolean; readyForRealUsers: boolean; lenient: { key: string; label: string; fix: string }[]; demoDataAvailable: boolean; checks: SystemCheck[] }>('/admin/system-check'), [])
  const [to, setTo] = useState('')
  const [result, setResult] = useState<EmailTestResult | null>(null)
  const { busy, run } = useAction()

  const icon = (status: SystemCheck['status']) =>
    status === 'ok' ? <CheckCircle2 className="h-5 w-5 text-teal" aria-label="OK" /> : status === 'warn' ? <ClipboardCheck className="h-5 w-5 text-amber" aria-label="Warning" /> : <XCircle className="h-5 w-5 text-brick" aria-label="Problem" />

  return (
    <div className="space-y-5">
      {data && (
        <Panel title={data.readyForRealUsers ? 'Ready for real users' : `Test settings are on (${data.lenient.length})`}>
          {data.readyForRealUsers ? (
            <p className="text-sm text-teal">Every safety setting is strict. This is how the live site should run.</p>
          ) : (
            <>
              <p className="text-sm text-ink/70">These make testing easier, and they must be tightened before real people and real money arrive. Each line says what to change.</p>
              <ul className="mt-3 space-y-2">
                {data.lenient.map((item) => (
                  <li key={item.key} className="rounded-lg bg-amber/10 px-3 py-2 text-sm">
                    <span className="block text-ink">{item.label}</span>
                    <span className="mt-0.5 block font-mono text-xs text-ink/60">Tighten: {item.fix}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Panel>
      )}

      <Panel title="Is everything set up?" action={<Button size="sm" variant="ghost" onClick={reload}>Check again</Button>}>
        {error && !data && <LoadError message={error} onRetry={reload} />}
        {loading && !data && !error && <Loading />}
        {data && (
          <>
            <p className={`mb-3 text-sm font-medium ${data.ok ? 'text-teal' : 'text-brick'}`}>{data.ok ? 'No problems found. Warnings are things worth a look before real users arrive.' : 'Some things need fixing before this is ready for real use.'}</p>
            <ul className="divide-y divide-line">
              {data.checks.map((check) => (
                <li key={check.key} className="flex items-start gap-3 py-3">
                  <span className="mt-0.5 shrink-0">{icon(check.status)}</span>
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-ink">{check.label}</span>
                    <span className="block text-xs text-ink/60">{check.detail}</span>
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>

      {data?.demoDataAvailable && <DemoDataPanel />}

      <Panel title="Send a test email">
        <p className="text-sm text-ink/60">Sends a real email through your email service and shows exactly what it answered. Leave the address empty to send to yourself.</p>
        <form
          className="mt-3 flex flex-wrap items-end gap-3"
          onSubmit={async (event) => {
            event.preventDefault()
            setResult(null)
            await run(async () => setResult(await apiClient.post<EmailTestResult>('/admin/email-test', to.trim() ? { to: to.trim() } : {})))
          }}
        >
          <FormField label="Send to (optional)" type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@example.com" />
          <Button type="submit" disabled={busy}>
            {busy ? 'Sending…' : 'Send test email'}
          </Button>
        </form>
        {result && (
          <div className={`mt-4 rounded-lg px-3 py-3 text-sm ${result.ok ? 'bg-teal/10 text-ink' : 'bg-brick/5 text-ink'}`}>
            <p className="font-semibold">{result.ok ? `Sent to ${result.to}.` : `Not sent to ${result.to}.`}</p>
            {result.error && <p className="mt-1 text-xs text-ink/70">Resend said: {result.error}</p>}
            <p className="mt-1 text-xs text-ink/70">{result.hint}</p>
            {result.from && <p className="mt-1 text-[11px] text-ink/45">Sender: {result.from}</p>}
          </div>
        )}
      </Panel>
    </div>
  )
}

/* =============================================================================
 * PROCUREMENT: material requests, supplier quotes, purchase orders, deliveries
 * ========================================================================== */

interface ProcItem {
  description: string
  quantity: number
  unit: string
}
interface ProcRequest {
  id: string
  projectId: string
  projectName: string
  title: string
  items: ProcItem[]
  neededBy: string | null
  deliveryAddress: string | null
  notes: string | null
  status: 'open' | 'ordered' | 'delivered' | 'verified' | 'cancelled'
  quoteCount: number
  createdBy: string
  createdAt: string
  updatedAt: string
  order: { number: string | null; supplier: { id: string; fullName: string }; totalKobo: number; orderedAt: string; deliveredAt: string | null; deliveryNote: string | null; verifiedAt: string | null } | null
  myQuote: { id: string; status: string; totalKobo: number } | null
}
interface ProcQuote {
  id: string
  supplier: { id: string; fullName: string; company: string | null; trustScore: number; verificationStatus: string }
  lines: { unitPriceKobo: number; lineTotalKobo: number }[]
  totalKobo: number
  deliveryDays: number
  validUntil: string | null
  notes: string | null
  status: 'submitted' | 'shortlisted' | 'accepted' | 'rejected' | 'withdrawn'
}

const REQUEST_STATUS: Record<string, { label: string; tone: 'neutral' | 'amber' | 'teal' | 'brick' }> = {
  open: { label: 'Open for quotes', tone: 'amber' },
  ordered: { label: 'Ordered', tone: 'neutral' },
  delivered: { label: 'Delivered, to check', tone: 'amber' },
  verified: { label: 'Paid', tone: 'teal' },
  cancelled: { label: 'Cancelled', tone: 'brick' },
}
const itemsSummary = (items: ProcItem[]) => `${items[0]?.quantity} ${items[0]?.unit} ${items[0]?.description}${items.length > 1 ? ` and ${items.length - 1} more` : ''}`

/** Team: requests on my projects. Supplier: open requests to quote on, and my quotes and orders. */
export function LiveProcurementPage({ view }: { view?: 'open' | 'mine' }) {
  const paths = usePaths()
  const { role } = useAuth()
  const isSupplier = role === 'market_place'
  const [scope, setScope] = useState<'open' | 'mine'>(view ?? 'open')
  const [status, setStatus] = useState('')
  const [search, setSearch] = useState('')
  const [q, setQ] = useState('')
  const [creating, setCreating] = useState(false)

  const { data, error, loading, reload } = useLoad(
    () =>
      isSupplier
        ? apiClient.get<{ requests: ProcRequest[] }>('/marketplace/requests', { params: { scope, q, limit: 50 } }).then((r) => r.requests)
        : apiClient.get<{ requests: ProcRequest[] }>('/material-requests', { params: { status, limit: 50 } }).then((r) => r.requests),
    [isSupplier, scope, status, q],
  )
  const items = data ?? []

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        {isSupplier ? (
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex gap-2">
              <Button size="sm" variant={scope === 'open' ? 'secondary' : 'ghost'} onClick={() => setScope('open')}>Open requests</Button>
              <Button size="sm" variant={scope === 'mine' ? 'secondary' : 'ghost'} onClick={() => setScope('mine')}>My quotes and orders</Button>
            </div>
            <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); setQ(search.trim()) }}>
              <FormField label="Search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Material or place" />
              <Button type="submit" variant="secondary">Search</Button>
            </form>
          </div>
        ) : (
          <>
            <SelectField label="Show" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All requests</option>
              {Object.entries(REQUEST_STATUS).map(([value, entry]) => (
                <option key={value} value={value}>{entry.label}</option>
              ))}
            </SelectField>
            <Button icon={<Plus className="h-4 w-4" />} onClick={() => setCreating(true)}>New material request</Button>
          </>
        )}
      </div>

      {error && !data && <LoadError message={error} onRetry={reload} />}
      {loading && !data && !error && <Loading />}
      {data && items.length === 0 && (
        <EmptyState
          icon={Landmark}
          title={isSupplier ? (scope === 'open' ? 'No open requests right now' : 'No quotes or orders yet') : 'No material requests'}
          description={isSupplier ? 'New requests from project teams appear here, and you will be notified.' : 'Ask suppliers to quote for cement, steel, tiles and anything else a project needs.'}
        />
      )}

      {items.length > 0 && (
        <Panel title={isSupplier ? (scope === 'open' ? 'Open for quotes' : 'Your quotes and orders') : 'Material requests'}>
          <ul className="divide-y divide-line">
            {items.map((request) => (
              <li key={request.id}>
                <Link to={`${paths.base}/procurement/${request.id}`} className="flex flex-wrap items-center justify-between gap-3 py-3 hover:bg-paper/60">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-ink">{request.title}</span>
                    <span className="block truncate text-xs text-ink/50">
                      {request.projectName} · {itemsSummary(request.items)}
                      {request.order?.number ? ` · ${request.order.number}` : ` · ${request.quoteCount} ${request.quoteCount === 1 ? 'quote' : 'quotes'}`}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    {request.myQuote && <span className="text-xs text-ink/60">Your quote {formatKobo(request.myQuote.totalKobo)}</span>}
                    {request.order && <span className="text-xs font-medium text-ink/70">{formatKobo(request.order.totalKobo)}</span>}
                    <Badge tone={REQUEST_STATUS[request.status]?.tone ?? 'neutral'}>{REQUEST_STATUS[request.status]?.label ?? request.status}</Badge>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {creating && <NewMaterialRequestModal onClose={() => setCreating(false)} onDone={reload} />}
    </div>
  )
}

function NewMaterialRequestModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const projects = useLoad(() => apiClient.get<{ projects: Project[] }>('/projects', { params: { limit: 100 } }).then((r) => r.projects), [])
  const usable = (projects.data ?? []).filter((p) => !['completed', 'cancelled'].includes(p.status) && (p.relations ?? []).some((r) => ['owner', 'contractor', 'pm', 'admin'].includes(r)))
  const [projectId, setProjectId] = useState('')
  const [title, setTitle] = useState('')
  const [rows, setRows] = useState<{ description: string; quantity: string; unit: string }[]>([{ description: '', quantity: '', unit: '' }])
  const [address, setAddress] = useState('')
  const [neededBy, setNeededBy] = useState('')
  const [notes, setNotes] = useState('')
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()
  const chosen = projectId || usable[0]?.id || ''
  const today = new Date().toISOString().slice(0, 10)

  const setRow = (index: number, patch: Partial<(typeof rows)[number]>) => setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  const rowOk = (row: (typeof rows)[number]) => row.description.trim().length >= 2 && Number(row.quantity) > 0 && row.unit.trim().length >= 1
  const errors = {
    title: title.trim().length >= 3 ? undefined : 'Give the request a short title.',
    items: rows.every(rowOk) ? undefined : 'Fill in every item: what it is, how many, and the unit (bags, tonnes, pieces).',
    address: address.trim().length >= 5 ? undefined : 'Where should it be delivered?',
    neededBy: !neededBy || neededBy >= today ? undefined : 'The date cannot be in the past.',
  }

  return (
    <Modal title="New material request" subtitle="Suppliers will see this and send you prices. You choose who to buy from." onClose={onClose}>
      {projects.loading && !projects.data ? (
        <Loading />
      ) : usable.length === 0 ? (
        <p className="text-sm text-ink/60">You are not on an active project yet, so there is nothing to order for.</p>
      ) : (
        <form
          className="space-y-4"
          noValidate
          onSubmit={async (event) => {
            event.preventDefault()
            setTouched(true)
            if (Object.values(errors).some(Boolean)) return
            const ok = await run(
              () =>
                apiClient.post(`/projects/${chosen}/material-requests`, {
                  title: title.trim(),
                  items: rows.map((r) => ({ description: r.description.trim(), quantity: Number(r.quantity), unit: r.unit.trim() })),
                  deliveryAddress: address.trim(),
                  ...(neededBy ? { neededBy } : {}),
                  ...(notes.trim() ? { notes: notes.trim() } : {}),
                }),
              'Request sent to suppliers',
            )
            if (ok) {
              onDone()
              onClose()
            }
          }}
        >
          <SelectField label="Project" value={chosen} onChange={(e) => setProjectId(e.target.value)}>
            {usable.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </SelectField>
          <FormField label="Title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Cement and sand for the slab" error={touched ? errors.title : undefined} />

          <div>
            <p className="text-sm font-medium text-ink">Items</p>
            <div className="mt-2 space-y-2">
              {rows.map((row, index) => (
                <div key={index} className="grid grid-cols-[1fr_5.5rem_6rem_auto] items-center gap-2">
                  <input aria-label="Item" className="rounded-lg border border-line px-3 py-2 text-sm" placeholder="Cement 50kg" value={row.description} onChange={(e) => setRow(index, { description: e.target.value })} />
                  <input aria-label="Quantity" inputMode="decimal" className="rounded-lg border border-line px-3 py-2 text-sm" placeholder="100" value={row.quantity} onChange={(e) => setRow(index, { quantity: e.target.value })} />
                  <input aria-label="Unit" className="rounded-lg border border-line px-3 py-2 text-sm" placeholder="bags" value={row.unit} onChange={(e) => setRow(index, { unit: e.target.value })} />
                  <button type="button" aria-label="Remove item" disabled={rows.length === 1} className="text-ink/40 hover:text-ink disabled:opacity-30" onClick={() => setRows(rows.filter((_, i) => i !== index))}>
                    <X className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
            <button type="button" className="mt-2 text-xs font-semibold text-ink underline underline-offset-2" onClick={() => rows.length < 50 && setRows([...rows, { description: '', quantity: '', unit: '' }])}>
              Add another item
            </button>
            {touched && errors.items && <p role="alert" className="mt-1 text-xs text-brick">{errors.items}</p>}
          </div>

          <FormField label="Deliver to" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Site address" error={touched ? errors.address : undefined} />
          <FormField label="Needed by (optional)" type="date" min={today} value={neededBy} onChange={(e) => setNeededBy(e.target.value)} error={touched ? errors.neededBy : undefined} />
          <TextAreaField label="Notes for suppliers (optional)" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Brand, quality, access to the site, delivery times" />
          <div className="flex justify-end gap-3 pt-2">
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>Send request</Button>
          </div>
        </form>
      )}
    </Modal>
  )
}

interface RequestDetail {
  request: ProcRequest
  quotes?: ProcQuote[]
  myQuote?: ProcQuote | null
  permissions: { accept?: boolean; shortlist?: boolean; verify?: boolean; rejectDelivery?: boolean; cancel?: boolean; quote?: boolean; deliver?: boolean }
}

export function LiveRequestPage() {
  const { requestId = '' } = useParams()
  const paths = usePaths()
  const { data, error, loading, reload } = useLoad(() => apiClient.get<RequestDetail>(`/material-requests/${requestId}`), [requestId])
  const { busy, run } = useAction()
  const [accepting, setAccepting] = useState<ProcQuote | null>(null)
  const [rejecting, setRejecting] = useState(false)
  const [delivering, setDelivering] = useState(false)

  if (error && !data) return <LoadError message={error} onRetry={reload} />
  if (loading && !data) return <Loading />
  if (!data) return null
  const { request, permissions } = data
  const status = REQUEST_STATUS[request.status]
  const order = request.order

  return (
    <div className="space-y-5">
      <Link to={`${paths.base}/procurement`} className="text-sm text-ink/60 hover:text-ink">← All requests</Link>

      <Panel title={request.title}>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={status?.tone ?? 'neutral'}>{status?.label ?? request.status}</Badge>
          <span className="text-sm text-ink/60">{request.projectName} · asked by {request.createdBy}</span>
        </div>
        <table className="mt-4 w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink/45">
              <th className="py-2 pr-4 font-medium">Item</th>
              <th className="py-2 text-right font-medium">Quantity</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {request.items.map((item, i) => (
              <tr key={i}>
                <td className="py-2 pr-4 text-ink">{item.description}</td>
                <td className="py-2 text-right font-mono text-xs text-ink/80">{item.quantity.toLocaleString('en-US')} {item.unit}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-3 text-sm text-ink/70">Deliver to: {request.deliveryAddress ?? 'not given'}{request.neededBy ? ` · needed by ${request.neededBy}` : ''}</p>
        {request.notes && <p className="mt-1 whitespace-pre-wrap text-sm text-ink/70">{request.notes}</p>}
      </Panel>

      {order && (
        <Panel title={`Purchase order ${order.number ?? ''}`}>
          <p className="text-sm text-ink">
            {order.supplier.fullName} · <span className="font-semibold">{formatKobo(order.totalKobo)}</span>
          </p>
          <p className="mt-1 text-xs text-ink/55">
            Ordered {timeAgo(order.orderedAt)}
            {order.deliveredAt ? ` · delivered ${timeAgo(order.deliveredAt)}` : ''}
            {order.verifiedAt ? ` · approved and paid ${timeAgo(order.verifiedAt)}` : ''}
          </p>
          {order.deliveryNote && <p className="mt-2 text-sm text-ink/70">Supplier note: {order.deliveryNote}</p>}
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            {permissions.deliver && <Button disabled={busy} onClick={() => setDelivering(true)}>Mark as delivered</Button>}
            {permissions.rejectDelivery && <Button variant="ghost" disabled={busy} onClick={() => setRejecting(true)}>Send back</Button>}
            {permissions.verify && (
              <Button
                disabled={busy}
                onClick={() => {
                  if (!window.confirm(`Approve this delivery? ${order.supplier.fullName} will be paid ${formatKobo(order.totalKobo)} from the project escrow.`)) return
                  void run(async () => { await apiClient.post(`/material-requests/${request.id}/verify`); reload() }, 'Delivery approved. The supplier was paid.')
                }}
              >
                Approve delivery and pay
              </Button>
            )}
          </div>
        </Panel>
      )}

      {data.quotes && (
        <Panel title={`${data.quotes.length} ${data.quotes.length === 1 ? 'quote' : 'quotes'}, cheapest first`}>
          {data.quotes.length === 0 ? (
            <p className="text-sm text-ink/50">No quotes yet. Suppliers have been able to see this request, and you will be notified of every quote.</p>
          ) : (
            <ul className="space-y-4">
              {data.quotes.map((quote) => (
                <li key={quote.id} className="rounded-xl border border-line p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-ink">
                        {quote.supplier.fullName}
                        {quote.supplier.company ? <span className="font-normal text-ink/50"> · {quote.supplier.company}</span> : null}
                      </p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <Badge tone={quote.status === 'accepted' ? 'teal' : quote.status === 'shortlisted' ? 'amber' : quote.status === 'rejected' ? 'brick' : 'neutral'}>{BID_STATUS[quote.status]?.label ?? quote.status}</Badge>
                        <Badge tone={quote.supplier.verificationStatus === 'verified' ? 'teal' : 'neutral'}>{quote.supplier.verificationStatus === 'verified' ? 'Verified' : 'Not verified'}</Badge>
                        <span className="text-xs text-ink/50">Trust score {quote.supplier.trustScore}</span>
                      </div>
                    </div>
                    <div className="text-right">
                      <p className="text-lg font-semibold text-ink">{formatKobo(quote.totalKobo)}</p>
                      <p className="text-xs text-ink/50">
                        Delivered in {quote.deliveryDays} {quote.deliveryDays === 1 ? 'day' : 'days'}
                        {quote.validUntil ? ` · valid to ${quote.validUntil}` : ''}
                      </p>
                    </div>
                  </div>
                  <ul className="mt-3 space-y-1 text-xs text-ink/65">
                    {request.items.map((item, i) => (
                      <li key={i} className="flex justify-between gap-3">
                        <span>{item.quantity} {item.unit} {item.description} at {formatKobo(quote.lines[i]?.unitPriceKobo ?? 0)} each</span>
                        <span className="font-mono">{formatKobo(quote.lines[i]?.lineTotalKobo ?? 0)}</span>
                      </li>
                    ))}
                  </ul>
                  {quote.notes && <p className="mt-2 whitespace-pre-wrap text-sm text-ink/75">{quote.notes}</p>}
                  {request.status === 'open' && ['submitted', 'shortlisted'].includes(quote.status) && (
                    <div className="mt-3 flex flex-wrap justify-end gap-2">
                      {permissions.shortlist && (
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(async () => { await apiClient.post(`/quotes/${quote.id}/shortlist`, { shortlisted: quote.status !== 'shortlisted' }); reload() })}>
                          {quote.status === 'shortlisted' ? 'Remove from shortlist' : 'Shortlist'}
                        </Button>
                      )}
                      {permissions.accept && <Button size="sm" disabled={busy} onClick={() => setAccepting(quote)}>Accept and order</Button>}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Panel>
      )}

      {permissions.quote && <QuoteForm request={request} myQuote={data.myQuote ?? null} onChanged={reload} />}
      {!permissions.quote && data.myQuote && !order && (
        <Panel title="Your quote">
          <p className="text-sm text-ink/70">{formatKobo(data.myQuote.totalKobo)} · {BID_STATUS[data.myQuote.status]?.label ?? data.myQuote.status}</p>
        </Panel>
      )}

      {permissions.cancel && (
        <div className="flex justify-end">
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              if (!window.confirm(request.status === 'open' ? 'Cancel this request? Suppliers who quoted will be told.' : 'Cancel this order? The money set aside is freed and the supplier is told.')) return
              void run(async () => { await apiClient.post(`/material-requests/${request.id}/cancel`, {}); reload() }, 'Cancelled')
            }}
          >
            {request.status === 'open' ? 'Cancel request' : 'Cancel order'}
          </Button>
        </div>
      )}

      {accepting && (
        <Modal title="Place this order?" subtitle={`${accepting.supplier.fullName} for ${formatKobo(accepting.totalKobo)}`} onClose={() => setAccepting(null)}>
          <p className="text-sm text-ink/70">
            This creates a purchase order and sets <span className="font-semibold">{formatKobo(accepting.totalKobo)}</span> aside in the project escrow, so it cannot be spent on anything else. The supplier is paid only after the delivery is checked and approved. Other suppliers are told they were not selected.
          </p>
          <div className="mt-5 flex justify-end gap-3">
            <Button variant="ghost" onClick={() => setAccepting(null)}>Cancel</Button>
            <Button
              disabled={busy}
              onClick={async () => {
                const ok = await run(async () => { await apiClient.post(`/material-requests/${request.id}/accept`, { quoteId: accepting.id }); reload() }, 'Order placed')
                if (ok) setAccepting(null)
              }}
            >
              Place order
            </Button>
          </div>
        </Modal>
      )}
      {rejecting && (
        <ReasonModal
          title="Send this delivery back"
          label="What is wrong with it?"
          confirm="Send back"
          placeholder="For example: only 80 of the 100 bags arrived."
          onClose={() => setRejecting(false)}
          onSubmit={(reason) => run(async () => { await apiClient.post(`/material-requests/${request.id}/reject-delivery`, { reason }); reload() }, 'Sent back to the supplier')}
        />
      )}
      {delivering && <DeliverModal requestId={request.id} onClose={() => setDelivering(false)} onDone={reload} />}
    </div>
  )
}

function DeliverModal({ requestId, onClose, onDone }: { requestId: string; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState('')
  const { busy, run } = useAction()
  return (
    <Modal title="Mark as delivered" subtitle="The project manager will check the delivery, and you are paid when it is approved." onClose={onClose}>
      <TextAreaField label="Delivery note (optional)" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Who received it, how many, anything the team should know." />
      <div className="mt-5 flex justify-end gap-3">
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button
          disabled={busy}
          onClick={async () => {
            const ok = await run(async () => { await apiClient.post(`/material-requests/${requestId}/deliver`, note.trim() ? { note: note.trim() } : {}); onDone() }, 'Marked as delivered')
            if (ok) onClose()
          }}
        >
          Mark as delivered
        </Button>
      </div>
    </Modal>
  )
}

function QuoteForm({ request, myQuote, onChanged }: { request: ProcRequest; myQuote: ProcQuote | null; onChanged: () => void }) {
  const [prices, setPrices] = useState<string[]>(request.items.map((_, i) => (myQuote?.lines[i] ? String(myQuote.lines[i]!.unitPriceKobo / 100) : '')))
  const [days, setDays] = useState(myQuote ? String(myQuote.deliveryDays) : '')
  const [validUntil, setValidUntil] = useState(myQuote?.validUntil ?? '')
  const [notes, setNotes] = useState(myQuote?.notes ?? '')
  const [touched, setTouched] = useState(false)
  const { busy, run } = useAction()

  const locked = myQuote ? ['shortlisted', 'accepted', 'rejected'].includes(myQuote.status) : false
  const lineTotals = request.items.map((item, i) => Math.round(item.quantity * nairaToKobo(prices[i] ?? '')))
  const total = lineTotals.reduce((sum, v) => sum + v, 0)
  const errors = {
    prices: prices.every((p) => nairaToKobo(p) > 0) ? undefined : 'Enter a price for every item.',
    days: Number.isInteger(Number(days)) && days !== '' && Number(days) >= 0 && Number(days) <= 365 ? undefined : 'Enter how many days delivery takes.',
  }

  return (
    <Panel title={myQuote ? 'Your quote' : 'Send your quote'}>
      {myQuote && (
        <p className="mb-3 flex items-center gap-2 text-sm text-ink/70">
          <Badge tone={BID_STATUS[myQuote.status]?.tone ?? 'neutral'}>{BID_STATUS[myQuote.status]?.label ?? myQuote.status}</Badge>
          {myQuote.status === 'shortlisted' && 'The client is considering you. Your quote can no longer be changed.'}
        </p>
      )}
      {locked ? (
        <p className="text-sm text-ink/70">{formatKobo(myQuote!.totalKobo)}, delivered in {myQuote!.deliveryDays} days.</p>
      ) : (
        <form
          className="space-y-4"
          noValidate
          onSubmit={async (event) => {
            event.preventDefault()
            setTouched(true)
            if (Object.values(errors).some(Boolean)) return
            await run(
              async () => {
                await apiClient.put(`/material-requests/${request.id}/quote`, {
                  lines: prices.map((p) => ({ unitPriceKobo: nairaToKobo(p) })),
                  deliveryDays: Number(days),
                  ...(validUntil ? { validUntil } : {}),
                  ...(notes.trim() ? { notes: notes.trim() } : {}),
                })
                onChanged()
              },
              myQuote ? 'Quote updated' : 'Quote sent',
            )
          }}
        >
          <div className="space-y-2">
            {request.items.map((item, i) => (
              <div key={i} className="grid grid-cols-[1fr_8rem_7rem] items-center gap-2 text-sm">
                <span className="min-w-0 truncate text-ink">{item.quantity} {item.unit} {item.description}</span>
                <input aria-label={`Price per ${item.unit} for ${item.description}`} inputMode="decimal" className="rounded-lg border border-line px-3 py-2 text-sm" placeholder="₦ each" value={prices[i]} onChange={(e) => setPrices(prices.map((p, j) => (j === i ? e.target.value : p)))} />
                <span className="text-right font-mono text-xs text-ink/70">{formatKobo(lineTotals[i] ?? 0)}</span>
              </div>
            ))}
          </div>
          {touched && errors.prices && <p role="alert" className="text-xs text-brick">{errors.prices}</p>}
          <p className="text-right text-sm font-semibold text-ink">Total {formatKobo(total)}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="Days to deliver" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} error={touched ? errors.days : undefined} />
            <FormField label="Quote valid until (optional)" type="date" min={new Date().toISOString().slice(0, 10)} value={validUntil} onChange={(e) => setValidUntil(e.target.value)} />
          </div>
          <TextAreaField label="Notes (optional)" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Brand, payment terms, delivery charges included or not" />
          <div className="flex flex-wrap justify-end gap-2">
            {myQuote && myQuote.status === 'submitted' && (
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  if (!window.confirm('Withdraw your quote? You can quote again while the request is open.')) return
                  void run(async () => { await apiClient.delete(`/material-requests/${request.id}/quote`); onChanged() }, 'Quote withdrawn')
                }}
              >
                Withdraw quote
              </Button>
            )}
            <Button type="submit" disabled={busy}>{myQuote ? 'Update quote' : 'Send quote'}</Button>
          </div>
        </form>
      )}
    </Panel>
  )
}

interface DemoDataResult {
  password: string
  accounts: { role: string; email: string; fullName: string }[]
  projects: { id: string; name: string; note: string }[]
  note: string
}

/** Test copies only: makes demo accounts and projects so a tester can start straight away. */
function DemoDataPanel() {
  const [result, setResult] = useState<DemoDataResult | null>(null)
  const { busy, run } = useAction()
  return (
    <Panel title="Demo accounts and projects (testing only)">
      <p className="text-sm text-ink/60">Creates a demo client, contractor, project manager and supplier, a project ready to work on, one open for bids, and a material request to quote on. No money is added: use the test payment button to do that. Safe to press again.</p>
      <div className="mt-3">
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => run(async () => setResult(await apiClient.post<DemoDataResult>('/admin/demo-data')), 'Demo data is ready')}
        >
          {busy ? 'Creating…' : 'Create demo data'}
        </Button>
      </div>
      {result && (
        <div className="mt-4 space-y-3 rounded-lg bg-paper px-3 py-3 text-sm">
          <p className="font-semibold text-ink">Sign in with any of these. They all use the same password.</p>
          <ul className="space-y-1">
            {result.accounts.map((account) => (
              <li key={account.email} className="flex flex-wrap justify-between gap-2">
                <span className="text-ink">{ROLE_LABEL[account.role] ?? account.role}</span>
                <span className="font-mono text-xs text-ink/70">{account.email}</span>
              </li>
            ))}
          </ul>
          <p>
            Password: <span className="select-all font-mono font-semibold text-ink">{result.password}</span>
          </p>
          <ul className="list-disc space-y-1 pl-5 text-xs text-ink/65">
            {result.projects.map((project) => (
              <li key={project.id}>
                <span className="font-medium">{project.name}</span>: {project.note}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  )
}
