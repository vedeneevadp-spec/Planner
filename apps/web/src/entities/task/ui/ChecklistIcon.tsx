const icons = {
  check: <path d="m4 12 5 5L20 6" strokeWidth="2.5" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  plus: <path d="M5 12h14M12 5v14" />,
  down: <path d="m6 9 6 6 6-6" />,
  list: (
    <path d="m2 6 2 2 4-4m-6 9 2 2 4-4m-6 9 2 2 4-4M12 6h9M12 13h9M12 20h9" />
  ),
  grip: (
    <path
      d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01"
      strokeWidth="3.3"
    />
  ),
  copy: (
    <>
      <rect x="8" y="8" width="13" height="13" rx="3" />
      <path d="M15.5 5a2 2 0 0 0-2-2H5.5A2.5 2.5 0 0 0 3 5.5v8a2 2 0 0 0 2 2" />
    </>
  ),
  dots: <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3.5" />,
  trash: (
    <path d="M3 6h18M9 6V3h6v3m-10 0 1 13a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-13M10 10v7m4-7v7" />
  ),
}

export function ChecklistIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {icons[name]}
    </svg>
  )
}
