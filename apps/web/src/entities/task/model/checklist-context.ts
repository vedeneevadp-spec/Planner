import { createContext } from 'react'

export const TaskChecklistContext = createContext<
  | ((taskId: string, itemId: string, checked: boolean) => Promise<boolean>)
  | null
>(null)
