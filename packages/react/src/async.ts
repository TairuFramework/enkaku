import { type DependencyList, useEffect, useRef, useState } from 'react'

export function coerceError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

export type AsyncState<V> = {
  value: V | null
  error: Error | null
  loading: boolean
}

export function useAsyncState<V>(
  run: (signal: AbortSignal) => Promise<V>,
  deps: DependencyList,
  onDiscard?: (value: V) => void,
): AsyncState<V> {
  const generationRef = useRef(0)
  const currentValueRef = useRef<V | null>(null)
  const [state, setState] = useState<AsyncState<V>>({
    value: null,
    error: null,
    loading: true,
  })

  // biome-ignore-start lint/correctness/useExhaustiveDependencies: deps are supplied by the caller
  useEffect(() => {
    const generation = ++generationRef.current
    const controller = new AbortController()
    setState({ value: null, error: null, loading: true })

    const isCurrent = () => generation === generationRef.current

    const handleValue = (value: V) => {
      if (isCurrent()) {
        currentValueRef.current = value
        setState({ value, error: null, loading: false })
      } else {
        onDiscard?.(value)
      }
    }
    const handleError = (error: unknown) => {
      if (isCurrent()) {
        setState({ value: null, error: coerceError(error), loading: false })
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
