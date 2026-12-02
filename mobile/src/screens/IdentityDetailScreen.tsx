import React, {useCallback, useEffect, useRef, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {useFocusEffect} from '@react-navigation/native';
import type {NativeStackScreenProps} from '@react-navigation/native-stack';
import type {IdentitiesStackParamList} from '../navigation/AppNavigator';
import {useIdentityProfile} from '../hooks/useIdentityProfile';
import {getCurrentIdentity, setCurrentIdentity} from '../services/storage';
import {
  isEmailVerified,
  isDetailPublished,
} from '../services/identityPublication';
import Screen from '../components/Screen';
import Card from '../components/Card';
import Chip from '../components/Chip';
import ListSection from '../components/ListSection';
import ListRow from '../components/ListRow';
import SectionTitle from '../components/SectionTitle';
import StatusBanner from '../components/StatusBanner';
import AppButton from '../components/AppButton';
import EmailVerificationBadge from '../components/EmailVerificationBadge';
import IdentityPublicationStatus from '../components/IdentityPublicationStatus';
import {colors, spacing, typography} from '../theme/tokens';

type Props = NativeStackScreenProps<IdentitiesStackParamList, 'IdentityDetail'>;

export default function IdentityDetailScreen({route, navigation}: Props) {
  const {identityName} = route.params;
  const {
    identity,
    loading,
    serverUrl,
    details,
    publication,
    locallyRevoked,
    error,
    refresh,
  } = useIdentityProfile(identityName);
  const [activeIdentity, setActiveIdentity] = useState<string | null>();
  const [switchError, setSwitchError] = useState('');
  const [switching, setSwitching] = useState(false);
  const switchInProgress = useRef(false);

  useFocusEffect(
    useCallback(() => {
      let focused = true;
      setActiveIdentity(undefined);
      setSwitchError('');
      void getCurrentIdentity().then(
        name => {
          if (focused) setActiveIdentity(name);
        },
        failure => {
          if (focused)
            setSwitchError(
              failure instanceof Error ? failure.message : String(failure),
            );
        },
      );
      return () => {
        focused = false;
      };
    }, []),
  );

  const activateIdentity = async () => {
    if (switchInProgress.current) return;
    switchInProgress.current = true;
    setSwitching(true);
    setSwitchError('');
    try {
      await setCurrentIdentity(identityName);
      setActiveIdentity(identityName);
    } catch (failure) {
      setSwitchError(
        failure instanceof Error ? failure.message : String(failure),
      );
    } finally {
      switchInProgress.current = false;
      setSwitching(false);
    }
  };

  useEffect(() => {
    navigation.setOptions({title: identityName});
  }, [navigation, identityName]);

  if (!identity) {
    return (
      <Screen>
        <StatusBanner
          message={
            error || (loading ? 'Loading identity…' : 'Identity not found.')
          }
          kind={error || !loading ? 'error' : 'info'}
        />
      </Screen>
    );
  }

  const emails = details.filter(
    item => item.path === 'email' || item.path === 'opaque::email',
  );
  const params = {identityName};
  return (
    <Screen scroll>
      <Card padded>
        <Text style={styles.name} testID="identity-name">
          {identity.name}
        </Text>
        <Text style={styles.meta}>
          {identity.signingKeyType === 'sphincs' ? 'SLH-DSA' : 'ML-DSA'} ·{' '}
          {identity.encryptionKeyType}
        </Text>
        <Text
          style={styles.fingerprint}
          testID="identity-fingerprint"
          selectable>
          {identity.fingerprint}
        </Text>
        <Text style={styles.meta}>Server: {serverUrl || '—'}</Text>
        <IdentityPublicationStatus
          publication={publication}
          locallyRevoked={locallyRevoked}
        />
        {activeIdentity === identityName ? (
          <View style={styles.active}>
            <Chip label="Active identity" />
          </View>
        ) : null}
      </Card>
      <StatusBanner message={switchError} kind="error" />
      {activeIdentity !== undefined && activeIdentity !== identityName ? (
        <AppButton
          title="Use this identity"
          testID="identity-use"
          loading={switching}
          onPress={() => void activateIdentity()}
        />
      ) : null}
      <StatusBanner message={error} kind="error" />
      {publication.state === 'unavailable' ? (
        <>
          <Text style={styles.hint}>{publication.message}</Text>
          <AppButton
            title="Check status again"
            testID="identity-status-refresh"
            variant="secondary"
            onPress={() => {
              void refresh();
            }}
          />
        </>
      ) : null}
      {publication.state === 'unpublished' && !locallyRevoked ? (
        <ListSection>
          <ListRow
            title="Publish identity"
            icon="shield"
            subtitle="Make your public keys available on this server"
            testID="identity-open-publish"
            onPress={() => navigation.navigate('IdentityPublish', params)}
            showDivider={false}
          />
        </ListSection>
      ) : null}
      {emails.length > 0 ? <SectionTitle>Email</SectionTitle> : null}
      {emails.map(email => {
        const verified = !locallyRevoked && isEmailVerified(email, publication);
        return (
          <Card key={email.path} padded style={styles.emailCard}>
            <Text style={styles.email} selectable>
              {email.path === 'opaque::email'
                ? 'Private email (hashed)'
                : email.detail}
            </Text>
            <EmailVerificationBadge
              verified={verified}
              testID={`identity-email-${verified ? 'verified' : 'unverified'}-${email.path}`}
            />
            {verified || locallyRevoked ? null : publication.state === 'published' ? (
              <AppButton
                title={
                  isDetailPublished(email, publication)
                    ? 'Verify email'
                    : 'Manage email'
                }
                testID={`identity-open-verify-${email.path}`}
                variant="secondary"
                onPress={() => navigation.navigate('IdentityDetails', params)}
              />
            ) : (
              <Text style={styles.hint}>
                {publication.state === 'unpublished'
                  ? 'Publish this identity to verify its email.'
                  : publication.state === 'revoked'
                  ? 'This identity has been revoked.'
                  : publication.state === 'checking'
                  ? 'Checking email verification…'
                  : 'Email verification status unavailable.'}
              </Text>
            )}
          </Card>
        );
      })}
      <SectionTitle>Manage identity</SectionTitle>
      <ListSection>
        <ListRow
          title="Identity details"
          icon="key"
          subtitle="View, add, and verify details"
          testID="identity-open-details"
          onPress={() => navigation.navigate('IdentityDetails', params)}
        />
        {!locallyRevoked && publication.state !== 'revoked' ? (
          <ListRow
            title="Show contact QR"
            icon="fingerprint"
            subtitle="Share your EBP contact details in person"
            testID="identity-open-qr"
            onPress={() => navigation.navigate('IdentityQr', params)}
          />
        ) : null}
        <ListRow
          title="Export and backup"
          icon="file"
          subtitle="Share public keys, save your identity, or create an emergency certificate"
          testID="identity-open-export"
          onPress={() => navigation.navigate('IdentityExport', params)}
        />
        <ListRow
          title="Revocation and removal"
          icon="lock"
          subtitle="Revoke details or identity, or remove it from this device"
          testID="identity-open-security"
          onPress={() => navigation.navigate('IdentitySecurity', params)}
          showDivider={false}
        />
      </ListSection>
    </Screen>
  );
}

const styles = StyleSheet.create({
  name: {fontWeight: '700', fontSize: 18, color: colors.text, marginBottom: 6},
  meta: {fontSize: typography.caption, color: colors.muted, marginTop: 4},
  active: {marginTop: spacing.sm},
  fingerprint: {
    marginTop: 8,
    fontFamily: 'monospace',
    fontSize: 11,
    color: colors.muted,
    lineHeight: 16,
  },
  hint: {fontSize: 13, color: colors.muted, lineHeight: 18},
  emailCard: {gap: 8},
  email: {fontSize: typography.body, color: colors.text},
});
