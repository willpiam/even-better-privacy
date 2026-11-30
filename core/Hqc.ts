import { createHqc5 } from "@webpqc/hqc";

type Hqc = Awaited<ReturnType<typeof createHqc5>>;
let implementation: Hqc | undefined;
let enabled = false;
let settingsRevision = 0;

export async function setExperimentalHqcEnabled(value: boolean): Promise<void> {
  const revision = ++settingsRevision;
  if (value) {
    implementation ??= await createHqc5();
  }
  if (revision === settingsRevision) enabled = value;
}

export function isExperimentalHqcEnabled(): boolean {
  return enabled;
}

export class HqcDisabledError extends Error {
  constructor() {
    super("Enable experimental HQC in settings to use this identity");
    this.name = "HqcDisabledError";
  }
}

export function requireExperimentalHqc(): Hqc {
  if (!enabled || !implementation) {
    throw new HqcDisabledError();
  }
  return implementation;
}
