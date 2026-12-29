# My MuseScore — Stateless Cloud Converter Worker

Public zero-cost GitHub Actions worker for **My MuseScore** (`my-musescore-org/my-musescore-worker`).

- **100% Stateless:** Contains zero user data, zero score files, and zero credentials.
- **Pinned Engine:** Runs **MuseScore Studio 4.7.7 AppImage** (verified by `SHA-256`) on Ubuntu `24.04` headless (`xvfb-run`).
- **Copyright Stamping (#7):** Injects XML-escaped copyright footers into `.mscx` `<Style>` (rendering natively on both SVG and PDF) plus SVG defense-in-depth stamping.
- **Private Outputs:** Uploaded bundles (`.json.gz`) and PDFs remain strictly private on Google Drive (never `anyoneWithLink`).

## Required GitHub Secrets
| Secret | Purpose |
|---|---|
| `WORKER_PROXY_URL` | HTTPS base URL of `my-musescore-proxy` Cloudflare Worker |
| `GDRIVE_WORKER_SECRET` | Shared constant-time secret matching `GDRIVE_WORKER_SECRET` on the Worker Proxy |

## Local Tests
```bash
deno test --allow-read --allow-write scripts/convert_job_test.ts
```
