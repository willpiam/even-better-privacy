import React, {useCallback, useRef, useState} from 'react';
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {useFocusEffect} from '@react-navigation/native';
import {useHeaderHeight} from '@react-navigation/elements';
import {
  errorCodes,
  isErrorWithCode,
  keepLocalCopy,
  pick,
} from '@react-native-documents/picker';
import {Buffer} from 'buffer';
import RNFS from 'react-native-fs';
import {MAX_MAIL_ATTACHMENT_BYTES} from '../../../../common/MailLimits';
import type {NativeStackScreenProps} from '@react-navigation/native-stack';
import type {MailStackParamList} from '../../navigation/AppNavigator';
import RecipientChipsField from '../../components/RecipientChipsField';
import StatusBanner from '../../components/StatusBanner';
import Screen from '../../components/Screen';
import TextField from '../../components/TextField';
import AppButton from '../../components/AppButton';
import {getCurrentIdentityRequired} from '../../services/storage';
import {
  readMailStore,
  resolveSelectedAccount,
  resolveSelectedAccountId,
} from '../../services/mail/accountStore';
import {useMailSendQueue} from '../../components/MailSendProvider';
import {
  ENCRYPTED_MAIL_ATTACHMENT_ERROR,
  rejectEncryptedMailAttachments,
} from '../../services/mail/ebpMailLogic';
import {
  chipsFromInitial,
  deriveComposeIntent,
  type RecipientChip,
} from '../../services/mail/recipientChipsLogic';
import {useIdentityUnlock} from '../../hooks/useIdentityUnlock';
import type {MailAttachmentPart} from '../../services/mail/mime';
import {statusKind} from '../../theme/statusKind';
import {MailIcon, mailColors} from './MailAppearance';
import {places, PlaceThemeProvider} from '../../theme/PlaceTheme';
import {colors, layout, radius, spacing, typography} from '../../theme/tokens';
import SectionTitle from '../../components/SectionTitle';

type Props = NativeStackScreenProps<MailStackParamList, 'MailCompose'>;
type ComposeSender = {identityName: string; accountId: string; email: string};

const attachmentLimitMessage = `Attachments can total up to ${
  MAX_MAIL_ATTACHMENT_BYTES / (1024 * 1024)
} MiB per message.`;
const modeLabels = {
  encrypted: 'EBP encrypted',
  plaintext: 'Unencrypted email',
  blocked: 'Review recipients',
  empty: 'Add recipients',
};

function initialChips(params: Props['route']['params']): RecipientChip[] {
  if (!params?.to && !params?.recipientContact) {
    return [];
  }
  return chipsFromInitial([
    {
      email: params.to ?? '',
      contact: params.recipientContact,
      intent: params.encryptionIntent,
    },
  ]);
}

