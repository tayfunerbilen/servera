import { useNavigate, useRouterState } from '@tanstack/react-router'
import { Command } from 'cmdk'
import { Check, ChevronDown, ExternalLink, GitPullRequest, Plus } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { PopoverContent, PopoverRoot, PopoverTrigger } from '@/components/ui/Popover'
import { NewEnvironmentDialog } from '@/features/project/EnvironmentSwitcher'
import { cn } from '@/lib/cn'
import { paletteFilter } from '@/lib/paletteFilter'
import { useProjects } from '@/lib/queries'
import type { Environment } from '@/lib/types'

const triggerClass =
  'inline-flex h-9 items-center gap-2 rounded-[10px] px-2.5 text-[15px] font-semibold text-fg transition-colors hover:bg-surface-2 data-[state=open]:bg-surface-2'

/** A searchable list in a popover: what both pickers in the top bar are. */
function Picker({
  trigger,
  label,
  placeholder,
  children,
  footer,
  open,
  onOpenChange,
}: {
  trigger: ReactNode
  label: string
  placeholder: string
  children: ReactNode
  footer: ReactNode
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  return (
    <PopoverRoot open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger aria-label={label} className={triggerClass}>
        {trigger}
        <ChevronDown className="size-4 text-fg-subtle" />
      </PopoverTrigger>
      <PopoverContent className="w-80">
        <Command filter={paletteFilter} loop>
          <Command.Input
            autoFocus
            placeholder={placeholder}
            className="h-12 w-full border-b border-border bg-transparent px-4 text-[14px] outline-none placeholder:text-fg-subtle"
          />
          <Command.List className="max-h-80 overflow-y-auto p-1.5">
            <Command.Empty className="px-3 py-6 text-center text-[13px] text-fg-muted">Nothing found</Command.Empty>
            {children}
          </Command.List>
          <div className="border-t border-border p-1.5">{footer}</div>
        </Command>
      </PopoverContent>
    </PopoverRoot>
  )
}

const groupClass =
  '[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-1.5 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-fg-subtle'

const itemClass =
  'flex h-9 cursor-default items-center gap-2.5 rounded-[8px] px-2.5 text-[14px] outline-none select-none data-[selected=true]:bg-surface-3'

export function ProjectPicker({
  projectId,
  name,
  onNewProject,
}: {
  projectId: string
  name: string
  onNewProject: () => void
}) {
  const [open, setOpen] = useState(false)
  const navigate = useNavigate()
  const projects = useProjects()
  return (
    <Picker
      open={open}
      onOpenChange={setOpen}
      label={`Project: ${name}. Switch project`}
      placeholder="Find a project…"
      trigger={
        <>
          <span
            aria-hidden
            className="flex size-6 items-center justify-center rounded-[7px] bg-fg text-[12px] font-semibold text-bg"
          >
            {name.slice(0, 1).toUpperCase()}
          </span>
          <span className="max-w-56 truncate">{name}</span>
        </>
      }
      footer={
        <Command.Item
          value="__new"
          onSelect={() => {
            setOpen(false)
            onNewProject()
          }}
          className={itemClass}
        >
          <Plus className="size-4 text-fg-muted" />
          New Project
        </Command.Item>
      }
    >
      {projects.data?.map((p) => (
        <Command.Item
          key={p.id}
          value={`${p.name} ${p.id}`}
          onSelect={() => {
            setOpen(false)
            void navigate({ to: '/projects/$projectId', params: { projectId: p.id }, search: {} })
          }}
          className={itemClass}
        >
          <span className="flex w-4 justify-center">{p.id === projectId && <Check className="size-4" />}</span>
          <span className="truncate">{p.name}</span>
        </Command.Item>
      ))}
    </Picker>
  )
}

export function EnvironmentPicker({
  projectId,
  environments,
  current,
}: {
  projectId: string
  environments: Environment[]
  current: Environment
}) {
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const navigate = useNavigate()
  const location = useRouterState({ select: (s) => s.location })
  // Switching keeps the place (canvas, logs, settings…) and changes only the environment.
  const go = (envId: string) =>
    void navigate({
      to: location.pathname,
      search: { ...(location.search as object), env: envId, service: undefined },
    } as never)
  return (
    <>
      <Picker
        open={open}
        onOpenChange={setOpen}
        label={`Environment: ${current.name}. Switch environment`}
        placeholder="Find an environment…"
        trigger={
          current.preview ? (
            <span className="flex max-w-56 items-center gap-1.5">
              <GitPullRequest className="size-4 shrink-0 text-fg-muted" aria-hidden />
              <span className="truncate">#{current.preview.number} {current.preview.title}</span>
            </span>
          ) : (
            <span className="max-w-48 truncate">{current.name}</span>
          )
        }
        footer={
          <Command.Item
            value="__new"
            onSelect={() => {
              setOpen(false)
              setCreating(true)
            }}
            className={itemClass}
          >
            <Plus className="size-4 text-fg-muted" />
            New Environment
          </Command.Item>
        }
      >
        <Command.Group heading="Environments" className={groupClass}>
          {environments.filter((e) => !e.preview).map((e) => (
            <Command.Item
              key={e.id}
              value={`${e.name} ${e.id}`}
              onSelect={() => {
                setOpen(false)
                go(e.id)
              }}
              className={cn(itemClass)}
            >
              <span className="flex w-4 justify-center">{e.id === current.id && <Check className="size-4" />}</span>
              <span className="truncate">{e.name}</span>
            </Command.Item>
          ))}
        </Command.Group>
        {environments.some((e) => e.preview) && (
          <Command.Group heading="Pull Requests" className={groupClass}>
            {environments
              .filter((e) => e.preview)
              .map((e) => (
                <Command.Item
                  key={e.id}
                  value={`#${e.preview!.number} ${e.preview!.title} ${e.name} ${e.id}`}
                  onSelect={() => {
                    setOpen(false)
                    go(e.id)
                  }}
                  className={cn(itemClass)}
                >
                  <span className="flex w-4 justify-center">
                    {e.id === current.id ? <Check className="size-4" /> : <GitPullRequest className="size-4 text-fg-muted" />}
                  </span>
                  <span className="text-fg-muted">#{e.preview!.number}</span>
                  <span className="truncate">{e.preview!.title}</span>
                </Command.Item>
              ))}
          </Command.Group>
        )}
      </Picker>
      {current.preview && (
        <a
          href={current.preview.url}
          target="_blank"
          rel="noreferrer"
          aria-label={`Pull request #${current.preview.number} on GitHub`}
          title={`${current.preview.headRef} · pull request #${current.preview.number}`}
          className="inline-flex size-8 items-center justify-center rounded-[8px] text-fg-subtle transition-colors hover:bg-surface-2 hover:text-fg"
        >
          <ExternalLink className="size-4" />
        </a>
      )}
      <NewEnvironmentDialog
        open={creating}
        onOpenChange={setCreating}
        projectId={projectId}
        environments={environments}
        defaultFrom={current.id}
        onCreated={go}
      />
    </>
  )
}
