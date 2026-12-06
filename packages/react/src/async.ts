import { type DependencyList, useEffect, useMemo, useReducer, useRef } from 'react'

export function coerceError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

export type AsyncState<V> = {
  value: V | null
  error: Error | null
  loading: boolean
}

export type AsyncWorkflow<V> =
  | { status: 'loading' }
  | { status: 'success'; value: V }
  | { status: 'error'; error: Error }

export type AsyncAction<V> =
  | { type: 'start' }
  | { type: 'resolve'; value: V }
  | { type: 'reject'; error: Error }

function asyncReducer<V>(_state: AsyncWorkflow<V>, action: AsyncAction<V>): AsyncWorkflow<V> {
  switch (action.type) {
    case 'start':
      return { status: 'loading' }
    case 'resolve':
      return { status: 'success', value: action.value }
    case 'reject':
      return { status: 'error', error: action.error }
  }
}

export function useAsyncState<V>(
  run: (signal: AbortSignal) => Promise<V>,
  deps: DependencyList,
  onDiscard?: (value: V) => void,
): AsyncState<V> {
  const generationRef = useRef(0)
  const currentValueRef = useRef<V | null>(null)
  const [workflow, dispatch] = useReducer(asyncReducer<V>, {
    status: 'loading',
  })
  const state = useMemo<AsyncState<V>>(() => {
    switch (workflow.status) {
      case 'loading':
        return { value: null, error: null, loading: true }
      case 'success':
        return { value: workflow.value, error: null, loading: false }
      case 'error':
        return { value: null, error: workflow.error, loading: false }
    }
  }, [workflow])

  // biome-ignore-start lint/correctness/useExhaustiveDependencies: deps are supplied by the caller
  useEffect(() => {
    const generation = ++generationRef.current
    const controller = new AbortController()
    dispatch({ type: 'start' })

    const isCurrent = () => generation === generationRef.current

    const handleValue = (value: V) => {
      if (isCurrent()) {
        currentValueRef.current = value
        dispatch({ type: 'resolve', value })
      } else {
        onDiscard?.(value)
      }
    }
    const handleError = (error: unknown) => {
      if (isCurrent()) {
        dispatch({ type: 'reject', error: coerceError(error) })
      }
    }

    let promise: Promise<V>
    try {
      promise = run(controller.signal)
    } catch (error) {
      handleError(error)
      return () => {
        generationRef.current++
        controller.abort()
      }
    }
    promise.then(handleValue, handleError)

    return () => {
      generationRef.current++
      controller.abort()
      const value = currentValueRef.current
      currentValueRef.current = null
      if (value != null) {
        onDiscard?.(value)
      }
    }
  }, deps)
  // biome-ignore-end lint/correctness/useExhaustiveDependencies: deps are supplied by the caller

  return state
}

export function useCall<R>(
  run: (signal: AbortSignal) => Promise<R>,
  deps: DependencyList,
): { data: R | null; error: Error | null; loading: boolean } {
  const { value, error, loading } = useAsyncState(run, deps)
  return { data: value, error, loading }
}

export function disposeResource(resource: object): void {
  try {
    const asyncDispose = (resource as { [Symbol.asyncDispose]?: () => PromiseLike<void> | void })[
      Symbol.asyncDispose
    ]
    if (typeof asyncDispose === 'function') {
      const result = asyncDispose.call(resource) as Promise<void> | undefined
      if (result != null && typeof result.then === 'function') {
        result.then(undefined, () => {})
      }
      return
    }
    const syncDispose = (resource as { [Symbol.dispose]?: () => void })[Symbol.dispose]
    if (typeof syncDispose === 'function') {
      syncDispose.call(resource)
      return
    }
    const dispose = (resource as { dispose?: () => PromiseLike<void> | void }).dispose
    if (typeof dispose === 'function') {
      const result = dispose.call(resource) as Promise<void> | undefined
      if (result != null && typeof result.then === 'function') {
        result.then(undefined, () => {})
      }
      return
    }
  } catch {}
}

export function useAsyncResource<R extends object>(
  open: (signal: AbortSignal) => Promise<R>,
  deps: DependencyList,
): { resource: R | null; error: Error | null; loading: boolean } {
  const { value, error, loading } = useAsyncState(open, deps, disposeResource)
  return { resource: value, error, loading }
}
