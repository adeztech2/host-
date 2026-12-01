# ADEZ NEXUS HOSTING

ADEZ NEXUS HOSTING is a Node.js hosting platform for managing user accounts, hosted projects, deployments, storage, billing, and custom subdomains. The repository includes the Express application, static frontend, runtime/hosting worker, database helpers, and deployment configuration.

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

Never commit `.env`, production secrets, tokens, private keys, or database credentials.

## Project structure

```text
server.js             Express application entry point
engine.js             Hosting and application engine logic
db.js                 Database initialization and persistence helpers
runner.js             Runtime/deployment runner
cf.js                 Cloudflare-related helpers
public/               Static frontend assets
worker/               Worker deployment configuration
```

## Production notes

Use a process manager or container platform that keeps the Node.js process running and provides persistent storage. Set a strong, unique `JWT_SECRET`, configure `BASE_URL` and `BASE_DOMAIN`, and provide the required database, email, payment, OAuth, and storage credentials through the platform's secret manager.

The worker configuration in `worker/wrangler.toml` is prepared for Cloudflare Workers and R2. Update the domain, bucket, and account-specific settings before deploying it to your own Cloudflare account.

## Automatic deployment

GitHub Actions runs on pushes to `main` and `feat/render-inspired-dashboard`, validates the Node.js code, builds the application container, and runs `npm run deploy -- all`. It deploys each configured target and prints a `SKIP` notice for targets whose secrets have not been added. You can also start the workflow manually from the repository's **Actions** tab.

Add deployment values under **GitHub → Settings → Secrets and variables → Actions → New repository secret**:

- Render: `RENDER_DEPLOY_HOOK_URL` — the deploy hook URL for the Render service running this Node.js app. If using this hook, disable Render's separate automatic deploy trigger to avoid duplicate deploys.
- Cloudflare Worker: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Grant the token the account-level Workers Scripts and Workers Routes permissions needed for deployment. Before enabling this target, verify the domain and R2 bucket in `worker/wrangler.toml`; its current route is `*.mtaanihost.dev/*`.
- VPS over SSH: `VPS_HOST`, `VPS_USER`, `VPS_SSH_PRIVATE_KEY`, `VPS_SSH_KNOWN_HOSTS`, and `VPS_DEPLOY_PATH`; optionally set `VPS_SSH_PORT` (defaults to `22`). The VPS must have Docker and the Docker Compose plugin installed. Create the deployment directory and its production `.env` file before the first push. The workflow deliberately excludes `.env` and `.env.*` from uploads and runs `docker compose up -d --build app` remotely. Keep database and other durable data on persistent or managed services.

The deploy script can also be run locally with the required environment variables: `npm run deploy -- all`, or target one host with `npm run deploy -- render`, `npm run deploy -- worker`, or `npm run deploy -- vps`. A Render deploy hook confirms request acceptance; check the provider dashboard for completion of the actual rollout.

## License

No license is currently declared for this project. Add a `LICENSE` file before distributing the code publicly if you want to grant reuse rights.
