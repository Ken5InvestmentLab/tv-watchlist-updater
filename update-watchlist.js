const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const { validateAlertWebhookUrl, configureAlertWebhook } = require("./alert-webhook");
const { countAlertText, hasAlertDeletionProgress, isExcludedAlertText } = require("./alert-delete-logic");
const { parseStorageState, seedCdpContextFromStorageState } = require("./storage-state");

// ==============================
// ENV
// ==============================
const TRADINGVIEW_STORAGE_STATE = process.env.TRADINGVIEW_STORAGE_STATE;
const TRADINGVIEW_USERNAME =
  process.env.TRADINGVIEW_USERNAME || process.env.TRADINGVIEW_EMAIL || "";
const TRADINGVIEW_PASSWORD = process.env.TRADINGVIEW_PASSWORD || "";

const WATCHLIST_1_URL = process.env.WATCHLIST_1_URL;
const WATCHLIST_2_URL = process.env.WATCHLIST_2_URL;

const WATCHLIST_1_PREFIX = process.env.WATCHLIST_1_NAME || "wl1";
const WATCHLIST_2_PREFIX = process.env.WATCHLIST_2_NAME || "wl2";

const DO_DELETE_ALERTS = (process.env.DO_DELETE_ALERTS || "true") === "true";
const DO_DELETE_WATCHLISTS = (process.env.DO_DELETE_WATCHLISTS || "true") === "true";
const DO_IMPORT_WATCHLISTS = (process.env.DO_IMPORT_WATCHLISTS || "true") === "true";
const DO_CREATE_WATCHLIST_ALERT = (process.env.DO_CREATE_WATCHLIST_ALERT || "true") === "true";

const ALERT_CONDITION_NAME =
  process.env.ALERT_CONDITION_NAME ||
  "天底極致 - 通常モード Alert用 (20, 2, 12, 75, 35, 0.18, 5, 2.5)";
const ALERT_TIMEFRAME_LABEL = process.env.ALERT_TIMEFRAME_LABEL || "4 時間";
const ALERT_WEBHOOK_URL = process.env.TRADINGVIEW_ALERT_WEBHOOK_URL || "";
const ALERT_INDICATOR_SCRIPT_NAME = process.env.ALERT_INDICATOR_SCRIPT_NAME || "天底極致 - 通常モード 4H Alert Core";
const TRADINGVIEW_CDP_URL = (process.env.TRADINGVIEW_CDP_URL || "").trim();

const NAV_TIMEOUT = 90000;
const STEP_TIMEOUT = 45000;
const NETWORK_IDLE_TIMEOUT_MS = Number(process.env.NETWORK_IDLE_TIMEOUT_MS || 12000);

const ALERT_SLOT_RELEASE_WAIT_MS = Number(process.env.ALERT_SLOT_RELEASE_WAIT_MS || 30000);
const TRADINGVIEW_WATCHLIST_SYMBOL_LIMIT = Number(process.env.TRADINGVIEW_WATCHLIST_SYMBOL_LIMIT || 500);
const TRADINGVIEW_SESSION_RECONNECT_MAX = Number(process.env.TRADINGVIEW_SESSION_RECONNECT_MAX || 3);
const ALERT_DELETE_PRIMARY_VERIFY_MS = Number(process.env.ALERT_DELETE_PRIMARY_VERIFY_MS || 4000);
const ALERT_DELETE_TOTAL_VERIFY_MS = Number(process.env.ALERT_DELETE_TOTAL_VERIFY_MS || 15000);
const ALERT_DELETE_POLL_MS = Number(process.env.ALERT_DELETE_POLL_MS || 750);
const UPDATER_TAB_MARKER = "tv-watchlist-updater-owned";
const UPDATER_RECOVERY_TAB_MARKER = "tv-watchlist-updater-recovery-owned";
const UPDATER_TAB_SCAN_TIMEOUT_MS = Number(process.env.UPDATER_TAB_SCAN_TIMEOUT_MS || 1500);
const UPDATER_TAB_CREATE_TIMEOUT_MS = Number(process.env.UPDATER_TAB_CREATE_TIMEOUT_MS || 15000);
const UPDATER_TAB_CLOSE_TIMEOUT_MS = Number(process.env.UPDATER_TAB_CLOSE_TIMEOUT_MS || 5000);
const OPEN_LIST_ROW_SELECTOR = 'div[data-role="list-item"][data-title]';

const WORKDIR = path.resolve(process.cwd(), "tmp");
const OUT1 = path.join(WORKDIR, "wl1.txt");
const OUT2 = path.join(WORKDIR, "wl2.txt");

let tradingViewLoginRefreshAttempted = false;
let tradingViewSessionReconnectCount = 0;
let alertsDebugDumped = false;

function validateLocalCdpUrl(value) {
  if (!value) return "";

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("TRADINGVIEW_CDP_URL must be a valid local HTTP URL");
  }

  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "::1"].includes(url.hostname)
  ) {
    throw new Error("TRADINGVIEW_CDP_URL must point to a local Edge debugging endpoint");
  }

  return url.toString().replace(/\/$/, "");
}

async function evaluateWithTimeout(page, callback, arg, timeoutMs) {
  let timer;
  const operation = Promise.resolve()
    .then(() => page.evaluate(callback, arg))
    .catch(() => false);

  return new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    operation.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

async function createPageWithTimeout(context, label) {
  let timer;
  const operation = Promise.resolve().then(() => context.newPage());

  return new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`[cdp] ${label} tab creation timed out after ${UPDATER_TAB_CREATE_TIMEOUT_MS}ms`));
    }, UPDATER_TAB_CREATE_TIMEOUT_MS);
    operation.then(
      (page) => {
        clearTimeout(timer);
        resolve(page);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function waitForNetworkIdleBestEffort(page, label) {
  try {
    await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_TIMEOUT_MS });
  } catch (error) {
    console.warn(
      `[navigation] networkidle wait skipped for ${label} after ${NETWORK_IDLE_TIMEOUT_MS}ms: ${error.message}`
    );
  }
}

async function markOwnedPage(page, marker, label) {
  const marked = await evaluateWithTimeout(
    page,
    (pageMarker) => {
      window.name = pageMarker;
      return window.name === pageMarker;
    },
    marker,
    UPDATER_TAB_SCAN_TIMEOUT_MS
  );

  if (marked === true) {
    console.log(`[cdp] marked ${label}-owned tab after navigation`);
  } else {
    console.warn(`[cdp] could not persist the ${label}-owned marker after navigation`);
  }
}

async function getOrCreateUpdaterPage(
  context,
  marker = UPDATER_TAB_MARKER,
  label = "updater"
) {
  const pages = context.pages();
  console.log(`[cdp] scanning ${pages.length} existing tabs for ${label}-owned marker`);

  for (let index = pages.length - 1; index >= 0; index--) {
    const candidate = pages[index];
    const owned = await evaluateWithTimeout(
      candidate,
      (candidateMarker) => window.name === candidateMarker,
      marker,
      UPDATER_TAB_SCAN_TIMEOUT_MS
    );

    if (owned === null) {
      let url = "";
      try {
        url = candidate.url();
      } catch { /* ignore an already-disconnected tab */ }
      console.warn(
        `[cdp] skipped an unresponsive tab while scanning ${label} tabs: index=${index} url=${JSON.stringify(url)}`
      );
    }

    if (!owned) continue;

    console.log(`[cdp] reusing the existing ${label}-owned tab`);
    return candidate;
  }

  const page = await createPageWithTimeout(context, label);
  await evaluateWithTimeout(
    page,
    (pageMarker) => {
      window.name = pageMarker;
      return true;
    },
    marker,
    UPDATER_TAB_SCAN_TIMEOUT_MS
  );
  console.log(`[cdp] created one ${label}-owned tab`);
  return page;
}

async function releaseUpdaterPage(page, browser, usesLocalEdge) {
  if (!usesLocalEdge) {
    if (browser) await browser.close().catch(() => { });
    return;
  }

  if (page) {
    const closePromise = page.close().catch(() => { });
    await Promise.race([
      closePromise,
      new Promise((resolve) => setTimeout(resolve, UPDATER_TAB_CLOSE_TIMEOUT_MS)),
    ]);
  }

  try {
    if (typeof browser?.disconnect === "function") browser.disconnect();
  } catch (error) {
    console.warn(`[cdp] disconnect failed: ${error.message}`);
  }
}

// ==============================
// Timestamp / Names (JST)
// ==============================
function getTimestampJst() {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const yyyy = jst.getUTCFullYear();
  const mm = String(jst.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(jst.getUTCDate()).padStart(2, "0");
  const hh = String(jst.getUTCHours()).padStart(2, "0");
  const mi = String(jst.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}${mm}${dd}_${hh}${mi}`;
}
const RUN_TS = getTimestampJst();
const WATCHLIST_1_FINAL_NAME = `${WATCHLIST_1_PREFIX}_${RUN_TS}`;
const WATCHLIST_2_FINAL_NAME = `${WATCHLIST_2_PREFIX}_${RUN_TS}`;

// ==============================
// Utils
// ==============================
function reqEnv(name, val) {
  if (!val) throw new Error(`Missing env: ${name}`);
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

async function downloadToFile(url, filePath, label = url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed ${res.status}: ${label} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(filePath, buf);
}

async function downloadOptionalToFile(url, filePath, label = url) {
  if (!url) {
    console.log(`Skip optional watchlist: ${label} (URL未設定)`);
    return false;
  }

  const res = await fetch(url);

  if (res.status === 404) {
    console.log(`Skip optional watchlist: ${label} (404)`);
    return false;
  }

  if (!res.ok) throw new Error(`Download failed ${res.status}: ${label} ${url}`);

  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(filePath, buf);
  return true;
}

async function safeScreenshot(page, label) {
  try {
    ensureDir(WORKDIR);
    const p = path.join(WORKDIR, `screenshot_${Date.now()}_${label}.png`);
    await page.screenshot({ path: p });
    console.log("Saved screenshot:", p);
  } catch (e) {
    console.log("Screenshot failed:", e?.message || e);
  }
}

async function safeClick(locator, options = {}) {
  try {
    const el = locator.first();
    await el.waitFor({ state: "visible", timeout: options.timeout || STEP_TIMEOUT });
    await el.scrollIntoViewIfNeeded().catch(() => { });
    await el.click(options);
    return true;
  } catch {
    return false;
  }
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isManagedListName(name, prefix) {
  if (!name) return false;
  return name === prefix || name.startsWith(`${prefix}_`);
}

async function firstVisible(locator, max = 30) {
  const count = Math.min(await locator.count().catch(() => 0), max);
  for (let i = 0; i < count; i++) {
    const el = locator.nth(i);
    if (await el.isVisible().catch(() => false)) return el;
  }
  return null;
}

async function findVisibleDeleteButtonWithin(scope, page = null) {
  const deleteBtnSelectors = [
    'button[data-name="remove-button"]',
    'button[data-name="delete-button"]',
    'button[data-qa-id="remove-button"]',
    '[data-qa-id="remove-button"]',
    '[data-name="remove-button"]',
    '[data-name="remove"]',
    '[data-name="delete"]',
    'button[aria-label*="削除"]',
    'button[aria-label*="Delete"]',
    'button[aria-label*="Remove"]',
    '[aria-label*="削除"]',
    '[aria-label*="Delete"]',
    '[aria-label*="Remove"]',
    '[class*="remove"]',
    '[class*="delete"]',
    'button:has([data-name*="trash"])',
    'button:has([class*="trash"])',
    'svg[class*="remove"]',
  ];

  for (const sel of deleteBtnSelectors) {
    const btn = scope.locator(sel).first();
    if (await btn.isVisible().catch(() => false)) return btn;
  }

  // scope に見つからない場合、親に近い階層でその行に紐づくかもしれない要素だけを限定的に探す
  // 以前の全体(page)からの取得は関係ないアラート削除ボタン等を拾うため削除
  return null;
}

// ==============================
// Base UI: Watchlist panel / menu (UI変更に強い版)
// ==============================

async function isLikelyWatchlistMenuButton(locator) {
  if (!(await locator.isVisible().catch(() => false))) return false;

  const dataName = await locator.getAttribute('data-name').catch(() => null);
  if (dataName === 'watchlists-button') return true;

  const box = await locator.boundingBox().catch(() => null);
  if (!box || box.width < 72) return false;

  const text = ((await locator.textContent().catch(() => "")) || "")
    .replace(/\s+/g, " ")
    .trim();
  const hasPopup = await locator.getAttribute('aria-haspopup').catch(() => null);
  const expanded = await locator.getAttribute('aria-expanded').catch(() => null);

  return text.length > 0 || !!hasPopup || !!expanded;
}

async function firstLikelyWatchlistMenuButton(locator, max = 20) {
  const count = Math.min(await locator.count().catch(() => 0), max);
  for (let i = 0; i < count; i++) {
    const candidate = locator.nth(i);
    if (await isLikelyWatchlistMenuButton(candidate)) return candidate;
  }
  return null;
}

async function getWatchlistButton(page) {
  // 1. data-name 属性（最も信頼できる - パネルが開いているときのみ表示）
  const dataNameBtn = await firstLikelyWatchlistMenuButton(page.locator('button[data-name="watchlists-button"]'));
  if (dataNameBtn) return dataNameBtn;

  // 2. ロール + テキスト
  const roleBtn = await firstLikelyWatchlistMenuButton(page.getByRole('button', { name: /ウォッチリスト|Watchlist/i }));
  if (roleBtn) return roleBtn;

  // 3. aria-label や title (部分一致)
  const attrBtn = await firstLikelyWatchlistMenuButton(page.locator('button[aria-label*="ウォッチリスト"], button[aria-label*="Watchlist"], button[title*="ウォッチリスト"], button[title*="Watchlist"]'));
  if (attrBtn) return attrBtn;

  // 4. data-tooltip (部分一致)
  const tooltipBtn = await firstLikelyWatchlistMenuButton(page.locator('button[data-tooltip*="ウォッチリスト"], button[data-tooltip*="Watchlist"]'));
  if (tooltipBtn) return tooltipBtn;

  // 5. 部分クラス名
  const classBtn = await firstLikelyWatchlistMenuButton(page.locator('button[class*="watchlist"], button[class*="Watchlist"]'));
  if (classBtn) return classBtn;

  // SVG フォールバックは廃止（マッチが広すぎてランダムなボタンを返すリスクがある）

  return null;
}

// ウォッチリストパネルのサイドバートグルボタンを取得（パネル開閉専用）
async function getWatchlistToggleButton(page) {
  const candidates = [
    // aria-label 部分一致（日本語・英語）
    page.locator('button[aria-label*="ウォッチリスト"]').first(),
    page.locator('button[aria-label*="Watchlist"]').first(),
    // data-tooltip 部分一致
    page.locator('button[data-tooltip*="ウォッチリスト"]').first(),
    page.locator('button[data-tooltip*="Watchlist"]').first(),
    // title 部分一致
    page.locator('button[title*="ウォッチリスト"]').first(),
    page.locator('button[title*="Watchlist"]').first(),
    // data-name による推測（TradingView UIバリエーション）
    page.locator('[data-name*="watchlist"]:not([data-name="watchlists-button"])').first(),
    // ロール + テキスト
    page.getByRole('button', { name: /ウォッチリスト|Watchlist/i }).first(),
  ];

  for (const c of candidates) {
    if (await c.isVisible().catch(() => false)) return c;
  }
  return null;
}

async function waitForMenuOpen(page, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    // 既存のチェック
    const menu = await getVisibleWatchlistMenuRoot(page);
    if (menu) return menu;

    // 新たに追加：任意の絶対位置にある div で、メニューらしいテキストを含むもの
    const anyFloat = page.locator('body > div:not([style*="display: none"])').filter({ hasText: /リストにアラート|Open list|Upload list/i }).first();
    if (await anyFloat.isVisible().catch(() => false)) return anyFloat;

    await page.waitForTimeout(300);
  }
  return null;
}

async function waitForWatchlistMenuVisible(page, menuSelector, menuInnerSelector, timeout = 2500) {
  try {
    await page.waitForSelector(menuSelector, { state: 'visible', timeout });
    await page.waitForSelector(menuInnerSelector, { state: 'visible', timeout: 1000 }).catch(() => { });
    return true;
  } catch { }

  return !!(await waitForMenuOpen(page, timeout).catch(() => null));
}

async function findMenuItemByRole(page, nameRegex) {
  // role="menuitem" かつテキストが一致
  const item = page.getByRole('menuitem', { name: nameRegex }).first();
  if (await item.isVisible().catch(() => false)) return item;

  // フォールバック: 任意のロール + テキスト
  const anyRole = page.locator('[role="menuitem"], [role="option"], [role="row"]').filter({ hasText: nameRegex }).first();
  if (await anyRole.isVisible().catch(() => false)) return anyRole;

  return null;
}

async function getSessionDisconnectedDialog(page) {
  const dialogs = page.locator('[role="dialog"]');
  const count = Math.min(await dialogs.count().catch(() => 0), 10);

  for (let i = 0; i < count; i++) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible().catch(() => false))) continue;

    const text = ((await dialog.textContent().catch(() => "")) || "").replace(/\s+/g, " ").trim();
    if (/Session disconnected|account was accessed from another browser or device|only one active session/i.test(text)) {
      return dialog;
    }
  }

  return null;
}

async function reconnectTradingViewSessionIfNeeded(page) {
  const dialog = await getSessionDisconnectedDialog(page);
  if (!dialog) return false;

  tradingViewSessionReconnectCount += 1;
  const text = ((await dialog.textContent().catch(() => "")) || "").replace(/\s+/g, " ").trim();
  console.warn(
    `[session] TradingView session disconnected (${tradingViewSessionReconnectCount}/${TRADINGVIEW_SESSION_RECONNECT_MAX}): ${text.slice(0, 300)}`
  );
  await safeScreenshot(page, `session_disconnected_${tradingViewSessionReconnectCount}`);

  if (tradingViewSessionReconnectCount > TRADINGVIEW_SESSION_RECONNECT_MAX) {
    throw new Error(
      `TradingView session disconnected more than ${TRADINGVIEW_SESSION_RECONNECT_MAX} times. Avoid using the same TradingView account on another device while the updater is running.`
    );
  }

  const connectBtn = dialog.getByRole('button', { name: /^Connect$/i }).first();
  if (!(await connectBtn.isVisible().catch(() => false))) {
    throw new Error("TradingView session disconnected, but the Connect button was not found.");
  }

  await connectBtn.click({ force: true, timeout: 8000 });
  await page.waitForTimeout(2500);

  if (await getSessionDisconnectedDialog(page)) {
    throw new Error("TradingView session reconnect was attempted, but the Session disconnected dialog is still visible.");
  }

  console.log("[session] TradingView session reconnected via Connect.");
  return true;
}

async function handleUnexpectedDialogs(page) {
  if (await reconnectTradingViewSessionIfNeeded(page)) {
    return true;
  }
  // Change interval ダイアログ
  if (await isChangeIntervalDialogOpen(page)) {
    await fill4HInChangeIntervalDialog(page);
    return true;
  }
  // オファー / フラッシュセール ポップアップ
  if (await isOfferPopupVisible(page)) {
    await closeOfferPopup(page);
    return true;
  }
  // ウォッチリストのプロモーション
  if (await isWatchlistPromoDialogVisible(page)) {
    await closeWatchlistPromoDialog(page);
    return true;
  }
  // その他「OK」だけで閉じるエラーダイアログ
  const dialogs = page.locator('[role="dialog"]');
  const dialogCount = Math.min(await dialogs.count().catch(() => 0), 10);
  for (let i = 0; i < dialogCount; i++) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible().catch(() => false))) continue;
    // The Open list chooser also has a Close button. Keep it open for the pending selection.
    if (await dialog.locator(OPEN_LIST_ROW_SELECTOR).first().isVisible().catch(() => false)) continue;

    const errorOk = dialog.getByRole('button', { name: /^(OK|閉じる|Close)$/i }).first();
    if (await errorOk.isVisible().catch(() => false)) {
      await errorOk.click({ force: true, timeout: 5000 });
      return true;
    }
  }
  return false;
}

async function debugDump(page, label) {
  const dump = {
    label,
    url: page.url(),
    buttons: await page.locator('button').evaluateAll(btns => btns.slice(0, 20).map(b => ({
      text: b.innerText?.slice(0, 50),
      ariaLabel: b.getAttribute('aria-label'),
      role: b.getAttribute('role'),
      visible: b.offsetParent !== null
    }))),
    watchlistButton: await getWatchlistButton(page) ? 'exists' : 'missing'
  };
  fs.writeFileSync(path.join(WORKDIR, `debug_${label}.json`), JSON.stringify(dump, null, 2));
}

async function getWatchlistMenuTrigger(page) {
  const watchlistBtn = await getWatchlistButton(page);
  if (!watchlistBtn) return null;

  // 1. 現在のウォッチリスト名のテキストをクリック（最も安定）
  const currentName = await getCurrentWatchlistTitle(page);
  if (currentName) {
    const nameElement = watchlistBtn.locator(`text=${currentName}`).first();
    if (await nameElement.isVisible().catch(() => false)) {
      console.log(`[trigger] using watchlist name text: "${currentName}"`);
      return nameElement;
    }
  }

  // 2. 従来の矢印探索
  const arrowSelectors = [
    '[class*="arrow"]',
    'svg',
    'span[role="img"]',
    'text=/[▼⌄↓]/',
    '> :last-child',
  ];
  for (const sel of arrowSelectors) {
    const el = watchlistBtn.locator(sel).first();
    if (await el.count().catch(() => 0) && await el.isVisible().catch(() => false)) {
      console.log(`[trigger] using arrow selector: ${sel}`);
      return el;
    }
  }

  // 3. ボタン内の全ての可視子要素を順に試す（最終手段）
  const allChildren = watchlistBtn.locator('*');
  const childCount = Math.min(await allChildren.count().catch(() => 0), 30);
  for (let i = 0; i < childCount; i++) {
    const child = allChildren.nth(i);
    if (await child.isVisible().catch(() => false)) {
      console.log(`[trigger] using child element #${i}`);
      return child;
    }
  }

  // 4. どうしてもダメならボタン全体
  console.log(`[trigger] falling back to whole button`);
  return watchlistBtn;
}

