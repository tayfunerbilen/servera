// Presentation of deployment and backup states.
import type { Deployment, DeploymentStatus } from './types'

export type Tone = 'success' | 'warning' | 'danger' | 'info' | 'neutral'

export interface StatusInfo {
  label: string
  tone: Tone
  /** True while work is in progress (animated indicator). */
  busy: boolean
}

const deploymentStatus: Record<DeploymentStatus, StatusInfo> = {
  waiting: { label: 'Waiting', tone: 'info', busy: true },
  queued: { label: 'Queued', tone: 'warning', busy: true },
  building: { label: 'Building', tone: 'warning', busy: true },
  deploying: { label: 'Deploying', tone: 'warning', busy: true },
  active: { label: 'Running', tone: 'success', busy: false },
  failed: { label: 'Failed', tone: 'danger', busy: false },
  crashed: { label: 'Crashed', tone: 'danger', busy: false },
  removed: { label: 'Removed', tone: 'neutral', busy: false },
  cancelled: { label: 'Cancelled', tone: 'neutral', busy: false },
  skipped: { label: 'Skipped', tone: 'neutral', busy: false },
}

export function deploymentStatusInfo(status: DeploymentStatus | string | undefined | null): StatusInfo {
  if (!status) return { label: 'No deploys', tone: 'neutral', busy: false }
  return deploymentStatus[status as DeploymentStatus] ?? { label: status, tone: 'neutral', busy: false }
}

/**
 * Canvas label: a removed latest deployment means the service is offline. A cron job's live
 * deployment is its schedule, not something running.
 */
export function serviceStatusInfo(d: Deployment | null, cron = false): StatusInfo {
  if (!d) return { label: 'Not deployed', tone: 'neutral', busy: false }
  if (d.status === 'removed') return { label: 'Stopped', tone: 'neutral', busy: false }
  if (cron && d.status === 'active') return { label: 'Scheduled', tone: 'success', busy: false }
  return deploymentStatusInfo(d.status)
}

export function isInProgress(status: string): boolean {
  return status === 'waiting' || status === 'queued' || status === 'building' || status === 'deploying'
}

/**
 * Why a deployment is where it is, when that is worth a line: why it failed, what it waits for,
 * why it was skipped. Danger only for a failure.
 */
export function deploymentReason(d: Pick<Deployment, 'status' | 'statusDetail'>): { text: string; danger: boolean } | null {
  if (!d.statusDetail) return null
  if (d.status === 'failed' || d.status === 'crashed') return { text: d.statusDetail, danger: true }
  if (d.status === 'skipped') return { text: d.statusDetail, danger: d.statusDetail.startsWith('CI failed') }
  if (d.status === 'waiting') return { text: d.statusDetail, danger: false }
  return null
}

export function backupStatusInfo(status: string): StatusInfo {
  switch (status) {
    case 'succeeded':
      return { label: 'Succeeded', tone: 'success', busy: false }
    case 'failed':
      return { label: 'Failed', tone: 'danger', busy: false }
    case 'running':
      return { label: 'Running', tone: 'info', busy: true }
    case 'pending':
      return { label: 'Pending', tone: 'neutral', busy: true }
    default:
      return { label: status, tone: 'neutral', busy: false }
  }
}

export const toneText: Record<Tone, string> = {
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-danger',
  info: 'text-info',
  neutral: 'text-fg-muted',
}

export const toneBg: Record<Tone, string> = {
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  info: 'bg-info',
  neutral: 'bg-fg-subtle',
}

export const toneSoft: Record<Tone, string> = {
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  danger: 'bg-danger-soft text-danger',
  info: 'bg-info-soft text-info',
  neutral: 'bg-surface-3 text-fg-muted',
}
