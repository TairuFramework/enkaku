import type { ClientDefinitionsType, StreamCall } from '@enkaku/client'
import type { ProtocolDefinition } from '@enkaku/protocol'
import { useCallback, useEffect, useId, useRef, useState } from 'react'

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

export function useReceiveLatest<
  Protocol extends ProtocolDefinition,
  Definitions extends ClientDefinitionsType<Protocol> = ClientDefinitionsType<Protocol>,
  Procedure extends keyof Definitions['Streams'] & string = keyof Definitions['Streams'] & string,
  Receive = Definitions['Streams'][Procedure]['Receive'],
  Result = Definitions['Streams'][Procedure]['Result'],
>(call: StreamCall<Receive, Result> | null): Receive | null {
  const [latest, setLatest] = useState<Receive | null>(null)

  useEffect(() => {
    setLatest(null)
    if (call == null) {
      return
    }
    const reading = readStream(call.readable, setLatest)
    reading.done.catch(() => {})
    return reading.stop
  }, [call])

  return latest
}

export function useReceiveAll<
  Protocol extends ProtocolDefinition,
  Definitions extends ClientDefinitionsType<Protocol> = ClientDefinitionsType<Protocol>,
  Procedure extends keyof Definitions['Streams'] & string = keyof Definitions['Streams'] & string,
  Receive = Definitions['Streams'][Procedure]['Receive'],
  Result = Definitions['Streams'][Procedure]['Result'],
>(call: StreamCall<Receive, Result> | null): [Array<Receive>, boolean, Promise<void> | null] {
  const [values, setValues] = useState<Array<Receive>>([])
  const [done, setDone] = useState(false)
  const [donePromise, setDonePromise] = useState<Promise<void> | null>(null)

  useEffect(() => {
    setDone(false)
    setValues([])
    if (call == null) {
      setDonePromise(null)
      return
    }
    const reading = readStream(call.readable, (value) => {
      setValues((values) => [...values, value])
    })
    reading.done.then(
      () => {
        if (!reading.isStopped()) {
          setDone(true)
        }
      },
      () => {},
    )
    setDonePromise(reading.done)
    return reading.stop
  }, [call])

  return [values, done, donePromise] as const
}
