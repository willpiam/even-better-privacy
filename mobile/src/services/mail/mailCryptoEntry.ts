// Runs only in the local, network-disabled WebView, outside Hermes.
import {Identity} from '../../../../core/Identity';
import {HqcDisabledError, setExperimentalHqcEnabled} from '../../../../core/Hqc';
import {encryptMailBody} from './mailCrypto';
import type {MailCryptoInput} from './mailCryptoTypes';

declare const window: {
  ReactNativeWebView: {postMessage: (value: string) => void};
  encryptMail: (input: MailCryptoInput) => Promise<void>;
};
window.encryptMail = async input => {
  const key = new Uint8Array(input.key);
  input.key.fill(0);
  try {
    await setExperimentalHqcEnabled(input.experimentalHqc === true);
    const identity = Identity.fromStorageFormatWithKey(input.raw, key);
    const result = encryptMailBody(
      identity,
      input.contacts,
      input.message,
      input.sign,
      input.includePublicKeys,
    );
    window.ReactNativeWebView.postMessage(JSON.stringify({result}));
  } catch (error) {
    window.ReactNativeWebView.postMessage(
      JSON.stringify({
        error: error instanceof HqcDisabledError ? error.message :
          'Could not encrypt message. Unlock your identity and try again.',
      }),
    );
  } finally {
    key.fill(0);
  }
};
window.ReactNativeWebView.postMessage(JSON.stringify({ready: true}));
