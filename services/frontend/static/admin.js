const $ = (selector) => document.querySelector(selector);
const adminPage = $(".admin-page");
const adminStatus = "#admin-status";
const stamp = () => new Intl.DateTimeFormat(locale.tag, { dateStyle: "medium", timeStyle: "short" });
let channels = [];
let loading = false;
let inviteChannel;

const number = (value) => Number(value || 0).toLocaleString(locale.tag);
const measure = (value, units, base) => {
  let index = 0;
  while (value >= base && index < units.length - 1) {
    value /= base;
    index++;
  }
  return `${value.toLocaleString(locale.tag, { maximumFractionDigits: index ? 1 : 0 })} ${tr(units[index])}`;
};
const hours = (seconds) => seconds >= 3600
  ? tr("{0} hrs", (seconds / 3600).toLocaleString(locale.tag, { maximumFractionDigits: 1 }))
  : seconds >= 60 ? tr("{0} min", Math.round(seconds / 60)) : tr("{0} sec", Math.round(seconds));
const bytes = (size) => measure(size, ["B", "KB", "MB", "GB", "TB"], 1000);
const channelName = (channel) => channel.name || (channel.invite_only ? tr("Private Telegram channel") : `@${channel.id}`);
const metric = (label, value) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`;
const libraryStats = (entry) => `${number(entry.tracks)} ${tr(entry.tracks === 1 ? "track" : "tracks")} / ${hours(entry.seconds)} / ${bytes(entry.bytes)}`;

const checkForm = $("#admin-external-check");
const sectionLinks = [...document.querySelectorAll(".admin-nav a")];
let externalChecking = false;

function selectAdminSection() {
  const section = sectionLinks.some((link) => link.hash === location.hash) ? location.hash : "#overview";
  for (const link of sectionLinks) {
    const active = link.hash === section;
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
    $(`#admin-tab-${link.hash.slice(1)}`).hidden = !active;
  }
}

function showExternalCheck(check) {
  externalChecking = check?.status === "queued";
  renderCheck(checkForm, check);
  checkForm.elements.channel.disabled = externalChecking;
  if (check?.source_id && !checkForm.elements.channel.value) checkForm.elements.channel.value = check.source_id;
}

async function loadUserListening(row) {
  const content = row.querySelector(".admin-listening");
  if (content.dataset.loaded) return;
  content.dataset.loaded = "true";
  content.classList.remove("form-error");
  content.textContent = tr("Loading listening history…");
  try {
    const sessions = await requestApi(`/admin/users/${row.dataset.adminUserRow}/listening`);
    if (!sessions.length) {
      content.textContent = tr("No listening history yet.");
      return;
    }
    const { tracks, artists, sources, streak, week } = summarizeListening(sessions);
    const sorted = [...tracks.values()];
    const most = (items) => [...items].sort((a, b) => b[1] - a[1])[0]?.[0];
    const channel = channels.find((item) => item.id === most(sources));
    const plays = sorted.reduce((total, track) => total + track.plays, 0);
    const day = new Intl.DateTimeFormat(locale.tag, { weekday: "short" });
    const date = new Intl.DateTimeFormat(locale.tag, { dateStyle: "long" });
    const peak = Math.max(1, ...week.map((entry) => entry.seconds));
    const trackList = (items) => items.slice(0, 5).map((track) => `<li><strong dir="auto" translate="no">${esc(track.title)}</strong>
      <small dir="auto" translate="no">${esc(track.artist || tr("Unknown artist"))} · ${hours(track.seconds)} · ${quantity(track.plays, "play")}</small></li>`).join("");
    content.innerHTML = `<dl class="admin-metrics">
      ${metric(tr("Track plays"), number(plays))}${metric(tr("Listening streak"), quantity(streak, "day"))}
      ${metric(tr("Top artist"), most(artists) || "—")}${metric(tr("Top channel"), channel ? channelName(channel) : "—")}</dl>
      <div class="admin-listening-grid">
        <section><h3>${tr("Recently played")}</h3><ul>${trackList(sorted.slice().sort((a, b) => b.last_played - a.last_played))}</ul></section>
        <section><h3>${tr("Most listened")}</h3><ul>${trackList(sorted.sort((a, b) => b.seconds - a.seconds))}</ul></section>
        <section><h3>${tr("Last 7 days")}</h3><ol class="week-chart">${week.map((entry) => `<li title="${esc(date.format(entry.date))}">
          <span class="chart-value">${hours(entry.seconds)}</span><span class="chart-column" aria-hidden="true">
            <i style="--value:${entry.seconds / peak * 100}%"></i></span><span>${esc(day.format(entry.date))}</span></li>`).join("")}</ol></section>
      </div>
      <ul class="expand-list session-history">${expandableRow(tr("Listening sessions (latest {0})", sessions.length), `<ul>${sessions.map(([, session]) =>
        `<li><strong>${stamp().format(session.started)}</strong>
          <span>${quantity(Object.keys(session.tracks).length, "track")} · ${hours(session.seconds)}</span></li>`).join("")}</ul>`)}</ul>`;
  } catch (error) {
    delete content.dataset.loaded;
    content.textContent = error.message;
    content.classList.add("form-error");
  }
}

