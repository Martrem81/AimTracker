import { defineConfig } from 'vitest/config'
export default defineConfig({test:{environment:'jsdom', include:['src/components/**/*.test.tsx','src/storage/**/*.test.ts'],fileParallelism:false}})
