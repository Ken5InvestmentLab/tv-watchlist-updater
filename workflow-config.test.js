const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = __dirname;

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

test("debug screenshot failures cannot override the updater result", () => {
  const workflow = readRepoFile(".github/workflows/update-tradingview.yml");
  const updater = workflow.match(/- name: Run updater[\s\S]*?(?=\n      - name:)/)?.[0];
  const screenshots = workflow.match(/- name: Upload debug screenshots[\s\S]*?(?=\n      - name:)/)?.[0];

  assert.ok(updater);
  assert.doesNotMatch(updater, /continue-on-error:\s*true/);
  assert.ok(screenshots);
  assert.match(screenshots, /\r?\n        if: failure\(\)\r?\n/);
  assert.match(screenshots, /\r?\n        continue-on-error: true\r?\n/);
  assert.match(screenshots, /\r?\n          retention-days: 2\r?\n/);
});

test("Discord notification steps use the Node helper through an ASCII cmd wrapper", () => {
  const workflow = readRepoFile(".github/workflows/update-tradingview.yml");
  const notificationSections = workflow.match(
    /- name: Notify Discord on (?:Success|Failure)[\s\S]*?(?=\n      - name:|$)/g,
  );

  assert.equal(notificationSections?.length, 2);
  assert.match(notificationSections[0], /\r?\n        shell: cmd\r?\n/);
  assert.match(notificationSections[0], /run: node scripts\/notify-discord\.js success/);
  assert.match(notificationSections[1], /\r?\n        shell: cmd\r?\n/);
  assert.match(notificationSections[1], /run: node scripts\/notify-discord\.js failure/);

  const combined = notificationSections.join("\n");
  assert.doesNotMatch(combined, /Invoke-RestMethod|ConvertTo-Json|shell: pwsh|shell: powershell/);
});

test("runner setup keeps logon startup and installs the daily readiness task", () => {
  const setupScript = readRepoFile("scripts/setup-local-runner.ps1");

  assert.match(setupScript, /TVWatchlistLocalRunner\.cmd/);
  assert.match(
    setupScript,
    /schtasks\.exe \/Create \/TN \$taskName \/SC DAILY \/ST "09:05"/,
  );
  assert.match(setupScript, /powershell\.exe -NoProfile -WindowStyle Hidden/);
});

test("the local runner uses UTF-8 for generated self-update scripts with Japanese paths", () => {
  const launcher = readRepoFile("scripts/start-local-runner.ps1");
  assert.match(launcher, /Start-Process -FilePath "cmd\.exe"[^\r\n]*chcp 65001 >nul && [^\r\n]*\$runCommand/);
});

test("Edge launcher uses and repairs only the updater-owned non-default profile", () => {
  const launcher = readRepoFile("scripts/start-tradingview-chrome.ps1");
  const edgeCheck = readRepoFile("scripts/ensure-tradingview-edge.ps1");

  assert.match(launcher, /TVWatchlistUpdater\\EdgeUserData/);
  assert.doesNotMatch(launcher, /Microsoft\\Edge\\User Data/);
  assert.match(launcher, /CommandLine\.IndexOf\(\$profileDir/);
  assert.match(launcher, /Stop-Process -Id \$_\.ProcessId/);
  assert.doesNotMatch(edgeCheck, /Get-Process msedge/);
});

test("the updater checks a real Edge connection after dependencies and before mutations", () => {
  const workflow = readRepoFile(".github/workflows/update-tradingview.yml");
  const launcher = readRepoFile("scripts/start-tradingview-chrome.ps1");
  const edgeCheck = readRepoFile("scripts/ensure-tradingview-edge.ps1");
  const install = workflow.indexOf("- name: Install deps");
  const readiness = workflow.indexOf("- name: Verify dedicated Edge readiness");
  const updater = workflow.indexOf("- name: Run updater");

  assert.ok(install >= 0 && readiness > install && updater > readiness);
  assert.match(workflow.slice(readiness, updater), /run: \.\/scripts\/ensure-tradingview-edge\.ps1/);
  assert.match(launcher, /check-tradingview-cdp\.js/);
  assert.match(launcher, /Start-Process -FilePath \$edge -WindowStyle Hidden/);
  assert.match(edgeCheck, /& \$launcher -DebugPort \$DebugPort/);
  assert.doesNotMatch(edgeCheck, /Invoke-RestMethod/);
});
