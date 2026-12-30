function matchesLength(seconds, length) {
  if (!(seconds > 0)) return false;
  if (length === "short") return seconds < 180;
  if (length === "long") return seconds > 300;
  return seconds >= 180 && seconds <= 300;
}

function rankFeed(tracks, publicIds, follows, topPlays, isBlacklisted, sort = "recommended") {
  const plays = new Map((topPlays || []).map(({ key, plays: count }, index) => [key, [index, count]]));
  const available = tracks.filter(track => publicIds.has(track.channel) && !isBlacklisted(track));
  if (sort === "new") return { mixed: available.sort((a, b) => b.date.localeCompare(a.date)), plays };
  if (sort !== "recommended") {
    // A chart must preserve the API order, even for consecutive tracks from the same channel.
    const mixed = available.filter(track => plays.has(track.id)).sort((a, b) => plays.get(a.id)[0] - plays.get(b.id)[0]);
    return { mixed, plays };
  }
  const ranked = available.sort((a, b) => {
    const familiar = Number(follows.has(b.channel)) - Number(follows.has(a.channel));
    if (familiar) return familiar;
    const left = plays.get(a.id), right = plays.get(b.id);
    if (left && right) return left[0] - right[0];
    return left ? -1 : right ? 1 : b.date.localeCompare(a.date);
  });
  // Alternate channels so one prolific playlist doesn't fill the feed.
  const queues = new Map();
  for (const track of ranked) {
    if (!queues.has(track.channel)) queues.set(track.channel, []);
    queues.get(track.channel).push(track);
  }
  const mixed = [];
  // Read one round at a time without copying or shifting the remaining tracks.
  for (let round = 0; queues.size; round++) {
    for (const [channel, queue] of queues) {
      mixed.push(queue[round]);
      if (round + 1 === queue.length) queues.delete(channel);
    }
  }
  return { mixed, plays };
}

function publicPlaylists(tracks, channelInfo, managed, follows = new Map()) {
  const groups = new Map();
  function add(kind, label, track) {
    const name = label.normalize("NFKC").replace(/\s+/g, " ").trim();
    if (!name || name.length > 80 || /^(?:<unknown>|unknown(?: artist)?|various artists|other|none|n\/a|\d+)$/i.test(name)
        || /https?:|@|www\./i.test(name)) return;
    const id = kind + "-" + encodeURIComponent(name.toLowerCase());
    if (!groups.has(id)) groups.set(id, { id, kind, name, tracks: [] });
    const group = groups.get(id);
    if (group.tracks.at(-1) !== track) group.tracks.push(track);
  }
  for (const track of tracks) {
    const channel = channelInfo.get(track.channel);
    if (!channel || (managed ? channel.visibility !== "public" : channel.visibility === "private") || track.ready === false) continue;
    const credits = track.artist.replace(/\s*\((?:feat\.?|ft\.?)\s+([^)]*)\)/gi, ", $1");
    for (const artist of credits.split(/[,،;]|\s+(?:&|x|×|and|feat\.?|ft\.?|featuring)\s+/i)) add("artist", artist, track);
    for (const genre of (track.genre || "").split(/[,;]|\s+\/\s+/)) add("genre", genre, track);
    const year = track.release_year;
    if (Number.isInteger(year) && year >= 1900 && year <= new Date().getFullYear()) {
      add("decade", Math.floor(year / 10) * 10 + "s", track);
    }
    const title = track.title;
    if (/\bremix(?:es)?\b|ریمیکس/i.test(title)) add("mix", "Remixes", track);
    if (/\bslowed\b/i.test(title)) add("mix", "Slowed", track);
    if (/\bacoustic\b/i.test(title)) add("mix", "Acoustic", track);
    if (/\binstrumental\b|بی کلام/i.test(title)) add("mix", "Instrumentals", track);
  }
  // Keep followed groups reachable for unfollowing even when all their
  // source tracks disappear. Never reconstruct a user playlist from its ID.
  for (const id of follows.keys()) {
    if (groups.has(id)) continue;
    const match = /^(artist|genre|decade|mix)-(.+)$/.exec(id);
    if (!match) continue;
    let name;
    try { name = decodeURIComponent(match[2]); } catch { continue; }
    groups.set(id, { id, kind: match[1], name, tracks: [] });
  }
  return new Map([...groups].filter(([id, group]) => group.tracks.length >= 2 || follows.has(id))
    .sort(([, a], [, b]) => b.tracks.length - a.tracks.length || a.id.localeCompare(b.id, "en")));
}

// Build one membership index, then filter the catalog once. A track can belong
// to several enabled sources without being queued or counted multiple times.
function libraryFilter(follows, playlists, offline) {
  const keys = new Set();
  for (const [id, selected] of follows) {
    if (selected && playlists.has(id)) {
      for (const track of playlists.get(id).tracks) keys.add(track.id);
    }
  }
  return track => offline || follows.get(track.channel) || keys.has(track.id);
}
