import { clearMailCache } from "./mail-cache.js";
import { state, getDetailValue, isOpaqueDetailPath, formatOpaqueHash, DEFAULT_SERVER_URL, LOCAL_BACKEND_ORIGIN, STARTUP_RETRY_ATTEMPTS, STARTUP_RETRY_DELAY_MS } from "./state.js";
import { emailDetailVerified, emailVerificationBadge, hasVerifiedEmail, isEmailDetailPath, opaqueEmailSearchHash, renderEmailPreviews } from "./email-details.js";
import { api, sleep, setStatus, setButtonLoading, escapeHtml } from "./ui.js";
import { showConfirmModal, requestTextInput } from "./modals.js";
import { refreshUnlockStatus, withIdentity } from "./unlock.js";
import { updateRevokeDetailPathOptions, updateRevocationStatus } from "./revocation.js";
import { renderHierarchyTreeSVG, loadContactHierarchyDiagram, renderCertificatesPage } from "./hierarchy.js";
import { shortFingerprint } from "./fingerprint.js";
import { icon, initials } from "./icons.js";
import { updateWorkspaceIdentity } from "./workspace.js";

const ctxCurrent = document.getElementById("ctx-current");
const ctxServer = document.getElementById("ctx-server");
const ctxIdir = document.getElementById("ctx-idir");
const ctxFingerprint = document.getElementById("ctx-fingerprint");
const ctxFingerprintContainer = document.getElementById("ctx-fingerprint-container");
const identityList = document.getElementById("identity-list");
const identityDetailsList = document.getElementById("identity-details-list");
const contactsList = document.getElementById("contacts-list");
const serverIdentitiesList = document.getElementById("server-identities-list");
const settingsLogsList = document.getElementById("settings-logs-list");

export function updateCurrentFingerprint(fingerprint) {
  state.currentFingerprint = fingerprint;
  renderFingerprint();
}

export function renderFingerprint() {
  if (state.currentFingerprint) {
    ctxFingerprint.textContent = state.currentFingerprint;
    ctxFingerprint.title = state.currentFingerprint;
    ctxFingerprintContainer.style.display = "flex";
  } else {
    ctxFingerprintContainer.style.display = "none";
  }
}

let publicIdentityRequest = 0;
let serverDetailsRequest = 0;

export async function loadPublicIdentityInfo({ backgroundServer = false } = {}) {
  const request = ++publicIdentityRequest;
  const identity = state.currentIdentity;
  const current = () => request === publicIdentityRequest && identity === state.currentIdentity;
  const renderDetails = () => {
    renderIdentityDetails();
    updateRevokeDetailPathOptions();
    updateRevocationStatus(state.isRevoked);
  };
  try {
    const res = await api("/identity/public");
    if (!current()) return;
    if (res.available && res.fingerprint) {
      if (state.currentFingerprint !== res.fingerprint) {
        state.serverDetails = [];
        state.serverDetailsMeta = {};
      }
      updateCurrentFingerprint(res.fingerprint);
      state.currentDetails = res.details || [];
      state.isRevoked = res.isRevoked || false;
      state.revokedDetails = res.revokedDetails || [];

      const refresh = loadServerDetailsForCurrentIdentity(res.fingerprint).then(() => {
        if (current()) renderDetails();
      });
      if (backgroundServer) {
        renderDetails();
        void refresh.catch(console.warn);
      } else {
        await refresh;
      }
      return;
    }
  } catch (err) {
    if (!current()) return;
    console.warn("Could not load public identity info:", err);
  }

  state.currentFingerprint = null;
  state.currentDetails = [];
  state.serverDetails = [];
  state.serverDetailsMeta = {};
  state.isRevoked = false;
  state.revokedDetails = [];
  renderFingerprint();
  renderDetails();
}

