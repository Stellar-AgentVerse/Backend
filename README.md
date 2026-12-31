# AgentVerse Stellar Backend

NestJS 11 backend for the AgentVerse Stellar platform.

## Overview

The application exposes a `/api` prefix and is organized by feature module:

- `AuthModule` — JWT auth and challenge flow
- `DatabaseModule` — TypeORM + PostgreSQL setup
- `AssetsModule`, `MarketplaceModule`, `HealthModule`

Shared bootstrap lives in `src/config/setup.ts` and includes validation, Helmet, and CORS.
Environment validation is centralized in `src/config/env.validation.ts`.

## Prerequisites

- Node.js 22+
- npm 10+
- PostgreSQL 16+

## Local setup

```bash
npm ci
cp .env.example .env
npm run start:dev
```

## Docker

`docker-compose.yml` resolves `NODE_ENV` from your shell or `.env`, falling back to
`production`. Whenever it does not resolve to `development` or `test`, the API requires an
explicit `JWT_SECRET` and refuses to start without one — it no longer falls back to the
published `dev-secret`:

```bash
JWT_SECRET="$(openssl rand -hex 32)" docker compose up --build
docker compose down
```

## Tests

```bash
npm test
npm run test:cov
npm run build
```

## CI

`.github/workflows/ci.yml` runs on push and pull request to `main`.
It installs dependencies, then runs unit tests, e2e tests, build, and lint — in
that order.

`npm test` uses `rootDir: "src"` and therefore only runs `src/**/*.spec.ts`. The
integration tests under `test/` — including wallet authorization and environment
fail-closed coverage — run via `npm run test:e2e`, which CI invokes separately.

Lint runs last because `npm run lint` currently exits non-zero on a clean
checkout of `main`. It still fails the job; running it last means the test and
build results are visible rather than reported as skipped.

## Swagger

OpenAPI docs are available in development at:

```text
/api/docs
```

Docs use bearer auth and stay disabled in production unless `SWAGGER_ENABLED=true`.

## Deployment mode

`NODE_ENV` is an **allowlist**, not a production check. Development fallbacks — the
`dev-secret` JWT signing key and database seeding —
apply only when `NODE_ENV` is exactly `development` or `test`.

Every other value, including `staging`, `prod`, `Production`, a typo, or leaving it
unset, is treated as a real deployment and fails closed. See `src/config/deployment-mode.ts`.

In a real deployment the application refuses to start if:

- `JWT_SECRET` is missing — wallet identity is derived from the JWT, so the published
  `dev-secret` fallback would let anyone mint a token for any wallet, or
- `DB_SEED_ON_STARTUP` is enabled.

It also stops applying development defaults: `DB_SYNCHRONIZE` defaults to `false`,
`CORS_ORIGINS` may not be `*`, and Swagger stays off unless `SWAGGER_ENABLED=true`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | unset (treated as a real deployment) | Development fallbacks apply only for `development` and `test` |
| `PORT` | `3000` | HTTP listen port |
| `DB_HOST` | `localhost` | PostgreSQL host |
| `DB_PORT` | `5432` | PostgreSQL port |
| `DB_USERNAME` | `postgres` | Database user |
| `DB_PASSWORD` | `postgres` | Database password |
| `DB_NAME` | `agentverse` | Database name |
| `DB_SYNCHRONIZE` | `true` in `development`/`test`, `false` elsewhere | TypeORM schema sync |
| `DB_LOGGING` | `false` | TypeORM SQL logging |
| `DB_SEED_ON_STARTUP` | `true` in `development`/`test` | Seed sample data at boot; rejected at boot elsewhere |
| `JWT_SECRET` | `dev-secret` in `development`/`test`; **required** elsewhere | JWT signing secret |
| `JWT_EXPIRES_IN` | `24h` | JWT token lifetime |
| `STELLAR_NETWORK` | `testnet` | Stellar network name |
| `STELLAR_RPC_URL` | `https://soroban-testnet.stellar.org` | Soroban RPC endpoint |
| `STELLAR_NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015` | Stellar network passphrase |
| `SOROBAN_MARKETPLACE_CONTRACT_ID` | — | Deployed PromptMarketplace contract used by purchase intents |
| `SOROBAN_TOKEN_MINT_CONTRACT_ID` | empty | Mint contract ID |
| `SOROBAN_TOKEN_SALE_CONTRACT_ID` | empty | Sale contract ID |
| `STELLAR_ADMIN_SECRET_KEY` | empty | Optional admin key |
| `CORS_ORIGINS` | `*` in dev | Comma-separated allowed origins |
| `S3_ENDPOINT` / `S3_BUCKET` | `http://localhost:9000` / `agentverse-prompts` | S3-compatible prompt blob storage; Docker Compose runs MinIO locally |
| `PROMPT_CONTENT_ENCRYPTION_KEY` | — | Base64-encoded 32-byte key used to encrypt prompt blobs before storage |
| `AWS_REGION` | `us-east-1` | AWS region |
| `AWS_KMS_KEY_ID` | — | KMS key used with tenant and delivery encryption context |
| `PROMPT_DELIVERY_WORKER_ENABLED` | `false` | Enables the PostgreSQL delivery worker polling loop |
| `SWAGGER_ENABLED` | off outside `development`/`test` | Force docs on in a real deployment |

## Marketplace purchase flow

Purchase intents are JWT-protected and scoped to published `PROMPT` assets. The buyer signs the returned unsigned XDR locally, then submits only the transaction hash for RPC verification. Run the purchase migration before starting a deployment:

```bash
npm run migration:run
```

Production requires `SOROBAN_MARKETPLACE_CONTRACT_ID`; the Testnet contract cannot be omitted or replaced by the development mock.

## Notes

- `npm run start:dev` keeps the app in watch mode.
- Docker uses the repository `docker-compose.yml` and PostgreSQL service.
