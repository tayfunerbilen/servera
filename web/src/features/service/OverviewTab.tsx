import { AttentionList } from './Attention'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, ArrowUpRight, CircleCheck, CircleDashed, EthernetPort, Globe, Play, RotateCcw, ScrollText, Server, Settings2 } from 'lucide-react'
import { useNavigate } from '@tanstack/react-router'
import { useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/Button'
import { CopyButton } from '@/components/ui/CopyButton'
import { api } from '@/lib/api'
import { cn } from '@/lib/cn'
import { deploymentNodeNames, replicasWithNodes } from '@/lib/replicas'
import { describeSchedule } from '@/lib/cron'
import { domainState } from '@/lib/domainState'
import { bytes, megabytes, percent, relativeTime } from '@/lib/format'
import { keys, useDeploy, useDeployments, useNodes, useRedeploy, useTCPProxies } from '@/lib/queries'
import { isInProgress, serviceStatusInfo } from '@/lib/status'
import { TimeChart } from '../observability/TimeChart'
import { DeploymentSummary } from './DeploymentsTab'
import type { ServicePanelContext } from './ServicePanel'

const RANGES = [
  { id: '1h', label: '1H', metrics: '1h', http: '1h' },
  { id: '6h', label: '6H', metrics: '6h', http: '6h' },
  { id: '24h', label: '24H', metrics: '24h', http: '24h' },
  // Request metrics are kept for 24 hours on the edge; a week shows resources only for its span.
  { id: '7d', label: '7D', metrics: '168h', http: '24h' },
] as const
type Range = (typeof RANGES)[number]

const dotTone: Record<string, string> = {
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  neutral: 'bg-fg-subtle',
  info: 'bg-fg-subtle',
}

/** A Go duration such as "5m0s" in words: "5 min". */
function stepName(step: string | undefined): string {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(step ?? '')
  if (!m) return 'minute'
  const [h, min, sec] = [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)]
  if (h) return `${h} h`
  if (min) return min === 1 ? 'minute' : `${min} min`
  return `${sec} s`
}

