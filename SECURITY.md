# Security Policy — DKG Swarm

**DKG Swarm** (`OpenDKG/dkgswarm`) is published free of charge and paywall-free under `GPL-3.0-or-later` by the independent **OpenDKG** open-source initiative acting as an **Open-Source Software Steward** (aligned with **EU Cyber Resilience Act Regulation (EU) 2024/2847 Article 24**). See also the organization-wide policy at [`OpenDKG/.github/SECURITY.md`](https://github.com/OpenDKG/.github/blob/main/SECURITY.md).

## Supported Versions

| Version | Status |
|---|---|
| Latest `1.1.x` release (`main`) | Active security fixes (best-effort OSS stewardship) |
| Earlier `1.0.x` / legacy `dkgswarm-legacy` | Unsupported — upgrade to latest `OpenDKG/dkgswarm` |

## Reporting a Vulnerability

**Do not open a public issue or PR for an unpatched security vulnerability.**

Report vulnerabilities privately via:
1. **GitHub Private Security Advisories** (**Security** tab → **Report a vulnerability**), or
2. Email **[security@opendkg.org](mailto:security@opendkg.org)**.

Redact all access tokens (`opd_*`), database URLs, private workspace contents, and personal identifiers before submitting.

## Security Scope

- Authentication, `opd_*` token hashing, session handling, and login/register rate limiting.
- Workspace & Community Swarm MCP tool authorization, prompt-injection boundaries, and secret redaction.
- WebRTC P2P group signaling, sender anti-spoofing, and Cloudflare Worker / D1 offline mailbox endpoints.
- SQLite / PostgreSQL query safety, Markdown/HTML XSS sanitization, and CSP headers.

## Non-Commercial Open-Source Notice

Free `OpenDKG/dkgswarm` releases are provided "AS IS" under `GPL-3.0-or-later`. Separate commercial B2B engineering or hosted consulting engagements are contracted exclusively through **M3VC FZE (UAE)** (`corporate@m3vc.org`) and do not convert free Community builds into monetized products.
