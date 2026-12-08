// Fetching, snapshotting and diffing. Shared by the service worker and the popup.

const API = (id) => `https://steamhunters.com/api/steam-users/${id}/licenses`;
const MAX_REPORTS = 50;

export async function resolveSteamId(input) {
  const profile = input.trim().replace(/\/+$/, "");
  const id = profile.match(/(\d{17})$/);
  if (id) return id[1];
  const vanity = profile.split("/").pop();
  const res = await fetch(`https://steamcommunity.com/id/${encodeURIComponent(vanity)}/?xml=1`);
  const m = (await res.text()).match(/<steamID64>(\d{17})<\/steamID64>/);
  if (!m) throw new Error(`Couldn't find a Steam profile for "${input}"`);
  return m[1];
}

// Switching account wipes history: snapshots and reports belong to one profile.
export async function setAccount(profile) {
  const steamId = await resolveSteamId(profile);
  const { steamId: current } = await chrome.storage.local.get("steamId");
  if (steamId !== current) {
    await chrome.storage.local.remove(["snapshot", "reports", "unseen", "lastCheck", "lastError"]);
    await chrome.storage.local.set({ steamId });
  }
  return steamId;
}

// { appid: { name, value, mine, unlocked } } for games that carry achievements.
// `mine` is rawPoints: the cached license points Steam Hunters sums into a profile's total. `points` is a
// fresh value that can run ahead of the cache, so totals built from it drift from the profile and then
// jump when maintenance refreshes the cache. Older API responses only have `points`.
async function fetchGames(steamId) {
  const res = await fetch(API(steamId));
  if (!res.ok) throw new Error(`Steam Hunters returned HTTP ${res.status}`);
  const games = {};
  for (const [appid, lic] of Object.entries(await res.json())) {
    if (!lic.app.achievementCount) continue;
    games[appid] = {
      name: lic.app.name || `App ${appid}`,
      value: lic.app.points ?? 0,
      mine: lic.rawPoints ?? lic.points ?? 0,
      unlocked: lic.achievementUnlockCount ?? 0,
    };
  }
  return games;
}

// Values drift by a few points all day as players unlock things, so small moves aren't maintenance.
export const DEFAULT_MIN_CHANGE = 5;

export function diff(prev, next, minChange = DEFAULT_MIN_CHANGE) {
  const rows = [];
  for (const [appid, g] of Object.entries(next)) {
    const o = prev[appid];
    // Your points can move while the game's value doesn't: maintenance refreshes the cached license points.
    if (!o || (Math.abs(g.value - o.value) < minChange && g.mine === o.mine)) continue;
    rows.push({
      appid,
      name: g.name,
      oldValue: o.value,
      value: g.value,
      dValue: g.value - o.value,
      oldMine: o.mine,
      mine: g.mine,
      dMine: g.mine - o.mine,
      newUnlocks: g.unlocked - o.unlocked,
    });
  }
  return rows.sort((a, b) => b.dValue - a.dValue);
}

// Snapshots from before 0.5.0 hold fresh `points` as `mine`. Take today's `mine` for them so the switch to
// rawPoints isn't reported as a change; game values are kept.
const rebaseMine = (old, games) =>
  Object.fromEntries(Object.entries(old).map(([id, g]) => [id, games[id] ? { ...g, mine: games[id].mine } : g]));

const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// One report per local day: today's moves against where each game stood when the day began.
// A day's baseline is the last snapshot of the day before, so nothing falls between days.
// Returns { baseline, gameCount, report|null, changed }.
export async function check() {
  const { steamId, snapshot, dayBase, minChange } =
    await chrome.storage.local.get(["steamId", "snapshot", "dayBase", "minChange"]);
  if (!steamId) throw new Error("Set your Steam profile first");
  const games = await fetchGames(steamId);
  const gameCount = Object.keys(games).length;
  if (!gameCount) throw new Error("No games found. Is the profile public and synced on Steam Hunters?");

  const now = new Date().toISOString();
  const today = localDate();
  let base = dayBase?.date === today ? dayBase
    : { date: today, at: snapshot?.at ?? now, games: snapshot?.games ?? games, raw: snapshot ? !!snapshot.raw : true };
  if (!base.raw) base = { ...base, games: rebaseMine(base.games, games), raw: true };
  await chrome.storage.local.set({ snapshot: { at: now, games, raw: true }, dayBase: base, lastCheck: now, lastError: null });
  if (!snapshot) return { baseline: true, gameCount, report: null, changed: false };

  const rows = diff(base.games, games, minChange ?? DEFAULT_MIN_CHANGE);
  const { reports = [] } = await chrome.storage.local.get("reports");
  const earlier = reports.find((r) => r.date === today);
  const others = reports.filter((r) => r.date !== today);
  const report = rows.length ? { date: today, at: now, since: base.at, rows } : null;
  const signature = (rs) => rs?.map((r) => `${r.appid}:${r.dValue}:${r.dMine}`).join() ?? "";
  const changed = !!report && signature(rows) !== signature(earlier?.rows);
  await chrome.storage.local.set({
    reports: (report ? [report, ...others] : others).slice(0, MAX_REPORTS),
    ...(changed && { unseen: true }),
  });
  return { baseline: false, gameCount, report, changed };
}
