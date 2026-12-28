# Repository Guidance

## Commands

- Run the updater with `npm run update` after required environment variables are set.
- Run `npm ci --no-audit --no-fund` in CI; `package-lock.json` is committed and the workflow must not hide a missing-lockfile error behind an `npm install` fallback.
- Capture a new TradingView browser session interactively with `node save-storage-state.js`.
- Run `npm test` for alert and webhook regression checks and `node --check update-watchlist.js` for syntax checks when touching the updater.

## Project Shape

- `update-watchlist.js` is the main Playwright automation entrypoint.
- The script deletes managed alerts, imports and protects one replacement anchor, deletes old managed watchlists, imports any remaining replacements, then creates watchlist alerts.
- Managed watchlists use `{prefix}_{YYYYMMDD_HHmm}` in JST, with default prefixes `wl1` and `wl2`.

## GitHub Actions

- `update-tradingview.yml` uploads `tmp/**/*.png` as `tv-debug` only on failure, with two-day retention and `continue-on-error: true`. Artifact storage failures must not turn a successful update into a failed job or trigger failure notifications/auto-repair. Check the `Run updater` result before rerunning watchlist/alert replacement.
- To resend a confirmed update's success notification, dispatch `resend-success-notification.yml` with `source_run_id`. It verifies the source updater step and sends only the two Discord notifications, requiring both sends to succeed; do not rerun the updater for notification delivery.
- If both lists were already imported but no managed alerts were created, verify the list names and counts, then dispatch `update-tradingview.yml` with their shared `resume_watchlist_stamp` to create only the alerts. The mode checks both lists and refuses existing managed alerts before creating any.
- The main workflow runs on the local `self-hosted`, `Windows`, `tv-watchlist` runner and connects only to the loopback Edge CDP endpoint for the updater-owned `%LOCALAPPDATA%\TVWatchlistUpdater\EdgeUserData` profile. Chromium-based Edge rejects remote debugging against the default browser data directory; never point the launcher back at the user's normal Edge profile.
- In CDP mode, reuse the tab marked `window.name=tv-watchlist-updater-owned` when a prior run left it behind. Never close or navigate the user's ordinary Edge windows. Close only the updater-owned tab with a bounded timeout and disconnect Playwright after `DONE` or failure so the runner step can exit. The launcher may restart only processes whose command line contains the exact updater-owned profile path. The ignored `.local-runner/` directory and the dedicated Edge profile are local operational state, not repository artifacts.
- CDP tab-marker scans must use a bounded per-tab timeout because a stale `about:blank` or frozen page can otherwise block the entire workflow. Alert-slot recovery may use the separate `tv-watchlist-updater-recovery-owned` marker, and must reuse/close that owned tab with the same bounded lifecycle instead of creating an unbounded tab per retry.
- Do not wait indefinitely for TradingView `networkidle`; use the bounded helper and then rely on the explicit UI readiness checks. Reapply the owned-tab marker after every TradingView navigation because the SPA can clear `window.name` during navigation.
- `setup-local-runner.ps1` also registers the user-level `TVWatchlistEdgeCheck` task for 09:00 daily; `ensure-tradingview-edge.ps1` leaves ordinary Edge untouched and starts or repairs only the updater-owned Edge profile.
- Edge readiness must verify a bounded Playwright CDP attachment with `scripts/check-tradingview-cdp.js`; `/json/version` alone can succeed while attachment hangs. Keep the workflow readiness step after dependency installation and before `Run updater`, and restart only the exact updater-owned profile when the check fails.
- Keep the per-user Startup launcher and the 09:05 `TVWatchlistLocalRunner` readiness task together: the launcher recovers after a missed logged-out schedule, while the daily task restarts a stopped runner before the 09:17 dispatch when the user session is active.
- Keep the dedicated runner console on UTF-8 so its generated self-update batch resolves Japanese paths. If an online, idle runner receives no jobs, check its installed version against `GET /repos/{owner}/{repo}/actions/runners/deprecations/{version}` and verify the active version after updating. Restoring an eligible runner can start a queued job immediately.
- Keep Discord payload construction in `scripts/notify-discord.js` and invoke it through the workflow's ASCII-only `cmd` step. Windows PowerShell 5.1 misreads the runner's UTF-8-without-BOM temporary scripts when inline YAML contains Japanese text or emoji, and the startup-launched runner must not depend on Codex's private `pwsh.exe` path.
- `autofix.yml` deduplicates `auto-fix-needed` issues by the failed run URL, not by the existence of an unrelated open issue. Screenshot collection is best-effort and updates `debug/screenshots` without force push.
- `auto-fix-pr-trigger.yml` runs diagnostics for auto-fix PRs; keep downstream steps gated when no linked issue is found or the retry cap is reached because `exit 0` only ends the current step.
- Do not add `openai/codex-action`, `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` to GitHub Actions for auto-repair. The existing `tv-watchlist-codex-30` app automation checks failures at 09:30 JST on weekdays.
- GitHub Actions should only prepare failure context for Codex: issue body, run URL, commit SHA, branch, and screenshot branch.
- Codex app automation reads GitHub repository variable `AUTOFIX_AUTO_MERGE` before acting.
- Codex app auto-fix monitoring should not stop for human approval prompts; use non-approval paths such as available GitHub connector APIs and local sandboxed commands, and record a blocker instead of prompting when auth or permission is unavailable.
- Follow `.github/codex/updater-autofix.md` for automatic repairs. With `AUTOFIX_AUTO_MERGE=true`, verify then commit and push directly to `main` under the user's Git policy; do not create PRs. Dispatch one production retry only when the updater itself still needs recovery. Otherwise prepare the local repair and stop without automatic push/retry.
- Coordinate repairs with the ignored `.local-runner/autofix-monitor.lock` and `.local-runner/autofix-state.json`: at most two repair attempts per 30 minutes, four per hour, and three for the same incident including failed retry runs. Preserve in-progress retry IDs across scheduled runs and never reset counts merely because a new Issue was created.

