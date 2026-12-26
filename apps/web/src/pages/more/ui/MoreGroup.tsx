import { type ReactNode, useId } from 'react'

import styles from './MorePage.module.css'

export function MoreGroup({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  const headingId = useId()
  return (
    <section className={styles.controlList} aria-labelledby={headingId}>
      <h2 className={styles.sectionLabel} id={headingId}>
        {title}
      </h2>
      {children}
    </section>
  )
}
