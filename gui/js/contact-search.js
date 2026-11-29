import { state, getDetailValue } from "./state.js";
import { escapeHtml } from "./ui.js";
import { shortFingerprint } from "./fingerprint.js";
import { getComposeIntent } from "./compose-recipients.js";
import { emailPreviews, emailVerificationBadge, opaqueEmailSearchHash } from "./email-details.js";

const contactSearchFields = [
  { inputId: "enc-recipient", dropdownId: "enc-recipient-dropdown" },
  { inputId: "verify-sender", dropdownId: "verify-sender-dropdown" },
  { inputId: "dec-sender", dropdownId: "dec-sender-dropdown" },
  { inputId: "enc-file-recipient", dropdownId: "enc-file-recipient-dropdown" },
  { inputId: "dec-file-sender", dropdownId: "dec-file-sender-dropdown" },
  { inputId: "certificate-other-fingerprint", dropdownId: "certificate-other-fingerprint-dropdown" },
];

let activeDropdown = null;
let highlightedIndex = -1;

export function initContactSearch() {
  for (const field of contactSearchFields) {
    const input = document.getElementById(field.inputId);
    const dropdown = document.getElementById(field.dropdownId);
    if (!input || !dropdown) continue;

    input.addEventListener("input", () => {
      filterContacts(input, dropdown);
    });

    input.addEventListener("focus", () => {
      filterContacts(input, dropdown);
    });

    input.addEventListener("keydown", (e) => {
      handleSearchKeydown(e, input, dropdown);
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".contact-search-wrapper")) {
        closeAllDropdowns();
      }
    });
  }

  document.querySelectorAll(".contact-search-clear").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const targetId = btn.dataset.target;
      const input = document.getElementById(targetId);
      if (input) {
        input.value = "";
        input.focus();
        closeAllDropdowns();
      }
    });
  });
}

async function filterContacts(input, dropdown) {
  const address = input.value.trim();
  const query = address.toLowerCase();
  
  if (!state.contacts.length) {
    dropdown.innerHTML = '<div class="contact-search-no-results">No contacts available</div>';
    dropdown.classList.add("active");
    activeDropdown = dropdown;
    highlightedIndex = -1;
    return;
  }

  const opaqueHash = address.includes("@") ? await opaqueEmailSearchHash(address).catch(() => null) : null;
  if (input.value.trim() !== address || document.activeElement !== input) return;
  const filtered = state.contacts.filter((c) => {
    const name = (c.name || "").toLowerCase();
    const fingerprint = (c.fingerprint || "").toLowerCase();
    const hasEmail = emailPreviews(c).some(({ address }) => address?.toLowerCase().includes(query));
    const detailName = (getDetailValue(c.details, "name") || "").toLowerCase();
    const alias = (c.localAlias || "").toLowerCase();
    const localEmail = (c.localEmail || "").toLowerCase();
    
    if (!query) return true;
    
    return (
      name.includes(query) ||
      fingerprint.includes(query) ||
      hasEmail ||
      (opaqueHash && !c.revoked && !c.revokedDetails?.includes("opaque::email") &&
        getDetailValue(c.details, "opaque::email") === opaqueHash) ||
      detailName.includes(query) ||
      alias.includes(query) ||
      localEmail.includes(query)
    );
  });

  renderContactDropdown(filtered, dropdown, query, input);
}

function renderContactDropdown(contacts, dropdown, query, input) {
  dropdown.innerHTML = "";
  highlightedIndex = -1;

  if (!contacts.length) {
    dropdown.innerHTML = `
      <div class="contact-search-no-results">No matching contacts</div>
      <div class="contact-search-hint">You can also enter a fingerprint directly</div>
    `;
    dropdown.classList.add("active");
    activeDropdown = dropdown;
    return;
  }

  const displayContacts = contacts.slice(0, 10);

  for (let i = 0; i < displayContacts.length; i++) {
    const c = displayContacts[i];
    const item = document.createElement("div");
    item.className = "contact-search-item";
    item.dataset.index = i;
    item.dataset.name = c.name;
    item.dataset.fingerprint = c.fingerprint;

    const emails = emailPreviews(c);
    const detailName = getDetailValue(c.details, "name");
    const alias = c.localAlias || '';
    const shortFp = shortFingerprint(c.fingerprint);

    item.innerHTML = `
      <div class="contact-search-item-name">
        ${highlightMatch(escapeHtml(c.name), query)}
        ${alias ? `<span class="contact-alias" style="margin-left:6px">${highlightMatch(escapeHtml(alias), query)}</span>` : ""}
      </div>
      ${detailName || emails.length ? `
        <div class="contact-search-item-details">
          ${detailName ? `<span class="contact-search-item-detail">👤 ${highlightMatch(escapeHtml(detailName), query)}</span>` : ""}
          ${emails.map(({label, verified}) => `<span class="contact-search-item-detail">${highlightMatch(escapeHtml(label), query)} ${emailVerificationBadge(verified)}</span>`).join("")}
        </div>
      ` : ""}
      <div class="contact-search-item-fingerprint">${highlightMatch(escapeHtml(shortFp), query)}</div>
    `;

    item.addEventListener("mousedown", (event) => event.preventDefault());
    item.addEventListener("click", (event) => {
      // Suggestions live inside a label. Avoid its default click refocusing
      // the input and reopening the menu after a selection.
      event.preventDefault();
      input.focus();
      selectContact(input, c);
    });

    item.addEventListener("mouseenter", () => {
      highlightedIndex = i;
      updateHighlight(dropdown);
    });

    dropdown.appendChild(item);
  }

  if (contacts.length > 10) {
    const hint = document.createElement("div");
    hint.className = "contact-search-hint";
    hint.textContent = `Showing 10 of ${contacts.length} matches. Type more to narrow down.`;
    dropdown.appendChild(hint);
  }

  dropdown.classList.add("active");
  activeDropdown = dropdown;
}

