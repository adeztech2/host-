# ADEZ NEXUS HOSTING platform implementation plan

## Implementation approach

Keep the existing Express server, API routes, authentication, database helpers, deployment engine, GitHub OAuth, Paystack flow, SSE logs, admin APIs, and worker configuration intact. The existing SPA in `public/index.html` remains the frontend foundation, with additive appearance preference APIs and settings UI. Persist per-account theme preferences in each user record and keep a sanitized local bootstrap copy for immediate application before the page paints.

Add eight named visual themes using a shared CSS-variable layer and document attributes rather than duplicating page styles. Preserve the Render-inspired default, apply the theme layer to shared public/auth/customer/admin surfaces, and provide staged preview/apply/revert controls, accent color, light/dark variant, sidebar treatment, and dashboard density. Retain `mh_theme` as a compatibility input while migrating to a versioned appearance cache.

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
