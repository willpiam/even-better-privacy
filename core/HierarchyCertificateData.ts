export interface HierarchyCertificateData {
  version: number;
  masterFingerprint: string;
  childFingerprint: string;
  timestamp: number;
  expiry: number;
  context: string;
  salt: string;
  masterSignature: string | null;
  childSignature: string | null;
}

export interface SignedHierarchyCertificate extends HierarchyCertificateData {
  masterSignature: string;
  childSignature: string;
}

export function isHierarchyCertificateExpired(
  cert: Pick<HierarchyCertificateData, "expiry">,
  now: number = Date.now(),
): boolean {
  return cert.expiry !== 0 && cert.expiry <= now;
}