function ms(v: number) {
  return v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`
}

/**
 * The first thing a service shows: is it OK, how to reach it, how it is doing, and what changed
 * lately (experience.md, "Inspector"). A failure leads with what happened and what to do.
 */
export function OverviewTab({
  ctx,
  onShowLogs,
  onOpenDeployment,
}: {
  ctx: ServicePanelContext
  onShowLogs: () => void
  onOpenDeployment: (id: string) => void
}) {
  const [range, setRange] = useState<Range>(RANGES[2])
  const running = ctx.node.deployment?.status === 'active'
  return (
    <div className="flex flex-col gap-8 px-7 pt-6 pb-16">
      <StatusHero ctx={ctx} onShowLogs={onShowLogs} />
      {(ctx.node.attention?.length ?? 0) > 0 && (
        <AttentionList projectId={ctx.projectId} serviceId={ctx.node.service.id} items={ctx.node.attention} />
      )}
      <Connect ctx={ctx} />
      <section>
        <div className="mb-3 flex items-center justify-between px-1">
          <h3 className="text-[13px] font-semibold text-fg-muted">Activity</h3>
          <div className="inline-flex h-7 items-center rounded-[9px] bg-surface-2 p-0.5" role="radiogroup" aria-label="Time range">
            {RANGES.map((r) => (
              <button
                key={r.id}
                type="button"
                role="radio"
                aria-checked={range.id === r.id}
                onClick={() => setRange(r)}
                className={cn(
                  'h-6 rounded-[7px] px-2.5 text-[11.5px] font-semibold tabular-nums transition-colors',
                  range.id === r.id ? 'bg-surface-3 text-fg' : 'text-fg-muted hover:text-fg',
                )}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>
        <Activity ctx={ctx} range={range} running={running} />
      </section>
      <Replicas ctx={ctx} />
      <RecentDeploys ctx={ctx} onOpen={onOpenDeployment} />
    </div>
  )
}

// ---- status -----------------------------------------------------------------------------------

function StatusHero({ ctx, onShowLogs }: { ctx: ServicePanelContext; onShowLogs: () => void }) {
  const { service, deployment: d, domains, config, replicas, volumes } = ctx.node
  const info = serviceStatusInfo(d, !!config.deploy.cronSchedule)
  const redeploy = useRedeploy(ctx.projectId, ctx.environment.id)
  const deploy = useDeploy(ctx.projectId, ctx.environment.id)
  const nodes = useNodes(30_000)
  const node = nodes.data?.find((n) => n.id === d?.nodeId)
  const failed = d && (d.status === 'failed' || d.status === 'crashed')
  const restarts = replicas?.reduce((n, r) => n + r.restarts, 0) ?? 0
  const oom = replicas?.some((r) => r.oomKilled)
  const domain = domains.find((x) => x.dns?.state === 'live') ?? domains.find((x) => x.dns?.state === 'local') ?? domains[0]
  const volume = volumes[0]

  const schedule = config.deploy.cronSchedule
  const runNow = useMutation({
    mutationFn: () => api.runCron(service.id, ctx.environment.id),
    onSuccess: () => toast.success(`A run of ${service.name} started: its output is in the logs`),
  })
  const facts: string[] = []
  if (d?.status === 'active' && schedule) {
    // A cron job: nothing runs between runs, so "live for" would mislead.
    facts.push(`Runs ${describeSchedule(schedule)} (UTC)`)
  } else if (d?.status === 'active') {
    facts.push(`Live for ${relativeTime(d.liveAt ?? d.startedAt ?? d.updatedAt).replace(/ ago$/, '')}`)
    if (replicas?.length) {
      const where = deploymentNodeNames(d, nodes.data)
      const on = where.length > 1 ? ` on ${where.slice(0, -1).join(', ')} and ${where[where.length - 1]}` : node ? ` on ${node.name}` : ''
      facts.push(`${replicas.length} ${replicas.length === 1 ? 'replica' : 'replicas'}${on}`)
    }
    if (restarts > 0) facts.push(`restarted ${restarts === 1 ? 'once' : `${restarts} times`}`)
    if (volume?.usedBytes) facts.push(`${bytes(volume.usedBytes)} on disk`)
  } else if (d && isInProgress(d.status)) {
    facts.push(`Started ${relativeTime(d.createdAt)}`)
  } else if (d?.status === 'removed') {
    facts.push(`Stopped ${relativeTime(d.finishedAt ?? d.updatedAt)}`)
  }

  const doRedeploy = () =>
    d && redeploy.mutate({ id: d.id, serviceId: service.id }, { onSuccess: () => toast.success(`Redeploying ${service.name}`) })
  // Where the fix is, when the failure says it: the build's settings, or the memory limit.
  const navigate = useNavigate()
  const fixAt: { section: string; label: string } | undefined = oom
    ? { section: 'scale', label: 'Memory Limit' }
    : /dockerfile|build\/start commands|build command|start command/i.test(d?.statusDetail ?? '') && config.source.type === 'repo'
      ? { section: 'build', label: 'Build Settings' }
      : undefined
  const openFix = () =>
    fixAt &&
    void navigate({
      to: '/projects/$projectId',
      params: { projectId: ctx.projectId },
      search: (prev) => ({ ...prev, service: service.id, tab: 'settings', section: fixAt.section }),
    })

  if (failed) {
    return (
      <section className="rounded-[20px] bg-danger-soft px-6 py-5">
        <div className="flex items-center gap-2.5">
          <span className="size-2.5 rounded-full bg-danger" aria-hidden />
          <h3 className="text-[24px] leading-none font-bold tracking-tight text-danger">{info.label}</h3>
          <span className="ml-1 text-[13px] text-fg-muted">{relativeTime(d.finishedAt ?? d.updatedAt)}</span>
        </div>
        <p className="mt-3 text-[14px] leading-relaxed">
          {oom ? 'It ran out of memory. Raise its memory limit or find what holds on to memory.' : d.statusDetail || 'It stopped without a message.'}
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="primary" size="sm" icon={<RotateCcw className="size-3.5" />} loading={redeploy.isPending} onClick={doRedeploy}>
            Redeploy
          </Button>
          <Button size="sm" icon={<ScrollText className="size-3.5" />} onClick={onShowLogs}>
            View Logs
          </Button>
          {fixAt && (
            <Button size="sm" icon={<Settings2 className="size-3.5" />} onClick={openFix}>
              {fixAt.label}
            </Button>
          )}
        </div>
      </section>
    )
  }

  return (
    <section className="flex items-center gap-4 px-1">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2.5">
          <span className={cn('size-2.5 shrink-0 rounded-full', dotTone[info.tone], info.busy && 'animate-pulse-dot')} aria-hidden />
          <h3 className="text-[26px] leading-tight font-bold tracking-tight">{d?.status === 'active' ? (schedule ? 'Scheduled' : 'Online') : info.label}</h3>
        </div>
        <p className="mt-1 text-[13.5px] text-fg-muted">
          {facts.length
            ? facts.join(' · ')
            : !d
              ? config.source.type
                ? 'Not deployed yet.'
                : 'Connect a repository or an image in Settings.'
              : ''}
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        {!d && config.source.type && (
          <Button variant="primary" size="sm" loading={deploy.isPending} onClick={() => deploy.mutate(service.id)}>
            Deploy Now
          </Button>
        )}
        {schedule && d?.status === 'active' && (
          <Button size="sm" variant="primary" icon={<Play className="size-3.5" />} loading={runNow.isPending} onClick={() => runNow.mutate()}>
            Run Now
          </Button>
        )}
        {d && !isInProgress(d.status) && (
          <Button size="sm" variant="outline" icon={<RotateCcw className="size-3.5" />} loading={redeploy.isPending} onClick={doRedeploy}>
            Redeploy
          </Button>
        )}
        {domain && d?.status === 'active' && (
          <a
            href={`${domain.hostname.endsWith('.localhost') ? 'http' : 'https'}://${domain.hostname}`}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-surface-2 px-3 text-[13px] font-medium transition-colors hover:bg-surface-3"
          >
            Open
            <ArrowUpRight className="size-3.5 text-fg-muted" />
          </a>
        )}
      </div>
    </section>
  )
}

