

# ADEZ NEXUS HOST

ADEZ NEXUS HOST is a shared web and Android hosting platform for managing user accounts, hosted projects, deployments, storage, billing, bots, and developer integrations. The repository includes the Express application, monochrome web dashboard, Expo/React Native Android client, runtime/hosting worker, database helpers, and deployment configuration.

## Requirements

- Node.js 18 or newer
- npm, pnpm, or another compatible package manager
- MongoDB or the database configuration supported by `db.js`
- A persistent storage location for production data

## Getting started

```bash
npm install
cp .env.example .env
npm start
```

The server listens on port `3000` by default. Set `PORT` to use another port. The application requires `JWT_SECRET` and will refuse to start if it is missing.

Open `http://localhost:3000` after the server starts.

## Configuration

Review `.env.example` before running the application. Common settings include:

- `PORT` — HTTP port; defaults to `3000`.
- `BASE_URL` — public URL used for callbacks and links.
- `BASE_DOMAIN` — domain used for hosted project subdomains.
- `JWT_SECRET` — required secret for signing authentication tokens.
- `ADMIN_PASSWORD` — optional administrator password; set this explicitly in production.
- `PAYSTACK_SECRET_KEY` — Paystack payment integration secret.
- `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` — optional GitHub OAuth credentials.
- `BREVO_API_KEY` or SMTP/Gmail variables — email verification delivery.
- `CORS_ORIGINS` — comma-separated allowed browser origins when using a separate frontend.
- `MAX_PROJECTS` — maximum projects per user; defaults to `10`.
- `API_RATE_LIMIT` — per-key requests per minute for `/v1`; defaults to `120`.
- `MAX_UPLOAD_BYTES` — direct ZIP request limit; defaults to `52428800`.
- `REGISTRAR_API_URL` and `REGISTRAR_API_KEY` — required before domain purchase/search adapters can be enabled.
- `EXPO_ACCESS_TOKEN` — required for remote Expo push delivery; device registration remains available without it.

Never commit `.env`, production secrets, tokens, private keys, or database credentials.

## Project structure

```text
server.js             Express application entry point
engine.js             Hosting and application engine logic
db.js                 Database initialization and persistence helpers
runner.js             Runtime/deployment runner
cf.js                 Cloudflare-related helpers
public/               Static frontend assets
mobile/               Native Expo/React Native Android client using the shared `/v1` API
worker/               Worker deployment configuration
```

## Shared developer API

The versioned API is served by the same Express process as the web application. Read-only API documentation is available at `/v1/docs`. Customers create hashed, revocable API keys from the web or Android client, then send `X-API-Key: nx_live_…` to endpoints such as `/v1/account`, `/v1/projects`, `/v1/bots`, `/v1/uploads/zip`, and `/v1/webhooks`. Each request is scoped to the owning customer, rate-limited, and recorded in request and audit logs. Existing `/api/...` routes remain unchanged for backward compatibility.

Direct ZIP uploads are extracted with path traversal checks and passed through the existing deployment engine. GitHub projects continue to use the existing OAuth and clone flow. Webhook deliveries are signed with HMAC-SHA256 and retried with bounded exponential backoff.

## Android application

See [`mobile/README.md`](mobile/README.md) for local development, preview APK builds, production App Bundles, and signing guidance. The Android client is not a separate backend: it calls the same authentication, project, bot, account, API-key, domain, and device-registration endpoints.

## Production notes

Use a process manager or container platform that keeps the Node.js process running and provides persistent storage. Set strong, unique `JWT_SECRET` and `ENCRYPTION_KEY` values, configure `BASE_URL` and `BASE_DOMAIN`, and provide the required database, email, payment, OAuth, and storage credentials through the platform's secret manager. Persistent WhatsApp bots and customer services should run on isolated VPS/container infrastructure rather than serverless functions.

The worker configuration in `worker/wrangler.toml` is prepared for Cloudflare Workers and R2. Update the domain, bucket, and account-specific settings before deploying it to your own Cloudflare account. Domain registrar, Cloudflare production routing, VPS provisioning, WhatsApp pairing/QR, and remote push delivery require the corresponding provider credentials; the application returns explicit configuration errors instead of fake success responses when those integrations are absent.

## License

No license is currently declared for this project. Add a `LICENSE` file before distributing the code publicly if you want to grant reuse rights.
