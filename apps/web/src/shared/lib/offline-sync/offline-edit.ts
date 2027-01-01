// Preserve the base only for edited fields. Missing metadata means a legacy write.
export function getOfflineEditBase(
  input: Record<string, unknown>,
  current: Record<string, unknown>,
) {
  const editedFrom: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (!areJsonValuesEqual(value, current[key])) editedFrom[key] = current[key]
  }
  return editedFrom
}

export function mergeOfflineEdit<T extends Record<string, unknown>>(
  input: T,
  current: NoInfer<T>,
  editedFrom: Record<string, unknown> | undefined,
): T | null {
  if (!editedFrom) return null
  const merged = { ...input }
  for (const key in input) {
    if (!Object.hasOwn(editedFrom, key)) {
      merged[key] = current[key]
    } else if (
      !areJsonValuesEqual(editedFrom[key], current[key]) &&
      !areJsonValuesEqual(input[key], current[key])
    ) {
      return null
    }
  }
  return merged
}

export function areJsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => areJsonValuesEqual(value, right[index]))
    )
  }

  if (!isRecord(left) || !isRecord(right)) {
    return false
  }

  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()

  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] && areJsonValuesEqual(left[key], right[key]),
    )
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