function adminAvatar(name, path) {
  const initial = [...name.replace(/^@/, "")][0] || "?";
  return `<span class="avatar" aria-hidden="true"><b>${esc(initial.toUpperCase())}</b>${path
    ? `<img loading="lazy" src="${esc(path)}" alt="" onerror="this.remove()">` : ""}</span>`;
}

function adminChannelForm(channel, users) {
  const { id = "", title = "", status = "approved", tier = "normal", visibility = "public", owner_id: owner = null,
    invite_only: inviteOnly, telegram_invite: invite } = channel;
  const options = (name, values, current) => `<label>${tr(name[0].toUpperCase() + name.slice(1))}<select name="${name}">${values.map((value) =>
    `<option value="${value}" ${value === current ? "selected" : ""}>${tr(value[0].toUpperCase() + value.slice(1))}</option>`).join("")}</select></label>`;
  return `<form class="fields admin-fields" data-admin-channel="${id}">
    ${id ? "" : `<label>${tr("Public Telegram username or link")}<input name="channel" required maxlength="130"></label>`}
    <label>${tr("Title override")}<input name="title" value="${esc(title)}" maxlength="100"></label>
    <label>${tr("Owner")}<select name="owner_id" ${inviteOnly ? "required" : ""}>${inviteOnly ? "" : `<option value="">${tr("Site-owned")}</option>`}${users.map((user) =>
      `<option value="${user.id}" ${user.id === owner ? "selected" : ""}>@${user.username}</option>`).join("")}</select></label>
    ${inviteOnly ? `<p>${tr("Music is {0} on tynx. The owner controls who can listen. The sync account must already be a channel member.", tr(visibility))}
      ${invite ? `<a href="https://t.me/+${encodeURIComponent(invite)}" target="_blank" rel="noopener noreferrer">${tr("Open Telegram invite")}</a>` : ""}</p>`
      : options("visibility", ["public", "private"], visibility)}
    ${options("status", ["pending", "approved", "rejected"], status)}
    ${options("tier", ["normal", "featured"], tier)}
    <div class="collection-actions">${submit(id ? tr("Save channel") : tr("Add channel"))}
      ${id && !owner && status === "approved" ? `<button type="button" class="btn" data-manage-invite="${id}" aria-haspopup="dialog" aria-controls="channel-invite-dialog">${tr("Invite link")}</button>` : ""}
      ${id ? `<button type="button" class="btn" data-admin-remove-channel="${id}">${tr("Remove")}</button>` : ""}</div></form>`;
}

