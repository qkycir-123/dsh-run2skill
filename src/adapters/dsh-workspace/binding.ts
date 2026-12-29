import type { WorkspaceBindingPort, WorkspaceResolution } from '../../application/capture/turn-capture-processor.js'
import { OBSERVE_LIMITS } from '../../domain/observe/constants.js'

interface DshWorkspaceProjection {
  readonly id: string
  readonly path?: string
  readonly defaultEnvironmentId?: string
  status?(): Promise<'ok' | 'missing-dir'>
}

export interface DshWorkspaceRegistryPort {
  resolveByPath(path: string): Promise<DshWorkspaceProjection | undefined>
  get?(id: string): DshWorkspaceProjection | undefined
  // In DSH 0.4 the workspace owns an environment, and multiple workspaces
  // may start in the same directory. Only the main directory is a project root.
  readonly environments?: { mainDirectory(id: string): string }
  findByMainDirectory?(path: string): Promise<readonly DshWorkspaceProjection[]>
  resolveBySession?(sessionId: string): DshWorkspaceProjection | undefined
}

export class DshWorkspaceBindingResolver implements WorkspaceBindingPort {
  constructor(private readonly registry: DshWorkspaceRegistryPort) {}

  #binding(workspace: DshWorkspaceProjection) {
    const path = workspace.defaultEnvironmentId === undefined
      ? workspace.path
      : this.registry.environments?.mainDirectory(workspace.defaultEnvironmentId)
    if (
      !workspace.id || !path
      || path.length > OBSERVE_LIMITS.maxPathChars
      || Buffer.byteLength(path, 'utf8') > OBSERVE_LIMITS.maxPathBytes
    ) return undefined
    return { workspaceId: workspace.id, canonicalPath: path }
  }

  async current(workspaceId: string) {
    try {
      const workspace = this.registry.get?.(workspaceId)
      if (workspace?.id !== workspaceId) return undefined
      const binding = this.#binding(workspace)
      if (!binding) return undefined
      if (workspace.defaultEnvironmentId !== undefined) {
        const matches = await this.registry.findByMainDirectory?.(binding.canonicalPath)
        if (!matches?.some(item => item.id === workspaceId && this.#binding(item)?.canonicalPath === binding.canonicalPath)) {
          return undefined
        }
      } else if (workspace.status && await workspace.status() !== 'ok') return undefined
      return binding
    } catch {
      return undefined
    }
  }

  async resolve(cwd: string, sessionId?: string): Promise<WorkspaceResolution> {
    try {
      let workspace: DshWorkspaceProjection | undefined
      if (this.registry.findByMainDirectory) {
        const matches = await this.registry.findByMainDirectory(cwd)
        if (matches.length === 0) return { status: 'UNREGISTERED' }
        const owner = sessionId === undefined ? undefined : this.registry.resolveBySession?.(sessionId)
        workspace = owner === undefined
          ? (matches.length === 1 ? matches[0] : undefined)
          : matches.find(item => item.id === owner.id)
        if (!workspace) return { status: 'UNAVAILABLE' }
      } else {
        workspace = await this.registry.resolveByPath(cwd)
        if (!workspace) return { status: 'UNREGISTERED' }
      }
      const binding = this.#binding(workspace)
      return binding ? { status: 'BOUND', ...binding } : { status: 'UNAVAILABLE' }
    } catch {
      return { status: 'UNAVAILABLE' }
    }
  }
}