export default function MailComposeScreen({
  navigation,
  route,
}: Props): JSX.Element {
  const params = route.params;
  const queue = useMailSendQueue();
  const recovered = params?.draftId
    ? queue.getDraft(params.draftId)
    : undefined;
  const draftIdentityName = recovered?.identityName;
  const draftAccountId = recovered?.accountId;
  const headerHeight = useHeaderHeight();
  const sending = useRef(false);
  const pickingAttachment = useRef(false);
  const [starting, setStarting] = useState(false);
  const [sender, setSender] = useState<ComposeSender | null>(null);
  const [senderError, setSenderError] = useState('');
  const {ensureUnlocked, unlockPrompt} = useIdentityUnlock();
  const [chips, setChips] = useState<RecipientChip[]>(
    () => recovered?.chips ?? initialChips(params),
  );
  const [recipientDraft, setRecipientDraft] = useState('');
  const [subject, setSubject] = useState(
    recovered?.subject ?? params?.subject ?? '',
  );
  const [message, setMessage] = useState(
    recovered?.message ?? params?.message ?? '',
  );
  const [status, setStatus] = useState('');
  const [attachments, setAttachments] = useState<MailAttachmentPart[]>(
    recovered?.attachments ?? [],
  );
  const inReplyTo = recovered?.inReplyTo ?? params?.inReplyTo;
  const references = recovered?.references ?? params?.references;

  useFocusEffect(
    useCallback(() => {
      let focused = true;
      setSender(null);
      setSenderError('');
      void (async () => {
        try {
          const identityName = await getCurrentIdentityRequired();
          if (draftIdentityName && draftIdentityName !== identityName) {
            throw new Error(
              `Switch to ${draftIdentityName} to recover this message.`,
            );
          }
          const store = await readMailStore(identityName);
          const accountId = draftAccountId ?? resolveSelectedAccountId(store);
          const account = store.accounts.find(item => item.id === accountId);
          if (!account) throw new Error('No mail account configured');
          if (focused) {
            setSender({
              identityName,
              accountId: account.id,
              email: account.config.fromEmail || account.config.username,
            });
          }
        } catch (error) {
          if (focused)
            setSenderError(
              error instanceof Error ? error.message : String(error),
            );
        }
      })();
      return () => {
        focused = false;
      };
    }, [draftAccountId, draftIdentityName]),
  );

  const pickAttachment = async () => {
    if (pickingAttachment.current) return;
    pickingAttachment.current = true;
    setStatus('');
    let path: string | undefined;
    try {
      const [file] = await pick({mode: 'open'});
      const attachedBytes = attachments.reduce(
        (sum, item) => sum + Buffer.byteLength(item.contentBase64, 'base64'),
        0,
      );
      const remaining = MAX_MAIL_ATTACHMENT_BYTES - attachedBytes;
      if (remaining < 0 || (file.size !== null && file.size > remaining)) {
        throw new Error(attachmentLimitMessage);
      }
      const [copyResult] = await keepLocalCopy({
        files: [{uri: file.uri, fileName: 'attachment'}],
        destination: 'cachesDirectory',
      });
      if (copyResult.status !== 'success') {
        throw new Error(copyResult.copyError);
      }
      path = copyResult.localUri.replace(/^file:\/\//, '');
      const size = Number((await RNFS.stat(path)).size);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error('Could not determine the attachment size.');
      }
      if (size > remaining) throw new Error(attachmentLimitMessage);
      const contentBase64 =
        size === 0 ? '' : await RNFS.read(path, size + 1, 0, 'base64');
      if (Buffer.byteLength(contentBase64, 'base64') !== size) {
        throw new Error(
          'The attachment changed while it was being read. Choose it again.',
        );
      }
      setAttachments(prev => [
        ...prev,
        {
          filename: file.name ?? 'attachment',
          contentType: file.type ?? 'application/octet-stream',
          contentBase64,
        },
      ]);
    } catch (error) {
      if (
        !isErrorWithCode(error) ||
        error.code !== errorCodes.OPERATION_CANCELED
      ) {
        setStatus(
          error instanceof Error ? error.message : 'Could not attach the file.',
        );
      }
    } finally {
      if (path) await RNFS.unlink(path).catch(() => {});
      pickingAttachment.current = false;
    }
  };

  const intent = deriveComposeIntent(chips);
  const hasRecipientDraft = recipientDraft.trim() !== '';
  const encrypted = intent.kind === 'encrypted';
  const plaintext = intent.kind === 'plaintext';
  const encryptedWithAttachments = encrypted && attachments.length > 0;
  const canSend =
    !!sender &&
    !hasRecipientDraft &&
    (encrypted || plaintext) &&
    !encryptedWithAttachments;

  const onSend = async () => {
    if (sending.current) return;
    sending.current = true;
    setStarting(true);
    setStatus('');
    let queued = false;
    try {
      if (hasRecipientDraft)
        throw new Error('Finish adding the recipient before sending.');
      if (intent.kind === 'empty' || intent.kind === 'blocked') {
        throw new Error(
          intent.kind === 'blocked'
            ? intent.message
            : 'Add at least one recipient.',
        );
      }
      if (encrypted) rejectEncryptedMailAttachments(attachments);
      if (!sender)
        throw new Error(senderError || 'Wait for the sender to load.');
      const identityName = await getCurrentIdentityRequired();
      if (identityName !== sender.identityName) {
        throw new Error(
          'The active identity changed. Reopen the message to review the sender.',
        );
      }
      Keyboard.dismiss();
      const unlocked = await ensureUnlocked(identityName);
      if (!unlocked) return;
      const account = await resolveSelectedAccount(unlocked, draftAccountId);
      if (!account) throw new Error('No mail account configured');
      const fromEmail =
        account.account.config.fromEmail || account.account.config.username;
      if (
        account.account.id !== sender.accountId ||
        fromEmail !== sender.email
      ) {
        throw new Error(
          'The mail account changed. Reopen the message to review the sender.',
        );
      }
      queue.enqueue(
        {
          identityName: unlocked,
          accountId: account.account.id,
          chips,
          subject,
          message,
          inReplyTo,
          references,
          attachments,
          encrypted,
        },
        params?.draftId,
      );
      queued = true;
      navigation.goBack();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      if (!queued) {
        sending.current = false;
        setStarting(false);
      }
    }
  };

  const sendLabel = encrypted
    ? 'Send EBP encrypted mail'
    : plaintext
    ? 'Send unencrypted mail'
    : 'Send';
  const modeLabel = hasRecipientDraft
    ? 'Finish adding recipient'
    : modeLabels[intent.kind];
  const unencrypted = plaintext && !hasRecipientDraft;
  const sendMode = (
    <View style={styles.footer}>
      <StatusBanner
        message={status || senderError}
        kind={
          senderError || status === ENCRYPTED_MAIL_ATTACHMENT_ERROR
            ? 'error'
            : statusKind(status)
        }
      />
      <View style={styles.sendBar}>
        <View style={[styles.sendContext, unencrypted && styles.unencrypted]}>
          <MailIcon
            name={encrypted && !hasRecipientDraft ? 'lock' : 'mail'}
            color={unencrypted ? colors.danger : places.compose.accent}
          />
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.modeLabel, unencrypted && styles.unencryptedText]}>
            {modeLabel}
          </Text>
        </View>
        <AppButton
          title="Send"
          accessibilityLabel={sendLabel}
          testID="compose-send"
          loading={starting}
          onPress={onSend}
          disabled={!canSend}
        />
      </View>
    </View>
  );

  return (
    <PlaceThemeProvider place="compose">
      <KeyboardAvoidingView
        style={styles.keyboardContainer}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={headerHeight}>
        <Screen scroll footer={sendMode}>
          {unlockPrompt}
          <View style={styles.senderRow}>
            <Text style={styles.senderLabel}>From</Text>
            <View style={styles.senderCopy}>
              <Text style={styles.senderAddress} selectable>
                {sender?.email ??
                  (senderError ? 'Unavailable' : 'Loading sender…')}
              </Text>
              {sender ? (
                <Text style={styles.hint}>Identity: {sender.identityName}</Text>
              ) : null}
            </View>
          </View>
          <View style={styles.editor}>
            <RecipientChipsField
              chips={chips}
              onChange={setChips}
              draft={recipientDraft}
              onDraftChange={setRecipientDraft}
            />
            {intent.kind === 'blocked' ? (
              <Text style={styles.hint}>{intent.message}</Text>
            ) : null}

            <TextField
              label="Subject"
              value={subject}
              onChangeText={setSubject}
              placeholder="Subject"
              accessibilityLabel="Subject"
            />
            <TextField
              label="Message"
              value={message}
              onChangeText={setMessage}
              placeholder="Write your message…"
              multiline
              accessibilityLabel="Message body"
              style={styles.bodyField}
            />
          </View>
          {attachments.length > 0 ? (
            <SectionTitle>Attachments</SectionTitle>
          ) : null}
          {attachments.map((item, index) => (
            <View
              key={`${item.filename}-${index}`}
              style={styles.attachmentRow}>
              <Text style={styles.attachmentName}>{item.filename}</Text>
              <AppButton
                title="Remove"
                variant="secondary"
                onPress={() =>
                  setAttachments(prev => prev.filter((_, i) => i !== index))
                }
              />
            </View>
          ))}
          <AppButton
            title="Add attachment"
            variant="secondary"
            onPress={pickAttachment}
          />
          {encryptedWithAttachments ? (
            <Text style={styles.hint}>
              Attachments are not encrypted on mobile yet. Remove them to send
              this message, or mark every recipient as unencrypted.
            </Text>
          ) : null}
        </Screen>
      </KeyboardAvoidingView>
    </PlaceThemeProvider>
  );
}