function renderCheck(container, check) {
  const button = container.querySelector("[data-admin-check]");
  const result = container.querySelector(".data-check-result");
  const queued = check?.status === "queued";
  button.disabled = queued;
  button.textContent = queued ? tr("Checking…") : check ? tr("Check again") : tr("Check data");
  result.classList.toggle("form-error", check?.status === "failed");
  if (!check) result.textContent = "";
  else if (queued) result.textContent = check.tracks ? tr("Scanning Telegram · {0} tracks counted", number(check.tracks))
    : tr("Queued for the Telegram collector…");
  else if (check.status === "failed") result.textContent = tr(check.error);
  else result.textContent = tr("{0} · Checked {1}{2}", libraryStats(check), stamp().format(new Date(check.updated_at)), check.missing_duration
    ? tr(" · Duration unavailable for {0} tracks", check.missing_duration) : "");
}

function filterDashboard() {
  for (const kind of ["channel", "user"]) {
    const query = searchText($(`#admin-${kind}-search`).value.trim());
    for (const row of adminPage.querySelectorAll(`[data-admin-${kind}-row]`)) {
      row.hidden = !searchText(row.dataset.search).includes(query);
    }
  }
}

async function renderAdmin(message = "") {
  if (loading) return;
  loading = true;
  $("#admin-refresh").disabled = true;
  setStatus(adminStatus, tr("Loading users and channels…"));
  try {
    const result = await requestApi("/admin");
    const { users } = result;
    channels = result.channels;
    const opened = new Set([...adminPage.querySelectorAll('.expand-row[id]:has(> [aria-expanded="true"])')].map((row) => row.id));
    const names = new Map(users.map((user) => [user.id, `@${user.username}`]));
    const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);
    $("#admin-overview").innerHTML = [
      metric(tr("Users"), number(users.length)),
      metric(tr("Active site time"), hours(sum(users, "active_seconds"))),
      metric(tr("Listening time"), hours(sum(users, "listening_seconds"))),
      metric(tr("Channels awaiting review"), number(channels.filter((channel) => channel.status === "pending").length)),
      metric(tr("Tracks ready"), number(sum(channels, "ready"))),
    ].join("");
    $("#admin-channels").innerHTML = expandableRow(tr("Add a channel"), adminChannelForm({}, users), 'id="admin-add"')
      + channels.map((channel) => {
        const name = channelName(channel);
        const owner = names.get(channel.owner_id) || tr("Site-owned");
        const requester = names.get(channel.requested_by);
        const state = channel.status === "pending" ? tr("Awaiting review") : tr(channel.status === "approved" ? "Approved" : "Rejected");
        return expandableRow(`<span class="admin-row-label">
            ${adminAvatar(name, channel.has_avatar ? `/api/admin/channels/${channel.id}/avatar` : "")}
            <span><strong dir="auto">${esc(name)}</strong><small>${state} · ${esc(owner)} · ${quantity(channel.followers, "follower")}</small></span>
          </span>`, `<div class="admin-check"><button type="button" class="btn" data-admin-check="${channel.id}">${tr("Check data")}</button>
            <p class="data-check-result" role="status"></p></div>
          <dl class="admin-metrics">
            ${metric(tr("Imported library"), libraryStats(channel))}
            ${metric(tr("Audio ready"), `${number(channel.ready)} / ${number(channel.tracks)}${channel.scanning ? tr(" · Scanning") : ""}`)}
            ${metric(tr("Listening time"), hours(channel.listening_seconds))}
            ${metric(tr("Track likes"), number(channel.likes))}
            ${requester ? metric(tr("Requested by"), requester) : ""}
          </dl>
          ${adminChannelForm(channel, users)}`,
          `data-admin-channel-row id="admin-channel-${channel.id}" data-search="${esc([name, owner, requester, state].join(" "))}"`);
      }).join("");
    $("#admin-users").innerHTML = users.map((user) => expandableRow(`<span class="admin-row-label">
        ${adminAvatar(user.display_name || user.username, user.avatar_revision ? `/api/admin/users/${user.id}/avatar?v=${user.avatar_revision}` : "")}
        <span><strong dir="auto">${esc(user.display_name || "@" + user.username)}</strong><small>${user.display_name ? `@${user.username} · ` : ""}${user.is_admin ? tr("Admin · ") : ""}${tr("{0} listened · {1} active on site", hours(user.listening_seconds), hours(user.active_seconds))}</small></span>
      </span>`, `<dl class="admin-metrics">
        ${metric(tr("Last active on site"), user.last_active_at ? stamp().format(new Date(user.last_active_at)) : tr("No recorded activity"))}
        ${metric(tr("Joined"), stamp().format(new Date(user.created_at)))}
        ${metric(tr("Listening sessions"), number(user.sessions))}
        ${metric(tr("Channels owned"), number(user.channels))}
        ${metric(tr("Total channel followers"), number(user.followers))}
        ${metric(tr("Channels followed"), number(user.follows))}
        ${metric(tr("Track likes"), number(user.likes))}
      </dl>
      <div class="admin-listening" aria-live="polite"></div>
      <form class="fields" data-admin-user="${user.id}"><label>${tr("Display name")}<input name="display_name" dir="auto" value="${esc(user.display_name)}" maxlength="60"></label>
        <div class="collection-actions">${submit(tr("Save user"))}${user.is_admin ? "" : `<button type="button" class="btn" data-admin-remove-user="${user.id}">${tr("Delete user and channels")}</button>`}</div></form>`,
      `data-admin-user-row="${user.id}" id="admin-user-${user.id}" data-search="${esc(user.username + " " + user.display_name)}"`)).join("");
    for (const channel of channels) renderCheck($(`#admin-channel-${channel.id}`), channel.data_check);
    for (const id of opened) {
      const row = document.getElementById(id);
      if (row) setExpanded(row, true);
    }
    filterDashboard();
    setStatus(adminStatus, message);
  } catch (error) {
    formError(adminStatus, error.message);
  } finally {
    loading = false;
    $("#admin-refresh").disabled = false;
  }
}

