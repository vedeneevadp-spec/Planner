import { useState } from 'react'

import { usePlannerSession, useSessionAuth } from '@/features/session'
import { SearchIcon } from '@/shared/ui/Icon'

import PlannerSearchDialog from './PlannerSearchDialog'

export function PlannerSearchButton({ className }: { className?: string }) {
  const [open, setOpen] = useState(false)
  const { data: session } = usePlannerSession()
  const { sessionVersion } = useSessionAuth()
  return (
    <>
      <button
        type="button"
        className={className}
        aria-label="Поиск по Планнеру"
        title="Поиск по Планнеру"
        onClick={() => setOpen(true)}
      >
        <SearchIcon size={17} />
      </button>
      {open ? (
        <PlannerSearchDialog
          key={`${session?.workspaceId}:${sessionVersion}`}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}
