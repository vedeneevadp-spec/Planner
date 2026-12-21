import { useEffect, useId, useRef, useState } from 'react'

import { HeartIcon } from '@/shared/ui/Icon'

import styles from './TodayWinterCat.module.css'

const greetings = [
  ['Я нарядил', 'ёлку. И себя.'],
  ['Мур-р-р…', 'Ещё разок?'],
  ['Теперь ты', 'мой человек.'],
  ['Тебе — плед.', 'Мне — бант.'],
  ['Я занят.', 'Создаю уют.'],
  ['За ушком…', 'Да, вот так!'],
  ['Твой плед?', 'Уже наш.'],
  ['Я не сплю.', 'Я мечтаю.'],
  ['Тс-с-с…', 'Снег идёт.'],
  ['Мне идёт', 'этот шарф?'],
  ['Ты — чудо.', 'Я проверил.'],
  ['Лучший', 'подарок? Я!'],
  ['Обнимемся?', 'Я тёплый.'],
] as const

const cheers = [
  ['Готово!', 'Дай лапу.'],
  ['Мур! А мне', 'коробку?'],
  ['А теперь —', 'под плед!'],
  ['Горжусь!', 'Даже встал.'],
  ['На одно', 'дело легче!'],
  ['Ты — огонь!', 'Я свечусь.'],
  ['Две лапы', 'за тебя!'],
  ['Звёздочку', 'тебе!'],
  ['Ура! Пора', 'пить какао.'],
  ['Браво!', 'Мурчу стоя.'],
  ['Ты просто', 'чудо!'],
  ['Ещё огонёк', 'на ёлке!'],
] as const

// The outer bulbs can be cropped on narrow screens. Light the middle first.
const lights = [
  [62, 35, '#ffb338'],
  [78, 28, '#9affc2'],
  [78, 89, '#ff503c'],
  [62, 97, '#9affc2'],
  [54, 79, '#ff503c'],
  [44, 90, '#ffb338'],
  [22, 97, '#ff503c'],
  [12, 96, '#9affc2'],
  [88, 70, '#ffb338'],
  [88, 38, '#ff503c'],
  [4, 92, '#ffb338'],
] as const

interface TodayWinterCatProps {
  greeting: string
  animated: boolean
  purr: boolean
  doneCount: number
  cheerIndex: number | undefined
}

export function TodayWinterCat({
  greeting,
  animated,
  purr,
  doneCount,
  cheerIndex,
}: TodayWinterCatProps) {
  const [pets, setPets] = useState(0)
  const sound = useRef<HTMLAudioElement>(null)
  const phraseId = useId()
  const dateId = useId()
  const reply = pets
    ? greetings[1 + ((pets - 1) % (greetings.length - 1))]
    : cheerIndex !== undefined
      ? cheers[cheerIndex % cheers.length]
      : greetings[0]
  const [first, second] = reply ?? greetings[0]
  const reacting = animated && (pets > 0 || cheerIndex !== undefined)

  useEffect(() => {
    const audio = sound.current
    if (!audio) return

    function stopPurring() {
      if (audio && !audio.paused) audio.pause()
    }

    document.addEventListener('visibilitychange', stopPurring)
    return () => {
      document.removeEventListener('visibilitychange', stopPurring)
      stopPurring()
    }
  }, [purr])

  function pet() {
    setPets((value) => value + 1)
    const audio = sound.current
    if (audio?.paused) {
      audio.currentTime = 0
      // Some mobile browsers block sound even on a tap.
      void audio.play().catch(() => undefined)
    }
  }

  return (
    <div className={styles.card} data-animated={animated}>
      {purr ? (
        <audio ref={sound} src="/today/winter-cat-mur.wav" preload="none" />
      ) : null}
      <div className={styles.scene}>
        <img
          alt=""
          src="/today/winter-cat.webp"
          className={styles.art}
          width={1000}
          height={400}
        />
        <span className={styles.copy}>
          <span id={dateId} className={styles.date}>
            {greeting}
          </span>
          <span
            id={phraseId}
            className={styles.phrase}
            aria-live="polite"
            aria-atomic="true"
          >
            {first} <br />
            {second}
          </span>
          <button
            type="button"
            className={styles.action}
            aria-label="Погладить кота"
            aria-describedby={`${dateId} ${phraseId}`}
            onClick={pet}
          >
            <HeartIcon size={15} />
            Погладить
          </button>
        </span>
        <span className={styles.effects} aria-hidden="true">
          {animated ? (
            <span
              key={pets}
              className={styles.eyelids}
              data-petted={pets > 0}
            />
          ) : null}
          {lights.map(([x, y, color], index) => (
            <span
              key={`${x}-${y}`}
              className={styles.light}
              data-lit={index < doneCount}
              style={{
                left: `${x}%`,
                top: `${y}%`,
                color,
                animationDelay: `${-index * 1.27}s`,
              }}
            >
              {reacting ? (
                <span
                  key={pets}
                  style={{ animationDelay: `${index * 65}ms` }}
                />
              ) : null}
            </span>
          ))}
          {reacting ? (
            <span key={`hearts-${pets}`} className={styles.sparkles}>
              <span>✦</span>
              <span>♥</span>
              <span>✦</span>
              <span>♥</span>
              <span>♥</span>
            </span>
          ) : null}
        </span>
      </div>
    </div>
  )
}
