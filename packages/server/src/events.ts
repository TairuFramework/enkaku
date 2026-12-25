import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'

import type { ServerEvents } from './types.js'
import { logListenerError } from './utils.js'

export type ServerEventEmitterParams = {
  logger: Logger
  redacted: boolean
}

export class ServerEventEmitter extends EventEmitter<ServerEvents> {
  #logger: Logger
  #redacted: boolean

  constructor({ logger, redacted }: ServerEventEmitterParams) {
    super()
    this.#logger = logger
    this.#redacted = redacted
  }

  override fire<Name extends keyof ServerEvents>(name: Name, data?: ServerEvents[Name]): void {
    void this.emit(name, data as ServerEvents[Name]).catch((cause) => {
      logListenerError({
        logger: this.#logger,
        redacted: this.#redacted,
        event: name,
        cause,
      })
    })
  }
}
