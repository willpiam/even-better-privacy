import {callNativeSync} from './bridge';

export function generateMnemonic(strength = 256): string {
  return callNativeSync<string>('mnemonic.generate', {strength});
}

export function validateMnemonic(mnemonic: string): boolean {
  return callNativeSync<boolean>('mnemonic.validate', {mnemonic});
}
