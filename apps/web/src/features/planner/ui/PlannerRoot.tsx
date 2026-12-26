import {
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from '@tanstack/react-query'
import {
  lazy,
  type PropsWithChildren,
  Suspense,
  useEffect,
  useRef,
  useState,
} from 'react'

import { useSessionAuth } from '@/features/session'
import { AsyncLoadErrorBoundary } from '@/shared/ui/AsyncLoadErrorBoundary'
import { PageStateView } from '@/shared/ui/PageState'

// The query cache outlives sign-in. Mount task commands and their dialogs
// together after authentication so a later offline click needs no new chunk.
const WorkspaceProvider = lazy(() =>
  import('./PlannerProvider').then(({ PlannerProvider }) => ({
    default: PlannerProvider,
  })),
)

export function LazyPlannerProvider({ children }: PropsWithChildren) {
  return (
    <AsyncLoadErrorBoundary
      fallback={
        <PageStateView
          kind="error"
          title="Не удалось открыть планировщик"
          description="Проверьте подключение и попробуйте ещё раз."
          action={{
            label: 'Повторить',
            onClick: () => window.location.reload(),
          }}
        />
      }
    >
      <Suspense
        fallback={
          <PageStateView kind="loading" title="Загружаем планировщик" />
        }
      >
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </Suspense>
    </AsyncLoadErrorBoundary>
  )
}

export function PlannerQueryProvider({ children }: PropsWithChildren) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          mutations: {
            retry: 0,
          },
          queries: {
            retry: 1,
            staleTime: 30_000,
          },
        },
      }),
  )

  return (
    <QueryClientProvider client={queryClient}>
      <PlannerQuerySessionBoundary />
      {children}
    </QueryClientProvider>
  )
}

function PlannerQuerySessionBoundary() {
  const queryClient = useQueryClient()
  const { lifecycleStatus, userId } = useSessionAuth()
  const previousUserIdRef = useRef(userId)

  useEffect(() => {
    const previousUserId = previousUserIdRef.current
    previousUserIdRef.current = userId

    if (
      lifecycleStatus === 'signed_out' ||
      (previousUserId !== null && previousUserId !== userId)
    ) {
      queryClient.clear()
    }
  }, [lifecycleStatus, queryClient, userId])

  return null
}