async function getCurrentWatchlistTitle(page) {
  const btn = await getWatchlistButton(page);
  if (!btn) return "";

  // aria-label から抽出
  const ariaLabel = await btn.getAttribute('aria-label');
  if (ariaLabel) {
    const match = ariaLabel.match(/(w[al]?[12]?_\d{8}_\d{4})/);
    if (match) return match[1];
  }

  // ボタン内の特定クラス
  const nameSelectors = [
    '[class*="watchlistName"]',
    '[class*="name"]',
    '[data-role="watchlist-name"]',
    'span[class*="title"]'
  ];
  for (const sel of nameSelectors) {
    const el = btn.locator(sel).first();
    if (await el.isVisible().catch(() => false)) {
      const text = await el.textContent();
      if (text && text.trim()) {
        const match = text.trim().match(/(w[al]?[12]?_\d{8}_\d{4})/);
        if (match) return match[1];
        return text.trim();
      }
    }
  }

  // ボタン全体のテキストから抽出
  const fullText = await btn.evaluate(el => el.innerText || el.textContent || "");
  const match = fullText.match(/(w[al]?[12]?_\d{8}_\d{4})/);
  if (match) return match[1];

  // 従来のトークン分割（フォールバック）
  const tokens = fullText.split(/\s+/).filter(t => t && !t.match(/[▼⌄↓▶›»]/));
  return tokens[0] || "";
}

// パネルが開いているか（複数の方法で判定）
async function isWatchlistPanelReady(page) {
  // 方法1: パネル内のドロップダウンボタン（最も確実）
  const dropdownBtn = page.locator('button[data-name="watchlists-button"]').first();
  if (await dropdownBtn.isVisible().catch(() => false)) return true;

  // 方法2: サイドバートグルボタンの aria-pressed 属性
  const toggleBtn = await getWatchlistToggleButton(page);
  if (toggleBtn) {
    const pressed = await toggleBtn.getAttribute('aria-pressed');
    if (pressed === 'true') return true;
  }

  // 方法3: パネル内の具体的な要素（より特定性の高いセレクタを優先）
  const panelIndicators = [
    'div[data-name="watchlist-list"]',
    '[data-widget-type="watchlist"]',
    '[data-name="watchlist-widget"]',
  ];

  for (const sel of panelIndicators) {
    if (await page.locator(sel).first().isVisible().catch(() => false)) {
      return true;
    }
  }

  return false;
}

// ウォッチリストパネルを開く（閉じている場合のみ）
async function openWatchlistPanel(page) {
  if (await isWatchlistPanelReady(page)) return;

  // パネル開閉専用のトグルボタンを使用（パネル内のドロップダウンと混同しない）
  const toggleBtn = await getWatchlistToggleButton(page);
  if (!toggleBtn) {
    await safeScreenshot(page, "watchlist_button_not_found");
    throw new Error("ウォッチリストパネルのトグルボタンが見つかりません");
  }

  await toggleBtn.click({ force: true });
  await page.waitForTimeout(1000);

  // ポーリングでパネルの表示を確認（最大8秒）
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await isWatchlistPanelReady(page)) return;
    await page.waitForTimeout(400);
  }

  throw new Error("ウォッチリストパネルが開きませんでした");
}

async function ensureWatchlistPanelOpen(page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await handleUnexpectedDialogs(page);
    if (await isWatchlistPanelReady(page)) return;

    // 余計なメニューを閉じてからリトライ
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);

    await openWatchlistPanel(page);

    if (await isWatchlistPanelReady(page)) return;

    console.log(`パネルオープンリトライ ${attempt + 1}/3`);
  }

  await safeScreenshot(page, "watchlist_panel_not_open");
  throw new Error("ウォッチリストパネルを開けませんでした");
}

// ページ準備完了待機（複数セレクタで待つ）
async function waitForTradingViewReady(page) {
  const selectors = [
    'button[aria-label*="ウォッチリスト"]',
    'button[aria-label*="Watchlist"]',
    '[data-name="chart"]',
    'canvas',
  ];

  let found = false;
  for (const sel of selectors) {
    if (await page.locator(sel).first().isVisible({ timeout: 5000 }).catch(() => false)) {
      found = true;
      break;
    }
  }

  if (!found) {
    await safeScreenshot(page, "tradingview_not_ready");
    throw new Error("TradingViewのUIが読み込まれませんでした");
  }

  // ウォッチリストのトグルボタンが表示されるのを待つ（サイドバーボタン）
  const toggleBtn = await getWatchlistToggleButton(page);
  if (!toggleBtn) {
    await safeScreenshot(page, "watchlist_button_missing");
    throw new Error("ウォッチリストボタンが見つかりません（タイムアウト）");
  }

  await page.waitForTimeout(2000);
}

async function clickBestEffort(locator, timeout = 8000) {
  try {
    await locator.scrollIntoViewIfNeeded().catch(() => { });
    await locator.click({ force: true, timeout });
    return true;
  } catch { }
  try {
    await locator.dispatchEvent('click');
    return true;
  } catch { }
  try {
    // ネイティブな mousedown + mouseup を発火
    await locator.evaluate(el => {
      const evtDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window });
      const evtUp = new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window });
      el.dispatchEvent(evtDown);
      el.dispatchEvent(evtUp);
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    });
    return true;
  } catch { }
  return false;
}

async function closeAnyMenu(page) {
  await page.keyboard.press("Escape").catch(() => { });
  await page.waitForTimeout(200);
  await page.keyboard.press("Escape").catch(() => { });
  await page.waitForTimeout(250);
}

async function getClickInterceptorInfo(page, locator) {
  return await locator.evaluate(el => {
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;

    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    if (!hit || hit === el || el.contains(hit)) return null;

    const parts = [];
    let node = hit;
    for (let i = 0; node && node !== document.body && i < 4; i++) {
      let label = node.tagName ? node.tagName.toLowerCase() : 'node';
      if (node.id) label += `#${node.id}`;
      const role = node.getAttribute && node.getAttribute('role');
      if (role) label += `[role="${role}"]`;
      const dataQa = node.getAttribute && node.getAttribute('data-qa-id');
      if (dataQa) label += `[data-qa-id="${dataQa}"]`;
      const cls = typeof node.className === 'string' ? node.className.trim().split(/\s+/).slice(0, 3).join('.') : '';
      if (cls) label += `.${cls}`;
      parts.push(label);
      node = node.parentElement;
    }

    const text = (hit.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return { path: parts.join(' <- '), text };
  }).catch(() => null);
}

async function dismissWatchlistClickInterceptors(page, button) {
  await handleUnexpectedDialogs(page).catch(() => false);

  let interceptor = await getClickInterceptorInfo(page, button);
  if (!interceptor) return false;

  console.warn(`[menu] watchlist button click is blocked by: ${interceptor.path} ${interceptor.text ? `text="${interceptor.text}"` : ''}`);

  const closeSelectors = [
    '#overlap-manager-root button[data-qa-id="close"]',
    '#overlap-manager-root button[aria-label="Close"]',
    '#overlap-manager-root button[aria-label="閉じる"]',
    '#overlap-manager-root [role="button"][aria-label="Close"]',
    '#overlap-manager-root [role="button"][aria-label="閉じる"]',
    '#overlap-manager-root [role="dialog"] button[class*="close" i]',
    '#overlap-manager-root [class*="closeButton"]',
    '#overlap-manager-root button:has(svg path[d*="1.5 1.5 21 21"])',
    'button[data-qa-id="close"]',
    '[role="dialog"] button[aria-label="Close"]',
    '[role="dialog"] button[aria-label="閉じる"]',
  ];

  for (const sel of closeSelectors) {
    const candidate = await firstVisible(page.locator(sel), 10);
    if (!candidate) continue;

    if (await clickBestEffort(candidate, 3000)) {
      await page.waitForTimeout(700);
      interceptor = await getClickInterceptorInfo(page, button);
      if (!interceptor) {
        console.log(`[menu] blocking overlay dismissed via ${sel}`);
        return true;
      }
    }
  }

  for (let i = 0; i < 2; i++) {
    await page.keyboard.press("Escape").catch(() => { });
    await page.waitForTimeout(500);
    interceptor = await getClickInterceptorInfo(page, button);
    if (!interceptor) {
      console.log("[menu] blocking overlay dismissed via Escape");
      return true;
    }
  }

  await page.mouse.click(10, 10).catch(() => { });
  await page.waitForTimeout(700);
  interceptor = await getClickInterceptorInfo(page, button);
  if (!interceptor) {
    console.log("[menu] blocking overlay dismissed via backdrop click");
    return true;
  }

  console.warn(`[menu] blocking overlay is still present: ${interceptor.path}`);
  return false;
}

async function getVisibleWatchlistMenuRoot(page) {
  const menuKeywords = /リストに(高度な)?アラートを追加|リストを開く|リストをアップロード|Open list|Upload list|Add( advanced)? alert/i;

  const selectors = [
    '[role="menu"]',
    '[role="listbox"]',
    'div[data-name="menu-inner"]',
    'div[class*="menu"]',
    'div[class*="dropdown"]',
    'div[class*="popup"]',
  ];

  for (const sel of selectors) {
    const roots = page.locator(sel);
    const count = await roots.count();
    for (let i = 0; i < count; i++) {
      const root = roots.nth(i);
      if (!(await root.isVisible())) continue;
      const text = await root.textContent();
      if (menuKeywords.test(text)) return root;
      // メニュー項目が2つ以上あるか
      const itemCount = await root.locator('[role="menuitem"], [data-role="menuitem"]').count();
      if (itemCount >= 2) return root;
    }
  }
  return null;
}

// ==============================
// Menu item helpers
// ==============================
async function findMenuItemByText(page, re) {
  const root =
    (await getVisibleWatchlistMenuRoot(page)) ||
    (await firstVisible(page.locator('[role="menu"], div[data-name="menu-inner"], div[class*="menu"]'), 20));

  if (!root) return null;

  const candidates = [
    root.locator('[role="menuitem"]').filter({ hasText: re }),
    root.locator('[data-role="menuitem"]').filter({ hasText: re }),
    root.locator('button').filter({ hasText: re }),
    root.locator('div').filter({ hasText: re }),
    root.locator('span').filter({ hasText: re }),
  ];

  for (const c of candidates) {
    const el = await firstVisible(c, 50);
    if (el) {
      const clickableAncestor = el
        .locator('xpath=ancestor-or-self::*[@role="menuitem" or @data-role="menuitem" or self::button or @tabindex][1]')
        .first();

      if (await clickableAncestor.count().catch(() => 0)) {
        if (await clickableAncestor.isVisible().catch(() => false)) return clickableAncestor;
      }
      return el;
    }
  }

  return null;
}

async function clickMenuItemByText(page, re) {
  // まず role ベースで探す
  let item = await findMenuItemByRole(page, re);
  if (!item) {
    // 従来の findMenuItemByText をフォールバック
    item = await findMenuItemByText(page, re);
  }
  if (!item) {
    await safeScreenshot(page, "menu_item_not_found");
    throw new Error(`メニュー項目が見つかりませんでした: ${re}`);
  }

  const ok = await clickBestEffort(item, 8000);
  if (!ok) {
    await safeScreenshot(page, "menu_item_click_failed");
    throw new Error(`メニュー項目をクリックできませんでした: ${re}`);
  }

  await page.waitForTimeout(900);
}

// ==============================
// Open list dialog / switch list
// ==============================
async function openListOpenDialog(page) {
  const listAnyRow = page.locator(OPEN_LIST_ROW_SELECTOR).first();
  if (await listAnyRow.isVisible().catch(() => false)) return;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const opened = await openWatchlistMenuHard(page, 8);
    if (!opened) throw new Error("ウォッチリストメニューが開けませんでした");

    // The menu container appears before its items finish rendering. Wait for the
    // actual action, then let Playwright wait for stability instead of forcing a click.
    const openItem = page.locator('[data-role="menuitem"], [role="menuitem"], [role="row"][aria-label]')
      .filter({ hasText: /リストを開く|Open list/i }).first();
    await openItem.click({ timeout: 10000 });

    if (await listAnyRow.waitFor({ state: 'visible', timeout: 10000 }).then(() => true, () => false)) {
      return;
    }
    console.warn(`[watchlist] Open list did not reveal titled rows (attempt ${attempt}/2)`);
  }

  await safeScreenshot(page, "open_list_dialog_not_visible");
  throw new Error("『リストを開く…』後、一覧が表示されませんでした");
}

async function closeOpenListDialogIfVisible(page) {
  const closeBtn = page.locator('button[data-qa-id="close"]').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await safeClick(closeBtn, { timeout: 5000, force: true });
    await page.waitForTimeout(600);
    return true;
  }
  return false;
}

async function getWatchlistNameElement(page, listName) {
  const btn = await getWatchlistButton(page);
  if (!btn) return null;

  // ボタン内のすべての要素から、テキストが listName と一致するものを探す（部分一致でも可）
  const allElements = btn.locator('*');
  const count = await allElements.count();
  for (let i = 0; i < count; i++) {
    const el = allElements.nth(i);
    const text = await el.textContent();
    if (text && text.trim() === listName) {
      return el;
    }
  }
  // 見つからなければ、テキストを含む任意の要素を返す（フォールバック）
  return btn.locator(`:has-text("${listName}")`).first();
}

async function switchWatchlistTo(page, listName) {
  console.log("Switching watchlist to:", listName);

  await handleUnexpectedDialogs(page);

  // 既に目的のリストか確認
  const current = await getCurrentWatchlistTitle(page);
  if (current === listName) {
    console.log(`Already on watchlist: ${listName}`);
    return;
  }

  // リスト一覧を開く（新しいUIではメニュー内に直接表示）
  await openListOpenDialog(page);

  // リスト一覧の中から目的のリストをクリック
  const selectors = [
    `div[data-role="list-item"][data-title="${listName}"]`,
    `[role="menuitem"]:has-text("${listName}")`,
    `[data-qa-id="menu-inner"] [class*="item-"]:has-text("${listName}")`,
    `div[data-role="list-item"]:has-text("${listName}")`
  ];

  let row = null;
  for (const sel of selectors) {
    const r = page.locator(sel).first();
    if (await r.isVisible().catch(() => false)) {
      row = r;
      break;
    }
  }

  if (!row) {
    await safeScreenshot(page, `watchlist_not_found_in_list_${listName}`);
    throw new Error(`リスト一覧に "${listName}" が見つかりません`);
  }

  await handleUnexpectedDialogs(page);
  await row.click({ force: true, timeout: 8000 });

  // ダイアログやメニューを閉じる
  await closeOpenListDialogIfVisible(page).catch(() => { });
  await closeAnyMenu(page);
  await page.waitForTimeout(1500);

  // 切り替え確認（最大20秒）
  let ok = false;
  for (let i = 0; i < 20; i++) {
    await handleUnexpectedDialogs(page).catch(() => false);
    const cur = await getCurrentWatchlistTitle(page);
    console.log(`[switch] current="${cur}", target="${listName}"`);
    if (cur === listName || cur.includes(listName)) {
      ok = true;
      console.log("Watchlist switched successfully:", cur);
      break;
    }
    await page.waitForTimeout(1000);
  }

  if (!ok) {
    await safeScreenshot(page, `watchlist_switch_failed_${listName}`);
    throw new Error(`ウォッチリスト切替確認失敗: ${listName}`);
  }
}

async function assertWatchlistExists(page, listName) {
  await openListOpenDialog(page);

  let found = false;
  for (let i = 0; i < 15; i++) {
    const row = page.locator(`div[data-role="list-item"][data-title="${listName}"]`).first();
    if (await row.isVisible().catch(() => false)) {
      found = true;
      break;
    }
    await page.waitForTimeout(800);
  }

  await closeOpenListDialogIfVisible(page).catch(() => { });
  await closeAnyMenu(page);

  if (!found) {
    await safeScreenshot(page, `watchlist_not_found_${listName}`);
    throw new Error(`アップロード後のウォッチリスト確認に失敗しました: ${listName}`);
  }
}

