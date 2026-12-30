import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

describe('CP-WEB-001 DSH Remote and dual-face extension seams', () => {
  it('pins the Gateway, Remote protocol, and Client export contracts', async () => {
    const require = createRequire(import.meta.url)
    const gatewayPath = require.resolve('@deepseek-ai/dsh-api-gateway/package.json')
    const protocolPath = require.resolve('@deepseek-ai/dsh-typert-protocol/package.json')
    const connectionPath = require.resolve('@deepseek-ai/dsh-client-connection/package.json')
    const cli = JSON.parse(await readFile(join(process.cwd(), 'apps', 'cli', 'package.json'), 'utf8')) as { version: string }
    expect(['0.2.2-rc.1', '0.2.2-rc.3', '0.2.2-rc.5', '0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2']).toContain(cli.version)
    for (const packagePath of [gatewayPath, protocolPath, connectionPath]) {
      const manifest = JSON.parse(await readFile(packagePath, 'utf8')) as {
        version?: string
        exports?: Record<string, unknown>
      }
      expect(manifest.version).toBe(cli.version)
      expect(manifest.exports?.['.']).toBeDefined()
    }
    const gateway = JSON.parse(await readFile(gatewayPath, 'utf8')) as {
      exports?: Record<string, unknown>
      dsh?: { client?: { inject?: string[] } }
    }
    expect(gateway.exports?.['./client']).toBeDefined()
    expect(gateway.dsh?.client?.inject).toEqual([
      '@deepseek-ai/dsh-typert-registry',
      '@deepseek-ai/dsh-client-connection',
    ])
  })

  it('keeps the Session Header and plugin configuration slot declarations', async () => {
    const require = createRequire(import.meta.url)
    const conversationPackagePath = require.resolve('@deepseek-ai/dsh-client-ui-conversation/package.json')
    const primitivesPackagePath = require.resolve('@deepseek-ai/dsh-client-ui-primitives/package.json')
    const managerPackagePath = require.resolve('@deepseek-ai/dsh-client-ui-plugin-manager/package.json')
    const conversationRoot = dirname(conversationPackagePath)
    const applySource = await readFile(join(conversationRoot, 'src', 'client', 'apply.ts'), 'utf8')
    const slotContract = await readFile(join(conversationRoot, 'src', 'client', 'contract', 'slots.ts'), 'utf8')
    expect(applySource).toMatch(/'conversation\.session\.header\.actions':\s*\{\s*kind:\s*'list',\s*scope:\s*'session'/)
    expect(slotContract).toMatch(/'conversation\.session\.header\.actions':\s*\{\s*kind:\s*'list'\s*;?\s*scope:\s*'session'\s*;?\s*owner:\s*ConversationHeaderActionOwnerProps/)
    const managerRoot = dirname(managerPackagePath)
    const managerSlots = await readFile(join(managerRoot, 'src', 'client', 'slot-contract.ts'), 'utf8')
    expect(managerSlots).toMatch(/'plugins\.bundle\.config':\s*\{\s*kind:\s*'keyed'\s*;?\s*scope:\s*'root'/)
    const primitivesRoot = dirname(primitivesPackagePath)
    const clientIndex = join(primitivesRoot, 'src', 'client', 'index.ts')
    const primitives = await readFile(existsSync(clientIndex) ? clientIndex : join(primitivesRoot, 'src', 'index.ts'), 'utf8')
    for (const exported of ['Button', 'Modal', 'Input', 'Pill', 'DisclosureRow', 'Toast']) {
      expect(primitives).toContain(`export { ${exported} }`)
    }
  })
})
