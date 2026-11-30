import {useIdentityUnlock} from '../../hooks/useIdentityUnlock';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {useFocusEffect} from '@react-navigation/native';
import type {NativeStackScreenProps} from '@react-navigation/native-stack';
import type {MailStackParamList} from '../../navigation/AppNavigator';
import {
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
import AppIcon from '../../components/AppIcon';
import BusyOverlay from '../../components/BusyOverlay';
import Card from '../../components/Card';
import ListRow from '../../components/ListRow';
import StatusBanner from '../../components/StatusBanner';
import {useSecretPrompt} from '../../hooks/useSecretPrompt';
import {statusKind} from '../../theme/statusKind';
import {layout, radius, spacing, typography} from '../../theme/tokens';
import {mailColors as colors} from './MailAppearance';
import PlaceHeader from '../../components/PlaceHeader';

type Props = NativeStackScreenProps<MailStackParamList, 'MailAccounts'>;

export default function MailAccountsScreen({navigation}: Props): JSX.Element {
  const {promptSecret, secretPrompt} = useSecretPrompt();
  const {ensureUnlocked, unlockPrompt} = useIdentityUnlock();
  const [mailbox, setMailbox] = useState<{
    identityName: string;
    email: string | null;
  }>();
  const [secretsLocked, setSecretsLocked] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [status, setStatus] = useState('');
  const [needsRestore, setNeedsRestore] = useState(false);
  const [restoreEmail, setRestoreEmail] = useState<string>();
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const hasMailbox = mailbox?.email != null;
  const promptedThisFocus = useRef(false);
  const refreshVersion = useRef(0);

  useEffect(() => {
    if (!menuOpen) return;
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        setMenuOpen(false);
        return true;
      },
    );
    return () => subscription.remove();
  }, [menuOpen]);

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: hasMailbox
        ? () => (
            <Pressable
              testID="mail-add"
              accessibilityRole="button"
              accessibilityLabel="Add mail account"
              accessibilityState={{expanded: menuOpen}}
              style={({pressed}) => [
                styles.headerAction,
                (pressed || menuOpen) && styles.headerActionActive,
              ]}
              onPress={() => setMenuOpen(open => !open)}>
              <AppIcon name="plus" color={colors.accent} />
            </Pressable>
          )
        : undefined,
    });
  }, [navigation, hasMailbox, menuOpen]);

  const refresh = useCallback(async (onLocked?: () => void) => {
    const version = ++refreshVersion.current;
    const name = await getCurrentIdentityRequired();
    const store = await readMailStore(name);
    if (version !== refreshVersion.current) return;
    const accountId = resolveSelectedAccountId(store);
    const account = store.accounts.find(item => item.id === accountId);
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
        const cfg = await fetchEbpSignupConfig(server, isExperimentalFingerprint(identity.publicData.fingerprint));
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
            : !!publication && emailDetailMatches('opaque::email', publication.opaqueHash, address);
        });
        setRestoreEmail(typeof publication === 'string' ? publication : local?.config.fromEmail || local?.config.username);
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
  }, []);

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

  const requestIdentityUnlock = useCallback(async () => {
    await unlockMailWithIdentity();
  }, [unlockMailWithIdentity]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const requestIdentityUnlockRef = useRef(requestIdentityUnlock);
  requestIdentityUnlockRef.current = requestIdentityUnlock;

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      promptedThisFocus.current = false;
      setMailbox(undefined);
      setSecretsLocked(false);
      setNeedsRestore(false);
      setStatus('');
      void (async () => {
        try {
          await refreshRef.current(() => {
            if (cancelled || promptedThisFocus.current) return;
            promptedThisFocus.current = true;
            void requestIdentityUnlockRef.current();
          });
        } catch (error) {
          if (!cancelled) {
            setStatus(error instanceof Error ? error.message : String(error));
          }
        }
      })();
      return () => {
        cancelled = true;
        setMenuOpen(false);
        refreshVersion.current += 1;
      };
    }, []),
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
    <Screen contentStyle={styles.content}>
      {secretPrompt}
      {unlockPrompt}
      <BusyOverlay
        visible={unlocking || busyMessage !== null}
        message={busyMessage ?? 'Unlocking mail secrets…'}
      />
      <ScrollView
        style={styles.body}
        contentContainerStyle={styles.bodyContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        accessibilityElementsHidden={menuOpen}
        importantForAccessibility={menuOpen ? 'no-hide-descendants' : 'auto'}>
        <PlaceHeader
          place="mail"
          title="Your mail"
          subtitle={mailbox?.email ?? ''}
          eyebrow={`CURRENT IDENTITY · ${mailbox?.identityName ?? '…'}`}
        />
        {hasMailbox ? (
          <AppButton
            title="Open inbox"
            onPress={() => navigation.navigate('MailInbox')}
          />
        ) : null}
        <StatusBanner message={status} kind={statusKind(status)} />

        {secretsLocked ? (
          <View style={styles.lockedBanner}>
            <Text style={styles.lockedText}>
              Mail secrets are locked for this session.
            </Text>
            <AppButton
              title="Unlock"
              variant="secondary"
              disabled={unlocking}
              onPress={() => void requestIdentityUnlock()}
            />
          </View>
        ) : null}

        {mailbox?.email === null ? (
          <>
            <Text style={styles.empty}>No mail accounts yet.</Text>
            <AppButton
              title="Create an EBP email address"
              testID="mail-onboarding"
              onPress={() => navigation.navigate('OnboardingWizard')}
            />
          </>
        ) : null}
        {needsRestore ? (
          <AppButton
            title="Restore mailbox access"
            testID="mail-restore-access"
            variant="secondary"
            onPress={() => void onRestoreMailbox()}
          />
        ) : null}
        {mailbox?.email === null ? (
          <AppButton
            title="Add account"
            testID="mail-add-account"
            variant="secondary"
            onPress={() => navigation.navigate('MailAccountSetup', {})}
          />
        ) : null}
      </ScrollView>
      {menuOpen ? (
        <View style={StyleSheet.absoluteFill}>
          <Pressable
            testID="mail-menu-dismiss"
            accessibilityRole="button"
            accessibilityLabel="Dismiss mail account menu"
            style={StyleSheet.absoluteFill}
            onPress={() => setMenuOpen(false)}
          />
          <Card style={styles.menu}>
            <ListRow
              testID="mail-add-account"
              title="Add account"
              showChevron={false}
              onPress={() => {
                setMenuOpen(false);
                navigation.navigate('MailAccountSetup', {});
              }}
            />
            <ListRow
              testID="mail-onboarding"
              title="Create an EBP email address"
              showChevron={false}
              showDivider={false}
              onPress={() => {
                setMenuOpen(false);
                navigation.navigate('OnboardingWizard');
              }}
            />
          </Card>
        </View>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {padding: 0, paddingBottom: 0},
  body: {flex: 1},
  bodyContent: {
    padding: layout.gutter,
    paddingBottom: 32,
    gap: 14,
  },
  headerAction: {
    minWidth: layout.controlHeight,
    minHeight: layout.controlHeight,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerActionActive: {backgroundColor: colors.pale},
  menu: {
    position: 'absolute',
    top: 0,
    end: layout.gutter,
    width: 260,
    maxWidth: '88%',
    elevation: 6,
    shadowColor: '#000',
    shadowOffset: {width: 0, height: 3},
    shadowOpacity: 0.12,
    shadowRadius: 8,
  },
  empty: {
    color: colors.muted,
    fontSize: typography.body,
    paddingVertical: spacing.md,
  },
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