adminPage.onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const fields = Object.fromEntries(new FormData(form));
  const button = event.submitter || form.querySelector("[type=submit]");
  button.disabled = true;
  try {
    if (form.id === "admin-login") {
      await requestApi("/account/login", "POST", fields);
      try { localStorage.setItem("tw_account_changed", JSON.stringify(Date.now())); } catch {}
      location.reload();
      return;
    }
    if (form === checkForm) {
      const check = await requestApi("/admin/channel-check", "POST", parseChannel(fields.channel, true));
      form.elements.channel.value = check.source_id ? `@${check.source_id}` : "";
      showExternalCheck(check);
      return;
    }
    if (form.dataset.adminUser) {
      await requestApi(`/admin/users/${form.dataset.adminUser}`, "PUT", fields);
    } else {
      const id = form.dataset.adminChannel || parseChannel(fields.channel).id;
      delete fields.channel;
      await requestApi(`/admin/channels/${id}`, form.dataset.adminChannel ? "PATCH" : "POST", { ...fields, owner_id: fields.owner_id || null });
    }
    await renderAdmin(tr("Changes saved."));
  } catch (error) {
    formError(adminStatus, error.message);
  } finally {
    button.disabled = form === checkForm && externalChecking;
  }
};

adminPage.onclick = async ({ target }) => {
  const button = target.closest("[data-admin-remove-channel], [data-admin-remove-user], [data-manage-invite], button[data-admin-check][type=button]");
  if (!button) return;
  const { adminRemoveChannel: channel, adminRemoveUser: user, manageInvite, adminCheck } = button.dataset;
  if (manageInvite) {
    inviteChannel = channels.find((item) => item.id === manageInvite);
    $("#admin-invite-result").hidden = true;
    setStatus("#admin-invite-status", channelName(inviteChannel));
    updateInviteButtons();
    $("#admin-invite").showModal();
    return;
  }
  if (!adminCheck && !confirm(channel ? tr("Permanently remove {0}?", channelName(channels.find((item) => item.id === channel)))
    : tr("Permanently delete this user and their channels?"))) return;
  button.disabled = true;
  try {
    if (adminCheck) {
      const check = await requestApi(`/admin/channels/${adminCheck}/check`, "POST");
      renderCheck($(`#admin-channel-${adminCheck}`), check);
    } else {
      await requestApi(`/admin/${channel ? "channels/" + channel : "users/" + user}`, "DELETE");
      await renderAdmin(channel ? tr("Channel removed.") : tr("User and owned channels deleted."));
    }
  } catch (error) {
    button.disabled = false;
    formError(adminStatus, error.message);
  }
};

