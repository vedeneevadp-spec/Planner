import { deferComponent } from '@/shared/lib/deferComponent'
import { PlannerDialog } from '@/shared/ui/PlannerDialog/PlannerDialog'

import type { WorkspaceParticipantsDialogProps } from './WorkspaceParticipantsDialog'

const ParticipantsDialog = deferComponent(
  () =>
    import('./WorkspaceParticipantsDialog').then(
      (module) => module.WorkspaceParticipantsDialog,
    ),
  ({ onClose }) => (
    <PlannerDialog title="Участники пространства" onClose={onClose}>
      <p role="status">Загружаем участников…</p>
    </PlannerDialog>
  ),
)

export function LazyWorkspaceParticipantsDialog(
  props: WorkspaceParticipantsDialogProps,
) {
  return props.isOpen ? <ParticipantsDialog {...props} /> : null
}
