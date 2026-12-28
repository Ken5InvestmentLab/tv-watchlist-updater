# tv-watchlist-updater

## TradingView alert webhook

Set GitHub Actions secret `TRADINGVIEW_ALERT_WEBHOOK_URL` to the existing
TradingView receiver's HTTPS URL. This is separate from the Discord webhooks
used for workflow success/failure messages. Local runs use the same environment
variable. Never commit the URL or browser credentials.

The updater validates this configuration before deleting alerts or watchlists,
explicitly enables Webhook on every replacement alert, and reopens the notification
form to verify the saved URL before creating the alert. TradingView's remembered
notification defaults are not reliable and are never used as the configuration.

## Auto-repair setup

This repository is set up for API-key-free auto-repair through Codex app automation.

1. Preserve the configured state of the Codex app automation `tv-watchlist-codex-30`. Only its owner decides when to resume it.
2. The automation checks open `auto-fix-needed` issues and the latest updater run at 09:30 JST on weekdays. If that run is still in progress, it waits up to 15 minutes before judging the result.
3. GitHub Actions does not run `openai/codex-action` and does not require `OPENAI_API_KEY`.
4. When `TV Watchlist Update (Playwright)` fails, `Auto-Fix Issue on Failure` creates an `auto-fix-needed` issue for that run. An older open issue does not block the new failure report; screenshot collection is best-effort.
5. Codex inspects the latest updater result, logs, and screenshots from the canonical local clone, and prepares the smallest durable repair.
6. With GitHub repository variable `AUTOFIX_AUTO_MERGE=true`, Codex verifies the repair, commits and pushes directly to `main`, then dispatches one updater retry and checks its result. PRs are not created.
7. If the variable is missing or differs from `true`, Codex stops after investigation and local preparation without automatic push or retry.
8. A completed update is not repeated to recover a notification or screenshot failure. Notification-only resends use `resend-success-notification.yml` with the original run ID.
9. Repairs stop after two attempts in 30 minutes, four in one hour, or three for the same incident. The local ignored state file keeps retry IDs and prevents duplicate dispatches. For a disconnected session, the monitor may use the dedicated Edge profile under its repair lock and record up to three direct `Connect` attempts per incident. Login prompts, OTP, CAPTCHA, access denial and unresolved conflicts require manual intervention.

See [the automatic repair procedure](.github/codex/updater-autofix.md). Keep this
PC and the Codex app running for the local monitor and self-hosted updater.

Enable full auto-merge:

```bash
gh variable set AUTOFIX_AUTO_MERGE --body true --repo Ken5InvestmentLab/tv-watchlist-updater
```

Disable full auto-merge:

```bash
gh variable delete AUTOFIX_AUTO_MERGE --repo Ken5InvestmentLab/tv-watchlist-updater
```

## TradingView login fallback

Only standalone runs without Edge CDP use `TRADINGVIEW_STORAGE_STATE` and the optional login fallback:

- `TRADINGVIEW_USERNAME` or `TRADINGVIEW_EMAIL`
- `TRADINGVIEW_PASSWORD`

If TradingView asks for 2FA/CAPTCHA, run `node save-storage-state.js` locally and update `TRADINGVIEW_STORAGE_STATE` instead.

## Local Edge execution

The daily updater runs on this PC through a self-hosted GitHub Actions runner. It
connects to an updater-owned Microsoft Edge profile at `127.0.0.1:9223`; the
profile lives under `%LOCALAPPDATA%\TVWatchlistUpdater\EdgeUserData` and is never
uploaded to GitHub or OneDrive. The user's ordinary Edge windows stay open and
are never attached to, navigated, or closed by the updater.

Run `powershell -ExecutionPolicy Bypass -File scripts/setup-local-runner.ps1`
once from this repository. It downloads and registers the runner, starts the
dedicated Edge profile, and schedules both at logon and 09:05 JST. If Windows
does not grant task-creation access, it installs a per-user Startup launcher
instead. Current Chromium-based Edge releases reject remote debugging against
the default browser data directory, so the launcher always uses the separate
local profile even when ordinary Edge is already open. The builder's
existing `build_complete` event then runs the updater locally with the same
GitHub secrets as before.

If the dedicated profile is not signed in but a freshly captured local
`storageState.json` is available, run `node scripts/seed-local-chrome-session.js`
once to restore the TradingView session into it. Scheduled updates and repairs
require a signed-in profile and stop if interactive authentication is needed.

The updater creates its own tab and closes only that updater-owned tab. If
another device disconnects the TradingView session, it detects the
`Session disconnected` dialog and clicks `Connect` up to three times per run
across all updater tabs. This also applies when resuming alerts on existing lists.
