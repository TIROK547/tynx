const playlistEditor = $("#playlist-editor");
const editorForm = $("#playlist-form");
const editorTarget = $("#editor-target");
const editorVisibility = $("#editor-visibility");
const editorSearch = $("#editor-search");
const editorSelected = $("#editor-selected");
const editorSave = $("#editor-save");
const editorDelete = $("#editor-delete");
let playlistDraft;

function syncLikedPlaylist() {
  const liked = [...playlists.values()].find(group => group.is_liked && group.owned);
  if (!liked) return;
  liked.tracks = [...favs].map(byId).filter(Boolean);
  return liked;
}

async function changeLikedVisibility(group, button) {
  const listener = account?.id;
  const visibility = group.visibility === "public" ? "private" : "public";
  button.disabled = true;
  try {
    await communityApi(`/playlists/${group.id}/visibility`, "PATCH", { visibility });
    if (account?.id !== listener) return;
    group.visibility = visibility;
    renderExplore();
    await load(false, true);
  } catch (error) {
    if (account?.id === listener) toast(error.message);
  } finally {
    button.disabled = false;
  }
}

function privateSource(track) {
  return channelInfo.get(track?.channel)?.visibility !== "public";
}

function openPlaylistEditor(group, track) {
  if (!account) return openGuestAccount();
  const owned = [...playlists.values()].filter(item => item.owned && !item.is_liked);
  $("#editor-target-field").hidden = !track || !owned.length;
  editorTarget.replaceChildren(new Option(tr("New playlist"), ""));
  for (const item of owned) {
    const blocked = track && privateSource(track) && item.visibility === "public";
    const option = new Option(item.name + " · " + playlistLabel(item), item.id);
    option.disabled = Boolean(blocked);
    editorTarget.add(option);
  }
  editorTarget.onchange = () => startDraft(playlists.get(editorTarget.value), track);
  startDraft(group, track);
  playlistEditor.showModal();
  if (!$("#editor-target-field").hidden) editorTarget.focus();
}

function startDraft(group, track) {
  const keys = new Set((group?.tracks || []).map(t => t.id));
  if (track) keys.add(track.id);
  playlistDraft = { id: group?.id, keys, track };
  $("#editor-title").textContent = group ? tr("Edit playlist") : tr("New playlist");
  $("#editor-name").value = group?.name || "";
  editorVisibility.value = group?.visibility || "private";
  editorSearch.value = "";
  editorSelected.checked = false;
  editorDelete.hidden = !group || Boolean(track);
  editorDelete.disabled = false;
  setStatus("#editor-error", "");
  renderEditorTracks();
}

function updateEditorStatus() {
  const { keys, track } = playlistDraft;
  const isPublic = editorVisibility.value === "public";
  const conflict = isPublic && [...keys].some(key => privateSource(byId(key)));
  const tooMany = keys.size > 1000;
  $("#editor-count").textContent = tr("{0} selected", keys.size);
  setStatus("#editor-hint", tooMany ? tr("Choose up to 1,000 tracks.") :
    conflict ? tr("Remove private channel tracks before making this playlist public.") :
    isPublic ? tr("Anyone can see this playlist and your username. Private channel tracks are unavailable.") :
    track && privateSource(track) ? tr("This track can only go in a private playlist.") :
    tr("Only you can see this playlist."), conflict || tooMany);
  editorSave.disabled = conflict || tooMany || Boolean(playlistDraft.saving);
}

function renderEditorTracks(more = false) {
  const { keys } = playlistDraft;
  const query = searchText(editorSearch.value.trim());
  const isPublic = editorVisibility.value === "public";
  const list = $("#editor-tracks");
  const limit = (more ? list.childElementCount : 0) + trackBatchSize;
  const candidates = editorSelected.checked ? [...keys].map(byId).filter(Boolean) : T;
  const matches = [];
  for (const t of candidates) {
    if (isBlacklisted(t) && !keys.has(t.id)) continue;
    if (query && !matchesTrack(t, query)) continue;
    matches.push(t);
    if (matches.length > limit) break;
  }
  list.innerHTML = matches.slice(0, limit).map(t => {
    const restricted = privateSource(t);
    const checked = keys.has(t.id);
    return `<label class="editor-track">
      <input type="checkbox" value="${esc(t.id)}" ${checked ? "checked" : ""} ${isPublic && restricted && !checked ? "disabled" : ""}>
      ${thumbnail(t)}
      <span><strong dir="auto" translate="no">${esc(t.title)}</strong>
        <small dir="auto">${esc([t.artist, channelName(t.channel)].filter(Boolean).join(" · "))}</small>
        ${restricted ? `<small class="editor-private">${tr("Private channel")}</small>` : ""}
      </span></label>`;
  }).join("") || `<p>${tr("No tracks match.")}</p>`;
  $("#editor-more").hidden = matches.length <= limit;
  if (!more) $("#editor-results").scrollTop = 0;
  updateEditorStatus();
}

$("#editor-tracks").onchange = ({ target }) => {
  const { keys } = playlistDraft;
  if (target.checked) keys.add(target.value);
  else keys.delete(target.value);
  if (editorSelected.checked) return renderEditorTracks();
  if (editorVisibility.value === "public" && privateSource(byId(target.value))) target.disabled = true;
  updateEditorStatus();
};
$("#editor-more").onclick = () => renderEditorTracks(true);
editorVisibility.onchange = editorSelected.onchange = editorSearch.oninput = () => renderEditorTracks();
editorForm.oninput = () => setStatus("#editor-error", "");
playlistEditor.onclose = () => {
  playlistDraft = null;
  editorTarget.onchange = null;
  editorTarget.replaceChildren();
  $("#editor-tracks").replaceChildren();
  editorForm.reset();
};

async function writePlaylist(remove) {
  const draft = playlistDraft;
  if (!draft || draft.saving || (!remove && editorSave.disabled)) return;
  if (remove && !confirm(tr("Delete this playlist for everyone?"))) return;
  draft.saving = true;
  editorSave.disabled = editorDelete.disabled = true;
  const listener = account.id;
  try {
    const result = await communityApi(draft.id ? "/playlists/" + draft.id : "/playlists",
      remove ? "DELETE" : draft.id ? "PUT" : "POST", remove ? undefined : {
        name: $("#editor-name").value.trim(), visibility: editorVisibility.value, tracks: [...draft.keys],
      });
    if (account?.id !== listener) return;
    if (playlistDraft === draft) {
      playlistEditor.close();
      if (!draft.track) location.hash = remove ? "explore/~playlists" : "explore/~playlists/" + result.id;
    }
    await load(false, true);
    if (account?.id === listener) toast(remove ? tr("Playlist deleted.") : tr("Playlist saved."));
  } catch (error) {
    if (playlistDraft !== draft) return;
    draft.saving = editorDelete.disabled = false;
    updateEditorStatus();
    setStatus("#editor-error", error.message, true);
  }
}

editorForm.onsubmit = event => {
  event.preventDefault();
  void writePlaylist(false);
};
editorDelete.onclick = () => writePlaylist(true);
$("#new-playlist").onclick = () => openPlaylistEditor();
$("#track-playlist").onclick = () => {
  trackMenu.close();
  openPlaylistEditor(null, menuTrack);
};
