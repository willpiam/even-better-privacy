import { expect, type Page, type Route, test } from "@playwright/test";
import { generateHumanName } from "./name_generator.ts";

const testPassword = "Onboard-test-password1";
const testServerUrl = "http://localhost:8788";
const DOMAIN = "pqpost.test";

async function expandSection(page: Page, sectionTitle: string) {
  const toggle = page
    .locator(".page.active section > .section-toggle", {
      has: page.getByRole("heading", { name: sectionTitle, exact: true }),
    })
    .first();
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
  }
}

async function setServer(page: Page) {
  await page.locator(".nav-item", { hasText: "Settings" }).click();
  await expandSection(page, "Server Configuration");
  await page.fill("#server-url", testServerUrl);
  await page.getByRole("button", { name: "Set Server", exact: true }).click();
  await expect(page.locator("#status")).toHaveAttribute("data-kind", "success");
}

function corsHeaders(route: Route): Record<string, string> {
  return {
    "access-control-allow-origin": route.request().headers()["origin"] ?? "*",
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "content-type, x-ebp-csrf",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  };
}

function fulfillJson(route: Route, body: unknown, status = 200) {
  if (route.request().method() === "OPTIONS") {
    return route.fulfill({ status: 204, headers: corsHeaders(route) });
  }
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: corsHeaders(route),
    body: JSON.stringify(body),
  });
}