// ==============================
// Delete watchlists
// ==============================
async function deleteManagedWatchlistsByPrefix(page, prefix, options = {}) {
  const protectedNames = new Set(options.protectedNames || []);
  console.log(`[delete] "${prefix}" で始まるウォッチリストを削除します...`);

  for (let round = 0; round < 80; round++) {
    // 毎ラウンド、ダイアログを閉じてから「メニュー → リストを開く」手順で再オープン
    // （削除後に TradingView が管理対象リストをアクティブにするため、
    //   毎回の再オープンで非管理対象へ切り替えてからゴミ箱を出す必要がある）
    await closeOpenListDialogIfVisible(page).catch(() => {});
    await openListOpenDialog(page);

    const rows = page.locator(OPEN_LIST_ROW_SELECTOR);
    const count = await rows.count().catch(() => 0);
    console.log(`[delete] Dialog rows found (round ${round}): ${count}`);

    // 削除対象の有無と、切り替え先となる非管理対象ウォッチリスト名を収集
    let targetFound = false;
    let nonManagedTitle = null;

    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      const dataTitle = ((await row.getAttribute("data-title").catch(() => "")) || "").trim();
      if (!dataTitle) continue;

      if (isManagedListName(dataTitle, prefix) && !protectedNames.has(dataTitle)) {
        targetFound = true;
      } else if (!nonManagedTitle) {
        nonManagedTitle = dataTitle;
      }
    }

    if (!targetFound) {
      console.log(`[delete] 対象なし: "${prefix}"`);
      await closeOpenListDialogIfVisible(page).catch(() => {});
      await closeAnyMenu(page);
      return;
    }

    if (!nonManagedTitle) {
      // 非管理対象がない = 管理対象しか存在しない（最後の1つは TradingView が削除を許可しない）
      console.log(`[delete] 警告: 非管理対象ウォッチリストが見つからないため "${prefix}" の削除をスキップします。`);
      await closeOpenListDialogIfVisible(page).catch(() => {});
      await closeAnyMenu(page);
      return;
    }

    // ダイアログを閉じてから switchWatchlistTo で確実に非管理対象へ切り替える。
    // （ダイアログが開いたままのクリックでは active が変わらない場合があるため）
    await closeOpenListDialogIfVisible(page).catch(() => {});
    await closeAnyMenu(page);

    const currentTitle = await getCurrentWatchlistTitle(page).catch(() => "");
    if (currentTitle !== nonManagedTitle) {
      console.log(`[delete] "${nonManagedTitle}" に切り替えて管理対象をアクティブ解除...`);
      await switchWatchlistTo(page, nonManagedTitle);
    } else {
      console.log(`[delete] "${nonManagedTitle}" は既にアクティブ。`);
    }

    // ダイアログを再オープン（管理対象が非アクティブ → ゴミ箱アイコンが表示される）
    await openListOpenDialog(page);

    // ダイアログ内の行を再取得して削除対象を探す
    const rows2 = page.locator(OPEN_LIST_ROW_SELECTOR);
    const count2 = await rows2.count().catch(() => 0);

    let deleted = false;
    for (let i = 0; i < count2; i++) {
      const row = rows2.nth(i);
      const dataTitle = ((await row.getAttribute("data-title").catch(() => "")) || "").trim();
      if (!isManagedListName(dataTitle, prefix) || protectedNames.has(dataTitle)) continue;

      console.log(`[delete] "${dataTitle}" を削除中... (row index ${i})`);

      await row.scrollIntoViewIfNeeded().catch(() => {});
      await row.hover({ force: true }).catch(() => {});
      await page.waitForTimeout(800);

      const deleteBtn = await findVisibleDeleteButtonWithin(row);
      if (!deleteBtn) {
        console.log(`[delete] row ${i} に削除ボタンなし。次の行を試します...`);
        continue;
      }

      await deleteBtn.click({ force: true });
      await page.waitForTimeout(500);
      await confirmTradingViewDialog(page);
      await page.waitForTimeout(1200);
      deleted = true;
      break;
    }

    if (!deleted) {
      await safeScreenshot(page, `delete_btn_not_found_${prefix}`);
      throw new Error(`削除ボタン（ゴミ箱）が全行で見つかりませんでした: ${prefix}`);
    }
  }

  throw new Error(`削除ループが上限に達しました: ${prefix}`);
}

async function confirmTradingViewDialog(page) {
  console.log("[dialog] 確認ダイアログを待機中...");

  // 最大 5 秒間、ダイアログの出現を待つ
  let dialog = null;
  for (let i = 0; i < 10; i++) {
    const candidates = [
      page.locator('[role="dialog"]:has-text("Delete this watchlist")'),
      page.locator('[role="dialog"]:has-text("ウォッチリストを削除")'),
      page.locator('[role="dialog"]:has-text("permanently delete")'),
      page.locator('[data-qa-id="yes-btn"]').locator('xpath=ancestor::*[@role="dialog"][1]'),
      page.locator('button[data-qa-id="yes-btn"]').locator('xpath=ancestor::div[contains(@class,"dialog")][1]'),
    ];

    for (const sel of candidates) {
      const d = sel.first();
      if (await d.isVisible().catch(() => false)) {
        dialog = d;
        break;
      }
    }
    if (dialog) break;
    await page.waitForTimeout(500);
  }

  if (!dialog) {
    console.log("[dialog] 確認ダイアログが見つかりませんでした（既に閉じているか不要）");
    return;
  }

  // 確認ボタンを探す (優先順位付き)
  const confirmSelectors = [
    dialog.locator('button[data-qa-id="yes-btn"]'),
    dialog.locator('button:has-text("Delete")'),
    dialog.locator('button:has-text("削除")'),
    dialog.locator('button:has-text("Yes")'),
    dialog.locator('button[data-name="yes"]'),
    dialog.locator('button.red-D4RPB3ZC'), // クラス名の一部を指定
  ];

  let clicked = false;
  for (const btnLocator of confirmSelectors) {
    const btn = btnLocator.first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ force: true });
      console.log("[dialog] 削除を承認しました。");
      clicked = true;
      break;
    }
  }

  if (!clicked) {
    // デバッグ用にダイアログ内のボタンを出力
    const allButtons = await dialog.locator('button').all();
    const buttonTexts = await Promise.all(allButtons.map(async (b) => {
      return {
        text: await b.textContent().catch(() => ''),
        dataQa: await b.getAttribute('data-qa-id').catch(() => ''),
        className: await b.getAttribute('class').catch(() => ''),
      };
    }));
    console.log("[dialog] ボタン一覧:", JSON.stringify(buttonTexts, null, 2));
    console.warn("[dialog] 確認ボタンが見つかりません。Esc で閉じます。");
    await page.keyboard.press("Escape");
  }

  // ダイアログが消えるのを少し待つ
  await page.waitForTimeout(1000);
}

async function confirmTradingViewAlertDeletionDialog(page) {
  console.log("[dialog] アラート削除確認ダイアログを待機中...");

  let dialog = null;
  for (let i = 0; i < 10; i++) {
    const candidates = [
      page.locator('[data-name="confirm-dialog"]'),
      page.locator('[data-qa-id="ui-lib-PopupDialog"]'),
      page.locator('[class*="dialog"]'),
    ];

    for (const candidate of candidates) {
      const count = Math.min(await candidate.count().catch(() => 0), 10);
      for (let j = 0; j < count; j++) {
        const current = candidate.nth(j);
        if (!(await current.isVisible().catch(() => false))) continue;
        const text = ((await current.textContent().catch(() => "")) || "").replace(/\s+/g, " ").trim();
        if (/Delete watchlist alert|watchlist.*alert|アラート.*削除|alert.*delete/i.test(text)) {
          dialog = current;
          break;
        }
      }
      if (dialog) break;
    }
    if (dialog) break;
    await page.waitForTimeout(500);
  }

  if (!dialog) {
    console.log("[dialog] アラート削除確認ダイアログが見つかりませんでした");
    return false;
  }

  const confirmSelectors = [
    dialog.locator('button[data-qa-id="yes-btn"]'),
    dialog.locator('button[name="yes"]'),
    dialog.getByRole("button", { name: /^Delete$|^削除$/i }),
  ];

  for (const candidate of confirmSelectors) {
    const button = candidate.first();
    if (!(await button.isVisible().catch(() => false))) continue;
    await button.click({ force: true });
    console.log("[dialog] アラート削除を承認しました。");
    await dialog.waitFor({ state: "hidden", timeout: 5000 }).catch(() => { });
    return true;
  }

  console.warn("[dialog] アラート削除確認ボタンが見つかりませんでした");
  return false;
}

// ==============================
// Import watchlist
// ==============================
function parseWatchlistSymbolsForUpload(content) {
  return content
    .replace(/^\uFEFF/, "")
    .split(/[\s,;]+/)
    .map(symbol => symbol.trim())
    .filter(Boolean);
}

function makeUploadCopyWithDesiredName(srcPath, desiredName, maxSymbols = TRADINGVIEW_WATCHLIST_SYMBOL_LIMIT) {
  ensureDir(WORKDIR);
  const dstPath = path.join(WORKDIR, `${desiredName}.txt`);
  const originalContent = fs.readFileSync(srcPath, "utf8");
  const symbols = parseWatchlistSymbolsForUpload(originalContent);

  if (maxSymbols > 0 && symbols.length > maxSymbols) {
    throw new Error(
      `[watchlist-upload] ${desiredName}: source file has ${symbols.length} symbols, above the TradingView limit ${maxSymbols}. Rebuild watchlists in the builder; updater must not trim symbols silently.`
    );
  }

  console.log(`[watchlist-upload] ${desiredName}: ${symbols.length} symbols`);
  fs.writeFileSync(dstPath, originalContent, "utf8");
  return dstPath;
}

async function clickUploadList(page) {
  await clickMenuItemByText(page, /リストをアップロード|Upload list/i);
}

async function recoverLoginFromWatchlistUploadBlocker(page) {
  if (!(await isWatchlistPromoLoginStateVisible(page)) && !(await isTradingViewLoginRequired(page))) {
    return false;
  }

  const blockerText = (await getWatchlistPromoDialogText(page)).replace(/\s+/g, " ").slice(0, 500);
  console.warn(`[login] Watchlist upload is blocked by login/plan state: ${blockerText}`);
  await safeScreenshot(page, "watchlist_upload_login_required");
  await closeWatchlistPromoDialog(page).catch(() => false);
  await loginToTradingView(page, "watchlist upload requires signed-in plan", { force: true });
  return true;
}

async function uploadWatchlistPathViaMenu(page, uploadPath, options = {}) {
  console.log("Uploading file:", uploadPath);
  console.log("File exists:", fs.existsSync(uploadPath));
  console.log("File size:", fs.statSync(uploadPath).size);

  await closeOpenListDialogIfVisible(page).catch(() => { });
  await closeAnyMenu(page);
  await page.waitForTimeout(400);

  const opened = await openWatchlistMenuHard(page, 8);
  if (!opened) throw new Error("ウォッチリストメニューが開けませんでした（アップロード前）");

  const chooserPromise = page.waitForEvent("filechooser", { timeout: 12000 }).catch(() => null);
  const inputPromise = page
    .locator('input[type="file"]')
    .first()
    .waitFor({ state: "attached", timeout: 12000 })
    .then(() => true)
    .catch(() => false);

  await clickUploadList(page);

  const [chooser, hasInput] = await Promise.all([chooserPromise, inputPromise]);

  if (chooser) {
    await chooser.setFiles(uploadPath);
    console.log("setFiles done:", uploadPath);
  } else if (hasInput) {
    const input = page.locator('input[type="file"]').first();
    await input.setInputFiles(uploadPath);
    console.log("setInputFiles done:", uploadPath);
  } else {
    if (options.allowLoginRetry !== false && await recoverLoginFromWatchlistUploadBlocker(page)) {
      await uploadWatchlistPathViaMenu(page, uploadPath, { allowLoginRetry: false });
      return;
    }

    await safeScreenshot(page, "file_input_and_filechooser_not_found");
    throw new Error("input[type=file] も filechooser も取得できませんでした");
  }
}

async function importWatchlistFromFile(page, filePath, desiredName) {
  const uploadPath = makeUploadCopyWithDesiredName(filePath, desiredName);
  await uploadWatchlistPathViaMenu(page, uploadPath);

  await page.waitForTimeout(2500);

  if (await isWatchlistUploadLimitDialogVisible(page)) {
    const limitText = await getWatchlistUploadLimitDialogText(page);
    console.warn(`[watchlist-upload] TradingView upload limit dialog: ${limitText}`);
    await safeScreenshot(page, `watchlist_upload_limit_${desiredName}`);
    await closeWatchlistPromoDialog(page).catch(() => false);
    throw new Error(
      `TradingView rejected watchlist upload because it exceeds the symbol limit: ${desiredName}. Rebuild watchlists in the builder instead of trimming in updater.`
    );
  }

  await safeScreenshot(page, `after_upload_${desiredName}`);
}

// ==============================
// Alerts
// ==============================
async function firstVisibleClickable(locator, max = 40) {
  const count = Math.min(await locator.count().catch(() => 0), max);

  for (let i = 0; i < count; i++) {
    const el = locator.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;

    const clickable = el
      .locator(
        'xpath=ancestor-or-self::*[self::button or @role="button" or @tabindex or contains(@class,"button")][1]'
      )
      .first();

    if (await clickable.isVisible().catch(() => false)) return clickable;
    return el;
  }

  return null;
}

async function describeLocator(locator) {
  try {
    return await locator.evaluate((el) => ({
      tag: el.tagName,
      text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120),
      ariaLabel: el.getAttribute("aria-label"),
      dataName: el.getAttribute("data-name"),
      dataTooltip: el.getAttribute("data-tooltip"),
      title: el.getAttribute("title"),
      className:
        typeof el.className === "string"
          ? el.className.slice(0, 160)
          : String(el.className || ""),
    }));
  } catch {
    return null;
  }
}

async function findAlertsPanelToggle(page) {
  const attrSelector = [
    'button[data-name="alerts"]',
    'button[data-name="alerts-button"]',
    'button[data-name="alerts-widget-button"]',
    'button[data-qa-id="alerts-button"]',
    '[role="button"][data-name="alerts"]',

    'button[aria-label*="Alerts" i]',
    'button[aria-label*="アラート"]',
    '[role="button"][aria-label*="Alerts" i]',
    '[role="button"][aria-label*="アラート"]',

    'button[data-tooltip*="Alerts" i]',
    'button[data-tooltip*="アラート"]',
    '[role="button"][data-tooltip*="Alerts" i]',
    '[role="button"][data-tooltip*="アラート"]',

    'button[title*="Alerts" i]',
    'button[title*="アラート"]',
    '[role="button"][title*="Alerts" i]',
    '[role="button"][title*="アラート"]',

    'button[data-name*="alert" i]',
    '[role="button"][data-name*="alert" i]',
    '[data-name*="alert" i]',
    '[data-qa-id*="alert" i]',
  ].join(", ");

  const direct = await firstVisibleClickable(page.locator(attrSelector), 80);
  if (direct) return direct;

  const textCandidates = [
    page.getByRole("button", { name: /Alerts|アラート/i }),
    page.locator('[role="tab"]').filter({ hasText: /^Alerts$|^アラート$/i }),
    page
      .locator('button, [role="button"], [tabindex]')
      .filter({ hasText: /^Alerts$|^アラート$/i }),
  ];

  for (const candidate of textCandidates) {
    const el = await firstVisibleClickable(candidate, 40);
    if (el) return el;
  }

  return null;
}

async function closeCreateAlertDialogIfVisible(page) {
  const title = page.getByText(/Create alert on|アラートを作成/i).first();
  const visible = await title.isVisible().catch(() => false);
  if (!visible) return false;

  const closeBtn = page.locator('[role="dialog"] button[aria-label="Close"], [role="dialog"] button[aria-label="閉じる"]').first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await clickBestEffort(closeBtn, 4000);
    await page.waitForTimeout(600);
    return true;
  }

  await page.keyboard.press("Escape").catch(() => { });
  await page.waitForTimeout(600);
  return true;
}

async function firstVisibleLocatorFrom(candidates) {
  for (const candidate of candidates) {
    if (await candidate.isVisible().catch(() => false)) return candidate;
  }
  return null;
}

