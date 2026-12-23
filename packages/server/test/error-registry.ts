import { defineErrors } from '@sozai/error'

export const TestErrors = defineErrors('KB', {
  STALE: { category: 'conflict', public: true },
  SECRET: 'denied',
})