// ---- connect ----------------------------------------------------------------------------------

function Connect({ ctx }: { ctx: ServicePanelContext }) {
  const { service, domains, config, deployment } = ctx.node
  const isDatabase = service.kind === 'database'
  const proxies = useTCPProxies(service.id, ctx.environment.id)
  const qc = useQueryClient()
  // An app with no public address yet: one click gives it a generated domain, where people look
  // first after a deploy. A cron job needs none.
  const failed = deployment?.status === 'failed' || deployment?.status === 'crashed'
  const unexposed = service.kind === 'app' && !failed && domains.length === 0 && (proxies.data?.length ?? 0) === 0 && !config.deploy.cronSchedule
  const generate = useMutation({
    mutationFn: () => api.createDomain(service.id, ctx.environment.id, {}),
    onSuccess: (d) => {
      toast.success(`${d.hostname} added`)
      void qc.invalidateQueries({ queryKey: keys.domains(service.id, ctx.environment.id) })
      void qc.invalidateQueries({ queryKey: keys.canvas(ctx.projectId, ctx.environment.id) })
    },
  })
  const [all, setAll] = useState(false)
  const shown = all ? domains : domains.slice(0, 3)
  const port = config.networking.port
  const privateHost = `${service.slug}.servera.internal${port ? `:${port}` : ''}`
  const ready = deployment?.status === 'active'
  const aliases = [service.slug, ...(config.networking.aliases ?? []).filter((a) => a && a !== service.slug)]
  return (
    <section>
      <h3 className="mb-2.5 px-1 text-[13px] font-semibold text-fg-muted">{isDatabase ? 'Connect' : 'Addresses'}</h3>
      <ul className="divide-y divide-border overflow-hidden rounded-[18px] bg-surface-2/50">
        {unexposed && (
          <li className="flex items-center gap-3.5 py-3 pr-3 pl-5">
            <Globe className="size-[18px] shrink-0 text-fg-subtle" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-[14.5px]">No public address</p>
              <p className="mt-0.5 truncate text-[12.5px] text-fg-muted">Only the project's other services reach it.</p>
            </div>
            <Button size="sm" loading={generate.isPending} onClick={() => generate.mutate()}>
              Generate Domain
            </Button>
          </li>
        )}
        {shown.map((d) => {
          const live = d.dns?.state === 'live' || d.dns?.state === 'local'
          const warn = !live && d.dns?.state !== 'unchecked'
          const href = `${d.hostname.endsWith('.localhost') ? 'http' : 'https'}://${d.hostname}`
          return (
            <AddressRow
              key={d.id}
              icon={<Globe className={cn('size-[18px]', live ? 'text-success' : warn ? 'text-warning' : 'text-fg-subtle')} />}
              title={
                <a href={href} target="_blank" rel="noreferrer noopener" className="hover:underline">
                  {d.hostname}
                </a>
              }
              about={<span className={warn ? 'text-warning' : undefined}>{live ? 'Public · HTTPS' : domainState(d).label}</span>}
              copy={d.hostname}
            />
          )
        })}
        {(proxies.data ?? []).map((p) => (
          <AddressRow
            key={p.id}
            icon={<EthernetPort className="size-[18px] text-fg-muted" />}
            title={
              <span className="flex items-center gap-2 font-mono text-[14px]">
                <span className="truncate">
                  {p.domain}:{p.publicPort}
                </span>
                <ArrowRight className="size-3.5 shrink-0 text-fg-subtle" aria-label="to" />
                <span className="shrink-0 text-fg-muted">:{p.applicationPort}</span>
              </span>
            }
            about="Public · TCP proxy, from anywhere"
            copy={`${p.domain}:${p.publicPort}`}
          />
        ))}
        <AddressRow
          icon={ready ? <CircleCheck className="size-[18px] text-success" /> : <CircleDashed className="size-[18px] text-fg-subtle" />}
          title={<span className="font-mono text-[14px]">{privateHost}</span>}
          about={
            <>
              {ready ? 'Private' : 'Private · reachable once it runs'} · also{' '}
              {aliases.map((a, i) => (
                <span key={a}>
                  {i > 0 && ', '}
                  <code className="rounded-[5px] bg-surface-3 px-1 py-px font-mono text-[12px] text-fg">{a}</code>
                </span>
              ))}
            </>
          }
          copy={privateHost}
        />
        {domains.length > 3 && !all && (
          <li>
            <button type="button" onClick={() => setAll(true)} className="w-full px-5 py-3 text-left text-[13px] text-fg-muted hover:text-fg">
              {domains.length - 3} more {domains.length - 3 === 1 ? 'domain' : 'domains'}
            </button>
          </li>
        )}
      </ul>
    </section>
  )
}