async function waitForFirstVisibleLocator(candidates, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const found = await firstVisibleLocatorFrom(candidates);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

async function clickFirstVisibleLocator(candidates, timeout = 5000) {
  const found = await firstVisibleLocatorFrom(candidates);
  if (!found) return false;
  return await safeClick(found, { timeout, force: true });
}

async function isTradingViewLoginRequired(page) {
  if (/signin|sign-in|accounts\.tradingview\.com/i.test(page.url())) return true;

  const loginMarkers = [
    page.getByRole("button", { name: /^Sign in$|^Log in$|^ログイン$|^サインイン$/i }).first(),
    page.getByRole("link", { name: /^Sign in$|^Log in$|^ログイン$|^サインイン$/i }).first(),
    page.locator('a[href*="signin"], a[href*="sign-in"]').first(),
    page.locator('button[data-name*="signin" i], [role="button"][data-name*="signin" i]').first(),
    page.getByText(/After sign in|After login|サインイン後|ログイン後/i).first(),
    page.getByText(/Sign in to TradingView|Log in to TradingView|TradingViewにログイン|ログインしてください/i).first(),
  ];

  return !!(await firstVisibleLocatorFrom(loginMarkers));
}

async function isTradingViewInteractiveChallengeVisible(page) {
  const bodyText = await page.locator("body").textContent().catch(() => "");
  return /two-factor|2-factor|2FA|verification code|security code|captcha|reCAPTCHA|認証コード|確認コード|2段階|二段階|CAPTCHA/i.test(bodyText || "");
}

async function openTradingViewLoginForm(page, force = false) {
  await closeAnyMenu(page).catch(() => { });
  await closeCreateAlertDialogIfVisible(page).catch(() => { });
  await closeWatchlistPromoDialog(page).catch(() => false);

  if (!force) {
    const clicked = await clickFirstVisibleLocator(
      [
        page.getByRole("button", { name: /^Sign in$|^Log in$|^ログイン$|^サインイン$/i }).first(),
        page.getByRole("link", { name: /^Sign in$|^Log in$|^ログイン$|^サインイン$/i }).first(),
        page.locator('a[href*="signin"], a[href*="sign-in"]').first(),
      ],
      5000
    );
    if (clicked) {
      await page.waitForTimeout(1200);
    }
  }

  if (force || !(await waitForFirstVisibleLocator(tradingViewUsernameInputs(page), 1500))) {
    await page.goto("https://www.tradingview.com/#signin", { waitUntil: "domcontentloaded" });
    await waitForNetworkIdleBestEffort(page, "TradingView sign-in");
    await page.waitForTimeout(1500);
  }

  await clickFirstVisibleLocator(
    [
      page.getByRole("button", { name: /^Email$|^メール$|メールアドレス/i }).first(),
      page.getByRole("link", { name: /^Email$|^メール$|メールアドレス/i }).first(),
      page.locator('button:has-text("Email"), [role="button"]:has-text("Email")').first(),
      page.locator('button:has-text("メール"), [role="button"]:has-text("メール")').first(),
    ],
    4000
  );
  await page.waitForTimeout(800);
}

function tradingViewUsernameInputs(page) {
  return [
    page.locator('input[name="username"]').first(),
    page.locator('input[name="email"]').first(),
    page.locator('input[name="id_username"]').first(),
    page.locator('input[autocomplete="username"]').first(),
    page.locator('input[type="email"]').first(),
    page.locator('input[placeholder*="Email" i]').first(),
    page.locator('input[placeholder*="Username" i]').first(),
    page.locator('input[placeholder*="メール"]').first(),
    page.locator('input[placeholder*="ユーザー"]').first(),
  ];
}

function tradingViewPasswordInputs(page) {
  return [
    page.locator('input[name="password"]').first(),
    page.locator('input[name="id_password"]').first(),
    page.locator('input[autocomplete="current-password"]').first(),
    page.locator('input[type="password"]').first(),
    page.locator('input[placeholder*="Password" i]').first(),
    page.locator('input[placeholder*="パスワード"]').first(),
  ];
}

async function loginToTradingView(page, reason = "login required", options = {}) {
  if (!TRADINGVIEW_USERNAME || !TRADINGVIEW_PASSWORD) {
    await safeScreenshot(page, "tradingview_login_credentials_missing");
    throw new Error(
      "TradingView のログイン状態が切れています。自動ログインには GitHub Secrets の TRADINGVIEW_USERNAME または TRADINGVIEW_EMAIL と TRADINGVIEW_PASSWORD が必要です。未設定の場合は node save-storage-state.js で TRADINGVIEW_STORAGE_STATE を更新してください。"
    );
  }

  console.log(`[login] TradingView login required: ${reason}`);
  await openTradingViewLoginForm(page, !!options.force);

  const usernameInput = await waitForFirstVisibleLocator(tradingViewUsernameInputs(page), 12000);
  if (!usernameInput) {
    await safeScreenshot(page, "tradingview_login_username_input_not_found");
    throw new Error("TradingView のログイン入力欄が見つかりませんでした。UI変更、2FA、または手動ログインが必要な可能性があります。");
  }

  await usernameInput.fill(TRADINGVIEW_USERNAME);
  await page.waitForTimeout(400);

  let passwordInput = await waitForFirstVisibleLocator(tradingViewPasswordInputs(page), 2500);
  if (!passwordInput) {
    await clickFirstVisibleLocator(
      [
        page.getByRole("button", { name: /^Next$|^Continue$|^続行$|^次へ$/i }).first(),
        page.locator('button[type="submit"]').first(),
      ],
      5000
    );
    passwordInput = await waitForFirstVisibleLocator(tradingViewPasswordInputs(page), 12000);
  }

  if (!passwordInput) {
    await safeScreenshot(page, "tradingview_login_password_input_not_found");
    throw new Error("TradingView のパスワード入力欄が見つかりませんでした。UI変更、2FA、または手動ログインが必要な可能性があります。");
  }

  await passwordInput.fill(TRADINGVIEW_PASSWORD);
  await page.waitForTimeout(300);
  await passwordInput.press("Enter").catch(() => { });
  await page.waitForTimeout(3500);

  if (await isTradingViewLoginRequired(page)) {
    await clickFirstVisibleLocator(
      [
        page.getByRole("button", { name: /^Sign in$|^Log in$|^ログイン$|^サインイン$|^Continue$|^続行$/i }).first(),
        page.locator('button[type="submit"]').first(),
      ],
      5000
    );
    await page.waitForTimeout(5000);
  }

  if (await isTradingViewInteractiveChallengeVisible(page)) {
    await safeScreenshot(page, "tradingview_login_interactive_challenge");
    throw new Error("TradingView ログインで 2FA/CAPTCHA などの対話認証が必要です。手動ログイン後に storage state を更新してください。");
  }

  if (await isTradingViewLoginRequired(page)) {
    await safeScreenshot(page, "tradingview_login_failed");
    throw new Error("TradingView の自動ログインに失敗しました。認証情報、2FA、または手動 storage state 更新を確認してください。");
  }

  await page.goto("https://www.tradingview.com/chart/", { waitUntil: "domcontentloaded" });
  await waitForNetworkIdleBestEffort(page, "TradingView chart after login");
  await waitForTradingViewReady(page);
  await markOwnedPage(page, UPDATER_TAB_MARKER, "updater");
  tradingViewLoginRefreshAttempted = true;
  console.log("[login] TradingView login completed.");
}

async function ensureTradingViewLoggedIn(page) {
  if (!(await isTradingViewLoginRequired(page))) return false;
  await loginToTradingView(page, "login prompt detected");
  return true;
}

async function isAlertsTabSelected(page) {
  const selectedAlertsTab = page
    .locator('[role="tab"][aria-selected="true"]')
    .filter({ hasText: /^Alerts$|^アラート$/i })
    .first();

  return await selectedAlertsTab.isVisible().catch(() => false);
}

async function logAlertsDebugState(page, label = "scan") {
  const state = await page.evaluate(() => {
    const isVisible = (el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const clean = (value, max = 180) => (value || "").replace(/\s+/g, " ").trim().slice(0, max);
    const uniqueVisible = (selector) => new Set(
      Array.from(document.querySelectorAll(selector)).filter(isVisible)
    );
    const rowSelectors = [
      '[data-name="alert-item"]',
      '[data-role="alert-item"]',
      '[data-qa-id*="alert-item"]',
      '[class*="itemBody"]',
    ];
    const rowNodes = new Set();
    for (const selector of rowSelectors) {
      for (const node of document.querySelectorAll(selector)) {
        if (isVisible(node)) rowNodes.add(node);
      }
    }

    const panel = document.querySelector(".widgetbar-widget-alerts") ||
      document.querySelector('[data-qa-id="alerts-widget-header-tabs"]')?.closest(".widgetbar-widget");
    const selectedTab = Array.from(document.querySelectorAll('[role="tab"][aria-selected="true"]'))
      .find((tab) => isVisible(tab) && /^(Alerts|アラート)$/i.test(clean(tab.textContent, 80)));
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [data-role="dialog"]'))
      .filter(isVisible)
      .map((dialog) => clean(dialog.textContent, 260));
    const candidateSelectors = [
      '[data-name*="alert"]',
      '[data-qa-id*="alert"]',
      '[role="tab"]',
      '[role="tabpanel"]',
      '[role="row"]',
      '[role="listitem"]',
    ];
    const candidates = [];
    const seen = new Set();
    for (const selector of candidateSelectors) {
      for (const element of document.querySelectorAll(selector)) {
        if (seen.has(element)) continue;
        seen.add(element);
        candidates.push({
          selector,
          tag: element.tagName,
          dataName: element.getAttribute("data-name"),
          dataQaId: element.getAttribute("data-qa-id"),
          role: element.getAttribute("role"),
          ariaLabel: element.getAttribute("aria-label"),
          visible: isVisible(element),
          text: clean(element.textContent),
        });
        if (candidates.length >= 100) break;
      }
      if (candidates.length >= 100) break;
    }

    return {
      panelOpen: Boolean(panel && isVisible(panel)),
      activeTab: selectedTab ? clean(selectedTab.textContent, 80) : "",
      alertItemCount: rowNodes.size,
      alertTickerCount: uniqueVisible('[data-name="alert-item-ticker"], [data-qa-id*="alert-item-ticker"]').size,
      bodyPreview: clean(document.body?.innerText, 500),
      panelPreview: panel ? clean(panel.innerText, 700) : "",
      dialogPreview: dialogs.slice(-3),
      candidates,
    };
  }).catch((error) => ({ error: error?.message || String(error) }));

  if (state.error) {
    console.warn(`[alerts-debug] label=${label} failed: ${state.error}`);
    return state;
  }

  console.log(
    `[alerts-debug] panelOpen=${state.panelOpen} activeTab=${JSON.stringify(state.activeTab)} alertItemCount=${state.alertItemCount} alertTickerCount=${state.alertTickerCount}`
  );
  console.log(`[alerts-debug] textPreview=${JSON.stringify({ body: state.bodyPreview, panel: state.panelPreview, dialogs: state.dialogPreview })}`);
  console.log(`[alerts-debug] candidates=${JSON.stringify(state.candidates)}`);
  return state;
}

async function isAlertsEmptyStateVisible(page) {
  const emptyText = page
    .getByText(
      /Alerts notify you instantly|Create one to get started|No alerts|No alerts created|アラートがありません|アラートはありません|アラートなし/i
    )
    .first();
  if (await emptyText.isVisible().catch(() => false)) return true;

  const createAlertButton = page
    .getByRole("button", { name: /^Create alert$|^アラートを作成$|^アラート作成$/i })
    .first();
  return (await isAlertsTabSelected(page)) && (await createAlertButton.isVisible().catch(() => false));
}

async function isAlertsContentReady(page) {
  const markers = [
    page.locator('[data-name="alert-item-ticker"]').first(),
    page.locator('[data-name="alerts-manager"]').first(),
    page.locator('[data-name="alerts-list"]').first(),
    page.locator('[data-qa-id="alerts-list"]').first(),
    page.locator('[data-name="alerts-list-wrapper"], [data-qa-id="alerts-list-wrapper"]').first(),
    page.locator('[data-qa-id="alerts-widget-header-tabs"]').first(),
    page.locator('div[class*="widgetbar-widget-alerts"]').first(),
    page.locator('[data-name="alert-item"], [data-role="alert-item"], [data-qa-id*="alert-item"]').first(),
    page.locator('[class*="itemBody"]').first(),
    page
      .getByText(
        /No alerts|No alerts created|アラートがありません|アラートはありません|アラートなし/i
      )
      .first(),
  ];

  for (const marker of markers) {
    if (await marker.isVisible().catch(() => false)) return true;
  }

  if (await isAlertsEmptyStateVisible(page)) return true;

  return false;
}

async function isAlertsSidebarOpen(page) {
  if (await isAlertsContentReady(page)) return true;

  if (await isAlertsTabSelected(page)) return true;

  return false;
}

async function openAlertsPanel(page) {
  for (let attempt = 0; attempt < 6; attempt++) {
    await closeAnyMenu(page);
    await closeCreateAlertDialogIfVisible(page);

    const toggle = await findAlertsPanelToggle(page);
    if (toggle) {
      const meta = await describeLocator(toggle);
      if (meta) {
        console.log("alerts toggle candidate:", JSON.stringify(meta));
      }

      const clicked = await clickBestEffort(toggle, 8000);
      if (clicked) {
        await page.waitForTimeout(1500);
        await closeCreateAlertDialogIfVisible(page);
        if (await isAlertsSidebarOpen(page)) {
          return;
        }
      }
    } else {
      console.log(`alerts toggle not found. retry=${attempt + 1}`);
    }

    const alertTab = await firstVisibleClickable(
      page
        .locator('[role="tab"], button, [role="button"], [tabindex]')
        .filter({ hasText: /^Alerts$|^アラート$/i }),
      30
    );

    if (alertTab) {
      const meta = await describeLocator(alertTab);
      if (meta) {
        console.log("alerts tab fallback:", JSON.stringify(meta));
      }

      const clicked = await clickBestEffort(alertTab, 8000);
      if (clicked) {
        await page.waitForTimeout(1500);
        if (await isAlertsSidebarOpen(page)) {
          return;
        }
      }
    }

    if (attempt === 2) {
      console.log("alerts panel still not opening. refreshing page once...");
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitForNetworkIdleBestEffort(page, "Alerts panel retry");
      await page.waitForTimeout(4000);
    } else {
      await page.waitForTimeout(1000);
    }
  }

  await safeScreenshot(page, "alerts_sidebar_not_opened");
  throw new Error("アラートサイドバーを開けませんでした");
}

async function ensureAlertsPanelOpen(page) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!(await isAlertsSidebarOpen(page))) {
      await openAlertsPanel(page);
    }

    // 「Log」タブを掴んでしまうケース対策：毎回 Alerts タブを明示的に押す
    const forceAlertsTabCandidates = [
      page.locator('[role="tab"]').filter({ hasText: /^Alerts$|^アラート$/i }).first(),
      page.locator('button').filter({ hasText: /^Alerts$|^アラート$/i }).first(),
      page.locator('[data-name*="alert"][role="tab"]').filter({ hasText: /Alerts|アラート/i }).first(),
    ];
    for (const tab of forceAlertsTabCandidates) {
      if (await tab.isVisible().catch(() => false)) {
        await safeClick(tab, { timeout: 4000, force: true });
        await page.waitForTimeout(500);
        break;
      }
    }

    const alertsTabCandidates = [
      page.getByRole("tab", { name: /^Alerts$|^アラート$/i }).first(),
      page.locator('[role="tab"]').filter({ hasText: /^Alerts$|^アラート$/i }).first(),
      page
        .locator('button, [role="button"], [tabindex]')
        .filter({ hasText: /^Alerts$|^アラート$/i })
        .first(),
    ];

    for (const tab of alertsTabCandidates) {
      if (await tab.isVisible().catch(() => false)) {
        await safeClick(tab, { timeout: 5000, force: true });
        await page.waitForTimeout(1000);
        break;
      }
    }

    if (await isAlertsTabSelected(page) && await isAlertsContentReady(page)) {
      return;
    }

    console.log(
      `alerts panel not ready yet. panelOpen=${await isAlertsSidebarOpen(page)} alertsTabSelected=${await isAlertsTabSelected(page)} retry=${attempt + 1}`
    );
    await closeAnyMenu(page);
    await page.waitForTimeout(800);
  }

  await safeScreenshot(page, "alerts_list_not_visible");
  throw new Error("アラート一覧タブを表示できませんでした");
}

async function getAllAlertTickerTexts(page) {
  await ensureAlertsPanelOpen(page);

  if (!alertsDebugDumped) {
    await logAlertsDebugState(page, "initial");
    alertsDebugDumped = true;
  }

  const rows = await getVisibleAlertRows(page);
  const arr = [];
  for (const row of rows) {
    const txt = await getAlertTickerFromRow(row);
    if (txt) arr.push(txt);
  }

  console.log("Detected alert ticker count:", arr.length);
  console.log(`[alerts] visible ticker texts: ${JSON.stringify(arr)}`);
  return arr;
}

async function getAlertDomNodeKey(row) {
  return row.evaluate((el) => {
    const path = [];
    let node = el;
    while (node && node.nodeType === 1) {
      let index = 1;
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        index += 1;
      }
      path.unshift(`${node.tagName.toLowerCase()}:${index}`);
      node = node.parentElement;
    }
    return path.join("/");
  }).catch(() => "");
}

async function dedupeVisibleAlertRows(rows, source) {
  const unique = [];
  const seen = new Set();
  const diagnostics = [];

  for (const row of rows) {
    const key = await getAlertDomNodeKey(row);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    unique.push(row);

    const meta = await row.evaluate((el) => ({
      tag: el.tagName,
      dataName: el.getAttribute("data-name"),
      dataRole: el.getAttribute("data-role"),
      dataQaId: el.getAttribute("data-qa-id"),
      className: typeof el.className === "string" ? el.className.slice(0, 120) : "",
    })).catch(() => null);
    if (meta) diagnostics.push({ key, ...meta });
  }

  console.log(
    `[alerts] row source=${source} raw=${rows.length} unique=${unique.length} duplicateNodes=${rows.length - unique.length}`
  );
  if (diagnostics.length) {
    console.log(`[alerts] row diagnostics: ${JSON.stringify(diagnostics.slice(0, 20))}`);
  }
  return unique;
}

async function getVisibleAlertRows(page) {
  const rowSelectors = [
    '[data-name="alert-item"]',
    '[data-role="alert-item"]',
    '[data-qa-id*="alert-item"]',
    '[data-name*="alert-row"]',
    '[class*="itemBody"]',
    '[class*="alertItem"]',
    '[class*="alert-row"]',
    '[class*="itemRow"]',
    '[class*="itemRow"][class*="alert"]',
  ];

  // The ticker node is the most specific and stable anchor. Starting from a
  // broad alert container can make a parent row read the first child's ticker,
  // which is how wl1 and wl2 were previously reported as the same alert.
  const tickerItems = page.locator('[data-name="alert-item-ticker"], [data-qa-id*="alert-item-ticker"]');
  const tickerCount = Math.min(await tickerItems.count().catch(() => 0), 300);
  const tickerRows = [];
  for (let i = 0; i < tickerCount; i++) {
    const ticker = tickerItems.nth(i);
    if (!(await ticker.isVisible().catch(() => false))) continue;

    const row = ticker.locator(
      'xpath=ancestor-or-self::*[(@data-name="alerts-log-item" or @data-name="alert-item" or @data-role="alert-item" or contains(@data-qa-id,"alert-item") or contains(@class,"itemBody") or contains(@class,"alertItem") or contains(@class,"alert-row") or contains(@class,"itemRow")) and not(@data-name="alert-item-ticker" or contains(@data-qa-id,"alert-item-ticker"))][1]'
    ).first();
    if (await row.isVisible().catch(() => false)) tickerRows.push(row);
  }

  if (tickerRows.length > 0) {
    return dedupeVisibleAlertRows(tickerRows, `ticker-ancestor:${tickerCount}`);
  }

  for (const sel of rowSelectors) {
    const rows = page.locator(sel);
    const count = Math.min(await rows.count().catch(() => 0), 300);
    if (!count) continue;

    const visible = [];
    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      if (await row.isVisible().catch(() => false)) visible.push(row);
    }
    if (visible.length > 0) return dedupeVisibleAlertRows(visible, sel);
  }

  return [];
}

async function getAlertActionRow(row) {
  const candidates = [
    row.locator('xpath=ancestor-or-self::*[(@data-name="alerts-log-item" or @data-name="alert-item" or @data-role="alert-item" or contains(@data-qa-id,"alert-item") or contains(@class,"itemBody")) and not(@data-name="alert-item-ticker" or contains(@data-qa-id,"alert-item-ticker"))][1]').first(),
    row.locator('xpath=ancestor-or-self::*[contains(@class,"itemRow") or contains(@class,"alert-row") or contains(@class,"itemBody")][1]').first(),
    row,
  ];

  for (const c of candidates) {
    if (await c.isVisible().catch(() => false)) return c;
  }

  return row;
}


async function getAlertTickerFromRow(row) {
  return row.evaluate((el) => {
    const selector = '[data-name="alert-item-ticker"], [data-qa-id*="alert-item-ticker"]';
    const ticker = el.matches(selector) ? el : el.querySelector(selector);
    return (ticker?.textContent || "").trim();
  }).catch(() => "");
}

async function getManagedAlertTickerTexts(page, prefixes, options = {}) {
  const all = await getAllAlertTickerTexts(page);
  const excludedTexts = options.excludeTexts || [];
  return all.filter((txt) =>
    !isExcludedAlertText(txt, excludedTexts) &&
    prefixes.some((p) => txt.startsWith(`${p}_`) || txt.startsWith(`${p},`) || txt === p)
  );
}

async function assertNoManagedAlertsRemain(page, prefixes, options = {}) {
  const remain = await getManagedAlertTickerTexts(page, prefixes, options);
  if (remain.length > 0) {
    await safeScreenshot(page, "managed_alerts_remain");
    throw new Error(`既存アラート削除後も管理対象アラートが残っています: ${remain.join(", ")}`);
  }
}

async function findVisibleAlertDeleteButtonWithin(scope) {
  const selectors = [
    '[data-name="alert-delete-button"]',
    'button[aria-label="Delete alert"]',
    'button[aria-label="Delete"]',
    'button[aria-label="削除"]',
    '[data-name="remove-button"]',
    '[data-qa-id="remove-button"]',
    '[aria-label*="Delete" i]',
    '[aria-label*="削除"]',
    '[class*="delete"]',
    '[class*="remove"]',
    '[class*="trash"]',
  ];

  for (const selector of selectors) {
    const button = scope.locator(selector).first();
    if (await button.isVisible().catch(() => false)) return button;
  }
  return null;
}

