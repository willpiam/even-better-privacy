import { formatOpaqueHash, getDetailMeta, getDetailValue } from "./state.js";
import { escapeHtml } from "./ui.js";
import { hashTextSha256Hex } from "./crypto-utils.js";

export function isEmailDetailPath(path) {
  return path === "email" || path === "opaque::email";
}

export function emailVerificationBadge(verified) {
  return verified
    ? '<span class="email-verified" aria-label="Verified email" title="Verified email">✓</span>'
    : '<span class="email-verification-warning">⚠ Unverified email</span>';
}

export function emailDetailVerified(identity, path) {
  return !identity.revoked && !(Array.isArray(identity.revokedDetails) && identity.revokedDetails.includes(path)) &&
    getDetailMeta(identity.detailsMeta, path)?.verified === true;
}

export function emailPreviews(identity) {
  const previews = [];
  for (const path of ["email", "opaque::email"]) {
    const detail = getDetailValue(identity.details, path);
    if (typeof detail !== "string" || !detail) continue;
    const resolved = identity.resolvedOpaqueDetails?.[path];
    const address = path === "email" ? detail : typeof resolved === "string" ? resolved : null;
    previews.push({path, address, label: address || `Opaque email (${formatOpaqueHash(detail)})`, verified: emailDetailVerified(identity, path)});
  }
  const localEmail = typeof identity.localEmail === "string" ? identity.localEmail.trim() : "";
  if (localEmail && !previews.some(({address}) => address?.toLowerCase() === localEmail.toLowerCase())) {
    previews.push({path: null, address: localEmail, label: localEmail, verified: false});
  }
  return previews;
}

export function hasVerifiedEmail(identity, email, opaqueHash) {
  const normalized = email.trim().toLowerCase();
  return emailPreviews(identity).some(({path, address, verified}) =>
    verified && address && (path === "opaque::email" ? address === email : address.trim().toLowerCase() === normalized)
  ) || Boolean(opaqueHash && getDetailValue(identity.details, "opaque::email") === opaqueHash &&
    emailDetailVerified(identity, "opaque::email"));
}

export async function opaqueEmailSearchHash(query) {
  const address = query.trim();
  return address.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;".]+(?:\.[^\s@<>,;".]+)+$/u.test(address)
    ? await hashTextSha256Hex(address)
    : null;
}

export function renderEmailPreviews(identity) {
  return emailPreviews(identity).map(({label, verified}) =>
    `<span class="detail-tag">${escapeHtml(label)} ${emailVerificationBadge(verified)}</span>`
  ).join("");
}
