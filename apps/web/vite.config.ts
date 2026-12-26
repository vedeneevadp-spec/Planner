import path from 'node:path'
import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import { visualizer } from 'rollup-plugin-visualizer'
import type { PluginOption } from 'vite'
import { defineConfig } from 'vitest/config'

import manifest from '../../package.json' with { type: 'json' }

const appRoot = fileURLToPath(new URL('.', import.meta.url))
const srcPath = fileURLToPath(new URL('./src', import.meta.url))
const contractsPath = fileURLToPath(
  new URL('../../packages/contracts/src', import.meta.url),
)
const shouldAnalyzeBundle = process.env.ANALYZE_BUNDLE === '1'
const shoppingContractsPath = path.join(contractsPath, 'chaos-inbox.ts')
const integrationContractsPath = path.join(contractsPath, 'integrations.ts')
const googleAuthContractsPath = path.join(contractsPath, 'google-auth.ts')
const selfCareContractsPath = path.join(contractsPath, 'self-care.ts')
// These re-exports need no initialization until a page uses them. In particular,
// importing the session provider must not pull in the profile and admin screens.
const sideEffectFreeModules = new Set([
  path.join(contractsPath, 'feedback.ts'),
  shoppingContractsPath,
  integrationContractsPath,
  googleAuthContractsPath,
  selfCareContractsPath,
  path.join(srcPath, 'features/session/ui/ProfileDialog.tsx'),
  path.join(srcPath, 'features/session/lib/useUserProfile.ts'),
  path.join(srcPath, 'features/session/lib/useAdminUsers.ts'),
  path.join(srcPath, 'features/session/lib/useWorkspaceSettings.ts'),
])

export default defineConfig({
  root: appRoot,
  define: { __PLANNER_VERSION__: JSON.stringify(manifest.version) },
  plugins: [
    react(),
    ...(shouldAnalyzeBundle
      ? [
          visualizer({
            brotliSize: true,
            filename: path.resolve(appRoot, '../../tmp/web-bundle-stats.html'),
            gzipSize: true,
            template: 'treemap',
          }) as PluginOption,
        ]
      : []),
  ],
  build: {
    modulePreload: {
      resolveDependencies: (filename, dependencies) =>
        dependencies.filter((dependency) => dependency !== filename),
    },
    rollupOptions: {
      treeshake: {
        moduleSideEffects: (id) =>
          sideEffectFreeModules.has(id) ? false : undefined,
      },
      output: {
        codeSplitting: {
          groups: [
            {
              includeDependenciesRecursively: false,
              name: 'self-care-contracts',
              priority: 100,
              test: (id) => id === selfCareContractsPath,
            },
            {
              includeDependenciesRecursively: false,
              name: 'google-auth-contracts',
              priority: 100,
              test: (id) => id === googleAuthContractsPath,
            },
            {
              includeDependenciesRecursively: false,
              name: 'shopping-contracts',
              priority: 100,
              test: (id) => id === shoppingContractsPath,
            },
            {
              includeDependenciesRecursively: false,
              name: 'integration-contracts',
              priority: 100,
              test: (id) => id === integrationContractsPath,
            },
            {
              includeDependenciesRecursively: false,
              name: 'backup-contracts',
              priority: 100,
              test: (id) => id === path.join(contractsPath, 'backup.ts'),
            },
            {
              includeDependenciesRecursively: false,
              name: 'vendor-query',
              priority: 90,
              test: /node_modules[\/]@tanstack[\/](?:react-query|query-core)[\/]/,
            },
            {
              includeDependenciesRecursively: false,
              name: 'vendor-router',
              priority: 90,
              test: /node_modules[\/]react-router[\/]/,
            },
            {
              includeDependenciesRecursively: false,
              name: 'vendor-react',
              priority: 90,
              test: /node_modules[\/](?:react|react-dom|scheduler)[\/]/,
            },
            {
              includeDependenciesRecursively: false,
              name: 'vendor-zod',
              priority: 90,
              test: /node_modules[\/]zod[\/]/,
            },
            {
              includeDependenciesRecursively: false,
              name: 'planner-contracts',
              priority: 50,
              test: (id) => id.startsWith(contractsPath),
            },
          ],
        },
      },
    },
  },
  server: {
    open: process.env.VITE_OPEN_BROWSER !== 'false',
  },
  resolve: {
    alias: {
      '@': path.resolve(srcPath),
      '@planner/contracts': path.resolve(contractsPath),
    },
  },
  test: {
    environment: 'jsdom',
    // Use jsdom storage; Node 26's native globals otherwise hide it from Vitest.
    execArgv: ['--no-experimental-webstorage'],
    setupFiles: './src/test/setup.ts',
    include: ['src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'json-summary'],
      reportsDirectory: './coverage',
      thresholds: {
        branches: 61,
        functions: 66,
        lines: 65.5,
        statements: 65.5,
      },
    },
  },
})
