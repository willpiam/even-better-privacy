import {NativeModules} from 'react-native';

/**
 * JSON request/response bridge to libebp_core. Jest maps this module to
 * `jest/ebpNativeCoreReference.ts`, which answers the same ops with TypeScript core.
 */
export type EbpNativeCoreModule = {
  isAvailable(): boolean;
  callSync(op: string, argsJson: string): string;
  call(op: string, argsJson: string): Promise<string>;
};

export function getEbpNativeCoreModule(): EbpNativeCoreModule | null {
  const module = NativeModules.EbpNativeCore as EbpNativeCoreModule | undefined;
  return module?.isAvailable?.() ? module : null;
}
