const test = require("node:test");
const assert = require("node:assert/strict");
const { checkCdpReady } = require("./scripts/check-tradingview-cdp");

test("readiness attaches and disconnects without touching existing tabs", async () => {
  let disconnected = false;
  await checkCdpReady("http://127.0.0.1:9223", {
    chromium: {
      async connectOverCDP(endpoint, options) {
        assert.equal(endpoint, "http://127.0.0.1:9223");
        assert.ok(options.timeout > 0);
        return {
          contexts: () => [{}],
          async close() { disconnected = true; },
        };
      },
    },
  });
  assert.equal(disconnected, true);
});

test("an HTTP endpoint is insufficient if Playwright cannot attach", async () => {
  await assert.rejects(checkCdpReady("http://127.0.0.1:9223", {
    chromium: { async connectOverCDP() { throw new Error("attachment failed"); } },
  }), /attachment failed/);
});

test("stalled attachment and disconnect are both bounded", async (t) => {
  for (const phase of ["attach", "disconnect"]) {
    await t.test(phase, async () => {
      await assert.rejects(checkCdpReady("http://127.0.0.1:9223", {
        timeoutMs: 20,
        chromium: {
          async connectOverCDP() {
            if (phase === "attach") return new Promise(() => {});
            return { contexts: () => [{}], close: () => new Promise(() => {}) };
          },
        },
      }), /timed out/);
    });
  }
});

test("a missing context fails readiness and still disconnects", async () => {
  let disconnected = false;
  await assert.rejects(checkCdpReady("http://127.0.0.1:9223", {
    chromium: {
      async connectOverCDP() {
        return { contexts: () => [], async close() { disconnected = true; } };
      },
    },
  }), /no browser context/);
  assert.equal(disconnected, true);
});

test("remote endpoints are rejected before connecting", async () => {
  await assert.rejects(checkCdpReady("https://example.com"), /loopback HTTP endpoint/);
});
