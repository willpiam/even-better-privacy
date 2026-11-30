import { detailProofNonce } from "./detail-nonces.ts";
import { loadSync } from "std/dotenv";
import { Pool, type PoolClient } from "postgres";
import { DatabaseAdapter, type DatabaseQueryParams } from "./adapter.ts";
import {
  BACKFILL_PAYMENT_ORDERS,
  CLAIM_PAYMENT_BACKFILL,
  MIGRATE_PAYMENT_CANDIDATES,
  PAYMENT_AMOUNT_COLUMNS,
  PAYMENT_ORDER_SCHEMA_UPDATES,
} from "./payment-schema.ts";

/** Dead or reset connections should open a new pool instead of failing every request. */
export function isTransientDbError(err: unknown): boolean {
  const name = err && typeof err === "object" && "name" in err
    ? String((err as { name?: unknown }).name ?? "")
    : "";
  if (name === "ConnectionError") return true;
  const code = err && typeof err === "object" && "fields" in err
    ? String((err as { fields?: { code?: unknown } }).fields?.code ?? "")
    : "";
  if (
    code.startsWith("08") || code === "57P01" || code === "57P02" ||
    code === "57P03"
  ) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /connection|ECONN|timed out|timeout|closed|terminated|broken pipe|EOF|reset by peer/i
    .test(message);
}

let envLoaded = false;

export function loadEnvOnce(): void {
  if (envLoaded) return;
  try {
    loadSync({ export: true });
  } catch {
    // ignore missing .env
  }
  envLoaded = true;
}

export class PostgresDatabaseAdapter extends DatabaseAdapter {
  private pool: Pool;

  private constructor(pool: Pool) {
    super();
    this.pool = pool;
  }

  static createFromEnv(): PostgresDatabaseAdapter {
    loadEnvOnce();
    return new PostgresDatabaseAdapter(PostgresDatabaseAdapter.openPool());
  }

  private static openPool(): Pool {
    const hostname = Deno.env.get("PG_HOST") ?? "localhost";
    const port = Number(Deno.env.get("PG_PORT") ?? "5432");
    const user = Deno.env.get("PG_USER") ?? "postgres";
    const password = Deno.env.get("PG_PASSWORD") ?? "";
    const database = Deno.env.get("PG_DATABASE") ?? "postgres";
    const poolSize = Number(Deno.env.get("PG_POOL_SIZE") ?? "5");
    return new Pool(
      {
        hostname,
        port,
        user,
        password,
        database,
      },
      poolSize,
      true,
    );
  }

  private async replacePool(): Promise<void> {
    const previous = this.pool;
    this.pool = PostgresDatabaseAdapter.openPool();
    try {
      await previous.end();
    } catch {
      // The previous pool is already unusable.
    }
  }

