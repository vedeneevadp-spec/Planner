import { useId } from 'react'

import styles from './WinterGarland.module.css'

const cord =
  'M-3 1 C22 6 46 20 38 36 S-7 64 23 77 S41 104 22 114 S9 136 23 143 S34 159 22 170'
const bulbs = [
  [19, 10, 24, '#ffad28'],
  [39, 31, -15, '#ff4636'],
  [17, 53, 21, '#65efb5'],
  [36, 85, -18, '#ffad28'],
  [16, 118, 18, '#ff4636'],
  [30, 148, -17, '#65efb5'],
] as const

interface WinterGarlandProps {
  animated: boolean
  lit: boolean
  onToggle: () => void
}

export function WinterGarland({ animated, lit, onToggle }: WinterGarlandProps) {
  const id = useId()
  const brass = `url(#${id}-brass)`
  const glass = `url(#${id}-glass)`

  return (
    <button
      type="button"
      className={styles.garland}
      aria-label="Боковая гирлянда"
      aria-pressed={lit}
      title={lit ? 'Выключить гирлянду' : 'Включить гирлянду'}
      data-animated={animated}
      onClick={onToggle}
    >
      <svg
        viewBox="0 0 54 196"
        preserveAspectRatio="xMinYMin meet"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={`${id}-brass`}>
            <stop stopColor="#70401d" />
            <stop offset=".36" stopColor="#ffde8e" />
            <stop offset=".65" stopColor="#b17734" />
            <stop offset="1" stopColor="#69411a" />
          </linearGradient>
          <radialGradient id={`${id}-glass`} cx=".45" cy=".4" r=".65">
            <stop stopColor="#fff8d6" stopOpacity=".9" />
            <stop offset=".53" stopColor="#ffefdb" stopOpacity=".04" />
            <stop offset=".8" stopColor="#4a1906" stopOpacity=".35" />
            <stop offset="1" stopColor="#fff4e8" stopOpacity=".8" />
          </radialGradient>
        </defs>
        <g fill="none" strokeLinecap="round">
          <path d={cord} stroke="#2b2416" strokeWidth="3" />
          <path d={cord} stroke="#797040" strokeWidth="1.8" />
          <path
            d={cord}
            stroke="#e5c27b"
            strokeWidth="1.6"
            strokeDasharray=".6 3.6"
          />
        </g>
        {bulbs.map(([x, y, angle, color], index) => (
          <g
            key={y}
            transform={`translate(${x} ${y}) rotate(${angle})`}
            color={color}
          >
            <g className={styles.pendant}>
              <rect
                x="-3.6"
                y="0"
                width="7.2"
                height="6.6"
                rx="1.7"
                fill={brass}
              />
              <path d="M-3 2H3 M-3 4H3" stroke="#57361c" strokeWidth=".8" />
              <g className={styles.bulb}>
                <path d="M-3 6 Q-9 13 0 24 Q9 13 3 6Z" fill="currentColor" />
                <path d="M-3 6 Q-9 13 0 24 Q9 13 3 6Z" fill={glass} />
                <path
                  d="M-2.6 9 Q-3.8 12 -2.6 15"
                  stroke="#fff9ee"
                  strokeWidth="1.4"
                  fill="none"
                  strokeLinecap="round"
                />
                <g
                  className={styles.shine}
                  style={{ animationDelay: `${-index * 1.17}s` }}
                >
                  <ellipse
                    cx="0"
                    cy="14"
                    rx="7"
                    ry="9"
                    fill="currentColor"
                    className={styles.aura}
                  />
                  <path
                    d="M-1.6 10 0 17 1.6 10"
                    stroke="#fffbd8"
                    strokeWidth="1.5"
                    fill="none"
                    strokeLinejoin="round"
                  />
                </g>
              </g>
            </g>
          </g>
        ))}
        <g transform="translate(22 170)" color="#ffbe47">
          <g className={styles.pendant}>
            <circle r="2.2" fill="none" stroke={brass} strokeWidth="1.6" />
            <g className={styles.bulb}>
              <path
                d="M0 2 3.4 8.5 11 9.5 5.4 15 7 22 0 18.5 -7 22 -5.4 15 -11 9.5 -3.4 8.5Z"
                fill={brass}
                stroke="#ffe0a2"
                strokeWidth=".8"
              />
              <g className={styles.shine}>
                <circle
                  cy="13"
                  r="10"
                  className={styles.aura}
                  fill="currentColor"
                />
                <path
                  d="M0 3 1.5 11 8 12 1.5 13 0 20 -1.5 13 -8 12 -1.5 11Z"
                  fill="#fff9d8"
                />
              </g>
            </g>
          </g>
        </g>
      </svg>
    </button>
  )
}