/** One way to reach the service: how, the address, a line about it, and a copy button. */
function AddressRow({ icon, title, about, copy }: { icon: ReactNode; title: ReactNode; about: ReactNode; copy: string }) {
  return (
    <li className="flex items-center gap-3.5 py-3 pr-2 pl-5">
      <span className="shrink-0">{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[14.5px]">{title}</p>
        <p className="mt-0.5 truncate text-[12.5px] text-fg-muted">{about}</p>
      </div>
      <CopyButton value={copy} label={`Copy ${copy}`} />
    </li>
  )
}

// ---- activity ---------------------------------------------------------------------------------

function Activity({ ctx, range, running }: { ctx: ServicePanelContext; range: Range; running: boolean }) {
  const { service, config, domains } = ctx.node
  const envId = ctx.environment.id
  const hasHTTP = service.kind !== 'database' && domains.length > 0
  const metrics = useQuery({
    queryKey: ['service', service.id, envId, 'metrics', range.metrics],
    queryFn: () => api.serviceMetrics(service.id, envId, range.metrics),
    refetchInterval: 60_000,
  })
  const http = useQuery({
    queryKey: ['service', service.id, envId, 'http-metrics', range.http],
    queryFn: () => api.httpMetrics(service.id, envId, range.http),
    refetchInterval: 30_000,
    enabled: hasHTTP,
  })
  const pts = metrics.data?.points ?? []
  const times = pts.map((p) => p.ts)
  const limitMB = config.deploy.resources.memoryMB
  const cpus = config.deploy.resources.cpus
  const h = http.data
  const hp = h?.points ?? []
  const httpNote = range.id === '7d' ? 'last 24 h' : undefined

  if (!running && metrics.isSuccess && pts.length === 0 && !h?.summary.requests) {
    return (
      <p className="rounded-[18px] bg-surface-2/50 px-4 py-6 text-center text-[13px] text-fg-muted">
        No activity in this range.
      </p>
    )
  }

  return (
    <div className="@container">
      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
        <MetricTile
          label="CPU"
          value={running ? percent(ctx.node.cpuPercent) : '—'}
          hint={cpus ? `limit ${cpus} vCPU` : 'no limit'}
          times={times}
          values={pts.map((p) => p.cpuPercent)}
          // An idle service's axis steps by hundredths of a percent: two significant digits, not one decimal.
          format={(v) => (v === 0 ? '0%' : v < 1 ? `${+v.toPrecision(2)}%` : v < 10 ? `${+v.toFixed(1)}%` : `${Math.round(v)}%`)}
          slot={0}
        />
        <MetricTile
          label="Memory"
          value={running ? megabytes(ctx.node.memoryMB) : '—'}
          hint={limitMB ? `limit ${megabytes(limitMB)}` : 'no limit'}
          times={times}
          values={pts.map((p) => p.memoryBytes / 2 ** 20)}
          format={(v) => megabytes(v)}
          slot={1}
        />
        {hasHTTP && (
          <>
            <MetricTile
              label="Requests"
              value={(h?.summary.requests ?? 0).toLocaleString()}
              hint={
                h?.summary.requests
                  ? `${(h.summary.errorRate * 100).toFixed(1)}% errors${httpNote ? ` · ${httpNote}` : ''}`
                  : (httpNote ?? `per ${stepName(h?.step)}`)
              }
              times={hp.map((p) => p.ts)}
              values={hp.map((p) => p.requests)}
              format={(v) => String(Math.round(v))}
              integer
              slot={2}
            />
            <MetricTile
              label="Response time"
              value={h?.summary.requests ? ms(h.summary.p95Ms) : '—'}
              hint={h?.summary.requests ? `p95 · p50 ${ms(h.summary.p50Ms)}` : 'p95'}
              times={hp.map((p) => p.ts)}
              values={hp.map((p) => (p.requests ? p.p95Ms : null))}
              format={ms}
              slot={3}
            />
          </>
        )}
      </div>
    </div>
  )
}

function MetricTile({
  label,
  value,
  hint,
  times,
  values,
  format,
  slot,
  integer,
}: {
  label: string
  value: string
  hint: string
  times: string[]
  values: Array<number | null>
  format: (v: number) => string
  slot: number
  integer?: boolean
}) {
  return (
    <figure className="min-w-0 rounded-[18px] bg-surface-2/50 px-4 pt-3.5 pb-1">
      <figcaption className="flex items-baseline justify-between gap-2">
        <span className="text-[13px] font-medium text-fg-muted">{label}</span>
        <span className="truncate text-[12px] text-fg-subtle">{hint}</span>
      </figcaption>
      <p className="mt-0.5 text-[24px] leading-tight font-semibold tracking-tight tabular-nums">{value}</p>
      <TimeChart
        className="mt-1"
        height={120}
        times={times}
        integer={integer}
        format={format}
        series={[{ id: label, name: label, slot, values }]}
      />
    </figure>
  )
}

// ---- replicas -----------------------------------------------------------------------------------

const replicaTone: Record<string, string> = { healthy: 'bg-success', starting: 'bg-warning', exited: 'bg-fg-subtle', failed: 'bg-danger' }

/** Only when there is something to say: several replicas, or one that is not healthy. */
function Replicas({ ctx }: { ctx: ServicePanelContext }) {
  const nodes = useNodes(30_000)
  const replicas = replicasWithNodes(ctx.node.deployment, ctx.node.replicas ?? [], nodes.data)
  const spread = new Set(replicas.map((r) => r.node)).size > 1
  if (replicas.length < 2 && replicas.every((r) => r.state === 'healthy' && !r.oomKilled)) return null
  return (
    <section>
      <h3 className="mb-2.5 px-1 text-[13px] font-semibold text-fg-muted">Replicas</h3>
      <ul className="divide-y divide-border overflow-hidden rounded-[18px] bg-surface-2/50 text-[13px]">
        {replicas.map((r, i) => (
          <li key={r.name} className="flex items-center gap-3 px-4 py-2.5">
            <span
              className={cn('size-2 shrink-0 rounded-full', replicaTone[r.state] ?? 'bg-fg-subtle')}
              role="img"
              aria-label={r.oomKilled ? 'Out of memory' : r.state}
              title={r.oomKilled ? 'Out of memory' : r.state}
            />
            <span className="w-24 font-medium">Replica {(r.index >= 0 ? r.index : i) + 1}</span>
            {spread && r.node && (
              <span className="inline-flex w-28 min-w-0 items-center gap-1.5 text-fg-muted" title={`Runs on ${r.node}`}>
                <Server className="size-3.5 shrink-0" />
                <span className="truncate">{r.node}</span>
              </span>
            )}
            {/* The dot says healthy; words only for what needs them. */}
            <span className="min-w-0 flex-1 truncate text-fg-muted">
              {r.oomKilled ? <span className="text-danger">Out of memory</span> : r.state === 'healthy' && !r.detail ? '' : r.state}
              {r.detail ? ` · ${r.detail}` : ''}
            </span>
            <span className="text-fg-muted tabular-nums">{percent(r.cpuPercent)}</span>
            <span className="w-20 text-right text-fg-muted tabular-nums">{bytes(r.memoryBytes)}</span>
            <span className="w-24 text-right text-fg-subtle">
              {r.restarts ? `${r.restarts} ${r.restarts === 1 ? 'restart' : 'restarts'}` : `up ${relativeTime(r.startedAt).replace(/ ago$/, '')}`}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

// ---- recent deploys -----------------------------------------------------------------------------

function RecentDeploys({ ctx, onOpen }: { ctx: ServicePanelContext; onOpen: (id: string) => void }) {
  const { service } = ctx.node
  const list = useDeployments(service.id, ctx.environment.id)
  const recent = (list.data ?? []).slice(0, 3)
  if (service.kind === 'bucket' || recent.length === 0) return null
  return (
    <section>
      <h3 className="mb-2.5 px-1 text-[13px] font-semibold text-fg-muted">Recent deploys</h3>
      <ul className="flex flex-col gap-2.5">
        {recent.map((d) => (
          <li key={d.id}>
            <DeploymentSummary d={d} service={service} onOpen={() => onOpen(d.id)} />
          </li>
        ))}
      </ul>
    </section>
  )
}