test("onboarding wizard creates keys, publishes, and provisions an EBP mailbox", async ({ page }) => {
  test.setTimeout(120_000);
  const username = generateHumanName().toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 20) || "wizard";
  let signupBody: Record<string, unknown> | null = null;
  let phraseRequests = 0;

  await page.route("**/api/v1/hd/mnemonic", (route) => {
    if (route.request().method() === "POST") phraseRequests++;
    return route.continue();
  });
  await page.route("**/api/v1/mail/ebp-signup/config**", (route) =>
    fulfillJson(route, {
      server: testServerUrl,
      enabled: true,
      domain: DOMAIN,
      imap: { host: `mail.${DOMAIN}`, port: 993, secure: true },
      smtp: { host: `mail.${DOMAIN}`, port: 465, secure: true },
    }));
  await page.route("**/api/v1/mail/ebp-signup/username**", (route) => {
    const u = new URL(route.request().url()).searchParams.get("u") ?? "";
    return fulfillJson(route, u === "taken"
      ? { available: false, username: u, reason: "That address is taken." }
      : { available: true, username: u, email: `${u}@${DOMAIN}` });
  });
  await page.route("**/api/v1/mail/ebp-signup", async (route) => {
    if (route.request().method() === "OPTIONS") return fulfillJson(route, {});
    signupBody = route.request().postDataJSON();
    return fulfillJson(route, {
      ok: true,
      email: `${username}@${DOMAIN}`,
      fingerprint: "ebpsf1mockedfingerprint",
      accountId: "mail-mock",
      connection: {
        imap: { host: `mail.${DOMAIN}`, port: 993, secure: true },
        smtp: { host: `mail.${DOMAIN}`, port: 465, secure: true },
        login: `${username}@${DOMAIN}`,
        password: "0123456789abcdef0123456789abcdef",
      },
    });
  });

  await page.addInitScript(() => localStorage.setItem("ebp.onboarding.dismissed", "1"));
  await page.goto("/");
  await setServer(page);
  await page.locator(".nav-item", { hasText: "Identities" }).click();
  await page.locator("#identities-open-onboarding").click();

  const modal = page.locator("#onboarding-modal");
  await expect(modal).toBeVisible();
  await expect(page.locator("#onboarding-start")).toBeEnabled();
  const currentIdentity = (await page.locator("#ctx-current").innerText()).trim();
  const currentFingerprint = (await page.locator("#ctx-fingerprint").innerText()).trim();
  const useCurrent = page.locator("#onboarding-use-current");
  if (currentIdentity && currentIdentity !== "-" && !currentFingerprint.startsWith("ebp_test")) {
    await expect(useCurrent).toBeVisible();
    await expect(useCurrent).toBeEnabled();
  } else {
    await expect(useCurrent).toBeHidden();
  }
  const hqc = page.locator('#onboarding-encryption option[value="hqc"]');
  await expect(hqc).toHaveJSProperty("hidden", false);
  await expect(hqc).toHaveJSProperty("disabled", true);
  await page.locator("#onboarding-signing").selectOption("sphincs");
  await page.locator("#onboarding-encryption").selectOption("frodokem");
  await page.locator("#onboarding-start").click();

  await expect(page.locator("#onboarding-domain")).toHaveText(`@${DOMAIN}`);
  await page.fill("#onboarding-username", "taken");
  await expect(page.locator("#onboarding-username-hint")).toContainText("taken");
  await expect(page.locator("#onboarding-address-next")).toBeDisabled();
  await page.fill("#onboarding-username", "ab");
  await expect(page.locator("#onboarding-username-hint")).toContainText("at least 3");
  await page.fill("#onboarding-username", username);
  await expect(page.locator("#onboarding-username-hint")).toContainText("is available");
  await page.locator("#onboarding-address-next").click();
  await expect(page.getByRole("heading", { name: "How should people find you?" })).toBeVisible();
  await expect(page.locator("#onboarding-publication-next")).toBeDisabled();
  await page.locator('[name="onboarding-email-publication"][value="opaque"]').check();
  await page.locator("#onboarding-publication-next").click();

  await page.fill("#onboarding-password", testPassword);
  await page.fill("#onboarding-password-confirm", "mismatch");
  await page.locator("#onboarding-password-next").click();
  await expect(page.locator("#onboarding-password-hint")).toContainText("match");
  await page.fill("#onboarding-password-confirm", testPassword);
  await page.locator("#onboarding-password-next").evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });

  const phraseWords = page.locator("#onboarding-words li");
  await expect(phraseWords).toHaveCount(24, { timeout: 15_000 });
  const words = await phraseWords.allInnerTexts();
  expect(words).toHaveLength(24);
  await page.locator("#onboarding-phrase-next").click();

  const quizInputs = page.locator("#onboarding-quiz input");
  await expect(quizInputs).toHaveCount(3);
  const prompts = await page.locator("#onboarding-quiz label").allTextContents();
  const indexes = prompts.map(label => Number(label.match(/^Word #(\d+)$/)?.[1]) - 1);
  await quizInputs.first().fill("wrong");
  await quizInputs.nth(1).fill(words[indexes[1]]);
  await quizInputs.nth(2).fill(words[indexes[2]]);
  await page.locator("#onboarding-create").click();
  await expect(page.locator("#onboarding-quiz-hint")).toContainText(`Check word #${indexes[0] + 1}`);
  await page.locator('[data-step="confirm"]').getByRole("button", { name: "Back" }).click();
  await expect(phraseWords).toHaveText(words);
  await page.locator("#onboarding-phrase-next").click();
  await expect(page.locator("#onboarding-quiz label")).toHaveText(prompts);
  await expect(quizInputs.nth(1)).toHaveValue(words[indexes[1]]);
  await expect(quizInputs.nth(2)).toHaveValue(words[indexes[2]]);
  await quizInputs.first().fill(words[indexes[0]]);
  const derived = page.waitForResponse(res => res.url().endsWith("/api/v1/hd/identity") && res.ok());
  await page.locator("#onboarding-create").click();
  expect((await (await derived).json()).identity.fingerprint).toMatch(/^ebpsf1/);
  expect(phraseRequests).toBe(1);

  await expect(page.locator('[data-step="done"]')).toBeVisible({ timeout: 90_000 });
  await expect(page.locator("#onboarding-result-email")).toHaveText(`${username}@${DOMAIN}`);
  expect(signupBody).not.toBeNull();
  expect(signupBody!.username).toBe(username);
  expect(signupBody!.emailPublication).toBe("opaque");
  expect(signupBody!.server).toBe(testServerUrl);
  expect(signupBody!.identity).toBeTruthy();

  await page.locator(".onboarding-connection summary").click();
  await expect(page.locator("#onboarding-connection")).toContainText(`mail.${DOMAIN}:993`);

  await page.locator("#onboarding-open-inbox").click();
  await expect(modal).toBeHidden();
  await expect(page.locator("#page-mail")).toHaveClass(/active/);
  await expect(page.locator("#identity-list")).toContainText(username);
});

test("onboarding provisions a mailbox for the selected identity", async ({ page }) => {
  test.setTimeout(120_000);
  const identityName = `cur${generateHumanName().toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 16)}`;
  const username = generateHumanName().toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 20) || "currentid";
  let signupBody: Record<string, unknown> | null = null;

  const csrf = await page.request.get("/api/v1/csrf-token");
  const { token } = await csrf.json();
  const created = await page.request.post("/api/v1/identity/generate", {
    headers: { "x-ebp-csrf": token },
    data: {
      name: identityName,
      signingType: "dilithium",
      encryptionType: "kyber",
      password: testPassword,
      enforcePasswordPolicy: true,
    },
  });
  expect(created.ok()).toBeTruthy();
  const locked = await page.request.post("/api/v1/identity/lock", {
    headers: { "x-ebp-csrf": token }, data: { all: true },
  });
  expect(locked.ok()).toBeTruthy();

  await page.route("**/api/v1/mail/ebp-signup/config**", (route) =>
    fulfillJson(route, {
      server: testServerUrl,
      enabled: true,
      domain: DOMAIN,
      imap: { host: `mail.${DOMAIN}`, port: 993, secure: true },
      smtp: { host: `mail.${DOMAIN}`, port: 465, secure: true },
    }));
  await page.route("**/api/v1/mail/ebp-signup/username**", (route) => {
    const u = new URL(route.request().url()).searchParams.get("u") ?? "";
    return fulfillJson(route, { available: true, username: u, email: `${u}@${DOMAIN}` });
  });
  await page.route("**/api/v1/mail/ebp-signup", async (route) => {
    if (route.request().method() === "OPTIONS") return fulfillJson(route, {});
    signupBody = route.request().postDataJSON();
    return fulfillJson(route, {
      ok: true,
      email: `${username}@${DOMAIN}`,
      fingerprint: "ebpdk1mockedfingerprint",
      accountId: "mail-mock",
      connection: {
        imap: { host: `mail.${DOMAIN}`, port: 993, secure: true },
        smtp: { host: `mail.${DOMAIN}`, port: 465, secure: true },
        login: `${username}@${DOMAIN}`,
        password: "0123456789abcdef0123456789abcdef",
      },
    });
  });

  await page.goto("/");
  await setServer(page);
  await expect(page.locator("#ctx-current")).toHaveText(identityName);
  await page.locator(".nav-item", { hasText: "Identities" }).click();
  await page.locator("#identities-open-onboarding").click();

  const modal = page.locator("#onboarding-modal");
  await expect(modal).toBeVisible();
  const useCurrent = page.locator("#onboarding-use-current");
  await expect(useCurrent).toBeVisible();
  await expect(useCurrent).toBeEnabled();
  await expect(useCurrent).toHaveText("Use this identity");
  await useCurrent.click();

  await expect(page.locator('[data-step="address"]')).toBeVisible();
  await expect(page.locator('[data-step="password"]')).toBeHidden();
  await page.fill("#onboarding-username", username);
  await expect(page.locator("#onboarding-username-hint")).toContainText("is available");
  await page.locator("#onboarding-address-next").click();
  await page.locator('[name="onboarding-email-publication"][value="plaintext"]').check();
  await page.locator("#onboarding-publication-next").click();

  await expect(page.locator("#password-modal")).toBeVisible();
  await expect(page.locator("#password-modal-title")).toContainText(identityName);
  await expect(page.locator('[data-step="phrase"]')).toBeHidden();
  await page.fill("#password-modal-input", testPassword);
  await page.getByRole("button", { name: "Submit", exact: true }).click();

  await expect(page.locator('[data-step="done"]')).toBeVisible({ timeout: 90_000 });
  await expect(page.locator("#onboarding-words li")).toHaveCount(0);
  expect(signupBody).not.toBeNull();
  expect(signupBody!.identity).toBe(identityName);
  expect(signupBody!.username).toBe(username);
  expect(signupBody!.emailPublication).toBe("plaintext");
});
