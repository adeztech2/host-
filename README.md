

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
- `AUTO_DEPLOY_INTERVAL_MS` — GitHub branch polling interval for configured repository deployments; defaults to 300000 ms (5 minutes), with a 60000 ms minimum.
- `AUTO_DEPLOY_MAX_CHECKS` — maximum repository branches checked per polling cycle; defaults to 50.
- `REGISTRAR_API_URL` and `REGISTRAR_API_KEY` — credentials for the registrar adapter. The adapter must implement `GET /domains/search?domain=...`, `POST /domains/register`, and `POST /domains/connect`.
- `DOMAIN_CURRENCY` — registrar and Paystack checkout currency; currently must be `KES` for domain checkout.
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

The versioned API is served by the same Express process as the web application, so an external bot-hosting site, control panel, mobile client, or other hosting platform can connect to the existing customer accounts and deployment engine. The live integration contract is available at `GET /v1/docs`, and a machine-readable OpenAPI 3 document is available at `GET /v1/openapi.json`.

### Connect an external hosting platform

1. Create an API key for the customer account with `POST /v1/keys` using the normal authenticated web/mobile session. The `nx_live_…` secret is returned only once; store it in the external platform's secret manager, never in browser code or source control.
2. Send the key as `X-API-Key: nx_live_…` (or `Authorization: Bearer nx_live_…`) on every `/v1` request. The available scopes are listed by `/v1/docs` and are enforced per key.
3. Deploy either a GitHub repository with `POST /v1/projects`, or upload a ZIP directly to `POST /v1/uploads/zip` with `Content-Type: application/zip`. Both paths use the existing deployment engine and return a project ID.
4. Poll `GET /v1/projects/:id` and `GET /v1/projects/:id/logs`, or register a webhook with `POST /v1/webhooks` for deployment and bot lifecycle events.
5. Automatic redeploy is enabled by default for GitHub projects and customer bot repositories. It watches the selected branch commit, queues through the same deployment engine, and can be disabled with `PATCH /v1/projects/:id/auto-redeploy` using `{"enabled":false}`. The web project settings page has the same toggle.
6. Deploy a customer's own bot repository with `POST /v1/bots`, or use **Deploy Your Own Bot** in the authenticated left navigation. The request accepts `name`, `repo` or `githubUrl`, `branch`, `framework`, `installCmd`, `startCmd`, `imageUrl`, `pairUrl`, and `env`.
7. Manage bots with `POST /v1/bots/:id/start`, `/stop`, `/restart`, `/redeploy`, or `/terminate`. Customer isolation is applied automatically from the API key; IDs belonging to another customer are not accessible.

Minimal examples:

```bash
export NEXUS_API_BASE="https://your-nexus-host.example/v1"
export NEXUS_API_KEY="nx_live_your_one_time_secret"

curl -H "X-API-Key: $NEXUS_API_KEY" "$NEXUS_API_BASE/account"
curl -X POST -H "X-API-Key: $NEXUS_API_KEY" -H "Content-Type: application/json" \
  -d '{"name":"My Bot","repo":"owner/my-bot","branch":"main","startCmd":"npm start"}' \
  "$NEXUS_API_BASE/bots"
curl -X POST -H "X-API-Key: $NEXUS_API_KEY" \
  -H "Content-Type: application/zip" -H "X-Project-Name: my-bot" \
  --data-binary @bot.zip "$NEXUS_API_BASE/uploads/zip"
```

```javascript
const response = await fetch(`${process.env.NEXUS_API_BASE}/account`, {
  headers: { 'X-API-Key': process.env.NEXUS_API_KEY }
});
const account = await response.json();
```

Browser-based external panels must be explicitly allow-listed with `CORS_ORIGINS`, for example `https://panel.example.com,https://app.example.com`. Server-to-server integrations do not require CORS. The default rate limit is 120 requests per minute per API key and can be changed with `API_RATE_LIMIT`.

Webhook requests contain `X-Nexus-Event` and `X-Nexus-Signature: sha256=<hex>`. Verify the HMAC-SHA256 signature against the exact raw request body and the webhook secret returned once when the webhook is created. The current event names are `hosting.deployment.started`, `hosting.deployment.auto_redeploy`, `bot.start`, `bot.stop`, `bot.restart`, `bot.redeploy`, and `bot.terminate`; failed deliveries are retried with bounded exponential backoff.

Direct ZIP uploads are extracted with path traversal checks and passed through the existing deployment engine. GitHub projects continue to use the existing OAuth and clone flow. The authenticated Domains screen and `/v1/domains` API now search the configured registrar for live availability and prices, initialize a Paystack checkout, register the domain only after Paystack verification, and connect it to an owned project through the registrar adapter. If registrar or Paystack credentials are absent, the application returns an explicit configuration error and never shows fake availability, prices, payment success, or registration success. Existing `/api/...` routes remain unchanged for backward compatibility.

### Domain registrar adapter contract

Set `REGISTRAR_API_URL` to the base URL of your registrar integration. NEXUS HOST sends `Authorization: Bearer $REGISTRAR_API_KEY` and expects JSON responses. `GET /domains/search?domain=example.com` should return `{ "available": true, "price": 70, "renewalPrice": 70, "currency": "KES" }` (or `{ "domains": [ ... ] }`). `POST /domains/register` receives `{ "domain", "years", "privacy", "currency", "paymentReference" }`; registration must be performed only after the Paystack payment has been verified. `POST /domains/connect` receives `{ "domain", "projectId", "target" }` and should create the provider-side DNS or forwarding records. Provider-specific errors are surfaced as real errors and are not converted into successful orders.

### Bot template configuration

Administrators can configure each bot template from the existing Admin Console with a bot name, GitHub repository (`owner/repository`), branch, framework/runtime, monthly deployment cost in KES, bot picture URL, pair-link URL, description, and required environment-variable names. The same fields are returned by the marketplace and bot deployment APIs.

For every bot/service deployment, the existing engine clones the repository again, including its root `.env` file when present, and loads that file into the process environment. Values entered through the customer deployment form or API override matching repository `.env` values. The deployment log records only that the file was loaded; secret values are never written to logs or API responses. Keep repository `.env` files private and use a private GitHub repository with the customer's GitHub connection for sensitive credentials.

## Android application

See [`mobile/README.md`](mobile/README.md) for local development, preview APK builds, production App Bundles, and signing guidance. The Android client is not a separate backend: it calls the same authentication, project, bot, account, API-key, domain, and device-registration endpoints.

## Production notes

Use a process manager or container platform that keeps the Node.js process running and provides persistent storage. Set strong, unique `JWT_SECRET` and `ENCRYPTION_KEY` values, configure `BASE_URL` and `BASE_DOMAIN`, and provide the required database, email, payment, OAuth, and storage credentials through the platform's secret manager. Persistent WhatsApp bots and customer services should run on isolated VPS/container infrastructure rather than serverless functions.

The worker configuration in `worker/wrangler.toml` is prepared for Cloudflare Workers and R2. Update the domain, bucket, and account-specific settings before deploying it to your own Cloudflare account. Domain registrar, Cloudflare production routing, VPS provisioning, WhatsApp pairing/QR, and remote push delivery require the corresponding provider credentials; the application returns explicit configuration errors instead of fake success responses when those integrations are absent.

## License

No license is currently declared for this project. Add a `LICENSE` file before distributing the code publicly if you want to grant reuse rights.
