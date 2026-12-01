import React from 'react';
import type {EncryptionKeyOptions, SigningKeyOptions} from '../../../core/Keys';
import SectionTitle from './SectionTitle';
import SegmentedControl from './SegmentedControl';

export const SIGNATURE_SCHEME_LABELS: Record<SigningKeyOptions, string> = {
  dilithium: 'ML-DSA (Dilithium)',
  sphincs: 'SLH-DSA (SPHINCS+)',
};

export const KEM_SCHEME_LABELS: Record<EncryptionKeyOptions, string> = {
  kyber: 'ML-KEM-1024',
  frodokem: 'FrodoKEM-1344-SHAKE',
  hqc: 'HQC-5 (experimental)',
};

export default function IdentityAlgorithmPicker({
  signing, encryption, onSigningChange, onEncryptionChange, allowHqc, disabled, testID,
}: {
  signing: SigningKeyOptions;
  encryption: EncryptionKeyOptions;
  onSigningChange: (value: SigningKeyOptions) => void;
  onEncryptionChange: (value: EncryptionKeyOptions) => void;
  allowHqc: boolean;
  disabled?: boolean;
  testID?: string;
}): React.JSX.Element {
  return (
    <>
      <SectionTitle>Signature scheme</SectionTitle>
      <SegmentedControl<SigningKeyOptions>
        testID={testID ? `${testID}-signing` : undefined}
        value={signing}
        onChange={onSigningChange}
        options={[
          {label: SIGNATURE_SCHEME_LABELS.dilithium, value: 'dilithium', disabled},
          {label: SIGNATURE_SCHEME_LABELS.sphincs, value: 'sphincs', disabled},
        ]}
      />
      <SectionTitle>Key encapsulation mechanism (KEM)</SectionTitle>
      <SegmentedControl<EncryptionKeyOptions>
        testID={testID ? `${testID}-encryption` : undefined}
        value={encryption}
        onChange={onEncryptionChange}
        options={[
          {label: KEM_SCHEME_LABELS.kyber, value: 'kyber', disabled},
          {label: KEM_SCHEME_LABELS.frodokem, value: 'frodokem', disabled},
          {label: KEM_SCHEME_LABELS.hqc, value: 'hqc', disabled: disabled || !allowHqc},
        ]}
      />
    </>
  );
}
