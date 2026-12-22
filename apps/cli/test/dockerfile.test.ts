// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

interface PackageManifest {
  name?: string
  packageManager?: string
  dependencies?: Record<string, string>
}

interface CopyDirective {
  fromStage: string | null
  sources: string[]
  destination: string
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/)
}

function normalizePosixPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function parseDockerfileStages(content: string): Map<string, string[]> {
  const stages = new Map<string, string[]>()
  let currentStage: string | null = null

  for (const rawLine of splitLines(content)) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue

    const fromMatch = /^FROM\s+\S+\s+AS\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed)
    if (fromMatch) {
      const stageName = fromMatch[1]
      if (stageName) {
        currentStage = stageName.toLowerCase()
        stages.set(currentStage, [])
      }
      continue
    }

    if (currentStage !== null) {
      stages.get(currentStage)?.push(trimmed)
    }
  }

  return stages
}

function collapseContinuations(lines: string[]): string[] {
  const result: string[] = []
  let buffer = ''

  for (const line of lines) {
    if (line.endsWith('\\')) {
      buffer += `${line.slice(0, -1).trim()} `
      continue
    }
    buffer += line
    result.push(buffer.trim())
    buffer = ''
  }

  if (buffer.trim().length > 0) result.push(buffer.trim())
  return result
}

function parseCopyDirectives(lines: string[]): CopyDirective[] {
  const copies: CopyDirective[] = []

  for (const line of collapseContinuations(lines)) {
    const match = /^COPY\s+(.+)$/i.exec(line)
    if (!match) continue
    const body = match[1]
    if (!body) continue

    const tokens = body.trim().split(/\s+/)
    let fromStage: string | null = null
    const operands: string[] = []

    for (const token of tokens) {
      if (token.startsWith('--from=')) {
        fromStage = token.slice('--from='.length).toLowerCase()
      } else if (token.startsWith('--')) {
        continue
      } else {
        operands.push(token)
      }
    }

    if (operands.length < 2) continue
    const destination = operands[operands.length - 1]
    if (!destination) continue
    copies.push({
      fromStage,
      sources: operands.slice(0, -1).map(normalizePosixPath),
      destination: normalizePosixPath(destination)
    })
  }

  return copies
}

function copiesContextPath(copies: CopyDirective[], targetPath: string): boolean {
  const target = normalizePosixPath(targetPath)
  return copies.some(
    (entry) =>
      entry.fromStage === null &&
      entry.sources.some((src) => src === target || target.startsWith(`${src}/`))
  )
}

function parseWorkspacePatterns(yamlContent: string): string[] {
  const patterns: string[] = []
  let inPackages = false

  for (const rawLine of splitLines(yamlContent)) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue

    if (/^packages:\s*$/.test(trimmed)) {
      inPackages = true
      continue
    }

    if (inPackages) {
      if (/^[A-Za-z0-9_-]+:/.test(rawLine)) {
        inPackages = false
        continue
      }
      const itemMatch = /^-\s+['"]?([^'"]+?)['"]?\s*$/.exec(trimmed)
      if (itemMatch && itemMatch[1]) {
        patterns.push(normalizePosixPath(itemMatch[1]))
      }
    }
  }

  return patterns
}

function discoverWorkspaceDirs(patterns: string[]): string[] {
  const dirs: string[] = []

  for (const pattern of patterns) {
    if (pattern.endsWith('/*')) {
      const parent = pattern.slice(0, -2)
      const absParent = join(REPO_ROOT, parent)
      if (!existsSync(absParent)) continue
      for (const entry of readdirSync(absParent)) {
        const absDir = join(absParent, entry)
        if (statSync(absDir).isDirectory() && existsSync(join(absDir, 'package.json'))) {
          dirs.push(`${parent}/${entry}`)
        }
      }
    } else if (existsSync(join(REPO_ROOT, pattern, 'package.json'))) {
      dirs.push(pattern)
    }
  }

  return dirs.sort()
}

