import * as DM from '@radix-ui/react-dropdown-menu'
import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'

export const MenuRoot = DM.Root
export const MenuTrigger = DM.Trigger

export function MenuContent({
  children,
  align = 'end',
  side = 'bottom',
  className,
  onCloseAutoFocus,
}: {
  children: ReactNode
  align?: 'start' | 'center' | 'end'
  side?: 'top' | 'bottom' | 'left' | 'right'
  className?: string
  /** Call preventDefault() to keep focus where it is, e.g. when an item opened a dialog. */
  onCloseAutoFocus?: (e: Event) => void
}) {
  return (
    <DM.Portal>
      <DM.Content
        align={align}
        side={side}
        sideOffset={6}
        onCloseAutoFocus={onCloseAutoFocus}
        className={cn(
          'z-50 min-w-48 rounded-[12px] bg-material p-1.5 shadow-pop backdrop-blur-xl backdrop-saturate-150 animate-fade-in',
          className,
        )}
      >
        {children}
      </DM.Content>
    </DM.Portal>
  )
}

export function MenuItem({
  children,
  onSelect,
  icon,
  danger,
  disabled,
  hint,
}: {
  children: ReactNode
  onSelect?: () => void
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
  /** A second line saying what the item does, when its name alone would not. */
  hint?: string
}) {
  return (
    <DM.Item
      disabled={disabled}
      onSelect={onSelect}
      className={cn(
        'flex cursor-default items-center gap-2 rounded-[6px] px-2 text-[13px] outline-none select-none',
        hint ? 'min-h-7 py-1.5 [&_.menu-icon]:self-start [&_.menu-icon]:pt-px' : 'h-7',
        'data-[disabled]:opacity-50 data-[highlighted]:bg-accent data-[highlighted]:text-accent-fg',
        '[&[data-highlighted]_.menu-icon]:text-accent-fg',
        danger ? 'text-danger data-[highlighted]:bg-danger-strong data-[highlighted]:text-white' : 'text-fg',
      )}
    >
      {icon && <span className="menu-icon text-fg-muted [&>svg]:size-4">{icon}</span>}
      {hint ? (
        <span className="flex min-w-0 flex-col">
          <span>{children}</span>
          <span className="menu-icon text-[11.5px] leading-snug text-fg-subtle">{hint}</span>
        </span>
      ) : (
        children
      )}
    </DM.Item>
  )
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <DM.Label className="px-2 pt-1.5 pb-1 text-[11px] font-semibold text-fg-subtle">{children}</DM.Label>
}

export function MenuSeparator() {
  return <DM.Separator className="mx-2 my-1 h-px bg-border" />
}
