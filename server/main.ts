#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-env

import { serve, type ConnInfo } from "https://deno.land/std@0.224.0/http/server.ts";
import { PROTOCOL_VERSION } from "../core/version.ts";
import { COMPONENT_VERSIONS } from "../app-version.ts";
import { initDb } from "./db/index.ts";
import type { DatabaseAdapter } from "./db/index.ts";
import { isOriginAllowed, buildCorsHeaders, isHostAllowed } from "./cors.ts";
import { checkRateLimit, getClientIp, RATE_LIMIT_DISABLED, RATE_LIMIT_CLEANUP } from "./rate-limit.ts";
import { json, attachCors, logRequest, generateTraceId } from "./response.ts";
import { handleCardanoAssemble, handleCardanoUnsigned, handlePaymentCancel, handlePaymentConfig, handlePaymentCreate, handlePaymentOrder, handlePaymentRecover, handlePaymentRestart, handlePaymentSelect, reconcilePendingPayments } from "./handlers/mail-payment.ts";
import {
  handleRequestVerifyEmail,
  handleVerifyEmailPage,
  handleVerifyEmailConfirm,
} from "./verify-email.ts";
import { handlePostIdentity, handleGetIdentity, handlePostDetail } from "./handlers/identity.ts";
import { handleVerifySignature } from "./handlers/verify.ts";
import { handlePostRevocation, handleGetRevocations } from "./handlers/revocation.ts";
import {
  handlePostHierarchy,
  handlePostHierarchyPropose,
  handlePostHierarchyAccept,
  handlePostHierarchyReject,
  handleGetHierarchyPending,
  handleGetHierarchy,
  handleGetHierarchyCertificate,
} from "./handlers/hierarchy.ts";
import { handleListIdentities, handleSearchIdentities, handleVerifiedEmailLookup } from "./handlers/discovery.ts";
import {
  handleMailDelete,
  handleMailE2eCleanup,
  handleMailResetPassword,
  handleMailSignup,
  handleMailSignupConfig,
  handleMailUsernameAvailable,
  isMailE2eAuthorized,
} from "./handlers/mail-signup.ts";

// =============================================================================
// Configuration
// =============================================================================

const PORT = Number(Deno.env.get("PORT") ?? "8080");
const DB_PATH = Deno.env.get("DB_PATH") ?? "./ebp.sqlite";

let db: DatabaseAdapter | null = null;
let currentDbPath = DB_PATH;
let paymentReconciliationTimer: ReturnType<typeof setInterval> | null = null;
let paymentReconciliationRunning = false;

export function startPaymentReconciliation(): void {
  if (paymentReconciliationTimer !== null) return;
  paymentReconciliationTimer = setInterval(() => {
    if (paymentReconciliationRunning || !db) return;
    paymentReconciliationRunning = true;
    void reconcilePendingPayments(db).catch((error) => console.error("payment reconciliation failed:", error))
      .finally(() => { paymentReconciliationRunning = false; });
  }, 30_000);
}

async function getDb(): Promise<DatabaseAdapter> {
  if (!db) {
    db = await initDb(currentDbPath);
  }
  return db;
}

async function replaceDb(dbPath: string): Promise<void> {
  try {
    if (db) {
      await db.close();
    }
  } catch {
    // ignore close errors
  }
  currentDbPath = dbPath;
  db = await initDb(dbPath);
}

async function closeDb(): Promise<void> {
  if (paymentReconciliationTimer !== null) {
    clearInterval(paymentReconciliationTimer);
    paymentReconciliationTimer = null;
  }
  try {
    if (db) {
      await db.close();
    }
  } catch {
    // ignore close errors
  }
  try {
    clearInterval(RATE_LIMIT_CLEANUP);
  } catch {
    // ignore
  }
}

addEventListener("unload", () => {
  clearInterval(RATE_LIMIT_CLEANUP);
  void closeDb();
});

/**
 * Start the HTTP server. Used in main runtime and integration tests.
 */
