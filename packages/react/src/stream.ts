import type { ClientDefinitionsType, StreamCall } from '@enkaku/client'
import type { ProtocolDefinition } from '@enkaku/protocol'
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react'

import { type AsyncState, coerceError } from './async.js'
import type { ReferencedCall } from './client.js'
import { useEnkakuClient } from './context.js'

export type CreateStream<Param, Receive, Result> = (
  ...args: Param extends never ? [] : [Param]
) => StreamCall<Receive, Result>

export function useCreateStream<
  Protocol extends ProtocolDefinition,
  Definitions extends ClientDefinitionsType<Protocol> = ClientDefinitionsType<Protocol>,
  Procedure extends keyof Definitions['Streams'] & string = keyof Definitions['Streams'] & string,
  Param = Definitions['Streams'][Procedure]['Param'],
  Receive = Definitions['Streams'][Procedure]['Receive'],
  Result = Definitions['Streams'][Procedure]['Result'],
>(
  procedure: Procedure,
): [CreateStream<Param, Receive, Result>, StreamCall<Receive, Result> | null] {
  const client = useEnkakuClient<Protocol>()
  const cacheID = useId()
  const activeCallRef = useRef<ReferencedCall<StreamCall<Receive, Result>> | null>(null)
  const [currentCall, setCurrentCall] = useState<ReferencedCall<
    StreamCall<Receive, Result>
  > | null>(null)

  const createStream = useCallback(
    function createStream(
      ...args: Param extends never ? [] : [Param]
    ): StreamCall<Receive, Result> {
      const config = args[0] ? { param: args[0] } : {}
      // @ts-expect-error config type
      const ref = client.createStream(procedure, { ...config, cacheID }) as ReferencedCall<
        StreamCall<Receive, Result>
      >
      const call = ref[0]
      if (activeCallRef.current?.[0] !== call) {
        activeCallRef.current?.[1]()
      }
      activeCallRef.current = ref
      call
        .catch(() => {})
        .finally(() => {
          if (activeCallRef.current === ref) {
            activeCallRef.current = null
            ref[1]()
          }
        })
      setCurrentCall(ref)
      return call
    },
    [cacheID, client, procedure],
  )

  useEffect(() => {
    return () => {
      const ref = activeCallRef.current
      activeCallRef.current = null
      ref?.[1]()
    }
  }, [])

  return [createStream, currentCall?.[0] ?? null] as const
}

type StreamReading = {
  done: Promise<void>
  isStopped: () => boolean
  stop: () => void
}

function readStream<T>(readable: ReadableStream<T>, onValue: (value: T) => void): StreamReading {
  const reader = readable.getReader()
  let stopped = false
  let released = false
  const release = () => {
    if (!released) {
      released = true
      reader.releaseLock()
    }
  }
  const read = async (): Promise<void> => {
    try {
      while (true) {
        const result = await reader.read()
        if (stopped || result.done) {
          return
        }
        onValue(result.value)
      }
    } catch (error) {
      if (!stopped) {
        throw error
      }
    } finally {
      release()
    }
  }
  return {
    done: read(),
    isStopped: () => stopped,
    stop: () => {
      stopped = true
      release()
    },
  }
}

export type ReceiveLatestState<Receive> = AsyncState<Receive>

export type ReceiveLatestSession<Receive, Result> = {
  call: StreamCall<Receive, Result>
}

export type ReceiveLatestWorkflow<Receive, Result> =
  | { status: 'idle' }
  | ({ session: ReceiveLatestSession<Receive, Result>; value: Receive | null } & (
      | { status: 'reading' }
      | { status: 'completed' }
      | { status: 'failed'; error: Error }
    ))

export type ReceiveLatestAction<Receive, Result> =
  | { type: 'reset' }
  | { type: 'start'; session: ReceiveLatestSession<Receive, Result> }
  | { type: 'receive'; session: ReceiveLatestSession<Receive, Result>; value: Receive }
  | { type: 'complete'; session: ReceiveLatestSession<Receive, Result> }
  | { type: 'fail'; session: ReceiveLatestSession<Receive, Result>; error: Error }

function receiveLatestReducer<Receive, Result>(
  state: ReceiveLatestWorkflow<Receive, Result>,
  action: ReceiveLatestAction<Receive, Result>,
): ReceiveLatestWorkflow<Receive, Result> {
  switch (action.type) {
    case 'reset':
      return { status: 'idle' }
    case 'start':
      return { status: 'reading', session: action.session, value: null }
    default:
      if (state.status !== 'reading' || state.session !== action.session) {
        return state
      }
      switch (action.type) {
        case 'receive':
          return { ...state, value: action.value }
        case 'complete':
          return { ...state, status: 'completed' }
        case 'fail':
          return { ...state, status: 'failed', error: action.error }
      }
  }
}