## TradingView UI Notes

- In the "Open list" dialog, target rows with `div[data-role="list-item"][data-title]`; plain `div[data-role="list-item"]` also matches sidebar ticker rows.
- The watchlist menu container can appear before its items. Click the actual Open list menu item without `force` so Playwright waits for it to render and stabilize, then wait for titled chooser rows; a generic Close button is not proof that the chooser is ready.
- Keep the "Open list" dialog with visible titled rows out of generic dialog dismissal so its Close button cannot remove the pending selection.
- TradingView hides the delete button for the active watchlist; switch to a non-managed watchlist before deleting managed lists.
- TradingView also hides deletion for the last created watchlist; built-in flagged lists such as `Red list` do not count, so import and protect one replacement anchor before deleting all old managed lists.
- `openWatchlistMenuHard` intentionally retries multiple menu-opening strategies because the TradingView menu is fragile.
- Before opening the watchlist menu, ensure the watchlist side panel is open and avoid using broad Watchlist aria/text selectors as the menu button; those can match the right-sidebar panel toggle.
- When `#overlap-manager-root` intercepts clicks, clear blocking overlays/dialogs before retrying the target button; prefer short click timeouts plus fallback strategies over adding long sleeps.
- Normal updates and alert-only recovery share a maximum of three `Connect` clicks per run across updater tabs. Reclaim only a signed-in TradingView chart on the verified dedicated Edge profile, using the visible `Session disconnected` dialog. Stop on login, OTP, CAPTCHA or access denial. For direct auto-fix actions, hold the monitor lock and persist the separate three-click incident limit as specified in `.github/codex/updater-autofix.md`.
- After deleting alerts, allow time for alert slots to be released before creating new alerts.
- Alert discovery should anchor on visible ticker elements and the nearest alert row, deduplicate identical DOM nodes, and log row diagnostics when selectors match. Current TradingView alert rows use a hashed `itemBody-*` class, so keep `[class*="itemBody"]` as a row fallback and verify the selected `Alerts` tab rather than assuming a ticker selector is complete. TradingView may return HTTP 200 for deletion while leaving the SPA row stale; if the count does not decrease, refresh the Alerts panel once before fallback and then verify the count again. Alert deletion succeeds only when the target ticker count decreases; same-name alerts are deleted one at a time and each `beforeCount`/`afterCount` is logged.
- Handle the "One alert to track an entire watchlist" promo dialog before continuing interactions. When it reports the watchlist-alert limit, rescan and delete stale managed `wl1_`/`wl2_` alerts in an updater-owned tab, verify the managed count is zero, then retry creation once; do not hide this state with unbounded backoff.
- TradingView Premium watchlists are capped at 500 symbols per list; the builder must generate files within that limit. The updater must fail with a clear error instead of trimming symbols silently.
- Before submitting a watchlist alert, verify that the alert condition dialog shows the configured `ALERT_CONDITION_NAME`; do not submit the default Price/Moving Up condition as a fallback.
- Check the alert indicator before replacing managed lists or alerts. Use a visible Indicators toolbar button and search inside its dialog; an indicator search error alone does not establish that login expired.
- Require `TRADINGVIEW_ALERT_WEBHOOK_URL` before deleting existing alerts/watchlists. Configure Webhook explicitly for every new alert and reopen the notification form to verify the enabled checkbox and exact URL before submitting; do not rely on TradingView remembering notification defaults. Keep the URL out of logs and committed files.

## Scope

- Prefer small, durable Playwright selector and state-handling fixes.
- Do not change secrets, credentials, account settings, or destructive production behavior in auto-fix work.
