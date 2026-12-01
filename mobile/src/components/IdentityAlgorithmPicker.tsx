import React, {useEffect, useState} from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';
import type {EncryptionKeyOptions, SigningKeyOptions} from '../../../core/Keys';
import {usePlaceTheme} from '../theme/PlaceTheme';
import {colors, layout, radius, spacing, typography} from '../theme/tokens';
import AppIcon from './AppIcon';
import SectionTitle from './SectionTitle';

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
  signing,
  encryption,
  onSigningChange,
  onEncryptionChange,
  allowHqc,
  disabled = false,
  testID,
}: {
  signing: SigningKeyOptions;
  encryption: EncryptionKeyOptions;
  onSigningChange: (value: SigningKeyOptions) => void;
  onEncryptionChange: (value: EncryptionKeyOptions) => void;
  allowHqc: boolean;
  disabled?: boolean;
  testID?: string;
}): React.JSX.Element {
  type Dropdown = 'signing' | 'encryption';
  const [openDropdown, setOpenDropdown] = useState<Dropdown | null>(null);

  useEffect(() => {
    if (disabled) {
      setOpenDropdown(null);
    }
  }, [disabled]);

  const toggleDropdown = (dropdown: Dropdown) => {
    setOpenDropdown(current => (current === dropdown ? null : dropdown));
  };

  return (
    <>
      <SchemeDropdown<SigningKeyOptions>
        label="Signature scheme"
        testID={testID ? `${testID}-signing` : undefined}
        value={signing}
        labels={SIGNATURE_SCHEME_LABELS}
        disabled={disabled}
        open={openDropdown === 'signing'}
        onToggle={() => toggleDropdown('signing')}
        onChange={next => {
          setOpenDropdown(null);
          onSigningChange(next);
        }}
      />
      <SchemeDropdown<EncryptionKeyOptions>
        label="Key encapsulation mechanism (KEM)"
        testID={testID ? `${testID}-encryption` : undefined}
        value={encryption}
        labels={KEM_SCHEME_LABELS}
        disabled={disabled}
        disabledOption={allowHqc ? undefined : 'hqc'}
        open={openDropdown === 'encryption'}
        onToggle={() => toggleDropdown('encryption')}
        onChange={next => {
          setOpenDropdown(null);
          onEncryptionChange(next);
        }}
      />
    </>
  );
}

function SchemeDropdown<Value extends string>({
  label,
  value,
  labels,
  disabled,
  disabledOption,
  open,
  onToggle,
  onChange,
  testID,
}: {
  label: string;
  value: Value;
  labels: Record<Value, string>;
  disabled: boolean;
  disabledOption?: Value;
  open: boolean;
  onToggle: () => void;
  onChange: (value: Value) => void;
  testID?: string;
}): React.JSX.Element {
  const theme = usePlaceTheme();
  const expanded = open && !disabled;
  const selectedLabel = labels[value];

  return (
    <>
      <SectionTitle>{label}</SectionTitle>
      <View style={styles.dropdown}>
        <Pressable
          testID={testID}
          accessibilityRole="combobox"
          accessibilityLabel={label}
          accessibilityValue={{text: selectedLabel}}
          accessibilityState={{expanded, disabled}}
          disabled={disabled}
          onPress={onToggle}
          style={({pressed}) => [
            styles.row,
            styles.trigger,
            expanded && {borderColor: theme.accent},
            pressed && {backgroundColor: theme.soft},
            disabled && styles.disabled,
          ]}>
          <Text style={styles.label}>{selectedLabel}</Text>
          <View style={expanded ? styles.chevronUp : styles.chevronDown}>
            <AppIcon name="chevron" color={colors.muted} size={18} />
          </View>
        </Pressable>
        {expanded ? (
          <View style={styles.options}>
            {(Object.keys(labels) as Value[]).map((option, index) => {
              const selected = option === value;
              const unavailable = option === disabledOption;
              return (
                <Pressable
                  key={option}
                  testID={testID ? `${testID}-${option}` : undefined}
                  accessibilityRole="button"
                  accessibilityState={{selected, disabled: unavailable}}
                  disabled={unavailable}
                  onPress={() => onChange(option)}
                  style={({pressed}) => [
                    styles.row,
                    index > 0 && styles.divider,
                    pressed && {backgroundColor: theme.soft},
                    selected && {backgroundColor: theme.pale},
                    unavailable && styles.disabled,
                  ]}>
                  <Text
                    style={[styles.label, selected && {color: theme.accent}]}>
                    {labels[option]}
                  </Text>
                  {selected ? (
                    <AppIcon name="verify" size={18} color={theme.accent} />
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  dropdown: {gap: spacing.xs},
  row: {
    minHeight: layout.controlHeight,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  trigger: {
    borderWidth: 1,
    borderColor: colors.fieldBorder,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
  },
  options: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
    overflow: 'hidden',
  },
  divider: {
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  label: {flex: 1, color: colors.text, fontSize: typography.body},
  disabled: {opacity: 0.5},
  chevronUp: {transform: [{rotate: '-90deg'}]},
  chevronDown: {transform: [{rotate: '90deg'}]},
});
