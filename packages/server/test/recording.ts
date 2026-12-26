import type { Logger } from '@sozai/log'
import type { Span, Tracer } from '@sozai/otel'

export type LogRecord = { level: string; message: string; properties: unknown }

export function createRecordingLogger(records: Array<LogRecord>): Logger {
  const logger: Record<string, unknown> = {}
  for (const level of ['trace', 'debug', 'info', 'warn', 'warning', 'error', 'fatal']) {
    logger[level] = (message: string, properties?: unknown) => {
      records.push({ level, message, properties })
    }
  }
  logger.getChild = () => logger
  logger.with = () => logger
  return logger as unknown as Logger
}

export function createRecordingTracer(records: Array<LogRecord>): Tracer {
  return {
    startSpan(name: string, options?: unknown) {
      records.push({ level: 'span', message: `${name}.startSpan`, properties: options })
      const span: Record<string, unknown> = {
        isRecording: () => true,
        spanContext: () => {
          return { traceId: '1'.repeat(32), spanId: '1'.repeat(16), traceFlags: 1 }
        },
      }
      for (const method of [
        'addEvent',
        'addLink',
        'addLinks',
        'end',
        'recordException',
        'setAttribute',
        'setAttributes',
        'setStatus',
        'updateName',
      ]) {
        span[method] = (...args: Array<unknown>) => {
          records.push({ level: 'span', message: `${name}.${method}`, properties: args })
          return span
        }
      }
      return span as unknown as Span
    },
  } as unknown as Tracer
}

export function serialise(value: unknown, seen = new WeakSet<object>()): string {
  if (value == null || typeof value !== 'object') {
    return String(value)
  }
  if (seen.has(value)) {
    return '[circular]'
  }
  seen.add(value)
  const parts: Array<string> = []
  if (value instanceof Error) {
    parts.push(value.name, value.message, serialise(value.cause, seen))
    const extra = value as unknown as Record<string, unknown>
    for (const key of ['value', 'errors', 'data']) {
      if (key in extra) {
        parts.push(serialise(extra[key], seen))
      }
    }
  }
  for (const [key, entry] of Object.entries(value)) {
    parts.push(key, serialise(entry, seen))
  }
  return parts.join(' ')
}
