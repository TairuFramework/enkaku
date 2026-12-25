import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'

export type TransportEvents = {
  writeFailed: { error: Error; rid?: string }
  readFailed: { error: Error }
  disposing: { reason?: unknown }
  disposed: { reason?: unknown }
  requestAborted: { rid: string; reason?: unknown }
}

export class TransportEventEmitter extends EventEmitter<TransportEvents> {
  #logger: Logger

  constructor(logger: Logger) {
    super()
    this.#logger = logger
  }

  override fire<Name extends keyof TransportEvents>(
    name: Name,
    data?: TransportEvents[Name],
  ): void {
    void this.emit(name, data as TransportEvents[Name]).catch((cause) => {
      this.logFailure(name, cause)
    })
  }

  logFailure(event: keyof TransportEvents, cause: unknown): void {
    this.#logger.warn('listener for {event} failed: {name}', {
      event,
      name: cause instanceof Error ? cause.name : undefined,
    })
  }
}
