import {getEbpNativeCoreModule, type EbpNativeCoreModule} from './ebpNativeCoreModule';

export class EbpNativeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'EbpNativeError';
    this.code = code;
  }
}

type Response<T> =
  | {ok: true; value: T}
  | {ok: false; error: string; message: string};

let cached: EbpNativeCoreModule | null = null;

function nativeModule(): EbpNativeCoreModule {
  cached ??= getEbpNativeCoreModule();
  if (!cached) {
    throw new EbpNativeError('unavailable', 'EBP native core is not available');
  }
  return cached;
}

function unwrap<T>(text: string): T {
  const response = JSON.parse(text) as Response<T>;
  if (response.ok) return response.value;
  throw new EbpNativeError(response.error, response.message);
}

export function isNativeCoreAvailable(): boolean {
  try {
    nativeModule();
    return true;
  } catch {
    return false;
  }
}

/** Only for cheap parsing/encoding ops; never for signing, KEM, or key derivation. */
export function callNativeSync<T>(op: string, args: object = {}): T {
  return unwrap<T>(nativeModule().callSync(op, JSON.stringify(args)));
}

export async function callNative<T>(op: string, args: object = {}): Promise<T> {
  return unwrap<T>(await nativeModule().call(op, JSON.stringify(args)));
}
