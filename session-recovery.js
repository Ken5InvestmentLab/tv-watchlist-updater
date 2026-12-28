"use strict";

class SessionStop extends Error {}

function assertDedicatedEdge(endpoint, run = require("node:child_process").execFileSync) {
  if (endpoint !== "http://127.0.0.1:9223") {
    throw new SessionStop("専用Edgeの接続先を確認できません。");
  }
  const script = require("node:path").join(__dirname, "scripts", "assert-tradingview-edge.ps1");
  run("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", script], {
    windowsHide: true, timeout: 15000, stdio: "pipe",
  });
}

async function assertSignedInChart(page) {
  if (!/^https:\/\/(?:www|jp)\.tradingview\.com\/chart\//.test(page.url())) {
    throw new SessionStop("TradingViewのチャートを確認できません。");
  }
  const signedIn = page.locator('button[aria-label*="Logged in" i]:visible, button[aria-label*="ログイン中"]:visible');
  await signedIn.first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {
    throw new SessionStop("TradingViewのログインを確認できません。");
  });
  const body = await page.locator("body").innerText({ timeout: 5000 });
  const blocked = /access denied|forbidden|too many requests|verify you are human|captcha|one[- ]time password|\b(?:OTP|2FA)\b|two[- ]factor|verification code|security code|認証コード|確認コード|二段階|2段階|アクセス拒否|ログインしてください/i;
  if (blocked.test(body) ||
      await page.locator('input[type="password"]:visible, input[autocomplete="one-time-code"]:visible, iframe[src*="captcha" i]:visible').count()) {
    throw new SessionStop("TradingViewで認証要求またはアクセス制限を検知しました。");
  }
}

async function findDialog(page) {
  const dialog = page.locator('[role="dialog"]:visible, [data-dialog-name]:visible')
    .filter({ hasText: /Session\s+disconnected|account was accessed from another browser or device|only one active session/i })
    .first();
  return await dialog.isVisible() ? dialog : null;
}

// One budget for the lifetime of the updater, including any recovery tab.
function createSessionRecovery({ isOwned, limit = 3 }) {
  const max = Number.isSafeInteger(limit) ? Math.min(3, Math.max(0, limit)) : 0;
  let attempts = 0;
  return async function reconnect(page) {
    try {
      let dialog = await findDialog(page);
      if (!dialog) return false;
      while (dialog) {
        if (attempts >= max) throw new SessionStop("TradingViewの再接続回数が上限に達しました。");
        if (!isOwned(page)) throw new SessionStop("専用Edgeの管理タブ以外では再接続できません。");
        await assertSignedInChart(page);
        const button = dialog.getByRole("button", { name: /^Connect$/i });
        if (!(await button.isVisible())) throw new SessionStop("再接続用のConnectを確認できません。");
        attempts++;
        console.log(`[session] TradingView Connect (${attempts}/${max})`);
        await button.click({ timeout: 8000 });
        await page.waitForTimeout(2500);
        await assertSignedInChart(page);
        dialog = await findDialog(page);
      }
      await page.locator('button[data-name="open-indicators-dialog"]:visible, [data-name="chart"]:visible, canvas:visible')
        .first().waitFor({ state: "visible", timeout: 10000 });
      return true;
    } catch (error) {
      if (error instanceof SessionStop) throw error;
      throw new SessionStop("TradingViewの接続回復を確認できません。", { cause: error });
    }
  };
}

module.exports = { assertDedicatedEdge, assertSignedInChart, createSessionRecovery, SessionStop };
