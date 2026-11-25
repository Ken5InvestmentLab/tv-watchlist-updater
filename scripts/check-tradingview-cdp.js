const DEFAULT_TIMEOUT_MS = 8000;

async function checkCdpReady(endpoint, { chromium, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const url = new URL(endpoint);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username || url.password
  ) {
    throw new Error("The CDP readiness check requires a loopback HTTP endpoint.");
  }

  chromium ??= require("playwright").chromium;
  let timer;
  const operation = (async () => {
    const browser = await chromium.connectOverCDP(url.origin, { timeout: timeoutMs });
    try {
      if (!browser.contexts().length) {
        throw new Error("The dedicated Edge browser has no browser context.");
      }
    } finally {
      // For a CDP connection this disconnects the client, leaving Edge and its
      // existing tabs open. The probe never creates, navigates, or closes tabs.
      await browser.close();
    }
  })();

  try {
    await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("The Edge CDP readiness check timed out.")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

if (require.main === module) {
  // Bound the whole child process, including a stalled Playwright disconnect.
  setTimeout(() => {
    console.error("The Edge CDP readiness process exceeded its time limit.");
    process.exit(1);
  }, DEFAULT_TIMEOUT_MS + 2000);
  checkCdpReady(process.argv[2] || "http://127.0.0.1:9223").then(
    () => {
      console.log("TradingView Edge accepts Playwright CDP connections.");
      process.exit(0);
    },
    () => {
      console.error("TradingView Edge failed the Playwright CDP readiness check.");
      process.exit(1);
    },
  );
}

module.exports = { checkCdpReady };