async function clickAlertDeleteButton(page, row) {
  await row.scrollIntoViewIfNeeded().catch(() => {});
  await row.hover({ force: true }).catch(() => {});
  await page.waitForTimeout(250);

  const button = await findVisibleAlertDeleteButtonWithin(row);
  if (!button) return false;

  if (await safeClick(button, { timeout: 4000 })) {
    console.log("✅ アラート削除ボタンをPlaywrightでクリックしました");
    return true;
  }
  if (await safeClick(button, { timeout: 4000, force: true })) {
    console.log("✅ アラート削除ボタンをPlaywright force clickしました");
    return true;
  }
  return false;
}

async function clickAlertDeleteButtonViaDom(page, row) {
  const rowHandle = await row.elementHandle().catch(() => null);
  if (!rowHandle) return false;

  return page.evaluate((row) => {
    const selectors = [
      '[data-name="alert-delete-button"]',
      'button[aria-label="Delete alert"]',
      'button[aria-label="Delete"]',
      'button[aria-label="削除"]',
      '[data-name="remove-button"]',
      '[data-qa-id="remove-button"]',
      '[aria-label*="Delete" i]',
      '[aria-label*="削除"]',
      '[class*="delete"]',
      '[class*="remove"]',
      '[class*="trash"]',
    ];
    const findButton = () => selectors
      .map((selector) => row.querySelector(selector))
      .find((button) => button && typeof button.click === "function");

    let button = findButton();
    if (!button) {
      row.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      button = findButton();
    }
    if (!button) return false;
    button.click();
    return true;
  }, rowHandle);
}

async function clickAlertDeleteFallback(page, row) {
  console.log("⚠️ Playwright削除操作で件数が減らないため、右クリックメニューへfallbackします");
  await row.hover({ force: true }).catch(() => {});
  const box = await row.boundingBox().catch(() => null);
  if (!box) return false;

  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: "right" });
  await page.waitForTimeout(500);

  const menuItem = page.locator([
    '[role="menuitem"]:has-text("削除")',
    '[role="menuitem"]:has-text("Delete")',
    '[role="menuitem"]:has-text("Remove")',
    '[data-role="menuitem"]:has-text("削除")',
    '[data-role="menuitem"]:has-text("Delete")',
    '[data-role="menuitem"]:has-text("Remove")',
  ].join(", ")).first();

  if (await menuItem.isVisible().catch(() => false)) {
    if (await safeClick(menuItem, { timeout: 4000, force: true })) {
      console.log("✅ 右クリックメニューから削除しました (Playwright)");
      await page.waitForTimeout(400);
      await confirmTradingViewAlertDeletionDialog(page).catch(() => {});
      return true;
    }
  }

  const domMenuDeleted = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll(
      '[role="menuitem"], [data-role="menuitem"], div[class*="menu"] div[class*="item"]'
    ));
    const deleteItem = items.find((item) =>
      /削除|Delete|Remove|Stop|停止/i.test(item.textContent || "") ||
      (item.getAttribute("data-name") || "").includes("remove")
    );
    if (!deleteItem || typeof deleteItem.click !== "function") return false;
    deleteItem.click();
    return true;
  }).catch(() => false);

  if (domMenuDeleted) {
    console.log("✅ 右クリックメニューから削除しました (DOM fallback)");
    await page.waitForTimeout(400);
    await confirmTradingViewAlertDeletionDialog(page).catch(() => {});
    return true;
  }

  console.log("❌ 右クリックメニューにも削除項目なし。Deleteキーを試行します");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
  await page.keyboard.press("Delete").catch(() => {});
  await page.waitForTimeout(400);
  await confirmTradingViewAlertDeletionDialog(page).catch(() => {});
  return true;
}

async function refreshAlertsPanelForVerification(
  page,
  marker = UPDATER_TAB_MARKER,
  label = "updater"
) {
  console.log("[alert-delete] count unchanged; refreshing TradingView Alerts panel once");
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForNetworkIdleBestEffort(page, "Alerts verification refresh");
  await waitForTradingViewReady(page);
  await markOwnedPage(page, marker, label);
  await ensureAlertsPanelOpen(page);
  console.log("[alert-delete] Alerts panel refresh completed");
}

async function waitForAlertDeletionProgress(page, prefixes, targetText, beforeCount, row, rowHandle, timeoutMs, options = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastAfterCount = beforeCount;

  while (Date.now() <= deadline) {
    const afterAlerts = await getManagedAlertTickerTexts(page, prefixes, options);
    lastAfterCount = countAlertText(afterAlerts, targetText);
    const rowAttached = rowHandle
      ? await rowHandle.evaluate((el) => el.isConnected).catch(() => false)
      : await row.evaluate((el) => el.isConnected).catch(() => false);
    console.log(
      `[alert-delete] target: ${targetText} beforeCount: ${beforeCount} afterCount: ${lastAfterCount} rowAttached: ${rowAttached}`
    );

    if (hasAlertDeletionProgress(beforeCount, lastAfterCount)) {
      return { success: true, afterCount: lastAfterCount, rowAttached };
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await page.waitForTimeout(Math.min(ALERT_DELETE_POLL_MS, remainingMs));
  }

  const rowAttached = rowHandle
    ? await rowHandle.evaluate((el) => el.isConnected).catch(() => false)
    : await row.evaluate((el) => el.isConnected).catch(() => false);
  return { success: false, afterCount: lastAfterCount, rowAttached };
}

async function deleteManagedAlerts(page, prefixes, options = {}) {
  await ensureAlertsPanelOpen(page);
  const excludeTexts = options.excludeTexts || [];
  let deletedCount = 0;

  for (let round = 0; round < 200; round++) {
    const currentAlerts = await getManagedAlertTickerTexts(page, prefixes, { excludeTexts });
    if (currentAlerts.length === 0) {
      console.log("No more managed alerts.");
      return deletedCount;
    }

    const targetText = currentAlerts[0];
    const beforeCount = countAlertText(currentAlerts, targetText);
    console.log(`[alert-delete] target: ${targetText} beforeCount: ${beforeCount}`);

    const rows = await getVisibleAlertRows(page);
    let targetRow = null;
    for (const row of rows) {
      if ((await getAlertTickerFromRow(row)) === targetText) {
        targetRow = row;
        break;
      }
    }
    if (!targetRow) {
      console.warn(`[alert-delete] target row not found: ${targetText}; retrying`);
      await page.waitForTimeout(ALERT_DELETE_POLL_MS);
      continue;
    }
    let actionRow = await getAlertActionRow(targetRow);
    let targetRowHandle = await actionRow.elementHandle().catch(() => null);

    let clicked = await clickAlertDeleteButton(page, actionRow);
    if (!clicked) {
      clicked = await clickAlertDeleteButtonViaDom(page, actionRow);
      if (clicked) console.log("✅ アラート削除ボタンをDOM click fallbackでクリックしました");
    }
    if (clicked) {
      await page.waitForTimeout(500);
      await confirmTradingViewAlertDeletionDialog(page).catch(() => {});
    }

    let result = await waitForAlertDeletionProgress(
      page,
      prefixes,
      targetText,
      beforeCount,
      actionRow,
      targetRowHandle,
      clicked ? ALERT_DELETE_PRIMARY_VERIFY_MS : 0,
      { excludeTexts }
    );

    if (!result.success) {
      try {
        await refreshAlertsPanelForVerification(
          page,
          options.pageMarker || UPDATER_TAB_MARKER,
          options.pageLabel || "updater"
        );
        const refreshedAlerts = await getManagedAlertTickerTexts(page, prefixes, { excludeTexts });
        const refreshedAfterCount = countAlertText(refreshedAlerts, targetText);
        console.log(
          `[alert-delete] refreshed verification target: ${targetText} beforeCount: ${beforeCount} afterCount: ${refreshedAfterCount}`
        );
        if (hasAlertDeletionProgress(beforeCount, refreshedAfterCount)) {
          result = { success: true, afterCount: refreshedAfterCount, rowAttached: false };
        } else {
          const refreshedRows = await getVisibleAlertRows(page);
          let refreshedTargetRow = null;
          for (const candidate of refreshedRows) {
            if ((await getAlertTickerFromRow(candidate)) === targetText) {
              refreshedTargetRow = candidate;
              break;
            }
          }
          if (refreshedTargetRow) {
            actionRow = await getAlertActionRow(refreshedTargetRow);
            targetRowHandle = await actionRow.elementHandle().catch(() => null);
            result = { ...result, afterCount: refreshedAfterCount, rowAttached: true };
          } else {
            result = { ...result, afterCount: refreshedAfterCount, rowAttached: false };
          }
        }
      } catch (refreshError) {
        console.warn(`[alert-delete] Alerts panel refresh failed: ${refreshError.message}`);
      }
    }

    if (!result.success) {
      const remainingVerifyMs = ALERT_DELETE_TOTAL_VERIFY_MS - Math.min(
        ALERT_DELETE_PRIMARY_VERIFY_MS,
        ALERT_DELETE_TOTAL_VERIFY_MS
      );
      if (result.rowAttached) {
        await clickAlertDeleteFallback(page, actionRow);
      } else {
        console.log("[alert-delete] target row detached; waiting for the alert list to publish the count change");
      }
      result = await waitForAlertDeletionProgress(
        page,
        prefixes,
        targetText,
        beforeCount,
        actionRow,
        targetRowHandle,
        remainingVerifyMs,
        { excludeTexts }
      );
    }

    if (!result.success) {
      await safeScreenshot(page, `alert_delete_failed_${Date.now()}`);
      throw new Error(`アラート削除に失敗しました: ${targetText} (beforeCount=${beforeCount}, afterCount=${result.afterCount})`);
    }

    console.log(`[alert-delete] target: ${targetText} beforeCount: ${beforeCount} afterCount: ${result.afterCount} result: success`);
    deletedCount += 1;
  }

  throw new Error("アラート削除ループが上限に達しました");
}

async function openWatchlistMenuHard(page, retryCount = 8) {
  const menuSelector = '[data-qa-id="active-watchlist-menu"], [data-role="menu"], [role="menu"], div[data-name="menu-inner"]';
  const menuInnerSelector = '[data-qa-id="menu-inner"], [role="menu"], div[data-name="menu-inner"]';

  for (let i = 0; i < retryCount; i++) {
    try {
      console.log(`[menu] ウォッチリストメニューを開こうとしています... (試行 ${i + 1}/${retryCount})`);

      // 既にメニューが開いているかチェック（二重クリック防止）
      if (await page.locator(menuSelector).first().isVisible().catch(() => false)) {
        console.log('[menu] メニューは既に開いています。');
        return true;
      }

      if (!(await isWatchlistPanelReady(page).catch(() => false))) {
        console.log('[menu] watchlist panel is closed; opening it before menu click');
        await ensureWatchlistPanelOpen(page);
      }

      let button = null;
      if (typeof getWatchlistButton === 'function') {
        button = await getWatchlistButton(page);
      }
      if (!button) {
        await page.waitForTimeout(1000);
        if (typeof getWatchlistButton === 'function') button = await getWatchlistButton(page);
      }
      if (!button) {
        button = page.locator('button[data-name="watchlists-button"]').first();
        if (!(await button.isVisible().catch(() => false))) {
          console.warn(`[menu] ウォッチリストボタンが見つからないためリトライします...`);
          continue;
        }
      }

      // 1. 通常クリックを試行
      // 手動でどこを押しても開くとのことなので、まずはボタン中央をクリック
      await dismissWatchlistClickInterceptors(page, button).catch(err => {
        console.warn(`[menu] blocking overlay cleanup failed: ${err.message}`);
      });

      const clickAttempts = [
        {
          name: 'normal click',
          run: () => button.click({ delay: 50, timeout: 8000 }),
        },
        {
          name: 'forced click',
          run: () => button.click({ delay: 50, timeout: 8000, force: true }),
        },
        {
          name: 'coordinate click',
          run: async () => {
            const box = await button.boundingBox();
            if (!box) throw new Error('watchlist button bounding box is unavailable');
            await page.mouse.click(box.x + box.width - 10, box.y + box.height / 2);
          },
        },
        {
          name: 'JS dispatch',
          run: () => button.evaluate(el => {
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
            el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
            el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
          }),
        },
      ];

      for (const attempt of clickAttempts) {
        try {
          await attempt.run();
          if (await waitForWatchlistMenuVisible(page, menuSelector, menuInnerSelector, 2500)) {
            console.log(`[menu] watchlist menu opened via ${attempt.name}`);
            return true;
          }
          console.warn(`[menu] ${attempt.name} did not reveal the watchlist menu`);
        } catch (err) {
          console.warn(`[menu] ${attempt.name} failed: ${err.message}`);
          if (/intercepts pointer events|subtree intercepts pointer events/i.test(err.message || '')) {
            await dismissWatchlistClickInterceptors(page, button).catch(cleanupErr => {
              console.warn(`[menu] interceptor cleanup after failed click failed: ${cleanupErr.message}`);
            });
          }
        }
      }

      console.warn('[menu] all watchlist menu click strategies failed in this attempt');
      continue;
    } catch (err) {
      console.error(`[menu] 試行 ${i + 1} 中にエラー: ${err.message}`);
    }
    await page.waitForTimeout(1000);
  }
  throw new Error('ウォッチリストメニューを規定回数内に開けませんでした。判定用セレクタが正しいか再確認が必要です。');
}
// ==============================
// Offer / Flash sale popup (site-wide promotion dialog)
// ==============================
async function isOfferPopupVisible(page) {
  const markers = [
    page.getByText(/Don't miss this/i).first(),
    page.getByText(/Flash sale/i).first(),
    page.getByText(/Up to \d+% off/i).first(),
    page.getByText(/Explore offers/i).first(),
  ];

  let hitCount = 0;
  for (const marker of markers) {
    if (await marker.isVisible().catch(() => false)) hitCount++;
  }

  return hitCount >= 2;
}

async function closeOfferPopup(page) {
  // Strategy 1: JavaScript — find close button by SVG X-path geometry or
  // CSS-module class prefix "closeButton" scoped to the popup container.
  // Both are stable across TradingView UI updates:
  //   • The X-shape SVG path "m1.5 1.5 21 21m0-21-21 21" is geometric constant
  //   • CSS-module class names hash the suffix but keep the prefix (closeButton-*)
  const strategy1 = await page.evaluate(() => {
    // Walk up from any element that contains the offer popup text to find the
    // shallowest ancestor that also contains the close button.
    const offerKeywords = ["Flash sale", "Don't miss this", "Up to", "Explore offers"];
    const allText = document.querySelectorAll('*');
    let popupRoot = null;

    for (const el of allText) {
      if (el.children.length === 0) continue; // skip leaf text nodes
      if (el.children.length > 50) continue;  // skip huge containers
      const t = el.textContent || '';
      if (offerKeywords.filter(k => t.includes(k)).length >= 2) {
        popupRoot = el;
        break;
      }
    }

    // Walk up to find the first ancestor that has a closeButton-* class button
    let container = popupRoot;
    while (container && container !== document.body) {
      const closeBtn = container.querySelector('button[class*="closeButton"]');
      if (closeBtn) {
        const rect = closeBtn.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          return 'closeButton-class';
        }
      }
      container = container.parentElement;
    }

    // Fallback within JS: any visible button whose SVG path draws an X shape
    const xPathFragments = ['1.5 1.5 21 21', '21m0-21-21 21', 'm1.5 1.5'];
    for (const btn of document.querySelectorAll('button')) {
      for (const path of btn.querySelectorAll('svg path')) {
        const d = path.getAttribute('d') || '';
        if (xPathFragments.some(f => d.includes(f))) {
          const rect = btn.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            return 'svg-x-path';
          }
        }
      }
    }
    return null;
  });

  if (strategy1) {
    await page.waitForTimeout(800);
    if (!(await isOfferPopupVisible(page))) {
      console.log(`[offer-popup] offer popup closed via JS (${strategy1})`);
      return true;
    }
  }

  // Strategy 2: Playwright CSS selector — class prefix match
  for (const sel of [
    'button[class*="closeButton"]',
    'button[data-qa-id="close"]',
    'button[aria-label="Close"]',
    'button[aria-label="閉じる"]',
  ]) {
    const btn = page.locator(sel).first();
    if (!(await btn.isVisible().catch(() => false))) continue;
    const clicked = await clickBestEffort(btn, 5000);
    if (clicked) {
      await page.waitForTimeout(800);
      if (!(await isOfferPopupVisible(page))) {
        console.log(`[offer-popup] offer popup closed via selector: ${sel}`);
        return true;
      }
    }
  }

  // Strategy 3: Playwright :has() with SVG path geometry
  const bySvg = page.locator('button:has(svg path[d*="1.5 1.5 21 21"])').first();
  if (await bySvg.isVisible().catch(() => false)) {
    const clicked = await clickBestEffort(bySvg, 5000);
    if (clicked) {
      await page.waitForTimeout(800);
      if (!(await isOfferPopupVisible(page))) {
        console.log("[offer-popup] offer popup closed via SVG path :has() selector");
        return true;
      }
    }
  }

  // Strategy 4: Escape key
  await page.keyboard.press("Escape");
  await page.waitForTimeout(800);
  if (!(await isOfferPopupVisible(page))) {
    console.log("[offer-popup] offer popup closed via Escape");
    return true;
  }

  // Strategy 5: Click outside the popup (backdrop area – top-left corner)
  await page.mouse.click(10, 10);
  await page.waitForTimeout(800);
  if (!(await isOfferPopupVisible(page))) {
    console.log("[offer-popup] offer popup closed via backdrop click");
    return true;
  }

  console.warn("[offer-popup] could not close offer popup");
  return false;
}

// ==============================
// Watchlist alert promo dialog
// ==============================
async function isWatchlistPromoDialogVisible(page) {
  const markers = [
    page.getByText(/One alert to track an entire watchlist/i).first(),
    page.getByText(/Watch more in your watchlists/i).first(),
    page.getByText(/Sort your symbols better with more watchlists/i).first(),
    page.locator('button[data-qa-id="promo-dialog-close-button"]').first(),
    page.getByText(/Current plan/i).first(),
    page.getByText(/After sign in|After login|サインイン後|ログイン後/i).first(),
    page.getByText(/Premium/i).first(),
    page.getByText(/Ultimate/i).first(),
  ];

  let hitCount = 0;
  for (const marker of markers) {
    if (await marker.isVisible().catch(() => false)) hitCount++;
  }

  return hitCount >= 2;
}

async function isWatchlistPromoLoginStateVisible(page) {
  const markers = [
    page.getByText(/Current plan/i).first(),
    page.getByText(/^Basic$/i).first(),
    page.getByText(/After sign in|After login|サインイン後|ログイン後/i).first(),
    page.getByText(/^Premium$/i).first(),
    page.getByText(/Sort your symbols better with more watchlists/i).first(),
  ];

  let hitCount = 0;
  for (const marker of markers) {
    if (await marker.isVisible().catch(() => false)) hitCount++;
  }

  return hitCount >= 3;
}

async function isWatchlistUploadLimitDialogVisible(page) {
  const markers = [
    page.getByText(/Watch more in your watchlists/i).first(),
    page.getByText(/up to \d+\s+symbols per list/i).first(),
    page.getByText(/Current plan/i).first(),
    page.getByText(/Ultimate/i).first(),
  ];

  let hitCount = 0;
  for (const marker of markers) {
    if (await marker.isVisible().catch(() => false)) hitCount++;
  }

  return hitCount >= 2;
}

