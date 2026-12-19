import { assertEquals, assertRejects } from "@std/assert";
import { writePrivateFileAtomic } from "../atomic-file.ts";

Deno.test("exclusive private file creation never replaces a competing backup", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/recovery.json`;
  try {
    await writePrivateFileAtomic(path, "original", { createNew: true });
    await assertRejects(
      () => writePrivateFileAtomic(path, "replacement", { createNew: true }),
      Deno.errors.AlreadyExists,
    );
    assertEquals(await Deno.readTextFile(path), "original");
    assertEquals(Array.from(Deno.readDirSync(dir), (entry) => entry.name), [
      "recovery.json",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("atomic private-file replacement preserves the original on partial write failure", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/me.identity.json`;
  const open = Deno.open;
  try {
    await Deno.writeTextFile(path, "original identity");
    Deno.open = async (...args: Parameters<typeof Deno.open>) => {
      const file = await open(...args);
      if (String(args[0]).startsWith(`${path}.`)) {
        return {
          write: async (bytes: Uint8Array) => {
            await file.write(bytes.subarray(0, 3));
            throw new Error("simulated disk full");
          },
          sync: () => file.sync(),
          close: () => file.close(),
        } as unknown as Deno.FsFile;
      }
      return file;
    };
    await assertRejects(
      () => writePrivateFileAtomic(path, "replacement"),
      Error,
      "simulated disk full",
    );
    assertEquals(await Deno.readTextFile(path), "original identity");
    assertEquals(Array.from(Deno.readDirSync(dir), (entry) => entry.name), [
      "me.identity.json",
    ]);
    Deno.open = open;
    await writePrivateFileAtomic(path, "complete replacement");
    assertEquals(await Deno.readTextFile(path), "complete replacement");
    if (Deno.build.os !== "windows") {
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    }
  } finally {
    Deno.open = open;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("concurrent exclusive publication retains exactly the winning bytes", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/same.identity.json`;
  try {
    const contents = [
      "first disposable identity",
      "second disposable identity",
    ];
    const results = await Promise.allSettled(
      contents.map((content) =>
        writePrivateFileAtomic(path, content, { createNew: true })
      ),
    );
    assertEquals(results.filter((r) => r.status === "fulfilled").length, 1);
    const loser = results.find((r) =>
      r.status === "rejected"
    ) as PromiseRejectedResult;
    assertEquals(loser.reason instanceof Deno.errors.AlreadyExists, true);
    const winner = results.findIndex((r) => r.status === "fulfilled");
    assertEquals(await Deno.readTextFile(path), contents[winner]);
    assertEquals(Array.from(Deno.readDirSync(dir), (e) => e.name), [
      "same.identity.json",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("exclusive publication fails closed if hard links are unsupported", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/identity.json`;
  const link = Deno.link;
  try {
    Deno.link = () =>
      Promise.reject(new Deno.errors.NotSupported("no hard links"));
    await assertRejects(
      () => writePrivateFileAtomic(path, "disposable", { createNew: true }),
      Deno.errors.NotSupported,
    );
    assertEquals(Array.from(Deno.readDirSync(dir)), []);
  } finally {
    Deno.link = link;
    await Deno.remove(dir, { recursive: true });
  }
});