export function useReceiveLatest<
  Protocol extends ProtocolDefinition,
  Definitions extends ClientDefinitionsType<Protocol> = ClientDefinitionsType<Protocol>,
  Procedure extends keyof Definitions['Streams'] & string = keyof Definitions['Streams'] & string,
  Receive = Definitions['Streams'][Procedure]['Receive'],
  Result = Definitions['Streams'][Procedure]['Result'],
>(call: StreamCall<Receive, Result> | null): ReceiveLatestState<Receive> {
  const [state, dispatch] = useReducer(receiveLatestReducer<Receive, Result>, { status: 'idle' })

  useEffect(() => {
    if (call == null) {
      dispatch({ type: 'reset' })
      return
    }
    const session: ReceiveLatestSession<Receive, Result> = { call }
    dispatch({ type: 'start', session })
    let reading: StreamReading
    try {
      reading = readStream(call.readable, (value) => {
        dispatch({ type: 'receive', session, value })
      })
    } catch (error) {
      dispatch({ type: 'fail', session, error: coerceError(error) })
      return
    }
    reading.done.then(
      () => {
        if (!reading.isStopped()) {
          dispatch({ type: 'complete', session })
        }
      },
      (error: unknown) => {
        if (!reading.isStopped()) {
          dispatch({ type: 'fail', session, error: coerceError(error) })
        }
      },
    )
    return reading.stop
  }, [call])

  return useMemo(
    () => ({
      value: state.status === 'idle' ? null : state.value,
      error: state.status === 'failed' ? state.error : null,
      loading: state.status === 'reading',
    }),
    [state],
  )
}

export type StreamSession<Receive, Result> = {
  call: StreamCall<Receive, Result>
  values: Array<Receive>
  donePromise: Promise<void>
} & ({ status: 'reading' } | { status: 'completed' } | { status: 'failed'; error: unknown })

export type ReceiveAllState<Receive, Result> =
  | { status: 'idle'; call: null; values: Array<Receive>; donePromise: null }
  | StreamSession<Receive, Result>

export type ReceiveAllAction<Receive, Result> =
  | { type: 'reset' }
  | { type: 'start'; call: StreamCall<Receive, Result>; donePromise: Promise<void> }
  | { type: 'receive'; donePromise: Promise<void>; value: Receive }
  | { type: 'complete'; donePromise: Promise<void> }
  | { type: 'fail'; donePromise: Promise<void>; error: unknown }

function receiveAllReducer<Receive, Result>(
  state: ReceiveAllState<Receive, Result>,
  action: ReceiveAllAction<Receive, Result>,
): ReceiveAllState<Receive, Result> {
  switch (action.type) {
    case 'reset':
      return { status: 'idle', call: null, values: [], donePromise: null }
    case 'start':
      return { status: 'reading', call: action.call, values: [], donePromise: action.donePromise }
    default:
      if (state.status !== 'reading' || state.donePromise !== action.donePromise) {
        return state
      }
      switch (action.type) {
        case 'receive':
          return { ...state, values: [...state.values, action.value] }
        case 'complete':
          return { ...state, status: 'completed' }
        case 'fail':
          return { ...state, status: 'failed', error: action.error }
      }
  }
}

export function useReceiveAll<
  Protocol extends ProtocolDefinition,
  Definitions extends ClientDefinitionsType<Protocol> = ClientDefinitionsType<Protocol>,
  Procedure extends keyof Definitions['Streams'] & string = keyof Definitions['Streams'] & string,
  Receive = Definitions['Streams'][Procedure]['Receive'],
  Result = Definitions['Streams'][Procedure]['Result'],
>(call: StreamCall<Receive, Result> | null): [Array<Receive>, boolean, Promise<void> | null] {
  const [state, dispatch] = useReducer(receiveAllReducer<Receive, Result>, {
    status: 'idle',
    call: null,
    values: [],
    donePromise: null,
  })

  useEffect(() => {
    if (call == null) {
      dispatch({ type: 'reset' })
      return
    }
    const reading = readStream(call.readable, (value) => {
      dispatch({ type: 'receive', donePromise: reading.done, value })
    })
    reading.done.then(
      () => {
        if (!reading.isStopped()) {
          dispatch({ type: 'complete', donePromise: reading.done })
        }
      },
      (error: unknown) => {
        if (!reading.isStopped()) {
          dispatch({ type: 'fail', donePromise: reading.done, error })
        }
      },
    )
    dispatch({ type: 'start', call, donePromise: reading.done })
    return reading.stop
  }, [call])

  return [state.values, state.status === 'completed', state.donePromise] as const
}
