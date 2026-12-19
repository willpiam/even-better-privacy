import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { Identity } from "../../core/Identity.ts";
import { generateMnemonic } from "../../core/Mnemonic.ts";

const PASSWORD = "Disposable-CLI-Identity-42!";
const CLI = new URL("../main.ts", import.meta.url).href;

function start(home: string, args: string[]) {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-net",
      CLI,
      "--home",
      home,
      ...args,
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  let ready!: () => void;
  let reject!: (error: Error) => void;
  const prompted = new Promise<void>((resolve, fail) => {
    ready = resolve;
    reject = fail;
  });
  const stdout = (async () => {
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      text += decoder.decode(chunk, { stream: true });
      if (text.includes("Enter password to protect your")) ready();
    }
    reject(new Error("CLI exited before the password prompt"));
    return text;
  })();
  const stderr = new Response(child.stderr).text();
  const finish = Promise.all([child.status, stdout, stderr]);
  return { child, prompted, finish };
}

async function answer(child: Deno.ChildProcess) {
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(`${PASSWORD}\n${PASSWORD}\n`));
  await writer.close();
}

for (const hd of [false, true]) {
  Deno.test(`CLI same-name cross-process creation (${hd ? "HD" : "random"})`, async () => {
    const home = await Deno.makeTempDir();
    const args = (derive = false) =>
      hd
        ? derive
          ? [
            "hd",
            "derive",
            "--path",
            "m/ebp'/dilithium'/0'/0/0",
            "--out",
            "race",
            "--mnemonic",
            generateMnemonic(),
          ]
          : [
            "hd",
            "new-identity",
            "race",
            "--mnemonic",
            generateMnemonic(),
            "--index",
            "0",
          ]
        : ["generate", "race"];
    const processes: ReturnType<typeof start>[] = [];
    const spawn = (extra: string[] = [], derive = false) => {
      const process = start(home, [...args(derive), ...extra]);
      processes.push(process);
      return process;
    };
    const timeout = setTimeout(() => {
      for (const p of processes) {
        try {
          p.child.kill();
        } catch { /* exited */ }
      }
    }, 60_000);
    try {
      const a = spawn();
      const b = spawn([], hd);
      // Both have passed their existence check before responding to either prompt.
      await Promise.all([a.prompted, b.prompted]);
      await Promise.all([answer(a.child), answer(b.child)]);
      const results = await Promise.all([a.finish, b.finish]);
      assertEquals(results.map(([status]) => status.code).sort(), [0, 1]);
      const winner = results.find(([status]) => status.success)!;
      const loser = results.find(([status]) => !status.success)!;
      assertStringIncludes(loser[2], "Identity already exists");
      assert(!loser[1].includes("generated successfully"));
      const target = `${home}/.ebp/race.identity.json`;
      const stored = Identity.fromStorageFormat(
        await Deno.readTextFile(target),
        PASSWORD,
      );
      assertStringIncludes(winner[1], stored.toFingerprint());
      assert(
        !Array.from(Deno.readDirSync(`${home}/.ebp`)).some((e) =>
          e.name.endsWith(".tmp")
        ),
      );
      const force = spawn(["--force"]);
      await force.prompted;
      await answer(force.child);
      const [status, stdout] = await force.finish;
      assert(status.success);
      const replacement = Identity.fromStorageFormat(
        await Deno.readTextFile(target),
        PASSWORD,
      );
      assertStringIncludes(stdout, replacement.toFingerprint());
      assert(replacement.toFingerprint() !== stored.toFingerprint());
    } finally {
      clearTimeout(timeout);
      for (const p of processes) {
        try {
          p.child.kill();
        } catch { /* exited */ }
        await p.finish;
      }
      await Deno.remove(home, { recursive: true });
    }
  });
}
