import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import PresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import mountSessionStore from './session-fixture.js'
import Projections from '@deepseek-ai/dsh-session-projection'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { createScope } from '@deepseek-ai/dsh-scope'
import { stockPresetMounts, stockColdPresetMounts } from '../src/adapters/dsh-skills/stock-preset-mount.js'
import { currentStockPresetMount } from '../src/adapters/dsh-skills/stock-cold-preset.js'
import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { load } from 'js-yaml'
import * as include from '@deepseek-ai/cordis-plugin-include'
import { canonicalJson } from '../src/domain/learn/identity.js'
import { sha256Utf8 } from '../src/domain/observe/hashing.js'
import {
  resolveStockSkillRuntimeConfiguration,
  STOCK_PRESET_COMPOSITION_DIGESTS,
  StockDshRootContractResolver,
} from '../src/adapters/dsh-skills/stock-root-contract.js'

describe('DSH stock preset evidence', () => {
  it('locates the exact live and cold generation through Loader entries and scope identity', async () => {
    const ctx = new Context()
    ctx.baseUrl = pathToFileURL(join(process.cwd(), 'apps', 'cli', 'package.json')).href
    const fibers = []
    const scope = createScope(ctx, {})
    const rows = [{ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { watch: false } }]
    const digest = sha256Utf8(canonicalJson(rows))
    const stopConfigHook = ctx.on('internal/config', (fiber, next) => {
      const config = next()
      return fiber.name === 'skill-filesystem' ? { ...config, includeDefaultRoots: false } : config
    })
    let lease: Awaited<ReturnType<typeof ctx.agentPresets.acquireScope>> | undefined
    try {
      fibers.push(await ctx.plugin(Loader))
      fibers.push(await mountSessionStore(ctx))
      fibers.push(await ctx.plugin(Projections))
      fibers.push(await ctx.plugin(AgentRegistry))
      fibers.push(await ctx.plugin(SkillRegistry))
      fibers.push(await ctx.plugin(PresetRegistry, { default: 'standard' }))
      fibers.push(await ctx.plugin(AgentPreset, { id: 'standard', plugins: rows }))
      await ctx.agentPresets.mount(scope.ctx, 'standard')
      lease = await ctx.agentPresets.acquireScope('standard')
      const live = await stockPresetMounts.standingMountFor(scope.ctx)
      expect(live?.key).toBe(lease.key)
      expect(currentStockPresetMount(stockColdPresetMounts, ctx, lease.key, digest)?.key).toBe(lease.key)
      const configuration = await resolveStockSkillRuntimeConfiguration(stockPresetMounts, scope, digest)
      if (configuration === undefined) throw new Error('expected active filesystem configuration')
      expect(configuration).toMatchObject({ includeDefaultRoots: false })
      expect(new StockDshRootContractResolver().resolve({ scope: 'USER', configuration })).toMatchObject({
        status: 'UNSUPPORTED',
      })
      expect(currentStockPresetMount(stockColdPresetMounts, ctx, {}, digest)).toBeUndefined()
      expect(currentStockPresetMount(stockColdPresetMounts, ctx, lease.key, '0'.repeat(64))).toBeUndefined()
      expect(stockColdPresetMounts.liveMounts(new Context())).toEqual([])
      // Keep the old generation leased while the same id acquires a replacement.
      await fibers.pop()!.dispose()
      fibers.push(await ctx.plugin(AgentPreset, { id: 'standard', plugins: rows }))
      const replacement = await ctx.agentPresets.acquireScope('standard')
      try {
        expect(replacement.key).not.toBe(lease.key)
        expect(currentStockPresetMount(stockColdPresetMounts, ctx, lease.key, digest)).toBeUndefined()
        expect(currentStockPresetMount(stockColdPresetMounts, ctx, replacement.key, digest)).toBeUndefined()
      } finally { await replacement[Symbol.asyncDispose]() }

    } finally {
      stopConfigHook()
      await scope.dispose()
      await lease?.[Symbol.asyncDispose]()
      for (const fiber of fibers.reverse()) await fiber.dispose()
    }
  })

  it('pins the exact official Web bundle composition used by the cold-session mount guard', async () => {
    const source = await readFile(join(process.cwd(), 'packages/bundle/web-app/presets/standard.patch.yml'), 'utf8')
    const patch = ('parseEntryYaml' in include
      ? include.parseEntryYaml(source)
      : load(source, { schema: include.entryListSchema })) as Array<{
      insert?: Array<{ id?: string; config?: { id?: string; plugins?: unknown } }>
    }>
    const declarations = patch.flatMap(row => row.insert ?? [])
    const standard = declarations.filter(row => row.id === 'preset-standard' && row.config?.id === 'standard')
    expect(standard).toHaveLength(1)
    expect(Array.isArray(standard[0]?.config?.plugins)).toBe(true)
    const manifest = JSON.parse(await readFile(join(process.cwd(), 'apps', 'cli', 'package.json'), 'utf8')) as { version: string }
    const [rc1, rc3, rc4, dsh040] = STOCK_PRESET_COMPOSITION_DIGESTS.standard
    const expected = new Map([
      ['0.2.2-rc.1', rc1], ['0.2.2-rc.3', rc3], ['0.2.2-rc.5', rc3], ['0.3.0-rc.4', rc4],
      ['0.4.0-rc.1', dsh040], ['0.4.0-rc.2', dsh040],
    ]).get(manifest.version)
    expect(expected).toBeDefined()
    expect(sha256Utf8(canonicalJson(standard[0]?.config?.plugins))).toBe(expected)
  })
})
