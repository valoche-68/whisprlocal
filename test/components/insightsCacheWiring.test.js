const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const read = (relativePath) => readFileSync(join(__dirname, "../..", relativePath), "utf8");

// Reopening Insights paints what this session already fetched. What it must
// never do is hide a newer answer the user asked for, or keep a board a gate
// has since refused.
test("the leaderboard paints a kept board first and never keeps one a gate refused", () => {
  const section = read("src/components/LeaderboardSection.tsx");
  const load = section.slice(section.indexOf("const load = useCallback"));

  assert.ok(
    load.indexOf("readCachedLeaderboard(accountId, selectedRequestKey)") <
      load.indexOf("LeaderboardService.getLeaderboard("),
    "a kept board is shown before the request goes out"
  );
  assert.ok(
    load.includes("if (isInsightFresh(cachedBoard)) {") &&
      load.indexOf("setLoading(false);", load.indexOf("if (isInsightFresh(cachedBoard)) {")) <
        load.indexOf("LeaderboardService.getLeaderboard("),
    "a fresh kept board settles the spinner of the load it retired"
  );
  assert.ok(load.includes("cacheLeaderboard(accountId, responseRequestKey, nextLeaderboard)"));
  assert.ok(
    section.includes(
      "clearCachedLeaderboards({ revalidate: false });\n                  void load();"
    ),
    "Refresh asks the cloud rather than the kept board"
  );
  assert.ok(section.includes("cacheLeaderboardAccess(accountId, response);"));
  // A session that validates after mount skips the read, so the kept answer has
  // to reach the screen there, or the Sign-in card set by the first pass stays up.
  const skip = section.slice(section.indexOf("if (cached && isInsightFresh(cached)) {"));
  assert.ok(skip.indexOf("setAccess(cached.value);") < skip.indexOf("return;"));
  assert.ok(skip.indexOf("setAccessError(null);") < skip.indexOf("return;"));
});

test("joining, leaving or deleting a workspace drops the kept leaderboards", () => {
  assert.ok(read("src/services/workspaceActions.ts").includes("clearCachedLeaderboards();"));
  assert.ok(
    read("src/services/membershipActions.ts").includes(
      "clearCachedLeaderboards({ revalidate: revalidateLeaderboards });"
    )
  );
  assert.ok(read("src/stores/workspaceStore.ts").includes("clearCachedLeaderboards();"));
  const section = read("src/components/LeaderboardSection.tsx");
  const requestJoin = section.slice(section.indexOf("const requestJoin = async"));
  assert.ok(
    requestJoin.indexOf("clearCachedLeaderboards({ revalidate: false });") <
      requestJoin.indexOf("setAccess((current) =>"),
    "a join request changes the access answer a reopened Insights would show"
  );
});

// The local edition has no account summary or remote cache. Exercise the
// rendered statistics, including the refresh sent after a history change.
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { ENGLISH_I18N_MOCK, installHappyDom } = require("../lib/happyDomDialog");
const translations = require("../../src/locales/en/translation.json").insights;

let dom;
let Insights;
test.before(async (t) => {
  dom = await installHappyDom();
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": ENGLISH_I18N_MOCK,
      "/hooks/useHotkey": 'export const useHotkey = () => ({hotkey: "Ctrl+F9"});',
      "/hooks/useSettings": "export const useSettings = () => ({dataRetentionEnabled: true});",
      "/ui/tooltip": "export const Tooltip = ({children}) => children;",
      "/ui/DictationHotkeyHint": "export default function Hint() { return null; }",
    },
  });
  ({ default: Insights } = await vite.ssrLoadModule("/components/InsightsView.tsx"));
});

test.after(async () => dom.happyWindow.happyDOM.close());

async function renderUsage(t, readSummary) {
  const { happyWindow, createRoot } = dom;
  const container = happyWindow.document.createElement("div");
  let notify;
  let remoteCalls = 0;
  happyWindow.electronAPI = {
    getAnalyticsSummary: readSummary,
    onAnalyticsChanged: (callback) => {
      notify = callback;
      return () => {
        notify = null;
      };
    },
    cloudApiRequest: () => {
      remoteCalls++;
    },
  };
  const root = createRoot(container);
  t.after(async () => {
    await React.act(async () => root.unmount());
    assert.equal(notify, null);
    assert.equal(remoteCalls, 0);
  });
  await React.act(async () => root.render(React.createElement(Insights)));
  return { container, refresh: () => React.act(async () => notify()) };
}

const sample = { totalWords: 735, totalDictations: 4, currentStreakDays: 2, daily: [] };

test("Insights reads local totals on mount and on each dictation without a cloud account", async (t) => {
  let summary = sample;
  const { container, refresh } = await renderUsage(t, async () => summary);
  assert.ok(container.textContent.includes(translations.onDevice));
  assert.ok(container.textContent.includes("735"));
  summary = { ...sample, totalWords: 784 };
  await refresh();
  assert.ok(container.textContent.includes("784"));
  assert.ok(!container.textContent.includes("735"));
});

test("clearing or shortening local history retires even an in-flight Insights read", async (t) => {
  const old = Promise.withResolvers();
  let first = true;
  const { container, refresh } = await renderUsage(t, () => {
    if (!first) return Promise.resolve({ ...sample, totalWords: 0, totalDictations: 0 });
    first = false;
    return old.promise;
  });
  await refresh();
  assert.ok(container.textContent.includes(translations.emptyTitle));
  await React.act(async () => old.resolve(sample));
  assert.ok(container.textContent.includes(translations.emptyTitle));
  assert.ok(!container.textContent.includes("735"));
});