async function loadServerDetailsForCurrentIdentity(fingerprint) {
  const request = ++serverDetailsRequest;
  const server = state.server;
  let details = [];
  let detailsMeta = {};
  let published;
  if (server && fingerprint) {
    try {
      const res = await fetch(`${server}/api/v1/identity/${fingerprint}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        const data = await res.json();
        published = true;
        if (data.details) {
          details = Object.entries(data.details).map(([path, val]) => ({
            path,
            detail: Array.isArray(val) ? val[0] : val,
          }));
          detailsMeta = data.revoked ? {} : data.detailsMeta || {};
        }
      } else {
        if (res.status === 404 || res.status === 400) published = false;
        await res.body?.cancel();
      }
    } catch (err) {
      console.warn("Could not load server details:", err);
    }
  }

  if (request !== serverDetailsRequest || server !== state.server || fingerprint !== state.currentFingerprint) return;
  state.serverDetails = details;
  state.serverDetailsMeta = detailsMeta;
  if (published !== undefined) {
    for (const identity of state.identities) {
      if (identity.fingerprint === fingerprint) identity.publishedToServer = published;
    }
    renderIdentities();
  }
}

async function loadOtherPublicationStatuses() {
  const { server, identities, currentFingerprint } = state;
  if (!server) return;
  const fingerprints = new Set(identities.map(identity => identity.fingerprint));
  fingerprints.delete(null);
  fingerprints.delete(undefined);
  fingerprints.delete(currentFingerprint);
  const statuses = new Map();
  await Promise.all(Array.from(fingerprints, async fingerprint => {
    try {
      const res = await fetch(`${server}/api/v1/identity/${fingerprint}?view=exists`, {
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok || res.status === 404 || res.status === 400) {
        statuses.set(fingerprint, res.ok);
      }
      await res.body?.cancel();
    } catch {
      // The local identity list remains available.
    }
  }));
  if (server !== state.server || identities !== state.identities || !statuses.size) return;
  for (const identity of identities) {
    if (statuses.has(identity.fingerprint)) identity.publishedToServer = statuses.get(identity.fingerprint);
  }
  renderIdentities();
}

export function renderIdentityDetails() {
  if (!identityDetailsList) return;
  identityDetailsList.innerHTML = "";
  
  if (!state.currentDetails || state.currentDetails.length === 0) {
    identityDetailsList.innerHTML = "<li class='muted'>(no details attached)</li>";
    return;
  }
  
  const details = Array.isArray(state.currentDetails) 
    ? state.currentDetails 
    : Object.entries(state.currentDetails).map(([path, val]) => ({
        path,
        detail: Array.isArray(val) ? val[0] : val
      }));
  
  for (const item of details) {
    const li = document.createElement("li");
    li.className = "detail-item";
    const isOpaque = isOpaqueDetailPath(item.path);
    
    const serverDetail = state.serverDetails.find(d => d.path === item.path);
    const isOnServer = serverDetail && serverDetail.detail === item.detail;
    const isLocalOnly = !isOnServer;
    const isEmailDetail = isEmailDetailPath(item.path);
    const emailMeta = isEmailDetail && isOnServer && !state.isRevoked && !state.revokedDetails?.includes(item.path)
      ? (state.serverDetailsMeta?.[item.path] || null)
      : null;
    const emailMarker = isEmailDetail ? emailVerificationBadge(emailMeta?.verified === true) : "";
    const emailAction = isEmailDetail && isOnServer && !emailMeta?.verified
      ? `<button class="btn-verify-email secondary" data-email="${escapeHtml(isOpaque ? "" : item.detail)}" data-path="${escapeHtml(item.path)}">Send verification link</button>`
      : "";
    
    li.innerHTML = `
      <div class="detail-item-content">
        <div class="detail-text">
          <strong>${escapeHtml(item.path)}</strong>:
          <span class="detail-value" title="${escapeHtml(item.detail)}">${escapeHtml(isOpaque ? formatOpaqueHash(item.detail) : item.detail)}</span>
          ${isOpaque ? '<span class="muted small" title="Opaque detail: only hash is public">Opaque</span>' : ""}
          ${emailMarker}
        </div>
        ${isLocalOnly && state.server ? '<span class="local-only-badge">Local only</span>' : ''}
        ${isOnServer ? '<span class="synced-badge">✓ Synced</span>' : ''}
      </div>
      ${emailAction}
      ${isLocalOnly && state.server ? `
        <button class="btn-push-detail secondary" data-path="${escapeHtml(item.path)}" data-detail="${escapeHtml(item.detail)}">
          Push to Server
        </button>
      ` : ''}
    `;
    identityDetailsList.appendChild(li);
  }
  
  identityDetailsList.querySelectorAll(".btn-push-detail").forEach(btn => {
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      const path = btn.dataset.path;
      await showPushDetailModal(path, btn);
    });
  });

  identityDetailsList.querySelectorAll(".btn-verify-email").forEach(btn => {
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      const email = btn.dataset.email;
      const path = btn.dataset.path || "email";
      await requestEmailVerification(email, btn, path);
    });
  });
}

export async function showPushDetailModal(path, btn) {
  if (btn) setButtonLoading(btn, true);
  try {
    const detail = state.currentDetails.find(d => d.path === path)?.detail;
    await withIdentity(async () => api("/detail", {
      method: "POST",
      body: JSON.stringify({ path, detail, push: true }),
    }), `Enter password to push "${path}" to server`);
    setStatus(`Detail "${path}" pushed to server`, "success");
    await loadAll();
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

export async function requestEmailVerification(email, btn, path = "email") {
  if (!state.server) {
    setStatus("No server configured for verification", "error");
    return;
  }

  let cleartext = email;
  if (path === "opaque::email") {
    cleartext = await requestTextInput(
      "Enter the cleartext email to verify (must match the opaque hash)",
      "you@example.com",
    );
    if (!cleartext) return;
  }
  if (!cleartext) {
    setStatus("Email detail missing", "error");
    return;
  }

  if (btn) setButtonLoading(btn, true);
  try {
    const result = await withIdentity(() => api("/verify-email/request", {
      method: "POST",
      body: JSON.stringify({
        fingerprint: state.currentFingerprint,
        detail: cleartext,
        path,
      }),
    }));
    setStatus(result.status === "pending" ? result.message || "Your existing verification link remains valid." : `Verification email sent to ${cleartext}`, "success");
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

export function renderHqcSetting() {
  const enabled = state.experimentalHqc;
  const toggle = document.getElementById("settings-experimental-hqc");
  if (toggle) toggle.checked = enabled;
  const signing = document.getElementById("gen-signing");
  if (signing) {
    if (enabled) signing.value = "sphincs";
    signing.disabled = enabled;
  }
  const encryption = document.getElementById("gen-encryption");
  if (encryption) {
    const hqc = encryption.querySelector('option[value="hqc"]');
    if (hqc) hqc.hidden = hqc.disabled = !enabled;
    if (enabled) encryption.value = "hqc";
    else if (encryption.value === "hqc" || !encryption.value) encryption.value = "kyber";
    encryption.disabled = enabled;
  }
  const profile = document.getElementById("hd-profile");
  for (const option of document.querySelectorAll("[data-hqc-profile]")) {
    option.hidden = option.disabled = !enabled;
  }
  if (profile) {
    if (enabled) profile.value = "sphincs-hqc";
    else if (profile.value === "sphincs-hqc" || !profile.value) profile.value = "dilithium";
    profile.disabled = enabled;
  }
}

export function renderContext() {
  ctxCurrent.textContent = state.currentIdentity ?? "-";
  ctxServer.textContent = state.server ?? "(not set)";
  if (ctxIdir) {
    ctxIdir.textContent = state.identityDirLabel ?? "-";
  }
  const ctxProtocol = document.getElementById("ctx-protocol");
  if (ctxProtocol) {
    ctxProtocol.textContent = state.protocolVersion ?? "-";
  }
  renderFingerprint();
  renderHqcSetting();
  updateWorkspaceIdentity();
}

export function renderIdentities() {
  identityList.innerHTML = "";
  const exportSelect = document.getElementById("identity-file-export-name");
  const deleteSelect = document.getElementById("identity-file-delete-name");
  const fillIdentitySelect = (select) => {
    if (!select) return;
    const previous = select.value;
    select.innerHTML = "";
    if (!state.identities.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "(no identities)";
      select.appendChild(option);
      return;
    }
    for (const identity of state.identities) {
      const option = document.createElement("option");
      option.value = identity.name;
      option.textContent =
        identity.name === state.currentIdentity
          ? `${identity.name} (current)`
          : identity.name;
      select.appendChild(option);
    }
    if (previous && [...select.options].some((o) => o.value === previous)) {
      select.value = previous;
    } else if (state.currentIdentity) {
      select.value = state.currentIdentity;
    }
  };
  fillIdentitySelect(exportSelect);
  fillIdentitySelect(deleteSelect);

  if (!state.identities.length) {
    identityList.innerHTML = `<li class="workspace-empty"><span class="place-art place-identities" aria-hidden="true"></span><strong>A place for your first identity.</strong><p>Create an identity to keep your keys on this device, or import one you already use.</p></li>`;
    return;
  }
  for (const identity of state.identities) {
    const name = identity.name;
    const publishedToServer = identity.publishedToServer;
    
    const li = document.createElement("li");
    const isCurrent = name === state.currentIdentity;
    if (isCurrent) li.classList.add("current");
    if (!isCurrent) li.classList.add("clickable");

    const serverStatus = state.server && publishedToServer !== undefined
      ? (publishedToServer 
          ? '<span class="published-badge">☁️ Published</span>' 
          : '<span class="local-only-badge">Local only</span>')
      : '';

    li.innerHTML = `
      <div class="identity-card-top">
        <span class="avatar" aria-hidden="true">${escapeHtml(initials(name))}</span>
        <div class="identity-card-copy"><strong class="identity-item-name">${escapeHtml(name)}</strong><small>Private key on this device</small></div>
        ${isCurrent ? '<span class="badge">Active</span>' : ""}
      </div>
      <div class="identity-card-fingerprint">${escapeHtml(identity.fingerprint || "Public fingerprint available after selecting this identity")}</div>
      <div class="identity-card-footer">
        <span>${serverStatus || "Stored locally"}</span>
        <span class="identity-item-action">${isCurrent ? `${icon("check")} In use` : `Use identity ${icon("arrow")}`}</span>
      </div>
    `;

    if (!isCurrent) {
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      li.setAttribute("aria-label", `Use identity ${name}`);
      li.addEventListener("click", () => handleIdentityClick(name));
      li.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          li.click();
        }
      });
    }

    identityList.appendChild(li);
  }
}

export async function handleIdentityClick(name) {
  const confirmed = await showConfirmModal(
    "Switch Identity",
    `Switch to identity "${name}"? This will change your active identity for all operations.`,
    "Switch"
  );

  if (confirmed) {
    try {
      setStatus("Switching identity...");
      await api("/identity/use", { method: "POST", body: JSON.stringify({ name }) });
      setStatus(`Switched to ${name}`, "success");
      state.currentDetails = [];
      renderIdentityDetails();
      await loadAll();
    } catch (err) {
      setStatus(err.message, "error");
    }
  }
}

export function renderContacts() {
  contactsList.innerHTML = "";
  if (!state.contacts.length) {
    contactsList.innerHTML = `<li class="workspace-empty"><span class="place-art place-contacts" aria-hidden="true"></span><strong>Your people belong here.</strong><p>Add a contact by importing their public identity or finding them on your key server.</p></li>`;
    return;
  }
  for (const c of state.contacts) {
    const li = document.createElement("li");
    li.className = "contact-item clickable";
    
    const detailName = getDetailValue(c.details, "name");
    const emails = renderEmailPreviews(c);
    const isRevoked = !!c.revoked;
    
    const alias = c.localAlias || '';

    li.innerHTML = `
      <span class="avatar" aria-hidden="true">${escapeHtml(initials(alias || detailName || c.name))}</span>
      <div class="contact-info">
        <div class="contact-header">
          <strong>${escapeHtml(c.name)}</strong>
          ${alias ? `<span class="contact-alias">${escapeHtml(alias)}</span>` : ''}
          ${isRevoked ? '<span class="revoked-badge">Revoked</span>' : ''}
          <span class="muted">(${escapeHtml(c.signingKeyType)}/${escapeHtml(c.encryptionKeyType)})</span>
        </div>
        ${detailName || emails ? `
          <div class="contact-details-preview">
            ${detailName ? `<span class="detail-tag">${escapeHtml(detailName)}</span>` : ''}
            ${emails}
          </div>
        ` : ''}
        <div class="fingerprint">${escapeHtml(c.fingerprint)}</div>
      </div>
      <div class="contact-actions">
        ${icon("chevron")}
      </div>
    `;
    
    li.addEventListener("click", () => showContactDetails(c));
    li.tabIndex = 0;
    li.setAttribute("role", "button");
    li.setAttribute("aria-label", `View ${c.name}`);
    li.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        li.click();
      }
    });
    contactsList.appendChild(li);
  }
}

export async function showContactDetails(contact) {
  let detailsHtml = '<div class="contact-detail-list">';
  
  if (contact.details && Object.keys(contact.details).length > 0) {
    const details = typeof contact.details === 'object' && !Array.isArray(contact.details)
      ? Object.entries(contact.details).map(([path, val]) => ({ path, detail: Array.isArray(val) ? val[0] : val }))
      : contact.details;
    
    for (const d of details) {
      const isEmail = isEmailDetailPath(d.path);
      const isOpaque = isOpaqueDetailPath(d.path);
      const verification = isEmail ? emailVerificationBadge(emailDetailVerified(contact, d.path)) : "";
      const resolvedOpaqueValue = isOpaque
        ? contact.resolvedOpaqueDetails?.[d.path] ?? null
        : null;
      const valueHtml = isOpaque
        ? `
          <span class="detail-value" title="${escapeHtml(d.detail)}">${escapeHtml(formatOpaqueHash(d.detail))}</span>
          <span class="muted small">hash</span>
          ${resolvedOpaqueValue
            ? `<span class="detail-tag" title="Resolved opaque value">${escapeHtml(resolvedOpaqueValue)}</span>`
            : `<button class="secondary btn-opaque-check" data-fingerprint="${escapeHtml(contact.fingerprint)}" data-path="${escapeHtml(d.path)}">Check</button>`}
        `
        : `<span class="detail-value" title="${escapeHtml(d.detail)}">${escapeHtml(d.detail)}</span>`;
      detailsHtml += `
        <div class="detail-row">
          <strong>${escapeHtml(d.path)}:</strong>
          ${valueHtml} ${verification}
        </div>
      `;
    }
  } else {
    detailsHtml += '<div class="muted">(no details available)</div>';
  }
  detailsHtml += '</div>';
  
  const modal = document.getElementById("contact-detail-modal");
  const nameEl = document.getElementById("contact-detail-name");
  if (contact.localAlias) {
    nameEl.innerHTML = `${escapeHtml(contact.name)} <span class="contact-alias">${escapeHtml(contact.localAlias)}</span>`;
  } else {
    nameEl.textContent = contact.name;
  }
  document.getElementById("contact-detail-fingerprint").textContent = contact.fingerprint;
  document.getElementById("contact-detail-keytypes").textContent = `${contact.signingKeyType} / ${contact.encryptionKeyType}`;
  const revokedBanner = document.getElementById("contact-detail-revoked");
  if (revokedBanner) {
    revokedBanner.style.display = contact.revoked ? "flex" : "none";
  }
  document.getElementById("contact-detail-details").innerHTML = detailsHtml;

  const aliasInput = document.getElementById("contact-local-alias");
  const localEmailInput = document.getElementById("contact-local-email");
  const descInput = document.getElementById("contact-local-description");
  aliasInput.value = contact.localAlias || '';
  localEmailInput.value = contact.localEmail || '';
  const localEmailWarning = document.getElementById("contact-local-email-warning");
  const updateLocalEmailWarning = async () => {
    const email = localEmailInput.value.trim();
    localEmailWarning.hidden = !email || hasVerifiedEmail(contact, email);
    if (localEmailWarning.hidden) return;
    const hash = await opaqueEmailSearchHash(email).catch(() => null);
    if (localEmailInput.value.trim() === email && localEmailInput.oninput === updateLocalEmailWarning) {
      localEmailWarning.hidden = hasVerifiedEmail(contact, email, hash);
    }
  };
  localEmailInput.oninput = updateLocalEmailWarning;
  void updateLocalEmailWarning();
  descInput.value = contact.localDescription || '';
  const savedIndicator = document.getElementById("contact-local-notes-saved");
  savedIndicator.classList.remove("visible");

  const saveBtn = document.getElementById("contact-local-notes-save-btn");
  const newSaveBtn = saveBtn.cloneNode(true);
  saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);
  newSaveBtn.addEventListener("click", async () => {
    setButtonLoading(newSaveBtn, true);
    try {
      await api("/contacts/update-local-notes", {
        method: "POST",
        body: JSON.stringify({
          fingerprint: contact.fingerprint,
          localAlias: aliasInput.value,
          localEmail: localEmailInput.value,
          localDescription: descInput.value,
        }),
      });
      await loadAll();
      savedIndicator.classList.add("visible");
      setTimeout(() => savedIndicator.classList.remove("visible"), 2000);
    } catch (err) {
      setStatus(err.message, "error");
    } finally {
      setButtonLoading(newSaveBtn, false);
    }
  });

  document.getElementById("contact-detail-sync-btn").dataset.fingerprint = contact.fingerprint;
  document.getElementById("contact-detail-sync-btn").dataset.name = contact.name;
  document.getElementById("contact-detail-delete-btn").dataset.fingerprint = contact.fingerprint;
  document.getElementById("contact-detail-delete-btn").dataset.name = contact.name;
  document.getElementById("contact-detail-establish-hierarchy-btn").dataset.fingerprint = contact.fingerprint;
  document.getElementById("contact-detail-hierarchy-btn").dataset.fingerprint = contact.fingerprint;
  document.getElementById("contact-detail-hierarchy").innerHTML = '<div class="muted small" style="padding:16px">(hierarchy not loaded)</div>';

  const detailContainer = document.getElementById("contact-detail-details");
  detailContainer.querySelectorAll(".btn-opaque-check").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      const targetBtn = e.currentTarget;
      const path = targetBtn.dataset.path;
      const fingerprint = targetBtn.dataset.fingerprint;
      if (!path || !fingerprint) return;
      const candidate = await requestTextInput(`Enter a value to verify for ${path}`, "Value to compare");
      if (!candidate) return;
      setButtonLoading(targetBtn, true);
      try {
        await api("/contacts/resolve-opaque", {
          method: "POST",
          body: JSON.stringify({ fingerprint, path, value: candidate }),
        });
        setStatus(`Opaque detail "${path}" matched and saved locally`, "success");
        await loadAll();
        const refreshed = state.contacts.find((c) => c.fingerprint === contact.fingerprint || c.fingerprint.startsWith(contact.fingerprint));
        if (refreshed) {
          await showContactDetails(refreshed);
        }
      } catch (err) {
        setStatus(err.message, "error");
      } finally {
        setButtonLoading(targetBtn, false);
      }
    });
  });
  
  const serverLinkContainer = document.getElementById("contact-detail-server-link-container");
  const serverLink = document.getElementById("contact-detail-server-link");
  if (state.server && contact.fingerprint) {
    const apiUrl = `${state.server}/api/v1/identity/${contact.fingerprint}`;
    serverLink.href = apiUrl;
    serverLink.textContent = apiUrl;
    serverLinkContainer.style.display = "block";
  } else {
    serverLinkContainer.style.display = "none";
  }
  
  modal.classList.add("active");
}

export async function deleteLocalContact(name, fingerprint, btn) {
  if (!name && !fingerprint) {
    setStatus("Contact identifier missing", "error");
    return;
  }

  const confirmed = await showConfirmModal(
    "Delete Local Contact",
    `Delete "${name || fingerprint}" from local contacts? This only removes the local copy.`,
    "Delete"
  );
  if (!confirmed) return;

  if (btn) setButtonLoading(btn, true);
  try {
    await api("/contacts/delete", {
      method: "POST",
      body: JSON.stringify({ name: name || undefined, fingerprint: fingerprint || undefined }),
    });
    document.getElementById("contact-detail-modal").classList.remove("active");
    setStatus(`Deleted local contact "${name || fingerprint}"`, "success");
    await loadAll();
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

export async function syncContact(fingerprint, name, btn) {
  if (btn) setButtonLoading(btn, true);
  try {
    await api("/fetch", {
      method: "POST",
      body: JSON.stringify({ fingerprint, name }),
    });
    setStatus(`Synced contact "${name}" from server`, "success");
    await loadAll();
    document.getElementById("contact-detail-modal").classList.remove("active");
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

export function renderServerIdentities() {
  serverIdentitiesList.innerHTML = "";
  const visible = state.serverIdentities.filter((entry) => !entry.revoked);

  if (!visible.length) {
    serverIdentitiesList.innerHTML = "<li class='muted'>(none found)</li>";
  } else {
    for (const entry of visible) {
      const li = document.createElement("li");
      li.className = "server-identity-item";
      const created = entry.createdAt
        ? new Date(entry.createdAt).toLocaleDateString(undefined, {
            year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
          })
        : "unknown";
      
      const isAlreadyContact = state.contacts.some(c => c.fingerprint === entry.fingerprint);
      const detailName = getDetailValue(entry.details, "name");
      const emails = renderEmailPreviews(entry);
      
      li.innerHTML = `
        <div class="server-identity-info">
          ${detailName || emails ? `
            <div class="server-identity-details-preview">
              ${detailName ? `<span class="detail-tag">👤 ${escapeHtml(detailName)}</span>` : ''}
              ${emails}
            </div>
          ` : ''}
          <div class="fingerprint">${escapeHtml(entry.fingerprint)}</div>
          <span class="muted">${escapeHtml(entry.signingKeyType || "?")}/${escapeHtml(entry.encryptionKeyType || "?")}</span>
          <span class="muted">· ${created}</span>
        </div>
        <div class="server-identity-actions">
          ${isAlreadyContact 
            ? '<span class="already-contact">✓ In contacts</span>'
            : `<button class="btn-import-contact secondary" data-fingerprint="${escapeHtml(entry.fingerprint)}">Import as Contact</button>`
          }
        </div>
      `;
      serverIdentitiesList.appendChild(li);
    }
    
    serverIdentitiesList.querySelectorAll(".btn-import-contact").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const fingerprint = btn.dataset.fingerprint;
        await importServerIdentityAsContact(fingerprint, btn);
      });
    });
  }

  renderServerIdentitiesPagination();
}

export function renderServerIdentitiesPagination() {
  const paginationContainer = document.getElementById("server-identities-pagination");
  const pageInfo = document.getElementById("server-identities-page-info");
  const prevBtn = document.getElementById("server-identities-prev");
  const nextBtn = document.getElementById("server-identities-next");
  
  if (!paginationContainer) return;
  
  const { page, totalPages, total } = state.serverIdentitiesPagination;
  
  if (total === 0) {
    paginationContainer.style.display = "none";
    return;
  }
  
  paginationContainer.style.display = "flex";
  
  if (totalPages <= 1) {
    pageInfo.textContent = `${total} ${total === 1 ? 'identity' : 'identities'}`;
  } else {
    pageInfo.textContent = `Page ${page} of ${totalPages} (${total} total)`;
  }
  
  prevBtn.disabled = page <= 1;
  nextBtn.disabled = page >= totalPages;
}

function formatToastTime(timestamp) {
  const d = new Date(timestamp);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString()}`;
}

export function renderToastLogs() {
  if (!settingsLogsList) return;
  settingsLogsList.innerHTML = "";
  if (!Array.isArray(state.toastLogs) || state.toastLogs.length === 0) {
    settingsLogsList.innerHTML = "<li class='muted'>(no logs yet in this session)</li>";
    return;
  }

  for (const entry of state.toastLogs) {
    const li = document.createElement("li");
    const kind = entry.kind || "info";
    const message = entry.message || "";
    const timestamp = Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now();
    li.innerHTML = `
      <span class="settings-log-time">${escapeHtml(formatToastTime(timestamp))}</span>
      <span class="settings-log-kind ${escapeHtml(kind)}">${escapeHtml(kind)}</span>
      <span class="settings-log-message">${escapeHtml(message)}</span>
    `;
    settingsLogsList.appendChild(li);
  }
}

export async function importServerIdentityAsContact(fingerprint, btn) {
  if (btn) setButtonLoading(btn, true);
  try {
    await api("/fetch", {
      method: "POST",
      body: JSON.stringify({ fingerprint }),
    });
    setStatus(`Imported ${shortFingerprint(fingerprint)} as contact`, "success");
    await loadAll();
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    if (btn) setButtonLoading(btn, false);
  }
}

let directoryRequest = 0;

export async function loadServerIdentities(page = 1, serverOverride = null, searchQuery = "") {
  const request = ++directoryRequest;
  const server = state.server;
  const current = () => request === directoryRequest && server === state.server;
  try {
    const serverUrl = serverOverride || "";
    const queryParams = new URLSearchParams();
    queryParams.set("page", String(page));
    if (serverUrl) queryParams.set("server", serverUrl);
    if (searchQuery) queryParams.set("query", searchQuery);
    
    const res = await api(`/server/identities?${queryParams.toString()}`);
    if (!current()) return;
    state.serverIdentities = res.identities ?? [];
    
    if (res.pagination) {
      state.serverIdentitiesPagination = {
        page: res.pagination.page ?? page,
        totalPages: res.pagination.totalPages ?? 1,
        total: res.pagination.total ?? state.serverIdentities.length,
      };
    } else {
      state.serverIdentitiesPagination = { page: 1, totalPages: 1, total: state.serverIdentities.length };
    }
  } catch (err) {
    if (!current()) return;
    state.serverIdentities = [];
    state.serverIdentitiesPagination = { page: 1, totalPages: 1, total: 0 };
    console.warn("Failed to load server identities", err);
  }
}

export function updateVerifyResult(elementId, status, verifyStatus) {
  const el = document.getElementById(elementId);
  if (!el) return;
  applyVerifyResultBadge(el, status, verifyStatus);
}

export function applyVerifyResultBadge(el, status, verifyStatus) {
  el.className = "result-badge";

  if (verifyStatus === "valid") {
    el.classList.add("valid");
    el.textContent = "✓ Valid";
  } else if (verifyStatus === "valid_unknown_signer") {
    el.classList.add("warning");
    el.textContent = "⚠ Valid (unknown signer)";
  } else if (verifyStatus === "manifest_mismatch") {
    el.classList.add("invalid");
    el.textContent = "✗ Attachment/body mismatch";
  } else if (verifyStatus === "fingerprint_mismatch") {
    el.classList.add("invalid");
    el.textContent = "✗ Fingerprint mismatch";
  } else if (status === false && verifyStatus === "invalid") {
    el.classList.add("invalid");
    el.textContent = "✗ Invalid";
  } else if (verifyStatus === "unsigned") {
    el.classList.add("warning");
    el.textContent = "No signature";
  } else if (verifyStatus === "sender_not_specified") {
    el.classList.add("warning");
    el.textContent = "Sender not specified";
  } else if (verifyStatus === "sender_not_found" || verifyStatus === "sender_not_in_contacts") {
    el.classList.add("warning");
    el.textContent = "Sender not in contacts";
  } else if (status === false) {
    el.classList.add("invalid");
    el.textContent = "✗ Invalid";
  } else {
    el.classList.add("pending");
    el.textContent = "-";
  }
}

export function setResultBadge(elementId, kind, text) {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.className = "result-badge";
  if (kind === "valid") {
    el.classList.add("valid");
  } else if (kind === "invalid") {
    el.classList.add("invalid");
  } else if (kind === "warning") {
    el.classList.add("warning");
  } else {
    el.classList.add("pending");
  }
  el.textContent = text;
}

export function autoFillSenderContact(detail) {
  const senderInput = document.getElementById("mail-sender-contact");
  if (!senderInput) return;
  senderInput.value = "";
  const payload = detail?.ebpPayload;
  if (!payload || !payload.senderFingerprint) return;
  const fp = payload.senderFingerprint;
  const match = state.contacts.find(
    (c) => c.fingerprint === fp || c.fingerprint?.startsWith(fp.substring(0, 16)),
  );
  if (match) {
    senderInput.value = match.name || match.fingerprint;
  }
}

export function extractEbpPayloadFromText(text) {
  const start = "-----BEGIN EBP MESSAGE-----";
  const end = "-----END EBP MESSAGE-----";
  const startIdx = text.indexOf(start);
  const endIdx = text.indexOf(end);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) return null;
  const raw = text.slice(startIdx + start.length, endIdx).trim();
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function extractEmailAddress(text) {
  const raw = (text || "").trim();
  const angle = raw.match(/<([^>]+)>/);
  const candidate = angle ? angle[1] : raw;
  const match = candidate.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return match ? match[0].toLowerCase() : "";
}

export function renderMailVerifyMeta(result) {
  const metaEl = document.getElementById("mail-verify-meta");
  if (!metaEl) return;
  if (!result) {
    metaEl.textContent = "";
    return;
  }
  // Signer and email-claim details live in the sender authenticity modal.
  metaEl.textContent = Array.isArray(result.recipientFingerprints) && result.recipientFingerprints.length > 0
    ? `Recipients: ${result.recipientFingerprints.join(", ")}`
    : "";
}

let _loadMailAccount = async () => {};
let _loadStoredMailCredentials = async () => {};
let _renderStoredMailCredentials = () => {};

export function setMailLoaders({ loadMailAccount, loadStoredMailCredentials, renderStoredMailCredentials }) {
  _loadMailAccount = loadMailAccount;
  _loadStoredMailCredentials = loadStoredMailCredentials;
  _renderStoredMailCredentials = renderStoredMailCredentials;
}

export async function loadAll() {
  try {
    setStatus("Loading…");
    let startupError = null;
    for (let attempt = 1; attempt <= STARTUP_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const [health, ctx, ids, contacts] = await Promise.all([
          api("/health"),
          api("/context"),
          api("/identities"),
          api("/contacts"),
        ]);
        startupError = null;
        const nextIdentity = ids?.currentIdentity ?? ctx?.currentIdentity ?? null;
        const nextDir = ctx?.identityDirLabel ?? "";
        if (nextIdentity !== state.currentIdentity || nextDir !== state.identityDirLabel) clearMailCache();
        state.currentIdentity = nextIdentity;
        const nextServer = ctx?.server ?? null;
        if (nextServer !== state.server) {
          state.serverDetails = [];
          state.serverDetailsMeta = {};
          state.serverIdentities = [];
          state.serverIdentitiesPagination = { page: 1, totalPages: 1, total: 0 };
        }
        state.server = nextServer;
        state.experimentalHqc = ctx?.experimentalHqc === true;
        state.identityDirLabel = ctx?.identityDirLabel ?? "";
        state.protocolVersion = ctx?.protocolVersion ?? null;
        state.identities = ids?.identities ?? [];
        state.contacts = contacts?.contacts ?? [];
        break;
      } catch (err) {
        startupError = err;
        if (attempt < STARTUP_RETRY_ATTEMPTS) {
          setStatus(`Starting local backend… (${attempt}/${STARTUP_RETRY_ATTEMPTS})`);
          await sleep(STARTUP_RETRY_DELAY_MS);
        }
      }
    }
    if (startupError) throw startupError;
    
    renderContext();
    renderContacts();
    // The session belongs to the selected identity, including after creation.
    await refreshUnlockStatus().catch(() => {});
    
    renderIdentities();
    window.dispatchEvent(new Event('ebp-identities-refreshed'));
    
    if (state.currentIdentity) {
      await loadPublicIdentityInfo({ backgroundServer: true });
    } else {
      state.currentFingerprint = null;
      renderFingerprint();
    }

    if (state.server) {
      void loadOtherPublicationStatuses().catch(console.warn);
      void loadServerIdentities(1, null, state.serverIdentitiesSearch)
        .then(renderServerIdentities).catch(console.warn);
    }

    const serverUrlInput = document.getElementById("server-url");
    const serverUrlPreset = document.getElementById("server-url-preset");
    if (state.server) {
      if (serverUrlInput) serverUrlInput.value = state.server;
      if (serverUrlPreset) serverUrlPreset.value = state.server;
    } else if (!state.serverDefaultApplied) {
      if (serverUrlInput) serverUrlInput.value = DEFAULT_SERVER_URL;
      if (serverUrlPreset) serverUrlPreset.value = DEFAULT_SERVER_URL;
      state.serverDefaultApplied = true;
    }
    const serverIdentitiesSearchInput = document.getElementById("server-identities-search");
    if (serverIdentitiesSearchInput) {
      serverIdentitiesSearchInput.value = state.serverIdentitiesSearch;
    }

    renderServerIdentities();
    await renderCertificatesPage();
    await _loadMailAccount();
    await _loadStoredMailCredentials();
    _renderStoredMailCredentials();
    renderToastLogs();

    setStatus("Ready", "success");
  } catch (e) {
    const base = e?.message ? String(e.message) : String(e);
    setStatus(`Load failed: ${base} (backend: ${LOCAL_BACKEND_ORIGIN})`, "error");
    console.error("loadAll failed", e);
  }
}
