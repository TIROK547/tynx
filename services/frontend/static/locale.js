// Runs before dynamic rendering. Only bind the original template, never catalog or user text.
const locale = (() => {
  const root = document.documentElement;
  const key = "tynx_language";
  const valid = value => value === "fa" || value === "en";
  let saved;
  try { saved = localStorage.getItem(key); } catch {}
  const firstVisit = !valid(saved);
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Tehran" ? "fa" : "en";
  const bindings = [];
  const site = root.dataset.site;
  const trigger = document.querySelector(".language-switch");

  function bind(node, property) {
    const original = node[property];
    const text = original.trim();
    if (!text) return;
    const id = Object.hasOwn(persian, text) ? text : text.replace(site, "{site}");
    if (!Object.hasOwn(persian, id)) return;
    const translated = original.replace(text, () => persian[id].replace("{site}", () => site));
    bindings.push(() => { node[property] = root.lang === "fa" ? translated : original; });
  }

  function bindTemplate(element) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.parentElement.matches("script, style, kbd, .brand")) bind(node, "data");
    }
    for (const attr of ["aria-label", "placeholder", "title", "alt"]) {
      for (const item of element.querySelectorAll("[" + attr + "]")) bind(item.getAttributeNode(attr), "value");
    }
  }

  bindTemplate(document.body);
  const description = document.querySelector('meta[name="description"]');
  if (description) bind(description, "content");
  if (document.title !== site) bind(document.querySelector("title").firstChild, "data");

  const date = document.querySelector(".privacy-page time");
  if (date) {
    const original = date.textContent;
    const updated = new Date(date.dateTime);
    if (!isNaN(updated)) bindings.push(() => {
      date.textContent = root.lang === "fa"
        ? updated.toLocaleDateString("fa-IR", { dateStyle: "long", timeZone: "UTC" }) : original;
    });
  }

  const notice = document.createElement("aside");
  notice.id = "language-notice";
  notice.innerHTML = `
    <button type="button" class="language-action"></button>
    <button type="button" class="language-dismiss"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
      <path d="M3 3l10 10M13 3L3 13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
    </svg></button>`;
  const action = notice.querySelector(".language-action");
  const dismiss = notice.querySelector(".language-dismiss");

  function apply(language) {
    root.lang = language;
    root.dir = language === "fa" ? "rtl" : "ltr";
    for (const update of bindings) update();
    trigger.lang = language === "fa" ? "en" : "fa";
    trigger.textContent = language === "fa" ? "English" : "فارسی";
    trigger.title = language === "fa" ? persian["Change language"] : "Change language";
    notice.setAttribute("aria-label", language === "fa" ? persian.Language : "Language");
    dismiss.setAttribute("aria-label", language === "fa" ? persian.Close : "Close");
    action.lang = trigger.lang;
    action.dir = trigger.lang === "fa" ? "rtl" : "ltr";
    action.innerHTML = language === "fa"
      ? "<span><span>Switch to </span>English</span>" : "<span><span>تغییر زبان به </span>فارسی</span>";
  }

  function change(language) {
    try { localStorage.setItem(key, language); } catch {}
    if (language === root.lang) return;
    apply(language);
    window.dispatchEvent(new Event("tynx-language"));
  }

  apply(firstVisit ? fallback : saved);
  let timer;
  function closeNotice(language = root.lang) {
    clearTimeout(timer);
    notice.remove();
    document.removeEventListener("keydown", onEscape);
    change(language);
  }
  function onEscape(event) {
    if (event.key === "Escape" && !document.querySelector("dialog:modal")) closeNotice();
  }
  trigger.onclick = action.onclick = () => closeNotice(trigger.lang);

  if (firstVisit) {
    document.body.append(notice);
    dismiss.onclick = () => closeNotice();
    document.addEventListener("keydown", onEscape);
    function scheduleClose() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!notice.matches(":hover, :focus-within")) closeNotice();
      }, 12000);
    }
    notice.addEventListener("pointerleave", scheduleClose);
    notice.addEventListener("focusout", scheduleClose);
    scheduleClose();

    // Only the first hint can set the default. An explicit switch always wins.
    fetch("/api/locale", { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout?.(3000) })
      .then(response => response.ok ? response.json() : null)
      .catch(() => null)
      .then(data => {
        if (notice.isConnected) change(valid(data?.language) ? data.language : fallback);
      });
  }
  return {
    get fa() { return root.lang === "fa"; },
    get tag() { return this.fa ? "fa-IR" : "en-US"; },
    get axis() { return this.fa ? -1 : 1; },
  };
})();

function tr(message, ...values) {
  const text = locale.fa && Object.hasOwn(persian, message) ? persian[message] : message;
  if (!values.length) return text;
  return text.replace(/\{(\d+)\}/g, (_, index) => {
    const value = values[index];
    if (typeof value === "number") return value.toLocaleString(locale.tag);
    return locale.fa ? "\u2068" + value + "\u2069" : value;
  });
}

function quantity(count, singular) {
  const unit = count === 1 ? singular : singular + "s";
  return count.toLocaleString(locale.tag) + " " + tr(unit);
}

function localDigits(text) {
  return locale.fa ? text.replace(/[0-9]/g, digit => "۰۱۲۳۴۵۶۷۸۹"[digit]) : text;
}

function searchText(text) {
  return text.normalize("NFKC").toLowerCase().replace(/[يى]/g, "ی").replace(/ك/g, "ک")
    .replace(/[\u0640\u064b-\u065f\u200c]/g, "")
    .replace(/[۰-۹٠-٩]/g, digit => String(digit.charCodeAt(0) & 15));
}
