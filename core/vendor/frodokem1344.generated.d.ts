export const memory: { readonly buffer: ArrayBuffer };
export function ebp_frodo1344_workspace(): number;
export function ebp_frodo1344_stack_size(): number;
export function ebp_frodo1344_keypair(
  publicKey: number,
  secretKey: number,
  randomness: number,
): number;
export function ebp_frodo1344_encaps(
  ciphertext: number,
  sharedSecret: number,
  publicKey: number,
  randomness: number,
): number;
export function ebp_frodo1344_decaps(
  sharedSecret: number,
  ciphertext: number,
  secretKey: number,
): number;