function highlightMatch(text, query) {
  if (!query) return text;
  const regex = new RegExp(`(${escapeRegex(query)})`, "gi");
  return text.replace(regex, '<span class="match-highlight">$1</span>');
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function selectContact(input, contact) {
  if (input.id === "certificate-other-fingerprint") {
    input.value = contact.fingerprint;
  } else {
    input.value = contact.name;
  }
  closeAllDropdowns();
  updateMailComposeSendState();
}

function handleSearchKeydown(e, input, dropdown) {
  const items = dropdown.querySelectorAll(".contact-search-item");
  
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (!dropdown.classList.contains("active")) {
      filterContacts(input, dropdown);
    }
    highlightedIndex = Math.min(highlightedIndex + 1, items.length - 1);
    updateHighlight(dropdown);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    highlightedIndex = Math.max(highlightedIndex - 1, 0);
    updateHighlight(dropdown);
  } else if (e.key === "Enter" && dropdown.classList.contains("active")) {
    if (highlightedIndex >= 0 && items[highlightedIndex]) {
      e.preventDefault();
      items[highlightedIndex].click();
    }
  } else if (e.key === "Escape") {
    closeAllDropdowns();
  }
}

function updateHighlight(dropdown) {
  const items = dropdown.querySelectorAll(".contact-search-item");
  items.forEach((item, i) => {
    item.classList.toggle("highlighted", i === highlightedIndex);
    if (i === highlightedIndex) {
      item.scrollIntoView({ block: "nearest" });
    }
  });
}

export function closeAllDropdowns() {
  document.querySelectorAll(".contact-search-dropdown").forEach((d) => {
    d.classList.remove("active");
  });
  activeDropdown = null;
  highlightedIndex = -1;
}

export function updateMailComposeSendState() {
  const sendBtn = document.getElementById("mail-compose-send-btn");
  if (!sendBtn) return;
  const intent = getComposeIntent();
  const statusEl = document.getElementById("mail-compose-recipient-status");
  const bannerEl = document.getElementById("mail-compose-plaintext-banner");
  sendBtn.disabled = intent.kind === "empty" || intent.kind === "blocked";
  sendBtn.textContent = intent.kind === "encrypted"
    ? "Send encrypted"
    : intent.kind === "plaintext"
    ? "Send unencrypted"
    : "Send Email";
  if (statusEl) statusEl.textContent = intent.kind === "blocked" ? intent.message : "";
  if (bannerEl) bannerEl.hidden = intent.kind !== "plaintext";
}

export function setMailTab(tabName) {
  const safeTab = tabName || "inbox";
  state.mailActiveTab = safeTab;
  const panelName = safeTab === "sent" ? "inbox" : safeTab;
  document.querySelectorAll("[data-mail-tab]").forEach((btn) => {
    const active = btn.dataset.mailTab === safeTab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-expanded", String(active));
    btn.setAttribute("aria-selected", String(active));
    btn.tabIndex = active ? 0 : -1;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-controls", `mail-tab-${btn.dataset.mailTab === "sent" ? "inbox" : btn.dataset.mailTab}`);
  });
  document.querySelectorAll("[data-mail-tab-panel]").forEach((panel) => {
    panel.classList.toggle("active", panel.dataset.mailTabPanel === panelName);
    panel.setAttribute("role", "tabpanel");
  });
  document.dispatchEvent(new CustomEvent("ebp:mail-tab"));
}

export function initMailTabs() {
  const tabs = [...document.querySelectorAll("[data-mail-tab]")];
  tabs.forEach((btn, index) => {
    btn.addEventListener("keydown", (event) => {
      let target;
      if (event.key === "ArrowRight") target = tabs[(index + 1) % tabs.length];
      if (event.key === "ArrowLeft") target = tabs[(index - 1 + tabs.length) % tabs.length];
      if (event.key === "Home") target = tabs[0];
      if (event.key === "End") target = tabs[tabs.length - 1];
      if (!target) return;
      event.preventDefault();
      target.focus();
      target.click();
    });
  });
  document.querySelectorAll("[data-mail-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setMailTab(btn.dataset.mailTab || "inbox");
    });
  });
  setMailTab(state.mailActiveTab || "inbox");
}

export function syncMailFolderCustomUi() {
  const folderEl = document.getElementById("mail-folder");
  const customWrap = document.getElementById("mail-folder-custom-wrap");
  if (!folderEl || !customWrap) return;
  customWrap.classList.toggle("visible", folderEl.value === "__custom__");
}

export function getSelectedMailFolder() {
  const folderEl = document.getElementById("mail-folder");
  const customEl = document.getElementById("mail-folder-custom");
  const folderValue = folderEl ? String(folderEl.value || "").trim() : "";
  if (folderValue === "__custom__") {
    return (customEl?.value || "").trim() || "INBOX";
  }
  return folderValue || "INBOX";
}