  private async withClient<T>(
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      let client: PoolClient | undefined;
      try {
        client = await this.pool.connect();
        const result = await run(client);
        client.release();
        return result;
      } catch (err) {
        lastError = err;
        const transient = isTransientDbError(err);
        if (client) {
          if (transient) {
            try {
              await client.end();
            } catch {
              // already closed
            }
          } else {
            client.release();
          }
        }
        if (attempt === 0 && transient && !client) {
          await this.replacePool();
          continue;
        }
        // Once run has started, even COMMIT response loss has an unknown
        // outcome. Repair the connection for future calls, never replay it.
        if (transient) await this.replacePool();
        throw err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("database connection failed");
  }

  async execute(sql: string): Promise<void> {
    await this.withClient((client) => client.queryArray(sql));
  }

  async query<T extends unknown[]>(
    sql: string,
    params: DatabaseQueryParams = [],
  ): Promise<T[]> {
    return await this.withClient(async (client) => {
      const { sql: rewrittenSql, params: rewrittenParams } = this.rewriteSql(
        sql,
        params,
      );
      const result = await client.queryArray(rewrittenSql, rewrittenParams);
      return result.rows as T[];
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async writeTransaction<T>(
    operation: (db: DatabaseAdapter) => Promise<T>,
    resource = "hierarchy",
  ): Promise<T> {
    return await this.withClient(async (client) => {
      await client.queryArray("BEGIN");
      try {
        // Advisory locks serialize the same resource across connections and processes.
        // Hash collisions only serialize unrelated writers; they cannot weaken locking.
        await client.queryArray(
          "SELECT pg_advisory_xact_lock(hashtext($1))",
          [resource],
        );
        const scope: DatabaseAdapter = {
          execute: async (sql) => {
            await client.queryArray(sql);
          },
          query: async <R extends unknown[]>(
            sql: string,
            params: DatabaseQueryParams = [],
          ) => {
            const rewritten = this.rewriteSql(sql, params);
            return (await client.queryArray(rewritten.sql, rewritten.params))
              .rows as R[];
          },
          close: () =>
            Promise.reject(new Error("Cannot close a transaction connection")),
          writeTransaction: () =>
            Promise.reject(new Error("Nested transactions are unsupported")),
        };
        const result = await operation(scope);
        await client.queryArray("COMMIT");
        return result;
      } catch (error) {
        await client.queryArray("ROLLBACK").catch(() => {});
        throw error;
      }
    });
  }

  async initializeSchema(): Promise<void> {
    await this.execute(`
      CREATE TABLE IF NOT EXISTS identities (
        fingerprint TEXT PRIMARY KEY,
        signing_key_type TEXT NOT NULL,
        encryption_key_type TEXT NOT NULL,
        signing_key TEXT NOT NULL,
        encryption_key TEXT NOT NULL,
        signing_key_details TEXT,
        encryption_key_details TEXT,
        created_at BIGINT NOT NULL,
        revoked_at BIGINT,
        revocation_certificate TEXT
      )
    `);

    await this.execute(`CREATE TABLE IF NOT EXISTS authorization_nonces (
      identity_fingerprint TEXT PRIMARY KEY, nonce BIGINT NOT NULL)`);
    await this.execute(`CREATE TABLE IF NOT EXISTS verification_recipient_budget (
      recipient_hash TEXT PRIMARY KEY, window_start BIGINT NOT NULL, sent_count BIGINT NOT NULL)`);

    await this.execute(`
      CREATE TABLE IF NOT EXISTS details (
        id BIGSERIAL PRIMARY KEY,
        identity_fingerprint TEXT NOT NULL,
        path TEXT NOT NULL,
        detail TEXT NOT NULL,
        proof TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        verified_at BIGINT,
        verification_token TEXT,
        verification_token_hash TEXT,
        verification_expires_at BIGINT,
        verification_sent_at BIGINT,
        revoked_at BIGINT,
        revocation_certificate TEXT,
        FOREIGN KEY(identity_fingerprint) REFERENCES identities(fingerprint),
        UNIQUE(identity_fingerprint, path)
      )
    `);

    await this.execute(
      "ALTER TABLE details ADD COLUMN IF NOT EXISTS proof_nonce BIGINT",
    );
    for (
      const [id, proof] of await this.query<[number | string | bigint, string]>(
        "SELECT id, proof FROM details WHERE proof_nonce IS NULL",
      )
    ) {
      const nonce = detailProofNonce(proof);
      if (nonce !== null) {
        await this.query(
          "UPDATE details SET proof_nonce = ? WHERE id = ? AND proof_nonce IS NULL",
          [
            nonce,
            id,
          ],
        );
      }
    }
    await this.execute(
      "CREATE INDEX IF NOT EXISTS detail_nonce_lookup ON details(identity_fingerprint, proof_nonce)",
    );

    await this.execute("CREATE INDEX IF NOT EXISTS verified_email_lookup ON details(LOWER(TRIM(detail))) WHERE path = 'email' AND verified_at IS NOT NULL AND revoked_at IS NULL");
    await this.execute("CREATE INDEX IF NOT EXISTS opaque_email_lookup ON details(detail) WHERE path = 'opaque::email' AND revoked_at IS NULL");

    await this.execute(`
      CREATE TABLE IF NOT EXISTS revocations (
        id BIGSERIAL PRIMARY KEY,
        identity_fingerprint TEXT NOT NULL,
        type TEXT NOT NULL,
        target TEXT,
        nonce BIGINT NOT NULL,
        certificate TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        FOREIGN KEY(identity_fingerprint) REFERENCES identities(fingerprint),
        UNIQUE(identity_fingerprint, nonce)
      )
    `);

    await this.execute(`
      CREATE TABLE IF NOT EXISTS hierarchy_certificates (
        id BIGSERIAL PRIMARY KEY,
        master_fingerprint TEXT NOT NULL,
        child_fingerprint TEXT NOT NULL UNIQUE,
        timestamp BIGINT NOT NULL,
        expiry BIGINT NOT NULL,
        context TEXT NOT NULL,
        certificate TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        FOREIGN KEY(master_fingerprint) REFERENCES identities(fingerprint),
        FOREIGN KEY(child_fingerprint) REFERENCES identities(fingerprint)
      )
    `);

    await this.execute(`CREATE INDEX IF NOT EXISTS hierarchy_master_idx
      ON hierarchy_certificates (master_fingerprint)`);

    await this.execute(`
      CREATE TABLE IF NOT EXISTS pending_hierarchy_proposals (
        id BIGSERIAL PRIMARY KEY,
        master_fingerprint TEXT NOT NULL,
        child_fingerprint TEXT NOT NULL,
        proposer_fingerprint TEXT NOT NULL,
        certificate TEXT NOT NULL,
        context TEXT NOT NULL,
        expiry BIGINT NOT NULL,
        created_at BIGINT NOT NULL,
        FOREIGN KEY(master_fingerprint) REFERENCES identities(fingerprint),
        FOREIGN KEY(child_fingerprint) REFERENCES identities(fingerprint),
        UNIQUE(master_fingerprint, child_fingerprint)
      )
    `);

    await this.execute(`
      CREATE TABLE IF NOT EXISTS mailboxes (
        id BIGSERIAL PRIMARY KEY,
        username TEXT NOT NULL,
        domain TEXT NOT NULL,
        identity_fingerprint TEXT NOT NULL UNIQUE,
        stalwart_id TEXT,
        provisioning_until BIGINT NOT NULL DEFAULT 0,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at BIGINT NOT NULL,
        FOREIGN KEY(identity_fingerprint) REFERENCES identities(fingerprint),
        UNIQUE(username, domain)
      )
    `);

    await this.execute(`
      CREATE TABLE IF NOT EXISTS mailbox_publication_consents (
        mailbox_id BIGINT PRIMARY KEY REFERENCES mailboxes(id) ON DELETE CASCADE,
        notice_version TEXT NOT NULL,
        publication TEXT NOT NULL CHECK (publication IN ('plaintext', 'opaque')),
        accepted_at BIGINT NOT NULL
      )
    `);

    await this.execute(`
      CREATE TABLE IF NOT EXISTS mailbox_terms_acceptances (
        mailbox_id BIGINT PRIMARY KEY REFERENCES mailboxes(id) ON DELETE CASCADE,
        terms_version TEXT NOT NULL,
        accepted_at BIGINT NOT NULL
      )
    `);

    await this.execute(`
      CREATE TABLE IF NOT EXISTS mail_payment_orders (
        order_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        domain TEXT NOT NULL,
        identity_fingerprint TEXT NOT NULL REFERENCES identities(fingerprint),
        proof_nonce BIGINT NOT NULL,
        asset TEXT NOT NULL,
        network TEXT NOT NULL,
        recipient TEXT NOT NULL,
        asset_unit TEXT NOT NULL,
        usd_cents BIGINT NOT NULL,
        amount_atomic TEXT NOT NULL,
        decimals INTEGER NOT NULL,
        usd_per_token TEXT NOT NULL,
        confirmations INTEGER NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        grace_until BIGINT NOT NULL,
        transaction_id TEXT,
        cancelled_at BIGINT,
        last_checked BIGINT NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1
      )
    `);
    await this.execute(
      `CREATE UNIQUE INDEX IF NOT EXISTS mail_payment_active_name
      ON mail_payment_orders (username, domain) WHERE active = 1`,
    );
    await this.execute(
      `CREATE UNIQUE INDEX IF NOT EXISTS mail_payment_proof_nonce
      ON mail_payment_orders (identity_fingerprint, proof_nonce)`,
    );
    await this.execute(
      `CREATE UNIQUE INDEX IF NOT EXISTS mail_payment_active_identity
      ON mail_payment_orders (identity_fingerprint) WHERE active = 1`,
    );
    await this.writeTransaction(async (tx) => {
      await tx.execute("ALTER TABLE mail_payment_orders ADD COLUMN IF NOT EXISTS cancelled_at BIGINT");
      for (const column of PAYMENT_AMOUNT_COLUMNS) {
        await tx.execute(`ALTER TABLE mail_payment_orders ADD COLUMN IF NOT EXISTS ${column} TEXT`);
      }
      await tx.execute("ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS provisioning_until BIGINT NOT NULL DEFAULT 0");
      for (const sql of PAYMENT_ORDER_SCHEMA_UPDATES) await tx.execute(sql);
      if ((await tx.query(CLAIM_PAYMENT_BACKFILL)).length) {
        for (const sql of BACKFILL_PAYMENT_ORDERS) await tx.execute(sql);
      }
      const [[legacy]] = await tx.query<[string | null]>("SELECT to_regclass('mail_payment_transactions')::text");
      if (legacy) for (const sql of MIGRATE_PAYMENT_CANDIDATES) await tx.execute(sql);
    }, "schema:payment-orders");

    await this.execute(`
      CREATE TABLE IF NOT EXISTS retired_mail_usernames (
        id BIGSERIAL PRIMARY KEY,
        username TEXT NOT NULL,
        domain TEXT NOT NULL,
        identity_fingerprint TEXT NOT NULL,
        retired_at BIGINT NOT NULL,
        UNIQUE(username, domain)
      )
    `);
  }

  private rewriteSql(
    sql: string,
    params: DatabaseQueryParams,
  ): { sql: string; params: unknown[] } {
    if (!Array.isArray(params)) {
      return { sql, params: [] };
    }
    let index = 0;
    const rewritten = sql.replace(/\?/g, () => `$${++index}`);
    return { sql: rewritten, params };
  }
}
