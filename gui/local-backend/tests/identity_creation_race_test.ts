import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { Identity } from "../../../core/Identity.ts";
import { generateMnemonic } from "../../../core/Mnemonic.ts";
import { getContext, readState } from "../../../cli/utils.ts";
import { saveIdentity, saveIdentityWithKey } from "../identity.ts";
import { handleRequest } from "../routes.ts";
import { getCsrfToken, initSecurity } from "../security.ts";
import { lockAll } from "../unlock-session.ts";

const PASSWORD = "Disposable-Identity-42!";

async function post(path: string, body: object) {
  const result = await handleRequest(
    new Request("http://localhost:8787" + path, {
      method: "POST",
      headers: {
        host: "localhost:8787",
        "x-ebp-csrf": getCsrfToken(),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: result.status, body: await result.json() };
}

for (
  const [first, second] of [
    ["generate", "generate"],
    ["hd", "hd"],
    ["import", "import"],
    ["generate", "import"],
  ] as const
) {
  Deno.test(`same-name desktop creation: ${first} vs ${second}`, async () => {
    const home = await Deno.makeTempDir();
    const name = "disposable";
    const target = `${home}/.ebp/${name}.identity.json`;
    const stat = Deno.stat;
    try {
      await initSecurity({ home, persist: false });
      const makeInput = (kind: string) => {
        const common = { home, name, password: PASSWORD, force: false };
        if (kind === "hd") {
          return ["/api/v1/hd/identity", {
            ...common,
            mnemonic: generateMnemonic(),
            profile: "dilithium",
            index: 0,
          }] as const;
        }
        if (kind === "import") {
          return ["/api/v1/identity/import-file", {
            ...common,
            content: new Identity("dilithium", "kyber").toStorageFormat(
              PASSWORD,
            ),
          }] as const;
        }
        return ["/api/v1/identity/generate", common] as const;
      };
      const a = makeInput(first);
      const b = makeInput(second);
      // Force both requests to observe absence before either can persist.
      let absent = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const timeout = setTimeout(release, 10_000);
      Deno.stat = async (...args: Parameters<typeof Deno.stat>) => {
        try {
          return await stat(...args);
        } catch (error) {
          if (args[0] === target && error instanceof Deno.errors.NotFound) {
            if (++absent === 2) release();
            await gate;
          }
          throw error;
        }
      };
      let results;
      try {
        results = await Promise.all([post(a[0], a[1]), post(b[0], b[1])]);
      } finally {
        clearTimeout(timeout);
        Deno.stat = stat;
      }
      assertEquals(absent, 2);
      assertEquals(results.map((v) => v.status).sort(), [201, 409]);
      const winner = results.find((v) => v.status === 201)!;
      const loser = results.find((v) => v.status === 409)!;
      assertStringIncludes(loser.body.error, "already exists");
      const original = await Deno.readTextFile(target);
      const stored = Identity.fromStorageFormat(original, PASSWORD);
      assertEquals(stored.toFingerprint(), winner.body.identity.fingerprint);
      assertEquals((await readState(`${home}/.ebp`))?.currentIdentity, name);
      assert(
        !Array.from(Deno.readDirSync(`${home}/.ebp`)).some((e) =>
          e.name.endsWith(".tmp")
        ),
      );

      // Explicit force still replaces the file; non-boolean truthy force does not.
      assertEquals((await post(b[0], { ...b[1], force: "false" })).status, 409);
      assertEquals(await Deno.readTextFile(target), original);
      const replaced = await post(b[0], { ...b[1], force: true });
      assertEquals(replaced.status, 201);
      const updated = Identity.fromStorageFormat(
        await Deno.readTextFile(target),
        PASSWORD,
      );
      assertEquals(updated.toFingerprint(), replaced.body.identity.fingerprint);
      // Password and cached-key update paths must still use replacement semantics.
      const ctx = await getContext(home, name);
      updated.attachDetail("label", "updated");
      await saveIdentity(ctx, PASSWORD, updated);
      assertEquals(
        Identity.fromStorageFormat(await Deno.readTextFile(target), PASSWORD)
          .details.get("label")?.[0],
        "updated",
      );
      const key = crypto.getRandomValues(new Uint8Array(32));
      const salt = crypto.getRandomValues(new Uint8Array(16));
      updated.attachDetail("second", "cached-key");
      await saveIdentityWithKey(ctx, key, salt, updated);
      assertEquals(
        Identity.fromStorageFormatWithKey(await Deno.readTextFile(target), key)
          .details.get("second")?.[0],
        "cached-key",
      );
    } finally {
      Deno.stat = stat;
      lockAll();
      await Deno.remove(home, { recursive: true });
    }
  });
}
