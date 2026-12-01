# ADEZ NEXUS HOSTING platform implementation plan

## Implementation approach

Keep the existing Express server, API routes, authentication, database helpers, deployment engine, GitHub OAuth, Paystack flow, SSE logs, admin APIs, and worker configuration intact. The existing SPA in `public/index.html` remains the frontend foundation, with additive appearance preference APIs and settings UI. Persist per-account theme preferences in each user record and keep a sanitized local bootstrap copy for immediate application before the page paints.

Add eight named visual themes using a shared CSS-variable layer and document attributes rather than duplicating page styles. Preserve each user’s saved appearance while using the deep-purple authenticated-console default for new or unset preferences; apply the theme layer to shared public/auth/customer/admin surfaces, and provide staged preview/apply/revert controls, accent color, light/dark variant, sidebar treatment, and dashboard density. Retain `mh_theme` as a compatibility input while migrating to a versioned appearance cache.

Add a permanent first-owner model without assigning privilege from any submitted identity string. A fresh installation may claim the owner once only when a verified/successfully registered account is created and the user store was empty. Back this with an atomic singleton claim in MongoDB and a file-lock/atomic-write equivalent in local JSON mode. If startup finds pre-existing accounts and no owner, close automatic claiming and expose a one-time initialization requiring an authenticated account and the server secret. Protect owner identity from removal, blocking, or demotion by other admins; keep administrative authorization server-side and expose owner/staff roles to the application without trusting client input. Existing admin-password login remains compatible, but must not be able to overwrite the permanent owner.

## Project structure

- `public/index.html`: single-page frontend, hash routing, views, shared appearance system, and API client.
- `server.js`: primary Express HTTP server, authentication, owner bootstrap, appearance and role APIs, billing, admin APIs, and static serving.
- `db.js`: MongoDB/local JSON persistence, atomic first-owner claim, and user preference persistence.
- `engine.js`: project detection, deployment engine, logs, storage, and runtime helpers.
- `runner.js`: alternate server entry point; maintain equivalent registration and authorization safeguards where those flows are implemented.
- `worker/`: Cloudflare Worker/R2 configuration retained as supplied.

## Design direction

Retain the approved Render-inspired compact workspace and ADEZ NEXUS HOSTING brand, expanding its shared design tokens into eight coherent, accessible themes. Keep controls readable with contrast-aware text/surface tokens and visible keyboard focus; use responsive preview cards and avoid theme-specific layout fragmentation.

### Theme set

- Midnight Dark: deep charcoal/black with refined blue accents.
- Render-Inspired: white and soft grey, crisp borders and restrained champagne brand accents.
- OLED Black: true-black canvas with subtle accent glow.
- Ocean Blue: navy surfaces with cyan highlights.
- Purple Neon: deep purple with controlled violet gradients.
- Emerald Green: dark surfaces with emerald accents.
- Light Professional: clean white with neutral-grey borders.
- Cyberpunk: dark surfaces with neon blue/purple accents.

## Security and role model

The permanent owner ID is stored server-side and is never inferred from email, username, or request payload claims. Owner initialization and administrative APIs require authentication and server-side checks; role assignment is not available to normal users. The first-owner claim is single-winner under concurrent registrations. A legacy installation with accounts already present cannot silently appoint a newly registered user and instead uses a one-time server-secret initialization path. Owner deletion/block/demotion is rejected by backend policy, and all created user/staff account data remains in the existing persistence system.

## ADEZ console redesign (December 2026)

Keep `public/index.html` as the SPA and redesign its authenticated workspace shell rather than replacing or duplicating the deployed app. Use a restrained, near-black operator canvas with soft gray dividers, crisp readable typography and a controlled violet accent, while preserving ADEZ NEXUS branding and the eight selectable account themes. Organize the top bar around the current personal account, in-session search, supported creation actions, truthful notification availability, and profile controls; make the sidebar route-aware and mobile-dismissable. Rework the existing dashboard inventory to filter/search actual project and bot records, expose only available status/runtime/timestamps, and link existing actions to their current APIs. Add an overview surface to service detail while retaining the real live logs, environment, settings, start/stop, redeploy and delete workflows.

Do not invent workspace memberships, invite status, notifications, regions, deploy history, metrics, domains/SSL, private networking, databases, cron jobs, or unsupported job types. The present database persists only users, projects, payments, bot templates/deployments, settings and pending records. Until corresponding schemas, endpoints and infrastructure exist, mark those creation and navigation destinations unavailable with an explanation; do not display mock service rows or false health. Keep the existing API and data model intact. Static Website, Web Service and Project entries use the existing project flow; WhatsApp Bot and Bot Template use existing marketplace flows. Private Service, Background Worker, Cron Job, Database and workspace creation are disabled with an explicit capability note.

### Console structure and route responsibilities

- `public/index.html`: shared top bar, account/profile/workspace/search/create popovers, sectioned navigation, dashboard service inventory, project overview, and existing service/auth/billing/admin pages.
- `server.js`, `db.js`, `engine.js`: remain the source of truth for project and bot status, deploy timestamps, runtime state, logs and existing account data; this redesign does not create unsupported infrastructure services.
- `public/manus-routes.json`: preserve the existing hash-route SPA manifest; keep route declarations synchronized if new path routes are introduced (prefer existing hash/query routes).

### Console design decisions

Dark operator-console aesthetic: compact header and rail, almost-black canvas, elevated charcoal panels, subtle outlines, clear violet active states, and minimal ornament. Use responsive cards on narrow screens and tabular service rows where width allows; provide focus-visible popovers, touch-sized controls and reduced-motion respect. ADEZ's mark/wordmark and the existing violet/champagne brand accents remain independent from Render assets. Build error, loading, empty and unsupported states from actual API results rather than placeholder records.


### Authenticated-shell and admin route decisions

The authenticated customer and admin shells do not render the global footer, and do not reserve space for a replacement footer or bottom navigation. Public marketing pages retain their public footer. Billing, Settings, Support and authorized Admin navigation remain in the customer sidebar. Keep `/admin` as the server's direct path that redirects to the SPA admin route; retain existing password login, owner-token exchange, admin APIs, account permissions and admin feature flows. Infrastructure controls and time-series monitoring are not available from the current backend, so the admin overview states that limitation and displays only data from supported account, project, bot and payment APIs.