const styles = StyleSheet.create({
  keyboardContainer: {flex: 1},
  editor: {gap: spacing.md},
  senderRow: {flexDirection: 'row', alignItems: 'baseline', gap: spacing.md},
  senderLabel: {
    color: mailColors.muted,
    fontSize: typography.caption,
    fontWeight: '600',
  },
  senderCopy: {flex: 1, minWidth: 0, gap: spacing.xs},
  senderAddress: {
    color: mailColors.text,
    fontSize: typography.body,
    fontWeight: '600',
  },
  footer: {
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingHorizontal: layout.gutter,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  sendBar: {flexDirection: 'row', alignItems: 'center', gap: spacing.sm},
  sendContext: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    padding: spacing.sm,
    backgroundColor: places.compose.soft,
    borderRadius: radius.sm,
  },
  modeLabel: {
    flexShrink: 1,
    fontSize: typography.caption,
    fontWeight: '600',
    color: places.compose.accent,
  },
  unencrypted: {backgroundColor: colors.dangerSoft},
  unencryptedText: {color: colors.danger},
  hint: {
    fontSize: typography.caption,
    color: mailColors.muted,
  },
  bodyField: {
    minHeight: 180,
    maxHeight: 360,
    lineHeight: 25,
    color: mailColors.text,
  },
  attachmentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  attachmentName: {
    flex: 1,
    color: mailColors.text,
    fontSize: 15,
  },
});
