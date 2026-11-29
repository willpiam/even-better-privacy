import React from 'react';
import {StyleSheet, Text} from 'react-native';
import {colors, radius, spacing, typography} from '../theme/tokens';

export const UNVERIFIED_EMAIL_LABEL = '⚠ Unverified email';

export default function EmailVerificationBadge({
  verified,
  testID,
}: {verified: boolean; testID?: string}): React.JSX.Element {
  return (
    <Text testID={testID} style={verified ? styles.verified : styles.warning}>
      {verified ? '✓ Email verified' : UNVERIFIED_EMAIL_LABEL}
    </Text>
  );
}

const styles = StyleSheet.create({
  verified: {color: colors.success, fontSize: typography.caption, fontWeight: '600'},
  warning: {
    alignSelf: 'flex-start',
    backgroundColor: colors.dangerSoft,
    color: colors.danger,
    borderColor: colors.danger,
    borderWidth: 1,
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    fontSize: typography.caption,
    fontWeight: '700',
  },
});
