import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  name?: string
  version?: string
  private?: boolean
  description?: string
  icon?: string
  keywords?: string[]
  license?: string
  repository?: { type?: string; url?: string }
  bugs?: { url?: string }
  homepage?: string
  publishConfig?: { access?: string; tag?: string }
  main?: string
  exports?: Record<string, unknown>
  files?: string[]
  peerDependencies?: Record<string, string>
  dsh?: {
    bundle?: { patch?: string }
    client?: { platform?: string; inject?: string[] }
  }
  scripts?: Record<string, string>
}
function readPortableText(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
}

const patch = readPortableText('../cordis.patch.yml')
const workspace = readPortableText('../pnpm-workspace.yaml')
const thirdPartyNotices = readPortableText('../THIRD_PARTY_NOTICES.md')

describe('published package contract', () => {
  it('pins the public 0.6 alpha identity and portable repository metadata', () => {
    expect(manifest).toMatchObject({
      name: 'dsh-run2skill',
      version: '1.2.1',
      description: 'Turn explicit DSH session experience into reviewable native Skills',
      keywords: [
        'deepseek-harness',
        'dsh',
        'dsh-plugin',
        'agent-skills',
        'local-first',
        'human-in-the-loop',
      ],
      license: 'MIT',
      repository: {
        type: 'git',
        url: 'git+https://github.com/qkycir-123/dsh-run2skill.git',
      },
      bugs: { url: 'https://github.com/qkycir-123/dsh-run2skill/issues' },
      homepage: 'https://github.com/qkycir-123/dsh-run2skill#readme',
      publishConfig: { access: 'public', tag: 'latest' },
    })
    expect(manifest.private).not.toBe(true)
  })

  it('exports Host and Client faces and declares the thin Web bundle layer', () => {
    expect(manifest.main).toBe('./lib/index.js')
    expect(manifest.exports).toMatchObject({
      '.': { default: './lib/index.js' },
      './client': { default: './lib/client.js' },
      './typert': { default: './lib/typert.host.js' },
      './remote': { default: './lib/typert.remote-client.js' },
      './package.json': './package.json',
      './locale/*.json': './locale/*.json',
    })
    expect(manifest.files).toEqual([
      'lib',
      'cordis.patch.yml',
      'README.en.md',
      'README.md',
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'assets/run2skill-logo.webp',
      'locale/*.json',
      'locale/*.md',
    ])
    expect(manifest.peerDependencies).toEqual({
      '@deepseek-ai/cordis': '4.1.0 || 4.2.1 || 4.3.0',
      '@deepseek-ai/dsh-agent-preset-registry': '0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5 || 0.3.0-rc.4 || 0.4.0-rc.1 || 0.4.0-rc.2',
      '@deepseek-ai/dsh-scope': '0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5 || 0.3.0-rc.4 || 0.4.0-rc.1 || 0.4.0-rc.2',
      '@deepseek-ai/dsh-client-ui-primitives': '0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5 || 0.3.0-rc.4 || 0.4.0-rc.1 || 0.4.0-rc.2',
      '@deepseek-ai/dsh-typert-protocol': '0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.5 || 0.3.0-rc.4 || 0.4.0-rc.1 || 0.4.0-rc.2',
    })
    expect(manifest.dsh).toEqual({
      bundle: { patch: './cordis.patch.yml' },
      client: {
        platform: 'web',
        inject: [
          '@deepseek-ai/dsh-client-ui-primitives',
          '@deepseek-ai/dsh-client-ui-plugin-manager',
          '@deepseek-ai/dsh-api-remotes',
        ],
      },
    })
  })

  it('ships a short localized documentation link for the DSH detail page', () => {
    for (const language of ['en', 'zh']) {
      const locale = JSON.parse(readPortableText(`../locale/${language}.json`)) as { meta: { title: string; detail: string } }
      expect(locale.meta.title).toBe('Run2Skill')
      expect(locale.meta.detail).toBe(`locale/detail.${language}.md`)
      const label = language === 'zh' ? '使用文档' : 'User guide'
      const readme = language === 'zh' ? 'README.md' : 'README.en.md'
      expect(readPortableText(`../${locale.meta.detail}`).trim()).toBe(
        `[${label}](https://github.com/qkycir-123/dsh-run2skill/blob/main/${readme})`,
      )
    }
  })

  it('ships the license notice for the Zod code embedded in the Client bundle', () => {
    expect(thirdPartyNotices).toContain('Zod 4.6.6')
    expect(thirdPartyNotices).toContain('Copyright (c) 2025 Colin McDonnell')
    expect(thirdPartyNotices).toContain('The above copyright notice and this permission notice')
  })

  it('ships a self-contained WebP logo within the DSH metadata size limit', () => {
    expect(manifest.icon).toBe('./assets/run2skill-logo.webp')
    const logo = readFileSync(new URL('../assets/run2skill-logo.webp', import.meta.url))
    expect(logo.length).toBeLessThanOrEqual(256 * 1024)
    expect(logo.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(logo.subarray(8, 12).toString('ascii')).toBe('WEBP')
    expect(manifest.files).toContain(manifest.icon!.slice(2))
  })

  it('runs the exact candidate verifier and permits only the required build helper', () => {
    expect(manifest.scripts?.['verify:candidate']).toContain('probes/candidate/verify.mjs')
    expect(workspace).toContain("packages:\n  - '.'\n\nallowBuilds:\n  esbuild: true\n")
    expect(workspace).toContain("'@deepseek-ai/dsh-typert-protocol@0.1.2-rc.1||0.1.3-alpha.2||0.2.0-rc.2||0.2.1-rc.2||0.2.2-rc.1||0.2.2-rc.3'")
  })

  it('inserts only the run2skill Host row and never mounts later-slice services', () => {
    expect(patch).toBe("- insert:\n    - id: run2skill\n      name: dsh-run2skill\n")
    expect(patch).not.toMatch(/llm|skills|settings/iu)
  })
})
