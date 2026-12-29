import { describe, expect, it, vi } from 'vitest'
import { DshWorkspaceBindingResolver } from '../src/adapters/dsh-workspace/binding.js'

describe('DshWorkspaceBindingResolver', () => {
  it('returns the stable workspace id and canonical path', async () => {
    const resolveByPath = vi.fn(async () => ({ id: 'workspace-1', path: 'D:/canonical/demo' }))
    const resolver = new DshWorkspaceBindingResolver({ resolveByPath })

    await expect(resolver.resolve('D:/work/demo')).resolves.toEqual({
      status: 'BOUND',
      workspaceId: 'workspace-1',
      canonicalPath: 'D:/canonical/demo',
    })
    expect(resolveByPath).toHaveBeenCalledWith('D:/work/demo')
  })

  it('distinguishes an unregistered directory from an unavailable registry', async () => {
    const missing = new DshWorkspaceBindingResolver({ resolveByPath: async () => undefined })
    const unavailable = new DshWorkspaceBindingResolver({
      resolveByPath: async () => { throw new Error('synthetic private backend detail') },
    })

    await expect(missing.resolve('D:/work/demo')).resolves.toEqual({ status: 'UNREGISTERED' })
    await expect(unavailable.resolve('D:/work/demo')).resolves.toEqual({ status: 'UNAVAILABLE' })
  })

  it('fails closed on malformed workspace projections', async () => {
    const resolver = new DshWorkspaceBindingResolver({
      resolveByPath: async () => ({ id: '', path: 'D:/canonical/demo' }),
    })

    await expect(resolver.resolve('D:/work/demo')).resolves.toEqual({ status: 'UNAVAILABLE' })
  })

  it('fails closed on a canonical path outside the durable envelope', async () => {
    const resolver = new DshWorkspaceBindingResolver({
      resolveByPath: async () => ({ id: 'workspace-1', path: `D:/${'x'.repeat(32_768)}` }),
    })

    await expect(resolver.resolve('D:/work/demo')).resolves.toEqual({ status: 'UNAVAILABLE' })
  })
})

describe('DSH 0.4 workspace environments', () => {
  const first = { id: 'one', defaultEnvironmentId: 'env-1' }
  const second = { id: 'two', defaultEnvironmentId: 'env-2' }
  const registry = {
    resolveByPath: async () => first,
    findByMainDirectory: async (_path: string) => [first],
    environments: { mainDirectory: (_id: string) => '/main' },
    get: (_id: string) => first,
  }

  it('reads the current default environment and validates directory membership by id', async () => {
    const mainDirectory = vi.fn(() => '/main')
    const resolver = new DshWorkspaceBindingResolver({ ...registry, environments: { mainDirectory } })
    await expect(resolver.resolve('/alias')).resolves.toEqual({
      status: 'BOUND', workspaceId: 'one', canonicalPath: '/main',
    })
    expect(mainDirectory).toHaveBeenCalledWith('env-1')
    await expect(resolver.current('one')).resolves.toEqual({ workspaceId: 'one', canonicalPath: '/main' })
    await expect(resolver.current('two')).resolves.toBeUndefined()
  })

  it('uses session ownership to disambiguate shared directories and refuses unrelated owners', async () => {
    const resolver = new DshWorkspaceBindingResolver({
      ...registry,
      findByMainDirectory: async () => [first, second],
      resolveBySession: id => id === 'owned' ? second : { ...first, id: 'other' },
    })
    await expect(resolver.resolve('/main')).resolves.toEqual({ status: 'UNAVAILABLE' })
    await expect(resolver.resolve('/main', 'owned')).resolves.toMatchObject({ status: 'BOUND', workspaceId: 'two' })
    await expect(resolver.resolve('/main', 'elsewhere')).resolves.toEqual({ status: 'UNAVAILABLE' })
  })

  it('rejects a missing main directory, stale mapping or unavailable environment', async () => {
    const missing = new DshWorkspaceBindingResolver({ ...registry, findByMainDirectory: async () => [] })
    await expect(missing.current('one')).resolves.toBeUndefined()
    const unavailable = new DshWorkspaceBindingResolver({
      ...registry, environments: { mainDirectory() { throw new Error('missing') } },
    })
    await expect(unavailable.resolve('/main')).resolves.toEqual({ status: 'UNAVAILABLE' })
    await expect(unavailable.current('one')).resolves.toBeUndefined()
  })
})