async function getWatchlistUploadLimitDialogText(page) {
  const bodyText = ((await page.locator("body").textContent().catch(() => "")) || "").replace(/\s+/g, " ").trim();
  const marker = "Watch more in your watchlists";
  const idx = bodyText.indexOf(marker);
  if (idx >= 0) return bodyText.slice(idx, Math.min(bodyText.length, idx + 500));
  return bodyText.slice(0, 500);
}

async function getWatchlistPromoDialogText(page) {
  const dialogByTitle = page
    .getByText(/One alert to track an entire watchlist/i)
    .first()
    .locator('xpath=ancestor::*[@role="dialog" or contains(@class,"dialog") or contains(@class,"modal")][1]')
    .first();

  const dialogText = ((await dialogByTitle.textContent().catch(() => "")) || "").trim();
  if (dialogText) return dialogText;

  const bodyText = ((await page.locator("body").textContent().catch(() => "")) || "").trim();
  const marker = "One alert to track an entire watchlist";
  const idx = bodyText.indexOf(marker);
  if (idx >= 0) {
    return bodyText.slice(idx, Math.min(bodyText.length, idx + 400));
  }

  return bodyText.slice(0, 400);
}

async function closeWatchlistPromoDialog(page) {
  const closeCandidates = [
    page.locator('button[data-qa-id="promo-dialog-close-button"]').first(),
    page.locator('button[aria-label="閉じる"]').first(),
    page.locator('button[aria-label="Close"]').first(),
    page.getByRole("button", { name: /閉じる|Close/i }).first(),
  ];

  for (const btn of closeCandidates) {
    const visible = await btn.isVisible().catch(() => false);
    if (!visible) continue;

    const clicked = await clickBestEffort(btn, 8000);
    if (clicked) {
      await page.waitForTimeout(1000);

      const stillVisible = await isWatchlistPromoDialogVisible(page);
      if (!stillVisible) {
        console.log("[promo] promo dialog closed");
        return true;
      }
    }
  }

  return false;
}

async function recoverManagedAlertSlot(page) {
  const prefixes = [WATCHLIST_1_PREFIX, WATCHLIST_2_PREFIX];
  const excludeTexts = [WATCHLIST_1_FINAL_NAME, WATCHLIST_2_FINAL_NAME];
  const recoveryPage = await getOrCreateUpdaterPage(
    page.context(),
    UPDATER_RECOVERY_TAB_MARKER,
    "alert-recovery"
  );
  recoveryPage.setDefaultTimeout(STEP_TIMEOUT);
  recoveryPage.setDefaultNavigationTimeout(NAV_TIMEOUT);

  let deletedCount = 0;
  try {
    console.log("[promo-recovery] opening an updater-owned page to rescan active alerts");
    await recoveryPage.goto(page.url(), { waitUntil: "domcontentloaded" });
    await waitForNetworkIdleBestEffort(recoveryPage, "alert recovery");
    await waitForTradingViewReady(recoveryPage);
    await markOwnedPage(recoveryPage, UPDATER_RECOVERY_TAB_MARKER, "alert-recovery");
    await logAlertsDebugState(recoveryPage, "promo-recovery-before");

    deletedCount = await deleteManagedAlerts(recoveryPage, prefixes, {
      excludeTexts,
      pageMarker: UPDATER_RECOVERY_TAB_MARKER,
      pageLabel: "alert-recovery",
    });
    await assertNoManagedAlertsRemain(recoveryPage, prefixes, { excludeTexts });

    const remaining = await getManagedAlertTickerTexts(recoveryPage, prefixes, { excludeTexts });
    console.log(`[promo-recovery] managed alerts = ${remaining.length}`);
    if (remaining.length > 0) {
      throw new Error(`上限回復後も管理対象アラートが残っています: ${remaining.join(", ")}`);
    }
    await logAlertsDebugState(recoveryPage, "promo-recovery-after");
  } finally {
    await releaseUpdaterPage(recoveryPage, null, true);
  }

  if (deletedCount > 0) {
    console.log(`[promo-recovery] deleted=${deletedCount}; waiting ${ALERT_SLOT_RELEASE_WAIT_MS}ms for TradingView slot release`);
    await page.waitForTimeout(ALERT_SLOT_RELEASE_WAIT_MS);
  } else {
    console.log("[promo-recovery] no stale managed alerts found; no slot-release wait");
  }

  return deletedCount;
}

async function getCurrentWatchlistHeaderState(page) {
  const btn = page.locator('button[data-name="watchlists-button"]').first();
  await btn.waitFor({ state: "visible", timeout: 10000 });

  const text = ((await btn.textContent().catch(() => "")) || "")
    .replace(/\s+/g, " ")
    .trim();

  const iconCount = await btn.locator("svg").count().catch(() => 0);

  return { text, iconCount };
}

async function waitForWatchlistAlertMarker(page, listName, beforeIconCount) {
  for (let i = 0; i < 20; i++) {
    const { text, iconCount } = await getCurrentWatchlistHeaderState(page);
    console.log(
      `[alert-marker] text="${text}" icons=${iconCount} before=${beforeIconCount}`
    );

    if (text.includes(listName) && iconCount > beforeIconCount) {
      return true;
    }

    await page.waitForTimeout(1000);
  }

  return false;
}


