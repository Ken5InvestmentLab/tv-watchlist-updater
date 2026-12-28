const test = require("node:test");
const assert = require("node:assert/strict");
const { assertDedicatedEdge, createSessionRecovery, SessionStop } = require("./session-recovery");

function chart(overrides = {}) {
  const state = {
    owned: true, signedIn: true, dialog: "Session disconnected", button: true,
    clicks: 0, disconnects: 1, body: "", checked: 0, ...overrides,
  };
  const dialog = {
    getByRole(role, { name }) {
      assert.equal(role, "button");
      assert.match("Connect", name);
      assert.doesNotMatch("Connect account", name);
      return {
        isVisible: async () => state.button,
        click: async options => {
          assert.ok(!options.force && options.timeout > 0);
          state.clicks++;
          state.disconnects--;
          state.onClick?.(state);
        },
      };
    },
  };
  return {
    state,
    url: () => state.url ?? "https://www.tradingview.com/chart/",
    waitForTimeout: async () => {},
    locator(selector) {
      if (selector.includes('[role="dialog"]')) {
        assert.match(selector, /:visible/);
        return { filter: ({ hasText }) => ({ first: () => ({
          ...dialog,
          isVisible: async () => state.disconnects > 0 && hasText.test(state.dialog),
        }) }) };
      }
      if (selector === "body") return { innerText: async () => state.body };
      if (selector.includes("password")) return { count: async () => Number(!!state.loginForm) };
      if (selector.includes("Logged in")) {
        return { first: () => ({ waitFor: async () => { if (!state.signedIn) throw Error("signed out"); } }) };
      }
      assert.match(selector, /canvas:visible/);
      return { first: () => ({ waitFor: async () => { state.checked++; } }) };
    },
  };
}

const recovery = limit => createSessionRecovery({ isOwned: page => page.state.owned, limit });

test("only the dedicated loopback endpoint can pass the Windows profile check", () => {
  const endpoint = "http://127.0.0.1:9223";
  let calls = 0;
  const verify = (exe, args) => {
    calls++;
    assert.equal(exe, "powershell.exe");
    assert.match(args.at(-1), /assert-tradingview-edge\.ps1$/);
  };
  for (const other of ["", "http://localhost:9222", "http://127.0.0.1:9224", "https://example.com"]) {
    assert.throws(() => assertDedicatedEdge(other, verify), SessionStop);
  }
  assertDedicatedEdge(endpoint, verify);
  assert.equal(calls, 1);
  assert.throws(() => assertDedicatedEdge(endpoint, () => { throw Error("wrong profile"); }), /wrong profile/);
});

test("normal and recovery tabs share the cap, stopping early when connected", async () => {
  const reconnect = recovery();
  const first = chart();
  const second = chart({ disconnects: 2 });
  assert.equal(await reconnect(first), true);
  assert.equal(await reconnect(first), false);
  assert.equal(await reconnect(second), true);
  assert.equal(first.state.checked + second.state.checked, 2);
  second.state.disconnects = 1;
  await assert.rejects(reconnect(second), /上限/);
  assert.equal(first.state.clicks + second.state.clicks, 3);
});

test("persistent conflicts cannot exceed three clicks or a smaller configured limit", async () => {
  for (const [limit, clicks] of [[99, 3], [2, 2], [0, 0], [NaN, 0], [Infinity, 0]]) {
    const page = chart({ disconnects: 12 });
    await assert.rejects(recovery(limit)(page), /上限/);
    assert.equal(page.state.clicks, clicks);
  }
});

test("unrelated dialogs, ordinary tabs and authentication barriers never get a Connect click", async () => {
  const unrelated = chart({ dialog: "Connect your broker" });
  assert.equal(await recovery()(unrelated), false);
  assert.equal(unrelated.state.clicks, 0);
  for (const options of [
    { owned: false }, { signedIn: false }, { loginForm: true }, { button: false },
    { url: "https://www.tradingview.com.example.org/chart/" },
    ...["OTP", "確認コード", "CAPTCHA", "Access denied", "Too many requests"].map(body => ({ body })),
  ]) {
    const page = chart(options);
    await assert.rejects(recovery()(page), SessionStop);
    assert.equal(page.state.clicks, 0);
  }
});

test("a challenge after Connect stops the updater before another attempt", async () => {
  const page = chart({ disconnects: 2, onClick: state => { state.body = "Verification code"; } });
  await assert.rejects(recovery()(page), SessionStop);
  assert.equal(page.state.clicks, 1);
  assert.equal(page.state.checked, 0);
});
