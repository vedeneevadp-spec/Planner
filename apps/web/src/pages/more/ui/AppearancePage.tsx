import { useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router'

import { usePlannerSession, usePlannerTimeZone } from '@/features/session'
import { cx } from '@/shared/lib/classnames'
import { useColorTheme } from '@/shared/lib/theme'
import { isWinterSeason, useWinterCatSettings } from '@/shared/lib/winter-cat'
import { getTodayDate } from '@/shared/time/time.service'
import {
  ChevronLeftIcon,
  HeartIcon,
  LightningIcon,
  MoonIcon,
  PlayIcon,
  SunIcon,
} from '@/shared/ui/Icon'
import pageStyles from '@/shared/ui/Page'

import { MoreGroup } from './MoreGroup'
import styles from './MorePage.module.css'

const themes = [
  ['light', 'Светлая тема', SunIcon],
  ['dark', 'Тёмная тема', MoonIcon],
] as const

export function AppearancePage() {
  const location = useLocation()
  const navigate = useNavigate()
  const { data: session } = usePlannerSession()
  const { theme, setTheme } = useColorTheme()
  const todayKey = getTodayDate(usePlannerTimeZone())
  const showWinterCat =
    session?.workspace.kind === 'personal' && isWinterSeason(todayKey)
  const heading = useRef<HTMLHeadingElement>(null)

  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true })
    heading.current?.closest('section')?.scrollIntoView?.({ block: 'start' })
  }, [])

  return (
    <section
      aria-labelledby="appearance-title"
      className={cx(
        pageStyles.page,
        styles.morePage,
        !showWinterCat && styles.singleGroup,
      )}
    >
      <header className={styles.appearanceHeader}>
        <button
          type="button"
          className={styles.backLink}
          onClick={() => {
            if (location.state === 'from-more') void navigate(-1)
            else void navigate('/more', { replace: true })
          }}
        >
          <ChevronLeftIcon size={17} />
          Ещё
        </button>
        <h1 ref={heading} tabIndex={-1} id="appearance-title">
          Оформление
        </h1>
      </header>
      <div className={showWinterCat ? styles.columns : undefined}>
        <MoreGroup title="Тема">
          {themes.map(([value, label, Icon]) => (
            <label
              key={value}
              className={cx(styles.listAction, styles.themeChoice)}
            >
              <span className={styles.listIcon} aria-hidden="true">
                <Icon size={19} />
              </span>
              <span className={styles.listText}>{label}</span>
              <input
                type="radio"
                name="color-theme"
                value={value}
                checked={theme === value}
                onChange={() => setTheme(value)}
              />
            </label>
          ))}
        </MoreGroup>
        {showWinterCat && (
          <MoreGroup title="На экране «Сегодня»">
            <WinterCatControls />
          </MoreGroup>
        )}
      </div>
    </section>
  )
}

const winterControls = [
  ['visible', 'Новогодний кот', HeartIcon],
  ['animated', 'Анимация кота', LightningIcon],
  ['purr', 'Мурчание кота', PlayIcon],
] as const

function WinterCatControls() {
  const settings = useWinterCatSettings()

  return winterControls.map(([key, label, Icon]) =>
    key === 'visible' || settings.visible ? (
      <button
        key={key}
        className={styles.listAction}
        type="button"
        aria-pressed={settings[key]}
        onClick={() => settings.toggle(key)}
      >
        <span className={styles.listIcon} aria-hidden="true">
          <Icon size={19} />
        </span>
        <span className={styles.listText}>{label}</span>
        <span className={styles.choiceState} aria-hidden="true">
          {settings[key] ? 'Вкл.' : 'Выкл.'}
        </span>
      </button>
    ) : null,
  )
}
