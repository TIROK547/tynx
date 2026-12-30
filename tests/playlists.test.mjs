import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const { publicPlaylists, libraryFilter, rankFeed, matchesLength } = runInNewContext(
  readFileSync(new URL("../services/frontend/static/feed.js", import.meta.url), "utf8") +
    "\n({ publicPlaylists, libraryFilter, rankFeed, matchesLength })"
);

const tracks = ["one:1", "two:1", "two:2", "closed:1"].map(id => ({
  id, channel: id.split(":")[0], artist: "The Band", title: id,
}));
const channels = new Map(tracks.map(({ channel }) => [channel, {
  visibility: channel === "closed" ? "private" : "public",
}]));

test("channel and playlist selections form a union, including after unfollow", () => {
  const sources = new Map([["one", true], ["user-a", true], ["user-b", false]]);
  const lists = new Map([["user-a", { tracks: tracks.slice(0, 2) }], ["user-b", { tracks: tracks.slice(1) }]]);
  const library = () => tracks.filter(libraryFilter(sources, lists, false));
  assert.deepEqual(library(), tracks.slice(0, 2));
  sources.delete("one");
  assert.deepEqual(library(), tracks.slice(0, 2));
  lists.get("user-a").tracks.push(tracks[2]);
  assert.deepEqual(library(), tracks.slice(0, 3));
  sources.delete("user-a");
  assert.deepEqual(library(), []);
  assert.deepEqual(tracks.filter(libraryFilter(sources, lists, true)), tracks);
});

test("generated follows pick up new tracks and exclude private channels", () => {
  const follows = new Map([["artist-the%20band", true]]);
  for (const size of [2, 3, 4]) {
    const groups = publicPlaylists(tracks.slice(0, size), channels, true);
    assert.deepEqual(tracks.filter(libraryFilter(follows, groups, false)), tracks.slice(0, Math.min(3, size)));
  }
});

test("a followed group can still be opened when it drops below the discovery threshold", () => {
  const id = "artist-the%20band";
  const follows = new Map([[id, true], ["user-removed", true]]);
  for (const size of [1, 0]) {
    const catalog = tracks.slice(0, size);
    const groups = publicPlaylists(catalog, channels, true, follows);
    assert.equal(groups.get(id).tracks.length, size);
    assert.equal(groups.has("user-removed"), false);
    assert.equal(publicPlaylists(catalog, channels, true).has(id), false);
  }
});

test("play charts respect play order, channel visibility and blocked tracks", () => {
  const charts = ["closed:1", "two:2", "two:1", "one:1"].map((key, i) => ({ key, plays: 10 - i }));
  const available = new Set(["one", "two"]);
  const catalog = tracks.map((t, i) => ({ ...t, date: "2026-12-0" + (i + 1) }));
  const feed = (sort, blocked) => Array.from(
    rankFeed(catalog, available, new Set(["one"]), charts, t => t.id === blocked, sort).mixed,
    t => t.id,
  );
  assert.deepEqual(feed("recommended"), ["one:1", "two:2", "two:1"]);
  assert.deepEqual(feed("day"), ["two:2", "two:1", "one:1"]);
  assert.deepEqual(feed("week", "two:2"), ["two:1", "one:1"]);
  assert.deepEqual(feed("new", "two:1"), ["two:2", "one:1"]);
  charts.length = 0;
  assert.deepEqual(feed("day"), []);
  assert.deepEqual(feed("new"), ["two:2", "two:1", "one:1"]);
});

test("track length filters include both boundaries and skip unknown durations", () => {
  const lengths = [0, 179, 180, 300, 301];
  const matches = filter => lengths.filter(seconds => matchesLength(seconds, filter));
  assert.deepEqual(matches("short"), [179]);
  assert.deepEqual(matches("medium"), [180, 300]);
  assert.deepEqual(matches("long"), [301]);
});
