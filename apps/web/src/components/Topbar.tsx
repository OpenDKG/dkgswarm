// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react'
import type { IronShroudGuardStatusDto } from '../api/client'
import type { StreamStatus } from '../api/ws'
import { hasOpenDkgDragData, readOpenDkgDragData, type DragItemPayload } from '../lib/dnd'
import { SearchIcon, SidebarToggleIcon, SunMoonIcon } from './Icons'

interface TopbarProps {
  workspaceName: string
  workspaceVisibility?: 'private' | 'public'
  projectName: string
  moduleName: string | null
  principalName: string
  principalKind: string
  theme: 'dark' | 'light'
  simpleMode?: boolean
  onToggleSimpleMode?: () => void
  draftCount?: number
  draftTrayOpen?: boolean
  onToggleDraftTray?: () => void
  onDropIntoDraftTray?: (item: DragItemPayload) => void
  streamStatus: StreamStatus
  streamGapNotice: string | null
  activeCollaborators?: Array<{
    id: string
    name: string
    kind: string
    role?: string
    active: boolean
    lastSeenAt?: string | null
  }>
  onRefreshPresence?: () => void
  onCreateInvite?: (
    role: 'member' | 'admin',
    label: string,
    opts?: { expiresInHours?: number; expiresInDays?: number; neverExpires?: boolean }
  ) => Promise<{ token: string; expiresAt?: string; neverExpires?: boolean }>
  onCreateAgent?: (displayName: string) => Promise<{ id: string; displayName: string; token: string }>
  guardStatus?: IronShroudGuardStatusDto | null
  activeToken?: string
  canInvite?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  onGoBack?: () => void
  onGoForward?: () => void
  onToggleSidebar: () => void
  onOpenPalette: () => void
  onToggleTheme: () => void
  onToggleShortcuts: () => void
  onSignOut: () => void
}

const STREAM_LABEL: Record<StreamStatus, { label: string; color: string }> = {
  connected: { label: 'Live', color: 'var(--success)' },
  connecting: { label: 'Syncing', color: 'var(--warning)' },
  disconnected: { label: 'Offline', color: 'var(--warning)' },
  unauthorized: { label: 'Auth needed', color: 'var(--danger)' }
}

