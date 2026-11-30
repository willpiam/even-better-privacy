#!/usr/bin/env -S deno run --allow-read --allow-write --allow-env --allow-net

import { loadSync } from "std/dotenv";
import { handleRequest } from "./routes.ts";
import { initSecurity, getTokenPersistPath } from "./security.ts";
import { startUnlockSweeper } from "./unlock-session.ts";
import { getContext } from "../../cli/utils.ts";
import { setExperimentalHqcEnabled } from "../../core/Hqc.ts";

let envLoaded = false;
function loadEnvOnce(): void {
	if (envLoaded) return;
	// Load runtime settings from the source tree or installed app directory.
	const candidates: string[] = [];
	try { candidates.push(new URL(".env", import.meta.url).pathname); } catch { /* ignore */ }
	const home = Deno.env.get("HOME") || Deno.env.get("USERPROFILE") || "";
	if (home) {
		candidates.push(`${home}/.ebp/.env`);
	}
	// Default: CWD (Deno dotenv's default behaviour)
	try {
		loadSync({ export: true });
	} catch {
		// ignore missing .env in CWD
	}
	for (const envPath of candidates) {
		try {
			loadSync({ envPath, export: true });
		} catch {
			// ignore missing file
		}
	}
	envLoaded = true;
}
loadEnvOnce();

const HOST = Deno.env.get("GUI_BACKEND_HOST") ?? "127.0.0.1";
const PORT = Number(Deno.env.get("GUI_BACKEND_PORT") ?? "8787");

await initSecurity({ host: HOST, port: PORT });
try {
	const settings = await getContext();
	await setExperimentalHqcEnabled(settings.experimentalHqc === true);
} catch (error) {
	console.warn("Could not load experimental HQC setting", error);
}
const tokenPath = getTokenPersistPath();
if (tokenPath) {
	console.log(`EBP GUI local backend CSRF token written to ${tokenPath}`);
}

startUnlockSweeper();

Deno.serve({ port: PORT, hostname: HOST }, handleRequest);
console.log(`EBP GUI local backend listening on http://${HOST}:${PORT}`);