function normalizeTvText(s = "") {
  return String(s)
    .normalize("NFKC")
    .replace(/[\u00A0\u2000-\u200B]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function compactTvText(s = "") {
  return normalizeTvText(s).replace(/\s+/g, "");
}

function isTarget4hText(s = "") {
  const t = compactTvText(s);
  return (
    t === "4h" ||
    t === "4hr" ||
    t === "4hrs" ||
    t === "4hour" ||
    t === "4hours" ||
    t === "240" ||
    t === "4時間" ||
    // ↓ 追加: "4h | 4h | Change interval" → "4h|4h|changeinterval" のような複合テキストを許容
    t.startsWith("4h|") ||
    t.startsWith("4時間|")
  );
}

function isSameAsChartText(s = "") {
  const t = compactTvText(s);
  return (
    t.includes("sameaschart") ||
    t.includes("チャートと同一") ||
    t.includes("チャートと同じ")
  );
}

async function readLocatorTextWithAttrs(locator) {
  try {
    return await locator.evaluate((el) => {
      const bits = [
        el.textContent || "",
        el.innerText || "",
        el.getAttribute("aria-label") || "",
        el.getAttribute("data-tooltip") || "",
        el.getAttribute("title") || "",
        el.getAttribute("data-value") || "",
      ].filter(Boolean);
      return bits.join(" | ").replace(/\s+/g, " ").trim();
    });
  } catch {
    return "";
  }
}

async function collectVisibleTexts(locator, max = 120) {
  const out = [];
  const count = Math.min(await locator.count().catch(() => 0), max);

  for (let i = 0; i < count; i++) {
    const el = locator.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const txt = await readLocatorTextWithAttrs(el);
    if (!txt) continue;
    out.push(txt);
  }

  return [...new Set(out)];
}

async function getCurrentChartTimeframeText(page) {
  const candidates = [
    page.locator('button[aria-haspopup="menu"][aria-label="4 時間"]').first(),
    page.locator('button[aria-haspopup="menu"][data-tooltip="4 時間"]').first(),
    page.locator('button[aria-haspopup="menu"][aria-label*="時間"]').first(),
    page.locator('button[aria-haspopup="menu"][data-tooltip*="時間"]').first(),
    page.locator('button[aria-haspopup="menu"][aria-label*="hour" i]').first(),
    page.locator('button[aria-haspopup="menu"][data-tooltip*="hour" i]').first(),
    page.locator('[data-name="header-toolbar-intervals"] button').first(),
    page.locator('button[aria-label*="Interval" i]').first(),
    page.locator('button[aria-label*="時間足"]').first(),
    page.locator('button[aria-label*="時間"]').first(),
  ];

  for (const c of candidates) {
    if (!(await c.count().catch(() => 0))) continue;
    if (!(await c.isVisible().catch(() => false))) continue;
    const txt = await readLocatorTextWithAttrs(c);
    if (txt) return txt;
  }

  const buttons = page.locator('button[aria-haspopup="menu"], header button, button');
  const count = Math.min(await buttons.count().catch(() => 0), 200);

  for (let i = 0; i < count; i++) {
    const el = buttons.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const txt = await readLocatorTextWithAttrs(el);
    if (/\b(1s|5s|15s|1m|3m|5m|15m|30m|45m|1h|2h|3h|4h|1d|d|1w|w|1mo|mo)\b/i.test(txt) || /4 ?時間/i.test(txt)) {
      return txt;
    }
  }

  return "";
}

async function getChartTimeframeButtonCandidates(page) {
  return [
    page.locator('button[aria-haspopup="menu"][aria-label="4 時間"]').first(),
    page.locator('button[aria-haspopup="menu"][data-tooltip="4 時間"]').first(),
    page.locator('button[aria-haspopup="menu"][aria-label*="時間"]').first(),
    page.locator('button[aria-haspopup="menu"][data-tooltip*="時間"]').first(),
    page.locator('button[aria-haspopup="menu"][aria-label*="hour" i]').first(),
    page.locator('button[aria-haspopup="menu"][data-tooltip*="hour" i]').first(),
    page.locator('[data-name="header-toolbar-intervals"] button').first(),
    page.locator('button[aria-label*="Interval" i]').first(),
    page.locator('button[aria-label*="時間足"]').first(),
    page.locator('button[aria-label*="時間"]').first(),
  ];
}

async function openChartTimeframeMenu(page) {
  const candidates = await getChartTimeframeButtonCandidates(page);

  for (const c of candidates) {
    if (!(await c.count().catch(() => 0))) continue;
    if (!(await c.isVisible().catch(() => false))) continue;

    const meta = await describeLocator(c);
    if (meta) {
      console.log("[timeframe] menu button candidate:", JSON.stringify(meta));
    }

    const clicked = await clickBestEffort(c, 4000);
    if (!clicked) continue;

    await page.waitForTimeout(1200);
    // Change interval ダイアログが出た場合は即脱出（後続候補の誤クリック防止）
    if (await isChangeIntervalDialogOpen(page)) return false;
    const root = await findTimeframeMenuRoot(page);
    if (root) return true;

    await page.waitForTimeout(800);
    if (await isChangeIntervalDialogOpen(page)) return false;
    const rootRetry = await findTimeframeMenuRoot(page);
    if (rootRetry) return true; // rootRetry → true に修正
  }

  const buttons = page.locator('button[aria-haspopup="menu"], header button, button');
  const count = Math.min(await buttons.count().catch(() => 0), 200);

  for (let i = 0; i < count; i++) {
    const el = buttons.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const txt = await readLocatorTextWithAttrs(el);
    if (!(/\b(1s|5s|15s|1m|3m|5m|15m|30m|45m|1h|2h|3h|4h|1d|d|1w|w|1mo|mo)\b/i.test(txt) || /4 ?時間/i.test(txt))) {
      continue;
    }

    const clicked = await clickBestEffort(el, 4000);
    if (!clicked) continue;

    await page.waitForTimeout(1200);
    if (await isChangeIntervalDialogOpen(page)) return false;
    const root = await findTimeframeMenuRoot(page);
    if (root) return true;
  }

  return false;
}

async function findTimeframeMenuRoot(page) {
  const selectors = [
    '[role="menu"]', '[role="listbox"]',
    'div[data-name="menu-inner"]', 'div[class*="menu"]',
  ];

  // 第1優先: [data-value="240"] を含む要素
  for (const sel of selectors) {
    const loc = page.locator(sel);
    const count = Math.min(await loc.count().catch(() => 0), 20);
    for (let i = 0; i < count; i++) {
      const root = loc.nth(i);
      if (!(await root.isVisible().catch(() => false))) continue;
      const has240 = (await root.locator('[data-value="240"]').count().catch(() => 0)) > 0;
      if (has240) return root;
    }
  }

  // 第2優先: "hours/時間" と "days/日" の両方を含む要素
  for (const sel of selectors) {
    const loc = page.locator(sel);
    const count = Math.min(await loc.count().catch(() => 0), 20);
    for (let i = count - 1; i >= 0; i--) {
      const root = loc.nth(i);
      if (!(await root.isVisible().catch(() => false))) continue;
      const text = normalizeTvText(await root.textContent().catch(() => ""));
      const hasHoursAndDays = /hours|時間/.test(text) && /days|日/.test(text);
      const has240 = (await root.locator('[data-value="240"]').count().catch(() => 0)) > 0;
      if (has240 || hasHoursAndDays) return root;
    }
  }

  // ===== 以下を追加 =====

  // 第3優先: より広いセレクタで、複数の時間足テキストを含むドロップダウン
  const broadSelectors = [
    '[role="menu"]', '[role="listbox"]',
    'div[data-name="menu-inner"]', 'div[class*="menu"]',
    'div[class*="dropdown"]', 'div[class*="popup"]',
    'div[class*="popover"]', 'div[class*="flyout"]',
  ];

  for (const sel of broadSelectors) {
    const loc = page.locator(sel);
    const count = Math.min(await loc.count().catch(() => 0), 20);
    for (let i = count - 1; i >= 0; i--) {
      const root = loc.nth(i);
      if (!(await root.isVisible().catch(() => false))) continue;
      const text = normalizeTvText(await root.textContent().catch(() => ""));
      // 複数の時間足文字列（"1m","5m","1h","4h","1d" など）を2つ以上含む
      const tfCount = (text.match(/\b(1m|5m|15m|30m|1h|2h|3h|4h|6h|12h|1d|1w|1mo)\b/gi) || []).length;
      if (tfCount >= 2) return root;
    }
  }

  // 第4優先: data-value が数値のメニュー項目を持つ任意のオーバーレイ
  const anyOverlay = page.locator('[role="menu"], [role="listbox"], div[data-name="menu-inner"]');
  const overlayCount = Math.min(await anyOverlay.count().catch(() => 0), 20);
  for (let i = overlayCount - 1; i >= 0; i--) {
    const root = anyOverlay.nth(i);
    if (!(await root.isVisible().catch(() => false))) continue;
    const hasNumericDataValue = (await root.locator('[data-value]').count().catch(() => 0)) >= 3;
    if (hasNumericDataValue) return root;
  }

  return null;
}

// ==============================
// Change interval ダイアログ対応 (追加)
// ==============================
async function isChangeIntervalDialogOpen(page) {
  return await page.getByText(/^Change interval$/i).first().isVisible().catch(() => false);
}

async function fill4HInChangeIntervalDialog(page) {
  console.log("[timeframe] Change interval dialog detected, typing 240...");
  const inputs = page.locator("input");
  const count = Math.min(await inputs.count().catch(() => 0), 20);
  for (let i = 0; i < count; i++) {
    const inp = inputs.nth(i);
    if (!(await inp.isVisible().catch(() => false))) continue;
    await inp.click({ force: true }).catch(() => { });
    await page.keyboard.press("Control+A");
    await inp.fill("240");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1000);
    console.log("[timeframe] filled 240 in Change interval dialog");
    return true;
  }
  console.log("[timeframe] input not found in Change interval dialog");
  return false;
}

async function expandHoursSectionIfNeeded(page, menuRoot) {
  const headers = [
    menuRoot.locator('text=/^HOURS$/i').first(),
    menuRoot.locator('text=/^Hours$/').first(),
    menuRoot.locator('text=/^時間$/').first(),
    menuRoot.locator('text=/^時間足$/').first(),
  ];

  for (const h of headers) {
    if (!(await h.count().catch(() => 0))) continue;
    if (!(await h.isVisible().catch(() => false))) continue;
    await clickBestEffort(h, 4000);
    await page.waitForTimeout(250);
    return true;
  }

  return false;
}

async function select4hFromMenu(page, menuRoot) {
  const directCandidates = [
    menuRoot.locator('[data-role="menuitem"][data-value="240"]').first(),
    menuRoot.locator('[role="row"][data-value="240"]').first(),
    menuRoot.locator('[data-value="240"]').first(),
    menuRoot.locator('[data-role="menuitem"]').filter({ hasText: /^4 ?時間$|^4 ?hours?$|^4h$/i }).first(),
    menuRoot.locator('[role="row"]').filter({ hasText: /^4 ?時間$|^4 ?hours?$|^4h$/i }).first(),
  ];

  for (const c of directCandidates) {
    if (!(await c.count().catch(() => 0))) continue;
    if (!(await c.isVisible().catch(() => false))) continue;
    const meta = await describeLocator(c);
    if (meta) {
      console.log("[timeframe] direct 4H candidate:", JSON.stringify(meta));
    }
    const clicked = await clickBestEffort(c, 4000);
    if (clicked) return true;
  }

  const scanSelectors = [
    '[data-role="menuitem"]',
    '[role="row"]',
    '[role="option"]',
    'button',
    'div',
    'span',
  ].join(', ');

  let items = menuRoot.locator(scanSelectors);
  let count = Math.min(await items.count().catch(() => 0), 400);

  for (let i = 0; i < count; i++) {
    const el = items.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const txt = await readLocatorTextWithAttrs(el);
    if (!isTarget4hText(txt)) continue;
    const clicked = await clickBestEffort(el, 4000);
    if (clicked) return true;
  }

  await expandHoursSectionIfNeeded(page, menuRoot);
  await page.waitForTimeout(250);

  items = menuRoot.locator(scanSelectors);
  count = Math.min(await items.count().catch(() => 0), 400);

  for (let i = 0; i < count; i++) {
    const el = items.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const txt = await readLocatorTextWithAttrs(el);
    if (!isTarget4hText(txt)) continue;
    const clicked = await clickBestEffort(el, 4000);
    if (clicked) return true;
  }

  for (let r = 0; r < 10; r++) {
    await menuRoot.evaluate((el) => {
      el.scrollTop = (el.scrollTop || 0) + 240;
    }).catch(() => { });
    await page.waitForTimeout(200);

    items = menuRoot.locator(scanSelectors);
    count = Math.min(await items.count().catch(() => 0), 400);

    for (let i = 0; i < count; i++) {
      const el = items.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const txt = await readLocatorTextWithAttrs(el);
      if (!isTarget4hText(txt)) continue;
      const clicked = await clickBestEffort(el, 4000);
      if (clicked) return true;
    }
  }

  return false;
}

async function logChartTimeframeMenuState(page, tag = "chart-timeframe") {
  const root = await findTimeframeMenuRoot(page);
  if (!root) {
    console.log(`[${tag}] timeframe menu root not found`);
    return;
  }

  const visibleTexts = await collectVisibleTexts(
    root.locator('[data-role="menuitem"], [role="row"], [role="option"], button, div, span'),
    200
  );
  console.log(`[${tag}] visible timeframe options:`, visibleTexts);
}

async function ensureChartTimeframe(page, targetLabel = "4 時間") {
  const before = await getCurrentChartTimeframeText(page);
  console.log(`[timeframe] current chart timeframe before change: "${before}"`);

  if (isTarget4hText(before)) {
    console.log("[timeframe] chart is already 4H");
    return;
  }

  // クリック前にすでにダイアログが開いている場合を処理
  if (await isChangeIntervalDialogOpen(page)) {
    const ok = await fill4HInChangeIntervalDialog(page);
    if (!ok) throw new Error("Change interval ダイアログへの入力に失敗しました (pre-click)");
    // 検証へ
  } else {
    const opened = await openChartTimeframeMenu(page);

    if (!opened) {
      // ボタンクリック後に Change interval ダイアログが出た場合
      if (await isChangeIntervalDialogOpen(page)) {
        const ok = await fill4HInChangeIntervalDialog(page);
        if (!ok) throw new Error("Change interval ダイアログへの入力に失敗しました (post-click)");
        // 検証へ
      } else {
        await safeScreenshot(page, "chart_timeframe_button_not_found");
        throw new Error("チャート時間足メニューを開けませんでした（ドロップダウン未検出・ダイアログ未検出）");
      }
    } else {
      await logChartTimeframeMenuState(page, "chart-timeframe-opened");

      const root = await findTimeframeMenuRoot(page);
      if (!root) {
        await safeScreenshot(page, "chart_timeframe_menu_not_found");
        throw new Error("チャート時間足メニューが見つかりませんでした");
      }

      const ok = await select4hFromMenu(page, root);
      if (!ok) {
        await safeScreenshot(page, "chart_4h_not_found");
        throw new Error(`チャート時間足 "${targetLabel}" が見つかりませんでした`);
      }
    }
  }

  await page.waitForTimeout(1200);

  const after = await getCurrentChartTimeframeText(page);
  console.log(`[timeframe] current chart timeframe after change: "${after}"`);

  if (!isTarget4hText(after)) {
    await safeScreenshot(page, "chart_timeframe_verify_failed");
    throw new Error(`チャート時間足の変更確認に失敗しました。現在: "${after}"`);
  }
}

async function getAlertIntervalButton(dialog) {
  if (!dialog) return null;

  const candidates = [
    dialog.locator('[role="button"], [role="combobox"], button').filter({ hasText: /Same as chart|チャートと同一|チャートと同じ/i }).first(),
    dialog.locator('[role="button"], [role="combobox"], button').filter({ hasText: /4 ?時間|4 ?hours?|4h|240/i }).first(),
    dialog.locator('button[aria-haspopup="menu"]').filter({ hasText: /4 ?時間|4 ?hours?|4h|Same as chart|チャート/i }).first(),
  ];

  for (const c of candidates) {
    if (!(await c.count().catch(() => 0))) continue;
    if (await c.isVisible().catch(() => false)) return c;
  }

  const controls = dialog.locator('[role="button"], [role="combobox"], button');
  const count = Math.min(await controls.count().catch(() => 0), 120);

  for (let i = 0; i < count; i++) {
    const el = controls.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const txt = await readLocatorTextWithAttrs(el);
    if (isSameAsChartText(txt) || isTarget4hText(txt)) return el;
  }

  return null;
}

async function logAlertIntervalState(page, tag = 'alert-interval') {
  const dialog = await getAlertDialogRoot(page);
  if (!dialog) {
    console.log(`[${tag}] alert dialog not found`);
    await safeScreenshot(page, `${tag}_dialog_not_found`);
    return;
  }

  const chartTf = await getCurrentChartTimeframeText(page);
  console.log(`[${tag}] current chart timeframe: "${chartTf}"`);

  const dialogText = ((await dialog.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
  console.log(`[${tag}] dialog text preview:`, dialogText.slice(0, 400));

  const buttonTexts = await collectVisibleTexts(dialog.locator('button, [role="button"], [role="combobox"]'), 120);
  console.log(`[${tag}] visible dialog button texts:`, buttonTexts);

  const intervalBtn = await getAlertIntervalButton(dialog);
  if (!intervalBtn) {
    console.log(`[${tag}] interval button not found inside alert dialog`);
    await safeScreenshot(page, `${tag}_interval_button_not_found`);
    return;
  }

  const intervalText = await readLocatorTextWithAttrs(intervalBtn);
  console.log(`[${tag}] interval button text: "${intervalText}"`);

  await safeScreenshot(page, tag);
}

async function verifyAlertIntervalIsSameAsChart(page) {
  const dialog = await getAlertDialogRoot(page);
  if (!dialog) {
    await safeScreenshot(page, 'alert_interval_dialog_missing');
    throw new Error('Alert ダイアログが途中で閉じました');
  }

  const intervalBtn = await getAlertIntervalButton(dialog);
  if (!intervalBtn) {
    await logAlertIntervalState(page, 'alert_interval_missing');
    throw new Error('Alert の Interval ボタンが見つかりませんでした');
  }

  const txt = await readLocatorTextWithAttrs(intervalBtn);
  const chartTf = await getCurrentChartTimeframeText(page);

  if (isSameAsChartText(txt)) {
    console.log(`[alert] interval is Same as chart: "${txt}"`);
    return;
  }

  if (isTarget4hText(txt) && isTarget4hText(chartTf)) {
    console.log(`[alert] interval text is explicit 4H while chart is 4H. accepted: "${txt}"`);
    return;
  }

  await logAlertIntervalState(page, 'alert_interval_not_same_as_chart');
  throw new Error(`Alert の Interval が想定外でした: ${txt}`);
}

// ==============================
// Create alert helpers
// ==============================
async function clickAddAlertToList(page) {
  const re = /リストに(高度な)?アラートを追加|Add( advanced)? alert( to list)?|アラートを追加/i;

  for (let i = 0; i < 16; i++) {
    await page.waitForTimeout(1200);

    const opened = await openWatchlistMenuHard(page, 6);
    if (!opened) continue;

    const itemCandidates = [
      page.getByRole("menuitem", { name: re }).first(),
      page.locator('[role="menuitem"]').filter({ hasText: re }).first(),
      page.locator('[data-role="menuitem"]').filter({ hasText: re }).first(),
      page.locator('tr[data-role="menuitem"]').filter({ hasText: re }).first(),
      page.locator('div[data-role="menuitem"]').filter({ hasText: re }).first(),
      page.locator('div[class*="item"]').filter({ hasText: re }).first(),
      page.locator('button').filter({ hasText: re }).first(),
      page.locator('span').filter({ hasText: re }).first(),
      page.getByText(re).first(),
    ];

    for (const item of itemCandidates) {
      const visible = await item.isVisible().catch(() => false);
      if (!visible) continue;

      await item.scrollIntoViewIfNeeded().catch(() => { });
      const ok = await clickBestEffort(item, 8000);
      if (ok) {
        await page.waitForTimeout(1200);
        return true;
      }
    }

    console.log(`Add-alert menu not visible yet. retry=${i + 1}`);
    await closeAnyMenu(page);
  }

  await safeScreenshot(page, "click_add_alert_to_list_failed");
  throw new Error("『リストにアラートを追加…』がメニュー内に見つかりませんでした");
}

function compactText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function getAlertConditionShortName(conditionName) {
  return compactText(String(conditionName || '').split('(')[0]);
}

function alertConditionTextMatches(text, conditionName) {
  const shortName = getAlertConditionShortName(conditionName);
  return Boolean(shortName && compactText(text).includes(shortName));
}

async function isAlertConditionSelected(page, conditionName) {
  const dialog = await getAlertDialogRoot(page);
  if (!dialog) return false;

  const text = compactText(await dialog.textContent().catch(() => ''));
  return alertConditionTextMatches(text, conditionName);
}

async function assertAlertConditionSelected(page, conditionName, tag = 'alert_condition') {
  if (await isAlertConditionSelected(page, conditionName)) return;

  const dialog = await getAlertDialogRoot(page);
  const text = dialog ? compactText(await dialog.textContent().catch(() => '')).slice(0, 500) : '';
  await safeScreenshot(page, `${tag}_not_applied`);
  throw new Error(
    `Alert condition was not applied. Expected "${getAlertConditionShortName(conditionName)}"; dialog text="${text}"`
  );
}

async function selectAlertCondition(page, conditionName) {
  console.log('Selecting alert condition:', conditionName);

  const dialog = await getAlertDialogRoot(page);
  if (!dialog) {
    await safeScreenshot(page, 'alert_dialog_missing_before_condition_select');
    throw new Error('条件選択前に Alert ダイアログが見つかりませんでした');
  }

  const dropdownCandidates = [
    dialog.locator('[data-qa-id="main-series-select-title"]').first(),
    dialog.locator('[role="button"], [role="combobox"], button').filter({ hasText: /^Price$|^価格$/ }).first(),
    dialog.locator('span').filter({ hasText: /^Price$|^価格$/ }).first(),
    dialog.locator('div').filter({ hasText: /^Price$|^価格$/ }).last(),
  ];

  let opened = false;
  for (const c of dropdownCandidates) {
    if (await c.isVisible().catch(() => false)) {
      if (await safeClick(c, { timeout: 4000, force: true })) {
        opened = true;
        break;
      }
    }
  }

  if (!opened) {
    await safeScreenshot(page, 'alert_condition_dropdown_not_opened');
    throw new Error('アラート条件ドロップダウンを開けませんでした');
  }

  await page.waitForTimeout(800);

  const shortName = getAlertConditionShortName(conditionName);
  console.log('Looking for option matching:', shortName);

  const optionCandidates = [
    page.locator('[role="option"]').filter({ hasText: conditionName }).first(),
    page.locator('[role="option"]').filter({ hasText: shortName }).first(),
    page.locator('[data-role="menuitem"]').filter({ hasText: conditionName }).first(),
    page.locator('[data-role="menuitem"]').filter({ hasText: shortName }).first(),
    page.locator('div[role="row"]').filter({ hasText: shortName }).first(),
    page.locator('span').filter({ hasText: shortName }).first(),
    page.getByText(shortName, { exact: false }).first(),
  ];

  let selected = false;
  for (const opt of optionCandidates) {
    if (await opt.isVisible().catch(() => false)) {
      const target = opt
        .locator('xpath=ancestor-or-self::*[@role="option" or @role="menuitem" or @role="row" or name()="button"][1]')
        .first();
      const clickTarget = (await target.count().catch(() => 0)) > 0 ? target : opt;

      if (await safeClick(clickTarget, { timeout: 5000, force: true })) {
        await page.waitForTimeout(900);
        if (!(await isAlertConditionSelected(page, conditionName))) {
          console.warn(`[alert] condition candidate click did not apply: ${shortName}`);
          continue;
        }
        selected = true;
        break;
      }
    }
  }

  if (!selected) {
    await safeScreenshot(page, 'alert_condition_not_found');
    throw new Error(`アラート条件が見つかりませんでした: ${conditionName} (短縮検索: ${shortName})`);
  }

  await page.waitForTimeout(700);

  const dialogAfter = await getAlertDialogRoot(page);
  if (!dialogAfter) {
    await safeScreenshot(page, 'alert_dialog_disappeared_after_condition_select');
    throw new Error('条件選択後に Alert ダイアログが閉じました');
  }
}

async function selectAlertResolution(page, label) {
  console.log(`[deprecated] selectAlertResolution() is no longer used directly. target=${label}`);
  await ensureChartTimeframe(page, label || "4 時間");
}

async function getAlertDialogRoot(page) {
  const roleDialogs = page.locator('[role="dialog"]');
  const count = Math.min(await roleDialogs.count().catch(() => 0), 10);

  for (let i = count - 1; i >= 0; i--) {
    const d = roleDialogs.nth(i);
    if (!(await d.isVisible().catch(() => false))) continue;

    const txt = ((await d.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
    if (/Create alert on|アラートを作成|Open-ended alert|Once only|Toasts|Webhook|Cancel|Create/i.test(txt)) {
      return d;
    }
  }

  const titled = page.getByText(/Create alert on|アラートを作成/i).first();
  if (await titled.isVisible().catch(() => false)) {
    const parent = titled.locator('xpath=ancestor::*[@role="dialog" or contains(@class,"dialog") or contains(@class,"modal")][1]').first();
    if (await parent.isVisible().catch(() => false)) return parent;
  }

  return null;
}

async function ensureAlertTargetList(page, listName) {
  const dialog = await getAlertDialogRoot(page);
  if (!dialog) {
    await safeScreenshot(page, `alert_dialog_missing_for_target_${listName}`);
    throw new Error(`アラート対象リスト確認時にダイアログが見つかりませんでした: ${listName}`);
  }

  const dialogText = ((await dialog.textContent().catch(() => "")) || "").replace(/\s+/g, " ");

  if (dialogText.includes(listName)) {
    console.log(`Alert target list confirmed in dialog: ${listName}`);
    return;
  }

  const legacyDisclosure = dialog
    .locator('[data-qa-id="ui-kit-disclosure-control main-symbols-select"]')
    .first();

  const legacyVisible = await legacyDisclosure.isVisible().catch(() => false);

  if (legacyVisible) {
    const cur = ((await legacyDisclosure.textContent().catch(() => "")) || "").trim();
    if (cur.includes(listName)) {
      console.log(`Alert target list confirmed in selector: ${listName}`);
      return;
    }

    await legacyDisclosure.click({ force: true, timeout: 12000 });
    await page.waitForTimeout(700);

    const option = page
      .locator('[role="option"]')
      .filter({ hasText: new RegExp(`^${escapeRegex(listName)}$`) })
      .first();

    const ok = await safeClick(option, { timeout: 20000, force: true });
    if (!ok) {
      await safeScreenshot(page, `alert_target_option_not_found_${listName}`);
      throw new Error(`アラート対象リストを補正できませんでした: ${listName}`);
    }

    await page.waitForTimeout(700);

    const recheckText = ((await dialog.textContent().catch(() => "")) || "").replace(/\s+/g, " ");
    if (recheckText.includes(listName)) {
      console.log(`Alert target list corrected and confirmed: ${listName}`);
      return;
    }
  }

  await safeScreenshot(page, `alert_target_list_mismatch_${listName}`);
  throw new Error(`アラート対象リストを確認できませんでした: ${listName}`);
}

async function findVisibleAlertSubmitButton(page) {
  const btnCandidates = [
    page.getByRole("button", { name: /作成|Create|保存|Save/i }),
    page.locator('[data-name="submit-button"]'),
    page.locator('button[type="submit"]'),
  ];

  for (const locator of btnCandidates) {
    const count = await locator.count().catch(() => 0);
    for (let i = count - 1; i >= 0; i--) {
      const el = locator.nth(i);
      if (await el.isVisible().catch(() => false)) {
        return el;
      }
    }
  }

  return null;
}

async function submitAlertDialog(page) {
  console.log("Submitting alert dialog...");

  let targetBtn = await findVisibleAlertSubmitButton(page);
  if (!targetBtn) {
    await safeScreenshot(page, "alert_submit_button_not_found");
    throw new Error("アラート作成ボタンが見つかりませんでした");
  }

  let clicked = await clickBestEffort(targetBtn, 8000);
  if (!clicked) {
    await safeScreenshot(page, "alert_submit_click_failed");
    throw new Error("アラート作成ボタンをクリックできませんでした");
  }

  console.log("Submit button clicked! Waiting for dialog to close...");

  let dialogClosed = false;
  let promoRecoveryAttempted = false;

  for (let i = 0; i < 20; i++) {   // ← 14 → 20 に拡張
    await page.waitForTimeout(1500);

    if (await isWatchlistPromoDialogVisible(page)) {
      const promoText = await getWatchlistPromoDialogText(page);
      const isLimitPromo = /watchlist alerts? as its limit|watchlist.*limit|アラート.*上限/i.test(promoText);

      console.log(`[promo] Watchlist promo dialog detected (limit=${isLimitPromo})`);
      console.log(`[promo] ${promoText.replace(/\s+/g, " ").slice(0, 500)}`);

      const screenshotIndex = promoRecoveryAttempted ? 2 : 1;
      await safeScreenshot(page, `watchlist_promo_detected_${screenshotIndex}`);

      const closed = await closeWatchlistPromoDialog(page);
      if (!closed) {
        await safeScreenshot(page, `watchlist_promo_close_failed_${screenshotIndex}`);
        throw new Error("watchlist alert の案内モーダルを閉じられませんでした");
      }

      if (isLimitPromo) {
        if (promoRecoveryAttempted) {
          throw new Error(
            "watchlist alert の上限モーダルが回復処理後も表示されました。既存管理対象アラートが見つからないか、TradingView側の使用数反映が完了していません"
          );
        }
        promoRecoveryAttempted = true;
        const deletedCount = await recoverManagedAlertSlot(page);
        console.log(`[promo-recovery] rescan complete; deleted=${deletedCount}; retrying Create once`);
      } else {
        console.log("[promo] non-limit promo detected; retrying Create once after a short wait");
        await page.waitForTimeout(2000);
      }

      targetBtn = await findVisibleAlertSubmitButton(page);
      if (!targetBtn) {
        await safeScreenshot(page, `alert_submit_button_missing_after_promo_${screenshotIndex}`);
        throw new Error("案内モーダルを閉じた後、アラート作成ボタンが見つかりませんでした");
      }

      clicked = await clickBestEffort(targetBtn, 8000);
      if (!clicked) {
        await safeScreenshot(page, `alert_submit_retry_click_failed_${screenshotIndex}`);
        throw new Error("案内モーダル後のCreate再クリックに失敗しました");
      }

      continue;
    }

    const stillVisible = await targetBtn.isVisible().catch(() => false);
    if (!stillVisible) {
      dialogClosed = true;
      break;
    }

    const errorText = await page.locator("body").textContent().catch(() => "");
    if (/limit|上限|too many alerts|アラート数|cannot create|作成できません|プラン/i.test(errorText || "")) {
      await safeScreenshot(page, "alert_submit_limit_error");
      throw new Error("アラート作成時に上限または作成失敗メッセージを検知しました");
    }

    if (i < 19) {
      console.log("Dialog still visible, retrying click...");
      await clickBestEffort(targetBtn, 5000);
    }
  }

  if (!dialogClosed) {
    await safeScreenshot(page, "alert_submit_dialog_not_closed");
    throw new Error("アラート作成ダイアログが閉じませんでした。作成失敗の可能性があります");
  }

  await page.waitForTimeout(3000);
}

async function assertManagedAlertCreated(page, listName) {
  await ensureAlertsPanelOpen(page);

  let found = false;

  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(1200);

    const tickerItems = page.locator('[data-name="alert-item-ticker"]');
    const count = await tickerItems.count().catch(() => 0);

    for (let j = 0; j < count; j++) {
      const txt = (await tickerItems.nth(j).textContent().catch(() => "")).trim();
      if (txt.includes(listName) || txt.startsWith(listName)) {
        found = true;
        break;
      }
    }

    if (found) break;
  }

  if (!found) {
    await safeScreenshot(page, `alert_not_created_${Date.now()}`);
    throw new Error(`アラート作成後の確認に失敗しました: ${listName}`);
  }
}

// ==============================
// Indicator management
// ==============================

async function isIndicatorOnChart(page, indicatorName) {
  const shortName = indicatorName.split('(')[0].trim();

  // Method 1: Playwright locators on legend elements (stable data-name attributes)
  const legendSelectors = [
    '[data-name="legend-source-title"]',
    '[data-name="legend-source-item"]',
    '[data-name="pane-legend-line"]',
    '[class*="legendSourceTitle"]',
    '[class*="legendTitle"]',
  ];
  for (const sel of legendSelectors) {
    try {
      const el = page.locator(sel).filter({ hasText: shortName }).first();
      if (await el.isVisible().catch(() => false)) {
        console.log(`[indicator] found via selector "${sel}"`);
        return true;
      }
    } catch { /* ignore invalid selector */ }
  }

  // Method 2: JS evaluate — scan all legend/pane elements for the name
  const found = await page.evaluate((name) => {
    const areas = document.querySelectorAll(
      '[class*="legend"], [class*="pane-legend"], [data-name*="legend"]'
    );
    for (const el of areas) {
      if ((el.textContent || '').includes(name)) return true;
    }
    return false;
  }, shortName).catch(() => false);

  return found;
}

async function addIndicatorToChart(page, indicatorName) {
  console.log(`[indicator] Adding indicator: "${indicatorName}"`);
  await closeAnyMenu(page);
  await page.waitForTimeout(300);

  // Broad selector covering current and past TradingView indicator search inputs
  const SEARCH_INPUT_SELECTOR = [
    'input[data-role="search"]',
    'input[placeholder*="Search" i]',
    'input[placeholder*="検索"]',
    'input[placeholder*="インジケーター"]',
    'input[placeholder*="indicator" i]',
    'input[placeholder*="ストラテジー"]',
    'input[placeholder*="find" i]',
    'input[placeholder*="指標"]',
    'input[placeholder*="metrics" i]',
    'input[placeholder*="strategies" i]',
    'input[placeholder*="Indicators" i]',
  ].join(', ');

  // Container selectors for the indicators dialog panel
  const INDICATOR_PANEL_SELECTORS = [
    '[data-name="indicators-dialog"]',
    '[data-qa-id="indicators-dialog"]',
    '[data-id="indicators-dialog"]',
  ].join(', ');

  const isSearchPanelOpen = async () => {
    if (await page.locator(SEARCH_INPUT_SELECTOR).first().isVisible().catch(() => false)) return true;
    // Fallback: check if the indicators dialog container is visible
    if (await page.locator(INDICATOR_PANEL_SELECTORS).first().isVisible().catch(() => false)) return true;
    // Last resort: scan DOM for the panel title text
    return page.evaluate(() => {
      const titles = [
        'Indicators, metrics, and strategies',
        'インジケーター、指標、ストラテジー',
        'インジケーター・指標・ストラテジー',
      ];
      return [...document.querySelectorAll('div, span, h1, h2')].some(
        el => titles.some(t => el.textContent?.trim() === t) && el.offsetParent !== null
      );
    }).catch(() => false);
  };

  // Poll up to maxMs for the search panel to appear
  const waitForSearchPanel = async (maxMs = 2000) => {
    const step = 200;
    for (let elapsed = 0; elapsed < maxMs; elapsed += step) {
      if (await isSearchPanelOpen()) return true;
      await page.waitForTimeout(step);
    }
    return false;
  };

  // Open Indicators panel — ordered by specificity / recency
  const panelBtnCandidates = [
    page.locator('[data-name="open-indicators-dialog"]').first(),
    page.locator('[data-qa-id="header-toolbar-indicators"]').first(),
    page.locator('[data-name="header-toolbar-indicators"]').first(),
    page.locator('button[aria-label*="インジケーター"]').first(),
    page.locator('button[aria-label*="Indicators" i]').first(),
    page.locator('button[aria-label*="Indicator" i]').first(),
    page.getByText(/^インジケーター$|^Indicators$/).first(),
  ];

  let panelOpened = false;
  for (const btn of panelBtnCandidates) {
    if (!(await btn.isVisible().catch(() => false))) continue;
    if (!(await safeClick(btn, { timeout: 5000, force: true }))) continue;
    console.log(`[indicator] Clicked indicator button, waiting for search panel...`);
    panelOpened = await waitForSearchPanel(2000);
    if (panelOpened) break;
  }

  // Fallback: keyboard shortcut '/' (TradingView built-in)
  if (!panelOpened) {
    console.log(`[indicator] Button candidates failed, trying '/' shortcut`);
    // Click chart canvas to ensure keyboard focus is on the chart
    const chartCanvas = page.locator('canvas').first();
    await chartCanvas.click({ force: true }).catch(() => {});
    await page.waitForTimeout(200);
    await page.keyboard.press('/');
    panelOpened = await waitForSearchPanel(2000);
  }

  if (!panelOpened) {
    await safeScreenshot(page, 'indicator_panel_not_opened');
    throw new Error(`インジケーターパネルを開けませんでした: "${indicatorName}"`);
  }

  // Type indicator name in search box
  let searchInput = page.locator(SEARCH_INPUT_SELECTOR).first();
  if (!(await searchInput.isVisible().catch(() => false))) {
    // Panel detected via container/title but standard input selectors don't match.
    // Try progressively broader selectors to find the search input.
    const inputFallbacks = [
      page.locator(`${INDICATOR_PANEL_SELECTORS} input`).first(),
      page.locator('[role="dialog"]').filter({ hasText: /indicators|インジケーター|metrics|指標/i }).locator('input').first(),
      page.locator('[class*="dialog"]').filter({ hasText: /indicators|インジケーター/i }).locator('input').first(),
      page.locator('[class*="Dialog"]').filter({ hasText: /indicators|インジケーター/i }).locator('input').first(),
    ];
    for (const inp of inputFallbacks) {
      if (await inp.isVisible().catch(() => false)) {
        searchInput = inp;
        console.log(`[indicator] Found search input via fallback selector`);
        break;
      }
    }
  }
  if (!(await searchInput.isVisible().catch(() => false))) {
    await safeScreenshot(page, 'indicator_search_input_not_found');
    throw new Error(`インジケーター検索入力が見つかりませんでした: "${indicatorName}"`);
  }
  await searchInput.fill(indicatorName);
  await page.waitForTimeout(1500);

  // Click the matching search result
  const shortName = indicatorName.split('(')[0].trim();
  const resultCandidates = [
    page.locator('[data-name="item-name"]').filter({ hasText: indicatorName }).first(),
    page.locator('[data-name="item-name"]').filter({ hasText: shortName }).first(),
    page.locator('[class*="listItem"]').filter({ hasText: indicatorName }).first(),
    page.locator('[class*="listItem"]').filter({ hasText: shortName }).first(),
    page.locator('[class*="item"]').filter({ hasText: indicatorName }).first(),
    page.getByRole('listitem').filter({ hasText: indicatorName }).first(),
    page.getByRole('listitem').filter({ hasText: shortName }).first(),
    page.getByText(shortName, { exact: false }).first(),
  ];

  let added = false;
  for (const candidate of resultCandidates) {
    if (!(await candidate.isVisible().catch(() => false))) continue;
    if (await safeClick(candidate, { timeout: 5000, force: true })) {
      added = true;
      console.log(`[indicator] Clicked result for: "${indicatorName}"`);
      break;
    }
  }

  // Close the panel (Escape + close button fallback)
  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  const closeBtn = page.locator(
    'button[data-qa-id="close"], button[aria-label="Close"], button[aria-label="閉じる"]'
  ).first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click().catch(() => {});
    await page.waitForTimeout(500);
  }

  if (!added) {
    await safeScreenshot(page, 'indicator_result_not_found');
    throw new Error(`インジケーターが検索結果に見つかりませんでした: "${indicatorName}"`);
  }

  await page.waitForTimeout(2000);
  console.log(`[indicator] Indicator "${indicatorName}" added to chart`);
}

async function ensureIndicatorOnChart(page, indicatorName) {
  if (!indicatorName) return;
  console.log(`[indicator] Checking if "${indicatorName}" is on chart`);

  if (await isIndicatorOnChart(page, indicatorName)) {
    console.log(`[indicator] Already on chart: "${indicatorName}"`);
    return;
  }

  console.log(`[indicator] Not found on chart, adding: "${indicatorName}"`);
  await safeScreenshot(page, 'before_add_indicator');

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await addIndicatorToChart(page, indicatorName);
      if (await isIndicatorOnChart(page, indicatorName)) {
        console.log(`[indicator] Confirmed on chart after add: "${indicatorName}"`);
        return;
      }
      console.warn(`[indicator] Attempt ${attempt}: added but not yet visible`);
    } catch (err) {
      console.warn(`[indicator] Attempt ${attempt} failed: ${err.message}`);

      if (
        !tradingViewLoginRefreshAttempted &&
        /インジケーターが検索結果に見つかりません|インジケーター検索入力が見つかりません|インジケーターパネルを開けませんでした/i.test(err.message || "")
      ) {
        if (!(TRADINGVIEW_USERNAME && TRADINGVIEW_PASSWORD)) {
          await safeScreenshot(page, "indicator_missing_login_credentials_missing");
          throw new Error(
            "インジケーターが見つかりませんでした。ログイン切れの可能性がありますが、自動ログイン用の TRADINGVIEW_USERNAME または TRADINGVIEW_EMAIL と TRADINGVIEW_PASSWORD が未設定です。手動ログイン後に storage state を更新してください。"
          );
        }

        console.warn("[indicator] Private indicator was unavailable; refreshing TradingView login once.");
        tradingViewLoginRefreshAttempted = true;
        await loginToTradingView(page, "private indicator unavailable", { force: true });
        await page.waitForTimeout(1500);
        continue;
      }

      if (attempt < 3) await page.waitForTimeout(1500);
    }
  }

  // Don't throw — let selectAlertCondition fail with the original error if the indicator truly isn't available
  console.warn(`[indicator] Could not confirm "${indicatorName}" on chart. Proceeding anyway.`);
}

async function createWatchlistAlertIfPossible(page, listName) {
  console.log("Creating alert for:", listName);

  try {
    await switchWatchlistTo(page, listName);
    await page.waitForTimeout(4000);

    await ensureChartTimeframe(page, ALERT_TIMEFRAME_LABEL || "4 時間");

    // インジケーターがチャートに設定されていない場合は追加する
    await ensureIndicatorOnChart(page, ALERT_INDICATOR_SCRIPT_NAME);

    const chartTf = await getCurrentChartTimeframeText(page);
    console.log(`[alert] chart timeframe before create: "${chartTf}"`);

    // 作成前のヘッダー状態を保持
    const beforeHeader = await getCurrentWatchlistHeaderState(page);
    console.log(
      `[before-create] watchlist="${beforeHeader.text}" icons=${beforeHeader.iconCount}`
    );

    await clickAddAlertToList(page);
    await ensureAlertTargetList(page, listName);
    await logAlertIntervalState(page, `dialog-opened-${listName}`);

    await selectAlertCondition(page, ALERT_CONDITION_NAME);
    await logAlertIntervalState(page, `condition-selected-${listName}`);
    await assertAlertConditionSelected(page, ALERT_CONDITION_NAME, `before_alert_submit_${listName}`);

    await verifyAlertIntervalIsSameAsChart(page);

    await configureAlertWebhook(page, ALERT_WEBHOOK_URL);

    await safeScreenshot(page, `before_alert_submit_${listName}`);
    await submitAlertDialog(page);
    await safeScreenshot(page, `after_alert_submit_${listName}`);

    // まずはウォッチリストヘッダーの時計アイコン増加で確認
    const marked = await waitForWatchlistAlertMarker(
      page,
      listName,
      beforeHeader.iconCount
    );

    if (marked) {
      console.log(`Alert marker detected on watchlist header: ${listName}`);
      return;
    }

    // フォールバック: Alerts一覧確認（ただしここで即死させない）
    console.log(
      `[fallback] header marker not detected. trying alerts panel check: ${listName}`
    );

    try {
      await assertManagedAlertCreated(page, listName);
      console.log(`Alert confirmed in alerts list: ${listName}`);
      return;
    } catch (e) {
      await safeScreenshot(page, `alert_confirm_failed_${listName}`);
      throw new Error(
        `アラート作成後の確認に失敗しました: ${listName} / ${e?.message || e}`
      );
    }
  } catch (err) {
    console.error(`[alert] failed for watchlist="${listName}":`, err?.message || err);
    await debugDump(page, `error_${listName}`);
    await safeScreenshot(page, `failed_${listName}`);
    throw err;
  }
}

async function dumpAlertTickerTexts(page) {
  const arr = await getAllAlertTickerTexts(page);
  console.log("Current alert ticker texts:", JSON.stringify(arr, null, 2));
}

// ==============================
// Main
// ==============================
(async () => {
  let browser;
  let context;
  let page;
  let deletedAlertsThisRun = false;
  const localCdpUrl = validateLocalCdpUrl(TRADINGVIEW_CDP_URL);
  const usesLocalEdge = Boolean(localCdpUrl);
  let storageState = null;

  try {
    if (!usesLocalEdge && !TRADINGVIEW_STORAGE_STATE && !(TRADINGVIEW_USERNAME && TRADINGVIEW_PASSWORD)) {
      throw new Error(
        "Missing env: TRADINGVIEW_CDP_URL または TRADINGVIEW_STORAGE_STATE または TRADINGVIEW_USERNAME/TRADINGVIEW_PASSWORD"
      );
    }
    reqEnv("WATCHLIST_1_URL", WATCHLIST_1_URL);
    if (DO_CREATE_WATCHLIST_ALERT) validateAlertWebhookUrl(ALERT_WEBHOOK_URL);

    if (TRADINGVIEW_STORAGE_STATE) {
      try {
        storageState = parseStorageState(TRADINGVIEW_STORAGE_STATE);
      } catch (err) {
        if (!(TRADINGVIEW_USERNAME && TRADINGVIEW_PASSWORD)) throw err;
        console.warn(`[login] TRADINGVIEW_STORAGE_STATE parse failed; trying credential login instead: ${err.message}`);
      }
    }

    ensureDir(WORKDIR);

    console.log("WATCHLIST_1_FINAL_NAME:", WATCHLIST_1_FINAL_NAME);
    console.log("WATCHLIST_2_FINAL_NAME:", WATCHLIST_2_FINAL_NAME);

    console.log("Downloading watchlists...");

    const activeLists = [];

    await downloadToFile(WATCHLIST_1_URL, OUT1, "WATCHLIST_1_URL");
    activeLists.push({
      path: OUT1,
      prefix: WATCHLIST_1_PREFIX,
      finalName: WATCHLIST_1_FINAL_NAME,
    });

    const hasSecond = await downloadOptionalToFile(WATCHLIST_2_URL, OUT2, "WATCHLIST_2_URL");
    if (hasSecond) {
      activeLists.push({
        path: OUT2,
        prefix: WATCHLIST_2_PREFIX,
        finalName: WATCHLIST_2_FINAL_NAME,
      });
    }

    console.log(`Active watchlists: ${activeLists.length}`);

    const importedFinalNames = new Set();

    if (usesLocalEdge) {
      console.log("Connecting to the local Edge debugging endpoint...");
      browser = await chromium.connectOverCDP(localCdpUrl);
      context = browser.contexts()[0];
      if (!context) {
        throw new Error("Local Edge has no browser context. Start the dedicated TradingView Edge profile first.");
      }
      // Reuse the updater-owned tab when a previous run was interrupted.
      // Never navigate or close a tab that belongs to the user.
      page = await getOrCreateUpdaterPage(context);
      const seedResult = await seedCdpContextFromStorageState(context, page, storageState);
      if (seedResult.seeded) {
        console.log(
          `[login] Seeded the dedicated Edge profile with ${seedResult.cookieCount} cookies and ${seedResult.originCount} local-storage origin(s).`,
        );
      }
    } else {
      console.log("Launching Playwright...");
      browser = await chromium.launch({
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });

      context = await browser.newContext({
        ...(storageState ? { storageState } : {}),
        viewport: { width: 1600, height: 1200 },
      });
      page = await context.newPage();
    }

    page.setDefaultTimeout(STEP_TIMEOUT);
    page.setDefaultNavigationTimeout(NAV_TIMEOUT);

    console.log("Opening TradingView...");
    await page.goto("https://www.tradingview.com/chart/", { waitUntil: "domcontentloaded" });
    await waitForNetworkIdleBestEffort(page, "TradingView startup");
    await waitForTradingViewReady(page);  // 新しい関数を使用
    await markOwnedPage(page, UPDATER_TAB_MARKER, "updater");

    // A different device can invalidate the TradingView session while this
    // The local Edge remains open. Reclaim the TradingView session before any mutation.
    if (await reconnectTradingViewSessionIfNeeded(page)) {
      await waitForTradingViewReady(page);
    }

    // オファー / フラッシュセール ポップアップを proactive に閉じる
    if (await isOfferPopupVisible(page)) {
      console.log("[offer-popup] offer popup detected on page load, closing...");
      await safeScreenshot(page, "offer_popup_detected");
      await closeOfferPopup(page);
    }

    if (await ensureTradingViewLoggedIn(page)) {
      if (await isOfferPopupVisible(page)) {
        console.log("[offer-popup] offer popup detected after login, closing...");
        await safeScreenshot(page, "offer_popup_after_login");
        await closeOfferPopup(page);
      }
    }

    if (await isTradingViewLoginRequired(page)) {
      await safeScreenshot(page, "need_login");
      throw new Error("TradingView がログイン状態ではありません");
    }

    if (DO_DELETE_ALERTS) {
      console.log("Before delete: alert ticker dump");
      await dumpAlertTickerTexts(page);

      console.log("Deleting old alerts...");
      await deleteManagedAlerts(page, [WATCHLIST_1_PREFIX, WATCHLIST_2_PREFIX]);
      await assertNoManagedAlertsRemain(page, [WATCHLIST_1_PREFIX, WATCHLIST_2_PREFIX]);

      console.log("After delete: alert ticker dump");
      await dumpAlertTickerTexts(page);

      deletedAlertsThisRun = true;
    }

    if (DO_DELETE_WATCHLISTS && DO_IMPORT_WATCHLISTS && activeLists.length > 0) {
      // TradingView は最後の作成済みウォッチリストを削除できない。
      // 新しい1件を先に作成し、古い管理対象を削除できる状態を維持する。
      const anchorList = activeLists[0];
      console.log(`Importing replacement anchor before deleting old watchlists: ${anchorList.finalName}`);
      await importWatchlistFromFile(page, anchorList.path, anchorList.finalName);
      await assertWatchlistExists(page, anchorList.finalName);
      importedFinalNames.add(anchorList.finalName);
    }

    if (DO_DELETE_WATCHLISTS) {
      console.log("Deleting old watchlists...");
      const protectedNames = DO_IMPORT_WATCHLISTS
        ? activeLists.map(list => list.finalName)
        : [];
      await deleteManagedWatchlistsByPrefix(page, WATCHLIST_1_PREFIX, { protectedNames });
      await deleteManagedWatchlistsByPrefix(page, WATCHLIST_2_PREFIX, { protectedNames });
    }

    if (DO_IMPORT_WATCHLISTS) {
      console.log("Importing watchlists...");
      for (const list of activeLists) {
        if (importedFinalNames.has(list.finalName)) {
          console.log(`Already imported replacement anchor: ${list.finalName}`);
          continue;
        }
        await importWatchlistFromFile(page, list.path, list.finalName);
        await assertWatchlistExists(page, list.finalName);
      }
    }

    if (DO_CREATE_WATCHLIST_ALERT) {
      if (deletedAlertsThisRun) {
        console.log(`Waiting ${ALERT_SLOT_RELEASE_WAIT_MS}ms for TradingView alert slot release...`);
        await page.waitForTimeout(ALERT_SLOT_RELEASE_WAIT_MS);
      }

      console.log("Creating watchlist alerts...");
      for (const list of activeLists) {
        await createWatchlistAlertIfPossible(page, list.finalName);
      }

      console.log("After create: alert ticker dump");
      try {
        await dumpAlertTickerTexts(page);
      } catch (e) {
        console.log("Skip alert ticker dump after create:", e?.message || e);
      }
    }

    console.log("DONE.");
    await safeScreenshot(page, "done");
    await releaseUpdaterPage(page, browser, usesLocalEdge);
    process.exit(0);
  } catch (err) {
    console.error("FAILED:", err?.message || err);
    if (page) {
      await debugDump(page, "final_error");
      await safeScreenshot(page, "failed");
    }
    await releaseUpdaterPage(page, browser, usesLocalEdge);
    process.exit(1);
  }
})();