export async function startServer(options: {
  port?: number;
  dbPath?: string;
  signal?: AbortSignal;
} = {}): Promise<void> {
  const port = options.port ?? PORT;
  const dbPath = options.dbPath ?? DB_PATH;

  if (!db || dbPath !== currentDbPath) {
    await replaceDb(dbPath);
  }
  startPaymentReconciliation();

  console.log(`EBP server listening on http://localhost:${port}`);
  try {
    await serve(handleRequest, { port, signal: options.signal });
  } finally {
    await closeDb();
  }
}

if (import.meta.main) {
  startServer();
}

async function handleRequest(req: Request, connInfo?: ConnInfo): Promise<Response> {
  const start = performance.now();
  const url = new URL(req.url);
  // F-SERVER-03: socket-peer IP is the source of truth unless TRUST_PROXY
  // is set. Deno's `serve` passes ConnInfo on the 2nd argument; when this
  // handler is invoked from tests with no ConnInfo, we fall back to
  // "unknown" (which is safe for rate-limit bucketing).
  const remoteAddr = connInfo && "remoteAddr" in connInfo
    ? (connInfo.remoteAddr as { hostname?: string; transport?: string })
    : undefined;
  const clientIp = getClientIp(req, remoteAddr);
  const origin = req.headers.get("origin");
  const corsHeaders = buildCorsHeaders(origin, req);

  const respond = (response: Response, extra?: Record<string, unknown>): Response => {
    logRequest(req, response.status, performance.now() - start, { clientIp, ...extra });
    return response;
  };
  const jsonResponse = (body: unknown, status = 200): Response =>
    respond(json(body, status, corsHeaders));

  try {
    if (!isHostAllowed(req.headers.get("host"))) {
      return jsonResponse({ error: "host not allowed" }, 403);
    }

    if (origin && !isOriginAllowed(origin, req)) {
      return jsonResponse({ error: "origin not allowed" }, 403);
    }

    if (req.method === "OPTIONS") {
      return respond(new Response(null, { status: 204, headers: corsHeaders }));
    }

    const e2eBypass = (url.pathname === "/api/v1/mail/signup" ||
      url.pathname === "/api/v1/mail/e2e/cleanup") && isMailE2eAuthorized(req);
    if (!RATE_LIMIT_DISABLED && url.pathname !== "/api/v1/health" && !e2eBypass) {
      const rateLimitError = checkRateLimit(clientIp, req.method, url.pathname);
      if (rateLimitError) {
        return jsonResponse({ error: rateLimitError }, 429);
      }
    }

    if (req.method === "GET" && url.pathname === "/api/v1/health") {
      return jsonResponse({
        status: "ok",
        protocolVersion: PROTOCOL_VERSION,
        componentVersion: COMPONENT_VERSIONS.server,
      });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/mail/signup/config") {
      return respond(attachCors(handleMailSignupConfig(req), corsHeaders));
    }

    if (req.method === "GET" && url.pathname === "/api/v1/mail/payment/config") {
      return respond(attachCors(handlePaymentConfig(req), corsHeaders));
    }

    const db = await getDb();

    if (req.method === "POST" && url.pathname === "/api/v1/mail/payment/order") {
      return respond(attachCors(await handlePaymentCreate(req, db), corsHeaders));
    }
    if (req.method === "POST" && url.pathname === "/api/v1/mail/payment/recover") {
      return respond(attachCors(await handlePaymentRecover(req, db), corsHeaders));
    }
    if (req.method === "POST" && url.pathname === "/api/v1/mail/payment/select") {
      return respond(attachCors(await handlePaymentSelect(req, db), corsHeaders));
    }
    if (req.method === "POST" && url.pathname === "/api/v1/mail/payment/restart") {
      return respond(attachCors(await handlePaymentRestart(req, db), corsHeaders));
    }
    if (req.method === "POST" && url.pathname === "/api/v1/mail/payment/status") {
      return respond(attachCors(await handlePaymentOrder(req, db, false), corsHeaders));
    }
    if (req.method === "POST" && url.pathname === "/api/v1/mail/payment/cancel") {
      return respond(attachCors(await handlePaymentCancel(req, db), corsHeaders));
    }
    if (req.method === "POST" && url.pathname === "/api/v1/mail/payment/transaction") {
      return respond(attachCors(await handlePaymentOrder(req, db, true), corsHeaders));
    }
    if (req.method === "POST" && url.pathname === "/api/v1/mail/payment/cardano-tx") {
      return respond(attachCors(await handleCardanoUnsigned(req, db), corsHeaders));
    }
    if (req.method === "POST" && url.pathname === "/api/v1/mail/payment/cardano-assemble") {
      return respond(attachCors(await handleCardanoAssemble(req, db), corsHeaders));
    }

    if (req.method === "GET" && url.pathname === "/api/v1/mail/username-available") {
      return respond(attachCors(await handleMailUsernameAvailable(url, db, req), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/mail/signup") {
      return respond(attachCors(await handleMailSignup(req, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/mail/e2e/cleanup") {
      return respond(attachCors(await handleMailE2eCleanup(req, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/mail/reset-password") {
      return respond(attachCors(await handleMailResetPassword(req, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/mail/delete") {
      return respond(attachCors(await handleMailDelete(req, db), corsHeaders));
    }

    if (req.method === "GET" && url.pathname === "/api/v1/identities") {
      return respond(attachCors(await handleListIdentities(url, db), corsHeaders));
    }

    if (req.method === "GET" && url.pathname === "/api/v1/identities/by-verified-email") {
      return respond(attachCors(await handleVerifiedEmailLookup(url, db), corsHeaders));
    }

    if (req.method === "GET" && url.pathname === "/api/v1/identities/search") {
      return respond(attachCors(await handleSearchIdentities(url, db), corsHeaders));
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/v1/identity/")) {
      const fingerprint = url.pathname.split("/").pop()!;
      return respond(attachCors(await handleGetIdentity(fingerprint, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/identity") {
      const experimentalHqc = Deno.env.get("EBP_ENABLE_HQC") === "true";
      return respond(attachCors(await handlePostIdentity(req, db, experimentalHqc), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/detail") {
      return respond(attachCors(await handlePostDetail(req, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/verify-email/request") {
      return respond(attachCors(await handleRequestVerifyEmail(req, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/verify-email") {
      return respond(attachCors(await handleVerifyEmailConfirm(req, db), corsHeaders));
    }

    if (req.method === "GET" && url.pathname === "/api/v1/verify-email") {
      return respond(attachCors(await handleVerifyEmailPage(url), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/verify-signature") {
      return respond(attachCors(await handleVerifySignature(req, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/revoke") {
      return respond(attachCors(await handlePostRevocation(req, db), corsHeaders));
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/v1/revocations/")) {
      const fingerprint = url.pathname.split("/").pop()!;
      return respond(attachCors(await handleGetRevocations(fingerprint, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/hierarchy") {
      return respond(attachCors(await handlePostHierarchy(req, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/hierarchy/propose") {
      return respond(attachCors(await handlePostHierarchyPropose(req, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/hierarchy/accept") {
      return respond(attachCors(await handlePostHierarchyAccept(req, db), corsHeaders));
    }

    if (req.method === "POST" && url.pathname === "/api/v1/hierarchy/reject") {
      return respond(attachCors(await handlePostHierarchyReject(req, db), corsHeaders));
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/v1/hierarchy/pending/")) {
      const fingerprint = url.pathname.split("/").pop()!;
      return respond(attachCors(await handleGetHierarchyPending(fingerprint, db), corsHeaders));
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/v1/hierarchy/")) {
      const parts = url.pathname.split("/").filter(Boolean);
      const fingerprint = parts[3] ?? "";
      const suffix = parts[4] ?? "";
      if (suffix === "certificate") {
        return respond(attachCors(await handleGetHierarchyCertificate(fingerprint, db), corsHeaders));
      }
      return respond(attachCors(await handleGetHierarchy(fingerprint, db), corsHeaders));
    }

    return jsonResponse({ error: "not found" }, 404);
  } catch (err) {
    const traceId = generateTraceId();
    console.error(JSON.stringify({
      level: "error",
      traceId,
      method: req.method,
      path: url.pathname,
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    }));
    return respond(json({ error: "internal error", traceId }, 500, corsHeaders), { traceId });
  }
}

// Exports for testing
export { handleListIdentities, handleSearchIdentities, handleRequest, closeDb };
export async function getDbForTests(): Promise<DatabaseAdapter> {
  return await getDb();
}