function updateInviteButtons() {
  const active = inviteChannel.follow_invite_active;
  $("#admin-create-invite").textContent = active ? tr("Replace invite link") : tr("Create invite link");
  $("#admin-revoke-invite").hidden = !active;
}

async function changeInvite(method) {
  const channel = inviteChannel;
  const create = $("#admin-create-invite"), revoke = $("#admin-revoke-invite");
  create.disabled = revoke.disabled = true;
  try {
    const { token } = await requestApi(`/channels/${channel.id}/invite`, method);
    channel.follow_invite_active = Boolean(token);
    if (inviteChannel !== channel) return;
    $("#admin-invite-result").hidden = !token;
    $("#admin-invite-url").value = token ? new URL(`/#invite/${token}`, location.origin).href : "";
    setStatus("#admin-invite-status", token ? tr("Copy this link before closing.") : tr("Invite link disabled."));
    updateInviteButtons();
    if (token) $("#admin-invite-url").select();
  } catch (error) {
    formError("#admin-invite-status", error.message);
  } finally {
    create.disabled = revoke.disabled = false;
  }
}

$("#admin-create-invite").onclick = () => changeInvite("POST");
$("#admin-revoke-invite").onclick = () => changeInvite("DELETE");
$("#admin-copy-invite").onclick = () => copyLink($("#admin-invite-url"), $("#admin-invite-status"));
$("#admin-channel-search").oninput = $("#admin-user-search").oninput = filterDashboard;
$("#admin-refresh").onclick = () => renderAdmin();
$("#admin-logout").onclick = async () => {
  try {
    await requestApi("/account/logout", "POST");
    try { localStorage.setItem("tw_account_changed", JSON.stringify(Date.now())); } catch {}
    location.reload();
  } catch (error) {
    formError(adminStatus, error.message);
  }
};

const view = document.body.dataset.view;
if (view === "ready") {
  $("#admin-backup").hidden = false;
  $("#admin-panel").hidden = $("#admin-actions").hidden = false;
  addEventListener("tynx-language", () => renderAdmin());
  addEventListener("hashchange", selectAdminSection);
  selectAdminSection();
  $("#admin-users").addEventListener("expand-row", ({ target }) => {
    if (target.hasAttribute("data-admin-user-row")) void loadUserListening(target);
  });
  void renderAdmin();
  void requestApi("/admin/channel-check").then(showExternalCheck).catch((error) =>
    formError("#admin-external-check .data-check-result", error.message));
  let checking = false;
  setInterval(async () => {
    if (checking || document.hidden) return;
    checking = true;
    try {
      if (externalChecking) {
        try {
          showExternalCheck(await requestApi("/admin/channel-check", "GET", undefined, { poll: true }));
        } catch { /* Retry on the next poll. */ }
      }
      await Promise.all([...adminPage.querySelectorAll("button[data-admin-check][type=button]:disabled")].map(async (button) => {
        const id = button.dataset.adminCheck;
        try {
          const check = await requestApi(`/admin/channels/${id}/check`, "GET", undefined, { poll: true });
          if (button.isConnected) renderCheck(button.closest(".expand-row"), check);
        } catch { /* Retry on the next poll. */ }
      }));
    } finally {
      checking = false;
    }
  }, 5000);
} else {
  $("#admin-login").hidden = view !== "guest";
  $("#admin-actions").hidden = view !== "denied";
  $("#admin-refresh").hidden = view !== "ready";
  function showAccess() {
    setStatus(adminStatus, {
      guest: tr("Sign in with an administrator account."), denied: tr("Administrator access is required."),
      unavailable: tr("The account database is unavailable."),
    }[view]);
  }
  showAccess();
  addEventListener("tynx-language", showAccess);
}
