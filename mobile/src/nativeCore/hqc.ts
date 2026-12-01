import {callNative} from './bridge';

let enabled = false;
let revision = 0;

export async function setExperimentalHqcEnabled(value: boolean): Promise<void> {
  const current = ++revision;
  await callNative('hqc.setEnabled', {enabled: value});
  if (current === revision) enabled = value;
}

export function isExperimentalHqcEnabled(): boolean {
  return enabled;
}

export class HqcDisabledError extends Error {
  constructor() {
    super('Enable experimental HQC in settings to use this identity');
    this.name = 'HqcDisabledError';
  }
}

export function requireExperimentalHqc(): void {
  if (!enabled) throw new HqcDisabledError();
}
