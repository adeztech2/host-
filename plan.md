# ADEZ NEXUS HOSTING redesign plan

## Implementation approach

Keep the existing Express server, API routes, authentication, database helpers, deployment engine, GitHub OAuth, Paystack flow, SSE logs, admin APIs, and worker configuration intact. Extend the database layer with bot templates and ownership-scoped bot deployments, inspect public GitHub repositories for package metadata and safe environment-variable names, and reuse the existing Node.js service runner for configured bot deployments. Redesign the existing single-page frontend in `public/index.html` in place while retaining the current hash router and project-hosting API behavior.

Add the selected transparent logo asset at `public/adez-nexus-hosting-logo.png`, use it in the favicon, navigation, authentication, loading, dashboard, and landing surfaces, and use ADEZ TECH as the parent-brand eyebrow. Technical identifiers such as existing API paths, storage domains, database names, and worker resource names remain unchanged so existing deployments and integrations are not disrupted.

## Project structure

- `public/index.html`: single-page frontend, hash routing, views, and API client.
- `server.js`: Express HTTP server, authentication, GitHub OAuth, billing, admin APIs, static serving, and email messages.
- `db.js`: MongoDB/local JSON persistence layer.
- `engine.js`: project detection, deployment engine, logs, storage, and runtime helpers.
- `runner.js`: deployment/runtime support code retained as supplied.
- `worker/`: Cloudflare Worker/R2 configuration retained as supplied.

## Design direction

### Candidate styles

- **Terminal Luxe** (0.06): dark operator console with vivid green telemetry and command-line cues.
- **Emerald Infrastructure** (0.58): premium dark SaaS with luminous green infrastructure motifs, glass cards, and confident editorial spacing.
- **Carbon Grid** (0.04): strict monochrome technical grid with restrained green highlights.

### Chosen style: Electric Blue Infrastructure

**Design Movement:** premium dark developer SaaS influenced by Vercel, Linear, and modern infrastructure control planes, with a distinctly electric-blue ADEZ TECH signature.

**Core Principles:** infrastructure-first clarity; electric-blue action hierarchy; generous editorial spacing; dense information only where an operator needs it.

**Color Philosophy:** `#050B18` gives the platform a high-trust command-center base; `#101C32` and the `#0A1730 → #122544` card gradient create depth; `#1677FF` and `#00D5FF` signal action and connectivity; `#91A4C2` keeps supporting information calm; `#203451` keeps boundaries precise without visual noise.

**Layout Paradigm:** asymmetrical editorial landing page with a left-aligned headline, a floating deployment telemetry panel, and modular cards; authenticated views use a wide operator canvas with clear content rails instead of generic centered forms.

**Signature Elements:** cyan telemetry dots; soft radial infrastructure glows; dark glass cards with hairline borders; the three-node ADEZ Nexus mark.

**Interaction Philosophy:** actions should feel immediate and operational; primary actions glow subtly on hover, cards lift by a few pixels, status indicators pulse only for live/queued work, and destructive actions remain visually separated.

**Animation:** 160–220ms ease-out transitions, gentle entrance fade/slide, no distracting loops except live status indicators and ambient hero glow.

**Typography System:** system UI stack for reliability and fast rendering; bold condensed-feeling display hierarchy through tight tracking and large line-height contrast; monospace only for URLs, commands, environment variables, and logs.

**Brand Essence:** ADEZ NEXUS HOSTING is the reliable launchpad for Kenyan builders and teams who want to ship websites, applications, and bots from GitHub without managing servers. Personality: precise, optimistic, capable.

**Brand Voice:** confident and operational, never inflated. Example lines: “Ship without the server room.” and “Your next deployment deserves a cleaner runway.”

**Wordmark & Logo:** use the supplied three-node Nexus mark as the scalable symbol; pair it with the exact ADEZ NEXUS HOSTING wordmark and a small ADEZ TECH parent-brand eyebrow.

**Signature Brand Color:** electric blue `#1677FF`, paired with cyan `#00D5FF` for highlights.

## Follow-up full-site direction

The user requested that the existing website, pages, workflows, service views, dashboard, UI, and theme be redesigned to feel like Render while retaining current capabilities. Keep the existing single-page app, hash routes, backend contracts, ADEZ NEXUS HOSTING wordmark, and business logic. Apply a unified Render-inspired treatment to public marketing and authentication pages, customer service/project/deploy/logs/environment/settings/billing pages, admin workflows, shared navigation, and feedback states: compact charcoal workspace sidebar, crisp light-by-default content canvas, white low-elevation panels, precise separators, restrained status colors, and compact controls. Retain the existing dark-theme preference as an option and preserve responsive mobile navigation. Keep the ADEZ champagne-gold accent for primary actions and brand markers; do not copy Render marks or assets. Add an accessible Copy logs control that copies the currently displayed log output and reports success or failure without changing log streaming. Remove the human-verification challenge from signup and login across the frontend and server entry points, while retaining the existing auth rate limits and email-verification flow.
