import { cx } from '@/shared/lib/classnames'
import { CheckIcon, PlusIcon } from '@/shared/ui/Icon'

import styles from './TaskComposer.module.css'

interface TaskComposerFooterProps {
  onCancel?: (() => void) | undefined
  isSubmitDisabled: boolean
  isSubmitting: boolean
  submitLabel: string
}

export function TaskComposerFooter({
  onCancel,
  isSubmitDisabled,
  isSubmitting,
  submitLabel,
}: TaskComposerFooterProps) {
  return (
    <div className={styles.footer}>
      {onCancel && (
        <button
          className={styles.cancel}
          type="button"
          disabled={isSubmitting}
          onClick={onCancel}
        >
          Отмена
        </button>
      )}
      <button
        className={cx(styles.primaryButton, styles.footerPrimaryButton)}
        type="submit"
        disabled={isSubmitDisabled}
        aria-busy={isSubmitting || undefined}
      >
        <span className={styles.buttonIconStrong} aria-hidden="true">
          {isSubmitting ? (
            <span className={styles.submitSpinner} />
          ) : onCancel ? (
            <CheckIcon size={16} />
          ) : (
            <PlusIcon size={16} />
          )}
        </span>
        {isSubmitting ? 'Сохраняем…' : submitLabel}
      </button>
    </div>
  )
}