function parseLockfileImporters(lockContent: string): string[] {
  const importers: string[] = []
  let inImporters = false

  for (const rawLine of splitLines(lockContent)) {
    if (rawLine.trim().length === 0) continue

    if (rawLine === 'importers:') {
      inImporters = true
      continue
    }

    if (inImporters) {
      if (!rawLine.startsWith('  ')) break
      const keyMatch = /^  (['"]?)([^\s'":]+)\1:(?:\s|$)/.exec(rawLine)
      if (keyMatch && keyMatch[2] && keyMatch[2] !== '.') {
        importers.push(normalizePosixPath(keyMatch[2]))
      }
    }
  }

  return importers.sort()
}

function readJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8')) as T
}

describe('Dockerfile runtime stage regression checks', () => {
  const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8')
  const stages = parseDockerfileStages(dockerfile)
  const builderLines = stages.get('builder') ?? []
  const runtimeLines = stages.get('runtime') ?? []
  const runtimeCopies = parseCopyDirectives(runtimeLines)

  const rootPkg = readJson<PackageManifest>('package.json')
  const workspacePatterns = parseWorkspacePatterns(
    readFileSync(join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8')
  )
  const workspaceDirs = discoverWorkspaceDirs(workspacePatterns)
  const lockfileImporters = parseLockfileImporters(
    readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8')
  )

  it('defines builder and runtime stages pinned to root packageManager pnpm version', () => {
    expect(stages.has('builder')).toBe(true)
    expect(stages.has('runtime')).toBe(true)
    expect(rootPkg.packageManager).toBeDefined()

    const pnpmSpec = rootPkg.packageManager ?? ''
    expect(pnpmSpec).toMatch(/^pnpm@\d+\.\d+\.\d+/)

    expect(builderLines.some((line) => line.includes(pnpmSpec))).toBe(true)
    expect(runtimeLines.some((line) => line.includes(pnpmSpec))).toBe(true)
    expect(
      collapseContinuations(runtimeLines).some((line) =>
        line.includes('pnpm install --frozen-lockfile --prod --ignore-scripts')
      )
    ).toBe(true)
  })

  it('copies every workspace package.json required for pnpm --frozen-lockfile', () => {
    expect(workspaceDirs.length).toBeGreaterThan(0)
    expect(workspaceDirs).toEqual(lockfileImporters)

    const missingManifests = workspaceDirs.filter(
      (dir) => !copiesContextPath(runtimeCopies, `${dir}/package.json`)
    )
    expect(missingManifests).toEqual([])
  })

  it('copies package.json and src for every transitive @opendkg/* runtime dependency of cli and api', () => {
    const byName = new Map<string, { dir: string; manifest: PackageManifest }>()
    for (const dir of workspaceDirs) {
      const manifest = readJson<PackageManifest>(`${dir}/package.json`)
      if (manifest.name) byName.set(manifest.name, { dir, manifest })
    }

    const closure = new Set<string>()
    const queue = ['@opendkg/cli', '@opendkg/api']

    while (queue.length > 0) {
      const pkgName = queue.shift()
      if (!pkgName || closure.has(pkgName)) continue
      const entry = byName.get(pkgName)
      expect(entry, `workspace package ${pkgName} must exist`).toBeDefined()
      if (!entry) continue

      closure.add(pkgName)
      for (const dep of Object.keys(entry.manifest.dependencies ?? {})) {
        if (dep.startsWith('@opendkg/') && !closure.has(dep)) {
          queue.push(dep)
        }
      }
    }

    expect(closure.has('@opendkg/swarm')).toBe(true)

    const missingEntries: string[] = []
    for (const pkgName of [...closure].sort()) {
      const entry = byName.get(pkgName)
      if (!entry) continue
      if (!copiesContextPath(runtimeCopies, `${entry.dir}/package.json`)) {
        missingEntries.push(`${entry.dir}/package.json`)
      }
      if (!copiesContextPath(runtimeCopies, `${entry.dir}/src`)) {
        missingEntries.push(`${entry.dir}/src`)
      }
    }

    expect(missingEntries).toEqual([])
  })

  it('copies database migrations and built web dist bundle into the runtime stage', () => {
    expect(copiesContextPath(runtimeCopies, 'packages/db/migrations')).toBe(true)
    expect(
      runtimeCopies.some(
        (entry) =>
          entry.fromStage === 'builder' &&
          entry.sources.some((src) => src === '/app/apps/web/dist' || src === 'apps/web/dist') &&
          (entry.destination === 'apps/web/dist' || entry.destination === '/app/apps/web/dist')
      )
    ).toBe(true)
  })
})
