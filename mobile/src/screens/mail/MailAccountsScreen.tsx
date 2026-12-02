import {useIdentityUnlock} from '../../hooks/useIdentityUnlock';
import React, {useCallback, useRef, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {useFocusEffect} from '@react-navigation/native';
import type {NativeStackScreenProps} from '@react-navigation/native-stack';
import type {MailStackParamList} from '../../navigation/AppNavigator';
import {
  getCurrentIdentity,
  getCurrentIdentityRequired,
  readCurrentIdentityPublic,
} from '../../services/storage';
import {
  getMailSecretsStatus,
  readMailStore,
  getMailSecretsInMemory,
  resolveSelectedAccountId,
} from '../../services/mail/accountStore';
import {getMailTestMode, getServerUrl} from '../../services/settings';
import {emailDetailMatches} from '../../../../common/EmailDetails';
import {isExperimentalFingerprint} from '../../../../common/NoLattices';
import {isManagedMailAddress, TEST_MAIL_DOMAIN} from '../../services/mail/ebpSignupLogic';
import {
  EbpMailApiError,
  fetchEbpSignupConfig,
  lookupVerifiedManagedEmail,
  resetEbpMailbox,
} from '../../services/mail/ebpSignup';
import Screen from '../../components/Screen';
import AppButton from '../../components/AppButton';
import BusyOverlay from '../../components/BusyOverlay';
import FoxArt from '../../components/FoxArt';
import InlineBusy from '../../components/InlineBusy';
import StatusBanner from '../../components/StatusBanner';
import {useSecretPrompt} from '../../hooks/useSecretPrompt';
import {statusKind} from '../../theme/statusKind';
import {radius, spacing, typography} from '../../theme/tokens';
import {mailColors as colors} from './MailAppearance';

type Props = NativeStackScreenProps<MailStackParamList, 'MailAccounts'>;

export default function MailAccountsScreen({
  navigation,
  route,
}: Props): JSX.Element {
  const recovery = route.params?.recovery === true;
  const {promptSecret, secretPrompt} = useSecretPrompt();
  const {ensureUnlocked, unlockPrompt} = useIdentityUnlock();
  const [mailbox, setMailbox] = useState<{
    identityName: string | null;
    email: string | null;
  }>();
  const [secretsLocked, setSecretsLocked] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [status, setStatus] = useState('');
  const [needsRestore, setNeedsRestore] = useState(false);
  const [restoreEmail, setRestoreEmail] = useState<string>();
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const refreshVersion = useRef(0);

  const refresh = useCallback(
    async (onLocked?: () => void) => {
      const version = ++refreshVersion.current;
      const name = await getCurrentIdentity();
      if (version !== refreshVersion.current) return;
      if (!name) {
        setMailbox({identityName: null, email: null});
        return;
      }
      const store = await readMailStore(name);
      if (version !== refreshVersion.current) return;
      const accountId = resolveSelectedAccountId(store);
      const account = store.accounts.find(item => item.id === accountId);
      if (account && !recovery) {
        navigation.replace('MailInbox');
        return;
      }
      setMailbox({
        identityName: name,
        email: account
          ? account.config.fromEmail || account.config.username
          : null,
      });
      const secretStatus = await getMailSecretsStatus(name);
      if (version !== refreshVersion.current) return;
      const locked = secretStatus.locked && !secretStatus.inMemory;
      setSecretsLocked(locked);
      // Unlock is a local decision; server discovery must not delay the prompt.
      if (locked) onLocked?.();
      setNeedsRestore(false);
      setRestoreEmail(undefined);
      try {
        const server = await getServerUrl();
        const identity = await readCurrentIdentityPublic();
        if (identity?.name === name) {
          const cfg = await fetchEbpSignupConfig(
            server,
            isExperimentalFingerprint(identity.publicData.fingerprint),
          );
          if (!cfg.enabled) return;
          const publication = await lookupVerifiedManagedEmail(
            server,
            identity.publicData.fingerprint,
            cfg.domain,
          );
          if (version !== refreshVersion.current) return;
          const local = store.accounts.find(({config}) => {
            const address = config.fromEmail || config.username;
            return typeof publication === 'string'
              ? emailDetailMatches('email', publication, address)
              : !!publication &&
                  emailDetailMatches(
                    'opaque::email',
                    publication.opaqueHash,
                    address,
                  );
          });
          setRestoreEmail(
            typeof publication === 'string'
              ? publication
              : local?.config.fromEmail || local?.config.username,
          );
          // Locked credentials need unlocking, not a mailbox password reset.
          const secrets = local ? getMailSecretsInMemory(name, local.id) : null;
          setNeedsRestore(
            Boolean(
              publication &&
                (!local || (!secretStatus.locked && !secrets?.imapPassword)),
            ),
          );
        }
      } catch {
        // Mail remains available if managed mailbox discovery fails.
      }
    },
    [navigation, recovery],
  );

  const unlockMailWithIdentity = useCallback(async () => {
    setUnlocking(true);
    try {
      setStatus('');
      const name = await getCurrentIdentityRequired();
      if (!(await ensureUnlocked(name))) return;
      setStatus('Mail secrets unlocked');
      await refresh();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setUnlocking(false);
    }
  }, [refresh, ensureUnlocked]);

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      setMailbox(undefined);
      setSecretsLocked(false);
      setNeedsRestore(false);
      setStatus('');
      refresh(() => {
        if (!cancelled) void unlockMailWithIdentity();
      }).catch(error => {
        if (!cancelled) {
          setStatus(error instanceof Error ? error.message : String(error));
        }
      });
      return () => {
        cancelled = true;
        refreshVersion.current += 1;
      };
    }, [refresh, unlockMailWithIdentity]),
  );

  const onRestoreMailbox = async () => {
    const password = await promptSecret({
      title: 'Identity password',
      placeholder: 'Identity password',
      submitLabel: 'Restore',
    });
    if (password === null) {
      return;
    }
    if (!password.trim()) {
      setStatus('Identity password is required');
      return;
    }
    setBusyMessage('Restoring mailbox access…');
    try {
      setStatus('');
      const server = await getServerUrl();
      const name = await getCurrentIdentityRequired();
      const identity = await readCurrentIdentityPublic();
      const testMode = restoreEmail
        ? isManagedMailAddress(restoreEmail, TEST_MAIL_DOMAIN)
        : identity?.name === name && isExperimentalFingerprint(identity.publicData.fingerprint);
      const config = await fetchEbpSignupConfig(server, testMode);
      const inputs = {identityName: name, password, server, expectedEmail: restoreEmail};
      const res = await resetEbpMailbox({
        ...inputs,
        config,
      }).catch(async error => {
        if (restoreEmail || !(error instanceof EbpMailApiError) || error.status !== 404 ||
          !config.enabled || config.domain === TEST_MAIL_DOMAIN || !await getMailTestMode()) throw error;
        const testConfig = await fetchEbpSignupConfig(server, true);
        if (!testConfig.enabled) throw error;
        return resetEbpMailbox({...inputs, config: testConfig});
      });
      setStatus(`Mailbox access restored for ${res.email}`);
      await refresh();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyMessage(null);
    }
  };

  return (
    <Screen scroll>
      {secretPrompt}
      {unlockPrompt}
      <BusyOverlay
        visible={unlocking || busyMessage !== null}
        message={busyMessage ?? 'Unlocking mail secrets…'}
      />
      {mailbox?.email === null ? (
        <View style={styles.empty}>
          <FoxArt place="mail" size={132} />
          <Text accessibilityRole="header" style={styles.emptyTitle}>
            Set up your mail
          </Text>
          <Text style={styles.hint}>
            Create an EBP address or connect an existing mail account.
          </Text>
        </View>
      ) : mailbox?.email ? (
        <Text selectable style={styles.address}>
          {mailbox.email}
        </Text>
      ) : !status ? (
        <InlineBusy message="Checking mail setup…" />
      ) : null}
      <StatusBanner message={status} kind={statusKind(status)} />
      {secretsLocked ? (
        <View style={styles.lockedBanner}>
          <Text style={styles.lockedText}>
            Unlock your identity to access your mail.
          </Text>
          <AppButton
            title="Unlock"
            variant="secondary"
            disabled={unlocking}
            onPress={() => void unlockMailWithIdentity()}
          />
        </View>
      ) : null}
      {needsRestore ? (
        <AppButton
          title="Restore mailbox access"
          testID="mail-restore-access"
          onPress={() => void onRestoreMailbox()}
        />
      ) : null}
      {mailbox?.email === null ? (
        <>
          <AppButton
            title="Create an EBP email address"
            testID="mail-onboarding"
            variant={needsRestore ? 'secondary' : undefined}
            onPress={() => navigation.navigate('OnboardingWizard')}
          />
          {mailbox.identityName ? (
            <AppButton
              title="Add account"
              testID="mail-add-account"
              variant="secondary"
              onPress={() => navigation.navigate('MailAccountSetup', {})}
            />
          ) : (
            <AppButton
              title="Go to identities"
              variant="secondary"
              onPress={() => navigation.getParent()?.navigate('IdentitiesTab')}
            />
          )}
        </>
      ) : null}
      {mailbox?.email ? (
        <AppButton
          title="Mail account settings"
          variant="secondary"
          onPress={() =>
            navigation.getParent()?.navigate('MoreTab', {
              screen: 'MailAccountSettings',
              initial: false,
            })
          }
        />
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  empty: {alignItems: 'center', gap: spacing.sm},
  emptyTitle: {
    color: colors.text,
    fontSize: typography.title,
    fontWeight: '600',
  },
  hint: {color: colors.muted, fontSize: typography.body, textAlign: 'center'},
  address: {color: colors.text, fontSize: typography.row, fontWeight: '600'},
  lockedBanner: {
    borderWidth: 1,
    borderColor: '#f59e0b',
    borderRadius: radius.md,
    padding: spacing.md,
    backgroundColor: '#fffbeb',
    gap: 10,
  },
  lockedText: {
    color: colors.text,
    fontSize: typography.caption,
  },
});