export function Topbar(props: TopbarProps) {
  const statusInfo = STREAM_LABEL[props.streamStatus]
  const [draftDragOver, setDraftDragOver] = useState(false)
  const [presenceOpen, setPresenceOpen] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [shieldOpen, setShieldOpen] = useState(false)
  const [inviteTab, setInviteTab] = useState<'human' | 'agent'>('human')
  const [inviteRole, setInviteRole] = useState<'member' | 'admin'>('member')
  const [inviteLabel, setInviteLabel] = useState('')
  const [inviteExpiry, setInviteExpiry] = useState<'1h' | '24h' | '7d' | '30d' | '90d' | '365d' | 'never' | 'custom'>('7d')
  const [customDays, setCustomDays] = useState('14')
  const [inviteBusy, setInviteBusy] = useState(false)
  const [inviteError, setInviteError] = useState<string | null>(null)
  const [issuedCode, setIssuedCode] = useState<string | null>(null)
  const [issuedExpiresLabel, setIssuedExpiresLabel] = useState<string>('7 days')
  const [newAgentName, setNewAgentName] = useState('')
  const [issuedAgent, setIssuedAgent] = useState<{ displayName: string; token: string } | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const copyQuick = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800)
    } catch {
      setInviteError('Copy failed; select text manually.')
    }
  }
  const allCollaborators = props.activeCollaborators ?? []
  const onlineCollaborators = allCollaborators.filter((c) => c.active)
  const offlineCollaborators = allCollaborators.filter((c) => !c.active)

  return (
    <header
      className="h-16 border-b px-4 sm:px-5 flex items-center justify-between gap-3 shrink-0 swarm-topbar"
      style={{ borderColor: 'var(--border)' }}
    >
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={props.onToggleSidebar}
          aria-label="Toggle navigation sidebar"
          className="p-2 rounded-xl border cursor-pointer hover:opacity-85"
          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)', backgroundColor: 'var(--surface-2)' }}
        >
          <SidebarToggleIcon size={17} />
        </button>

        {props.onGoBack && props.onGoForward && (
          <div className="flex items-center gap-1" role="group" aria-label="History navigation">
            <button
              type="button"
              onClick={props.onGoBack}
              disabled={!props.canGoBack}
              aria-label="Go back"
              title="Go back (previous view)"
              className="px-2.5 py-1.5 rounded-lg border text-sm font-semibold cursor-pointer hover:opacity-80 disabled:opacity-35 disabled:cursor-default"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              ←
            </button>
            <button
              type="button"
              onClick={props.onGoForward}
              disabled={!props.canGoForward}
              aria-label="Go forward"
              title="Go forward (next view)"
              className="px-2.5 py-1.5 rounded-lg border text-sm font-semibold cursor-pointer hover:opacity-80 disabled:opacity-35 disabled:cursor-default"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              →
            </button>
          </div>
        )}

        <nav aria-label="Breadcrumb" className="flex items-center gap-2.5 text-base truncate">
          <img
            src="/favicon.svg"
            width="28"
            height="28"
            alt="DKG Swarm"
            className="w-7 h-7 rounded-lg shrink-0"
          />
          <span className="font-bold tracking-tight truncate">{props.workspaceName}</span>
          {props.workspaceVisibility && (
            <span
              className="px-2.5 py-0.5 rounded-full border text-xs font-semibold shrink-0"
              style={{
                borderColor: props.workspaceVisibility === 'public' ? 'var(--success)' : 'var(--border)',
                color: props.workspaceVisibility === 'public' ? 'var(--success)' : 'var(--text-secondary)',
                backgroundColor: 'var(--surface-2)'
              }}
              title={
                props.workspaceVisibility === 'public'
                  ? 'Public Workspace — visible & joinable by team members'
                  : 'Private Workspace — invite only'
              }
            >
              {props.workspaceVisibility === 'public' ? '🌐 Public' : '🔒 Private'}
            </span>
          )}
          {!props.simpleMode && props.projectName && (
            <>
              <span style={{ color: 'var(--text-disabled)' }}>▸</span>
              <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                {props.projectName}
              </span>
            </>
          )}
          {!props.simpleMode && props.moduleName && (
            <>
              <span style={{ color: 'var(--text-disabled)' }}>▸</span>
              <span className="truncate font-medium" style={{ color: 'var(--accent)' }}>
                {props.moduleName}
              </span>
            </>
          )}
        </nav>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {props.streamGapNotice && (
          <span
            className="text-xs px-2 py-1 rounded-[6px] border"
            style={{ borderColor: 'var(--warning)', color: 'var(--warning)', backgroundColor: 'var(--surface-2)' }}
          >
            {props.streamGapNotice}
          </span>
        )}

        <button
          type="button"
          onClick={props.onOpenPalette}
          aria-label="Open command palette"
          className="flex items-center gap-3 px-3.5 py-2 rounded-xl border text-sm cursor-pointer whitespace-nowrap shrink-0"
          style={{
            backgroundColor: 'var(--surface-2)',
            borderColor: 'var(--border)',
            color: 'var(--text-secondary)'
          }}
        >
          <SearchIcon size={15} />
          <span className="hidden sm:inline">{props.simpleMode ? 'Search anything…' : 'Search or jump…'}</span>
          {!props.simpleMode && (
            <kbd
              className="px-1.5 py-0.5 rounded text-xs font-mono border shrink-0"
              style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              ⌘K
            </kbd>
          )}
        </button>

        <div className="relative">
          <button
            type="button"
            onClick={() => {
              setPresenceOpen(false)
              setInviteOpen(false)
              setShieldOpen((v) => !v)
            }}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs sm:text-sm font-semibold cursor-pointer whitespace-nowrap"
            style={{
              borderColor: 'rgba(16, 185, 129, 0.55)',
              backgroundColor: shieldOpen ? 'rgba(16, 185, 129, 0.2)' : 'rgba(16, 185, 129, 0.1)',
              color: 'var(--success)'
            }}
            title="IronShroud Guard protects chats and tasks from leaked secrets & Unicode smuggling"
          >
            <span>🛡️</span>
            <span className="hidden lg:inline">IronShroud</span>
          </button>

          {shieldOpen && (
            <div
              className="absolute right-0 mt-2 w-80 max-w-[92vw] rounded-2xl border shadow-2xl p-4 space-y-3 z-50 text-xs"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}
            >
              <div className="flex items-start justify-between gap-2 border-b pb-2.5" style={{ borderColor: 'var(--border)' }}>
                <div>
                  <div className="text-sm font-bold flex items-center gap-1.5" style={{ color: 'var(--success)' }}>
                    🛡️ IronShroud Guard Active
                  </div>
                  <div className="mt-0.5 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    Server-side screening blocks leaked keys/tokens, strips hidden Unicode smuggling, and flags prompt injection.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShieldOpen(false)}
                  className="px-2 py-0.5 rounded border text-xs cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                >
                  ✕
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-xl border p-2.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                  <div className="text-lg font-bold" style={{ color: 'var(--text-primary)' }}>
                    {props.guardStatus?.screenedMessages ?? 0}
                  </div>
                  <div style={{ color: 'var(--text-secondary)' }}>Messages screened</div>
                </div>
                <div className="rounded-xl border p-2.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                  <div className="text-lg font-bold" style={{ color: 'var(--success)' }}>
                    {props.guardStatus?.secretsBlocked ?? 0}
                  </div>
                  <div style={{ color: 'var(--text-secondary)' }}>Secrets blocked</div>
                </div>
                <div className="rounded-xl border p-2.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                  <div className="text-lg font-bold" style={{ color: 'var(--accent)' }}>
                    {props.guardStatus?.promotedIdeas ?? 0}
                  </div>
                  <div style={{ color: 'var(--text-secondary)' }}>Traceable ideas</div>
                </div>
                <div className="rounded-xl border p-2.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                  <div className="text-lg font-bold" style={{ color: 'var(--warning)' }}>
                    {props.guardStatus?.unicodeSanitized ?? 0}
                  </div>
                  <div style={{ color: 'var(--text-secondary)' }}>Smuggling stripped</div>
                </div>
              </div>
              <div className="rounded-xl border p-2.5 space-y-1.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                <div className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Protect your own device &amp; AI coding tools
                </div>
                <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  Add local firewall, private DNS, and MCP safety checks with <strong>IronShroud</strong> (formerly Axiom) on Windows x64, plus Linux/macOS previews and headless CLI.
                </p>
                <a
                  href={props.guardStatus?.desktopUrl || 'https://opendkg.org/ironshroud/'}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center justify-center w-full py-1.5 rounded-lg font-semibold text-white"
                  style={{ backgroundColor: 'var(--success)' }}
                >
                  Open IronShroud Desktop &amp; CLI ↗
                </a>
              </div>
            </div>
          )}
        </div>

        {props.onCreateInvite && (
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setPresenceOpen(false)
                setShieldOpen(false)
                setInviteOpen((v) => !v)
              }}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl border text-sm font-semibold cursor-pointer whitespace-nowrap"
              style={{
                borderColor: 'var(--accent)',
                backgroundColor: inviteOpen ? 'var(--accent)' : 'var(--surface-2)',
                color: inviteOpen ? '#fff' : 'var(--accent)'
              }}
              title="Invite teammates or AI agents with a 1-click link, code, or MCP token"
            >
              <span>🔗 Invite</span>
            </button>

            {inviteOpen && (
              <div
                className="absolute right-0 mt-2 w-96 max-w-[92vw] rounded-2xl border shadow-2xl p-5 space-y-4 z-50 text-sm"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}
              >
                <div className="flex items-center justify-between gap-2 border-b pb-3" style={{ borderColor: 'var(--border)' }}>
                  <div>
                    <div className="font-bold">Invite Team &amp; Connect AI Agents</div>
                    <div className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                      1-click invite link for humans or 1-URL MCP for AI agents.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setInviteOpen(false)}
                    className="px-2 py-1 rounded-lg border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    ✕
                  </button>
                </div>

                {/* Clean 2-Tab Switcher: Humans vs AI Agents */}
                <div
                  className="grid grid-cols-2 rounded-xl border p-1"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setInviteTab('human')
                      setInviteError(null)
                    }}
                    className="py-1.5 rounded-lg text-xs font-semibold cursor-pointer"
                    style={{
                      backgroundColor: inviteTab === 'human' ? 'var(--accent)' : 'transparent',
                      color: inviteTab === 'human' ? '#fff' : 'var(--text-secondary)'
                    }}
                  >
                    👤 Invite Humans
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setInviteTab('agent')
                      setInviteError(null)
                    }}
                    className="py-1.5 rounded-lg text-xs font-semibold cursor-pointer"
                    style={{
                      backgroundColor: inviteTab === 'agent' ? 'var(--success)' : 'transparent',
                      color: inviteTab === 'agent' ? '#fff' : 'var(--text-secondary)'
                    }}
                  >
                    🤖 Connect AI Agent
                  </button>
                </div>

                {inviteTab === 'human' ? (
                  <>
                    {props.canInvite !== false ? (
                      <div className="space-y-2">
                        <div className="flex items-center gap-1.5">
                          <select
                            value={inviteRole}
                            onChange={(e) => setInviteRole(e.target.value as 'member' | 'admin')}
                            aria-label="Invite role"
                            className="rounded-[6px] border px-2 py-1 text-xs"
                            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          >
                            <option value="member">Member</option>
                            <option value="admin">Admin</option>
                          </select>
                          <input
                            type="text"
                            value={inviteLabel}
                            onChange={(e) => setInviteLabel(e.target.value)}
                            placeholder="Label (e.g. Core Team)…"
                            className="flex-1 min-w-0 rounded-[6px] border px-2 py-1 text-xs"
                            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                        </div>
                        <div className="flex items-center gap-1.5">
                          <label htmlFor="topbar-invite-expiry" className="text-xs shrink-0" style={{ color: 'var(--text-secondary)' }}>
                            Expires:
                          </label>
                          <select
                            id="topbar-invite-expiry"
                            value={inviteExpiry}
                            onChange={(e) => setInviteExpiry(e.target.value as typeof inviteExpiry)}
                            aria-label="Invite expiration"
                            className="flex-1 rounded-[6px] border px-2 py-1 text-xs"
                            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          >
                            <option value="1h">1 hour</option>
                            <option value="24h">24 hours</option>
                            <option value="7d">7 days</option>
                            <option value="30d">30 days</option>
                            <option value="90d">90 days</option>
                            <option value="365d">1 year</option>
                            <option value="never">Never expires</option>
                            <option value="custom">Custom days…</option>
                          </select>
                          {inviteExpiry === 'custom' && (
                            <input
                              type="number"
                              min={1}
                              max={3650}
                              value={customDays}
                              onChange={(e) => setCustomDays(e.target.value)}
                              aria-label="Custom expiration days"
                              className="w-16 rounded-[6px] border px-2 py-1 text-xs"
                              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                            />
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={inviteBusy}
                          onClick={async () => {
                            setInviteBusy(true)
                            setInviteError(null)
                            try {
                              const opts =
                                inviteExpiry === 'never'
                                  ? { neverExpires: true }
                                  : inviteExpiry === '1h'
                                    ? { expiresInHours: 1 }
                                    : inviteExpiry === '24h'
                                      ? { expiresInHours: 24 }
                                      : inviteExpiry === '7d'
                                        ? { expiresInDays: 7 }
                                        : inviteExpiry === '30d'
                                          ? { expiresInDays: 30 }
                                          : inviteExpiry === '90d'
                                            ? { expiresInDays: 90 }
                                            : inviteExpiry === '365d'
                                              ? { expiresInDays: 365 }
                                              : { expiresInDays: Math.min(Math.max(1, Math.round(Number(customDays) || 7)), 3650) }
                              const res = await props.onCreateInvite!(inviteRole, inviteLabel.trim(), opts)
                              setIssuedCode(res.token)
                              setIssuedExpiresLabel(
                                res.neverExpires || res.expiresAt?.startsWith('9999-')
                                  ? 'never expires'
                                  : res.expiresAt
                                    ? `valid until ${new Date(res.expiresAt).toLocaleString()}`
                                    : 'ready'
                              )
                              setInviteLabel('')
                            } catch (err) {
                              setInviteError(err instanceof Error ? err.message : 'Failed to create invite.')
                            } finally {
                              setInviteBusy(false)
                            }
                          }}
                          className="w-full py-1.5 rounded-[6px] text-xs font-semibold text-white cursor-pointer disabled:opacity-50"
                          style={{ backgroundColor: 'var(--accent)' }}
                        >
                          {inviteBusy ? 'Generating…' : '+ Generate Reusable Invite Link'}
                        </button>
                      </div>
                    ) : (
                      <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        Ask a Workspace Owner or Admin to generate invite links for new members.
                      </div>
                    )}

                    {issuedCode && (() => {
                      const inviteLink = `${window.location.origin}/?invite=${encodeURIComponent(issuedCode)}`
                      return (
                        <div
                          className="rounded-[8px] border p-2.5 space-y-2"
                          style={{ borderColor: 'var(--success)', backgroundColor: 'var(--surface-2)' }}
                        >
                          <div className="text-xs font-semibold" style={{ color: 'var(--success)' }}>
                            🎟️ Reusable link ({issuedExpiresLabel}):
                          </div>
                          <div className="font-mono text-xs break-all p-1.5 rounded border" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-1)' }}>
                            {inviteLink}
                          </div>
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => void copyQuick('top-link', inviteLink)}
                              className="flex-1 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                              style={{ backgroundColor: 'var(--accent)' }}
                            >
                              {copiedId === 'top-link' ? '✓ Copied!' : '🔗 Copy Link'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void copyQuick('top-code', issuedCode)}
                              className="flex-1 py-1 rounded-[6px] border text-xs cursor-pointer"
                              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-1)', color: 'var(--text-primary)' }}
                            >
                              {copiedId === 'top-code' ? '✓ Copied!' : '📋 Copy Code'}
                            </button>
                          </div>
                        </div>
                      )
                    })()}
                  </>
                ) : (
                  <div className="space-y-2">
                    <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      Zero scripts! Create an agent below and paste its <strong>1-Click MCP URL</strong> directly into Gemini Connectors, Antigravity, Cursor, Claude, or OpenCode.
                    </p>
                    {props.onCreateAgent && (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={newAgentName}
                          onChange={(e) => setNewAgentName(e.target.value)}
                          placeholder="Agent name (e.g. Gemini, Claude)…"
                          className="flex-1 min-w-0 rounded-[6px] border px-2 py-1 text-xs"
                          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                        />
                        <button
                          type="button"
                          disabled={inviteBusy || !newAgentName.trim()}
                          onClick={async () => {
                            setInviteBusy(true)
                            setInviteError(null)
                            try {
                              const ag = await props.onCreateAgent!(newAgentName.trim())
                              setIssuedAgent({ displayName: ag.displayName, token: ag.token })
                              setNewAgentName('')
                            } catch (err) {
                              setInviteError(err instanceof Error ? err.message : 'Failed to create agent.')
                            } finally {
                              setInviteBusy(false)
                            }
                          }}
                          className="px-2.5 py-1 rounded-[6px] text-xs font-semibold text-white cursor-pointer disabled:opacity-50 shrink-0"
                          style={{ backgroundColor: 'var(--success)' }}
                        >
                          {inviteBusy ? '…' : '+ Create'}
                        </button>
                      </div>
                    )}

                    {issuedAgent && (() => {
                      const oneClickMcpUrl = `${window.location.origin}/mcp?token=${encodeURIComponent(issuedAgent.token)}`
                      const mcpJson = JSON.stringify(
                        {
                          mcpServers: {
                            'opendkg-workspace': {
                              url: `${window.location.origin}/mcp`,
                              headers: { Authorization: `Bearer ${issuedAgent.token}` }
                            }
                          }
                        },
                        null,
                        2
                      )
                      return (
                        <div
                          className="rounded-[8px] border p-2.5 space-y-2"
                          style={{ borderColor: 'var(--success)', backgroundColor: 'var(--surface-2)' }}
                        >
                          <div className="text-xs font-semibold" style={{ color: 'var(--success)' }}>
                            🤖 {issuedAgent.displayName} is ready!
                          </div>
                          <div className="font-mono text-xs break-all p-1.5 rounded border" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-1)' }}>
                            {oneClickMcpUrl}
                          </div>
                          <div className="grid grid-cols-1 gap-1.5">
                            <button
                              type="button"
                              onClick={() => void copyQuick('ag-url', oneClickMcpUrl)}
                              className="w-full py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                              style={{ backgroundColor: 'var(--success)' }}
                            >
                              {copiedId === 'ag-url' ? '✓ Copied 1-Click MCP URL!' : '🔗 Copy 1-Click MCP URL (Zero Setup)'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void copyQuick('ag-json', mcpJson)}
                              className="w-full py-1 rounded-[6px] border text-xs cursor-pointer"
                              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-1)', color: 'var(--text-primary)' }}
                            >
                              {copiedId === 'ag-json' ? '✓ Copied MCP JSON!' : '📋 Copy mcp_config.json Snippet'}
                            </button>
                          </div>
                        </div>
                      )
                    })()}
                  </div>
                )}

                {inviteError && (
                  <div className="text-xs" style={{ color: 'var(--danger)' }}>
                    {inviteError}
                  </div>
                )}

                {props.activeToken && (
                  <div className="border-t pt-2 space-y-1.5" style={{ borderColor: 'var(--border)' }}>
                    <div className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                      Quick Connect Your Own Agent / Sidekick
                    </div>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => void copyQuick('top-mcp', `${window.location.origin}/mcp`)}
                        className="flex-1 py-1 rounded-[6px] border text-xs cursor-pointer"
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)', color: 'var(--text-primary)' }}
                      >
                        {copiedId === 'top-mcp' ? '✓ MCP URL' : 'Copy MCP URL'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void copyQuick('top-tok', props.activeToken!)}
                        className="flex-1 py-1 rounded-[6px] border text-xs cursor-pointer"
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)', color: 'var(--text-primary)' }}
                      >
                        {copiedId === 'top-tok' ? '✓ Token' : '🔑 Copy My Token'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {allCollaborators.length > 0 && (
          <div className="relative">
            <button
              type="button"
              onClick={() => setPresenceOpen((v) => !v)}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer whitespace-nowrap"
              style={{
                borderColor: onlineCollaborators.length > 0 ? 'var(--success)' : 'var(--border)',
                backgroundColor: 'var(--surface-2)',
                color: 'var(--text-primary)'
              }}
              title="Click to see who is currently connected in this workspace"
            >
              <span
                className="w-2 h-2 rounded-full inline-block"
                style={{ backgroundColor: onlineCollaborators.length > 0 ? 'var(--success)' : 'var(--text-disabled)' }}
              />
              <span className="font-medium">
                {onlineCollaborators.length} online
              </span>
              <span className="hidden xl:inline text-xs" style={{ color: 'var(--text-secondary)' }}>
                / {allCollaborators.length}
              </span>
            </button>

            {presenceOpen && (
              <div
                className="absolute right-0 mt-1.5 w-72 rounded-[10px] border shadow-xl p-3 space-y-2.5 z-50"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-2 border-b pb-2" style={{ borderColor: 'var(--border)' }}>
                  <div>
                    <div className="text-xs font-semibold">Connected People &amp; Agents</div>
                    <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {onlineCollaborators.length} online · {allCollaborators.length} total members
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    {props.onRefreshPresence && (
                      <button
                        type="button"
                        onClick={() => props.onRefreshPresence?.()}
                        className="px-2 py-0.5 rounded border text-xs cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                        title="Refresh online list"
                      >
                        ↻
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setPresenceOpen(false)}
                      className="px-1.5 py-0.5 rounded border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                    >
                      ✕
                    </button>
                  </div>
                </div>

                {onlineCollaborators.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--success)' }}>
                      Online now ({onlineCollaborators.length})
                    </div>
                    <ul className="space-y-1 max-h-40 overflow-y-auto">
                      {onlineCollaborators.map((c) => (
                        <li
                          key={c.id}
                          className="flex items-center justify-between gap-2 px-2 py-1 rounded text-xs"
                          style={{ backgroundColor: 'var(--surface-2)' }}
                        >
                          <span className="flex items-center gap-1.5 truncate">
                            <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: 'var(--success)' }} />
                            <span className="truncate font-medium">
                              {c.kind === 'agent' ? '🤖 ' : ''}
                              {c.name}
                            </span>
                          </span>
                          {c.role && (
                            <span className="text-xs shrink-0" style={{ color: 'var(--text-secondary)' }}>
                              {c.role === 'owner' ? '👑 Owner' : c.role === 'admin' ? '🛡️ Admin' : c.role}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {offlineCollaborators.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-disabled)' }}>
                      Offline ({offlineCollaborators.length})
                    </div>
                    <ul className="space-y-1 max-h-36 overflow-y-auto">
                      {offlineCollaborators.map((c) => (
                        <li
                          key={c.id}
                          className="flex items-center justify-between gap-2 px-2 py-1 rounded text-xs opacity-75"
                        >
                          <span className="flex items-center gap-1.5 truncate">
                            <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: 'var(--text-disabled)' }} />
                            <span className="truncate">
                              {c.kind === 'agent' ? '🤖 ' : ''}
                              {c.name}
                            </span>
                          </span>
                          <span className="text-xs shrink-0" style={{ color: 'var(--text-disabled)' }}>
                            {c.lastSeenAt ? new Date(c.lastSeenAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'offline'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {!props.simpleMode && (
          <div
            className="hidden md:flex items-center gap-1.5 px-2 py-1 rounded-[6px] border text-xs"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            title="Realtime workspace connection status"
          >
            <span
              className="w-2 h-2 rounded-full inline-block"
              style={{ backgroundColor: statusInfo.color }}
              aria-hidden="true"
            />
            <span>{statusInfo.label}</span>
          </div>
        )}

        {!props.simpleMode && props.onToggleDraftTray && (
          <button
            type="button"
            onClick={props.onToggleDraftTray}
            onDragOver={(ev) => {
              if (hasOpenDkgDragData(ev)) {
                ev.preventDefault()
                setDraftDragOver(true)
              }
            }}
            onDragLeave={() => setDraftDragOver(false)}
            onDrop={(ev) => {
              ev.preventDefault()
              setDraftDragOver(false)
              const item = readOpenDkgDragData(ev)
              if (item) props.onDropIntoDraftTray?.(item)
            }}
            title="Universal Draft & Drop Tray — click to open or drop any Note, Group message, or Handoff here"
            className="px-2.5 py-1 rounded-[6px] border text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            style={{
              backgroundColor: draftDragOver || props.draftTrayOpen ? 'var(--accent)' : 'var(--surface-2)',
              borderColor: draftDragOver || props.draftTrayOpen || (props.draftCount ?? 0) > 0 ? 'var(--accent)' : 'var(--border)',
              color: draftDragOver || props.draftTrayOpen ? '#fff' : 'var(--text-primary)'
            }}
          >
            <span>{draftDragOver ? '⬇ Drop' : '📥 Drafts'}</span>
            {(props.draftCount ?? 0) > 0 && (
              <span
                className="px-1.5 py-0.2 rounded-full text-xs font-bold"
                style={{
                  backgroundColor: draftDragOver || props.draftTrayOpen ? '#fff' : 'var(--accent)',
                  color: draftDragOver || props.draftTrayOpen ? 'var(--accent)' : '#fff'
                }}
              >
                {props.draftCount}
              </span>
            )}
          </button>
        )}

        {props.onToggleSimpleMode && (
          <button
            type="button"
            onClick={props.onToggleSimpleMode}
            title={
              props.simpleMode
                ? 'Simple Mode is ON — easy everyday view with all features. Click for Advanced Mode.'
                : 'Advanced Mode is ON — full power-user view. Click for Simple Mode.'
            }
            className="px-3 py-2 rounded-xl border text-sm font-medium cursor-pointer whitespace-nowrap"
            style={{
              backgroundColor: props.simpleMode ? 'rgba(16, 185, 129, 0.14)' : 'var(--surface-2)',
              borderColor: props.simpleMode ? 'var(--success)' : 'var(--border)',
              color: props.simpleMode ? 'var(--success)' : 'var(--text-secondary)'
            }}
          >
            {props.simpleMode ? '✨ Simple' : '⚙ Advanced'}
          </button>
        )}

        <button
          type="button"
          onClick={props.onToggleTheme}
          aria-label={`Switch to ${props.theme === 'dark' ? 'light' : 'dark'} theme`}
          className="p-2 rounded-xl border cursor-pointer hover:opacity-85"
          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)', backgroundColor: 'var(--surface-2)' }}
          title={`Theme: ${props.theme}`}
        >
          <SunMoonIcon size={17} />
        </button>

        {!props.simpleMode && (
          <button
            type="button"
            onClick={props.onToggleShortcuts}
            aria-label="Keyboard shortcuts"
            className="px-2.5 py-2 rounded-xl border text-sm font-mono cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            ?
          </button>
        )}

        <div className="flex items-center gap-2 pl-1">
          <span
            className="px-3 py-1.5 rounded-xl text-sm font-medium border"
            style={{
              backgroundColor: 'var(--surface-2)',
              borderColor: 'var(--border)',
              color: 'var(--text-primary)'
            }}
          >
            {props.principalName}
            {props.principalKind === 'agent' ? ' · agent' : ''}
          </span>
          <button
            type="button"
            onClick={props.onSignOut}
            className="text-sm px-3 py-1.5 rounded-xl border cursor-pointer hover:opacity-85"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)', backgroundColor: 'transparent' }}
          >
            Sign out
          </button>
        </div>
      </div>
    </header>
  )
}
