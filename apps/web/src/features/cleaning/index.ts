export {
  type CleaningApiClient,
  type CleaningApiClientConfig,
  CleaningApiError,
  createCleaningApiClient,
} from './lib/cleaning-api'
export {
  CLEANING_FOCUS_MODES,
  CLEANING_FOCUS_QUERY_KEY,
  type CleaningFocusMode,
  getCleaningFocusModeAriaLabel,
  getCleaningFocusModeFromSearchParams,
} from './lib/cleaning-focus-query'
export {
  queueCleaningTaskCompletion,
  type QueueCleaningTaskCompletionInput,
  type QueueCleaningTaskCompletionResult,
} from './lib/cleaning-offline-command'
export { previewCleaningTaskDueDate } from './lib/offline-cleaning-projection'
export {
  applyCachedCleaningChange,
  CLEANING_OFFLINE_DATABASE_NAME,
  CLEANING_OFFLINE_LIFECYCLE_STORAGE_KEY_PREFIX,
  clearCleaningOfflineWorkspaceData,
} from './lib/offline-cleaning-store'
export {
  cleaningQueryKey,
  cleaningTodayQueryKey,
  fetchCleaningToday,
  getCleaningErrorMessage,
  hydrateCleaningDaysFromCache,
  hydrateCleaningQueriesFromCache,
  isCleaningConnectionError,
  useCleaningPlan,
  useCleaningSummary,
  useCleaningToday,
  useCompleteCleaningTask,
  useCreateCleaningTask,
  useCreateCleaningZone,
  usePostponeCleaningTask,
  useRemoveCleaningTask,
  useRemoveCleaningZone,
  useSeedCleaningTemplates,
  useSkipCleaningTask,
  useUpdateCleaningTask,
  useUpdateCleaningZone,
} from './lib/useCleaning'
