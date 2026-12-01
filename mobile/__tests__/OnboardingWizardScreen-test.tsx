import React from 'react';
import renderer, {act} from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import OnboardingWizardScreen from '../src/screens/OnboardingWizardScreen';
import AppButton from '../src/components/AppButton';
import TextField from '../src/components/TextField';
import {getMailTestMode} from '../src/services/settings';
import {publishIdentity} from '../src/services/publish';
import {unlockIdentity} from '../src/services/storage';
import {
  isExperimentalHqcEnabled,
  randomHex,
  validatePassword,
} from '../src/ebpCore';
import {createHdIdentity, createHdMnemonic} from '../src/services/hd';
import {NO_LATTICES_MAIL_MODE} from '../../common/NoLattices';
import {
  checkEbpUsername,
  createTestPaymentOrder,
  fetchEbpSignupConfig,
  fetchPaymentOrderStatus,
  fetchTestPaymentAssets,
  recoverTestPaymentOrder,
  signupEbpMailbox,
} from '../src/services/mail/ebpSignup';
import {
  PRODUCTION_KEY_SERVER,
  TEST_MAIL_DOMAIN,
} from '../src/services/mail/ebpSignupLogic';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({}),
  useFocusEffect: (cb: () => void) => require('react').useEffect(cb, [cb]),
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
}));
jest.mock('../src/hooks/useSecretPrompt', () => ({
  useSecretPrompt: () => ({secretPrompt: null}),
}));
jest.mock('../src/components/FoxArt', () => ({
  __esModule: true,
  default: () => null,
  FoxMotion: () => null,
}));
jest.mock('@react-native-clipboard/clipboard', () => ({setString: jest.fn()}));
jest.mock('react-native-share', () => ({open: jest.fn()}));
jest.mock('../src/ebpCore', () => ({
  hdProfileForKeyTypes: jest.requireActual('../../core/HdPath')
    .hdProfileForKeyTypes,
  isExperimentalHqcEnabled: jest.fn(() => false),
  randomHex: jest.fn(),
  validatePassword: jest.fn(),
}));
jest.mock('../src/services/hd', () => ({
  createHdIdentity: jest.fn(),
  createHdMnemonic: jest.fn(),
}));
jest.mock('../src/services/publish', () => ({
  publishIdentity: jest.fn(async () => {}),
}));
jest.mock('../src/services/storage', () => ({
  readCurrentIdentityPublic: async () => ({name: 'Personal', publicData: {fingerprint: 'ebpdk1fixture'}}),
  listIdentities: async () => [{
    name: 'Personal', fingerprint: 'ebpdk1fixture', signingKeyType: 'dilithium', encryptionKeyType: 'kyber',
  }],
  setCurrentIdentity: jest.fn(),
  unlockIdentity: jest.fn(),
}));
jest.mock('../src/services/mail/accountStore', () => ({readMailStore: jest.fn()}));
jest.mock('../src/services/settings', () => ({
  getServerUrl: async () => require('../src/config/constants').DEFAULT_SERVER_URL,
  getEnforcePasswordPolicy: async () => true,
  getMailTestMode: jest.fn(async () => false),
}));
jest.mock('../src/services/mail/ebpSignup', () => ({
  fetchEbpSignupConfig: jest.fn(),
  checkEbpUsername: jest.fn(),
  fetchTestPaymentAssets: jest.fn(),
  rememberedPaymentOrder: jest.fn(async () => ''),
  rememberPaymentOrder: jest.fn(async () => {}),
  recoverTestPaymentOrder: jest.fn(async () => null),
  createTestPaymentOrder: jest.fn(),
  fetchPaymentOrderStatus: jest.fn(),
  signupEbpMailbox: jest.fn(),
}));

const endpoint = {host: 'mail.pqpost.com', port: 993, secure: true};
const config = (testing: boolean) => ({
  enabled: true as const,
  domain: testing ? TEST_MAIL_DOMAIN : 'pqpost.com',
  imap: endpoint,
  smtp: endpoint,
});
const ORDER = 'b34af21f-ccfd-404b-84cc-865afdad3100';
let tree: renderer.ReactTestRenderer;
const has = (id: string) => tree.root.findAllByProps({testID: id}).length > 0;
const button = (id: string) =>
  tree.root.findAllByType(AppButton).find(node => node.props.testID === id)!;
const field = (id: string) =>
  tree.root.findAllByType(TextField).find(node => node.props.testID === id)!;
const scheme = (id: string, role: 'button' | 'combobox' = 'button') =>
  tree.root.findByProps({testID: `onboarding-${id}`, accessibilityRole: role});
async function press(id: string) {
  expect(button(id).props.disabled).not.toBe(true);
  await act(async () => button(id).props.onPress());
}
async function toggleScheme(id: 'signing' | 'encryption') {
  const trigger = scheme(id, 'combobox');
  expect(trigger.props.disabled).toBe(false);
  await act(async () => trigger.props.onPress());
}
async function mount(enabled = false, existing = true) {
  jest.mocked(getMailTestMode).mockResolvedValue(enabled);
  await act(async () => {
    tree = renderer.create(<OnboardingWizardScreen />);
  });
  await press(existing ? 'onboarding-use-current' : 'onboarding-start');
}
async function enterUsername(name: string) {
  await act(async () => field('onboarding-username').props.onChangeText(name));
  await act(async () => {
    jest.advanceTimersByTime(350);
  });
}
async function createMailbox(publication = 'opaque') {
  await press('onboarding-address-next');
  expect(button('onboarding-publication-next').props.disabled).toBe(true);
  await act(async () => {
    tree.root.findAllByProps({testID: `onboarding-email-publication-${publication}`})[0].props.onPress();
  });
  await press('onboarding-publication-next');
  await act(async () =>
    field('onboarding-unlock-password').props.onChangeText('secret'),
  );
  await press('onboarding-unlock-next');
}
beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  jest.mocked(randomHex).mockReset();
  jest.mocked(isExperimentalHqcEnabled).mockReturnValue(false);
  await AsyncStorage.clear();
  jest
    .mocked(fetchEbpSignupConfig)
    .mockImplementation(async (_, testing) => config(!!testing));
  jest.mocked(checkEbpUsername).mockImplementation(async (_, username) => ({
    username,
    available: username.length >= 9,
    purchasable: username.length < 9,
    ...(username.length < 9 ? {usdCents: 100} : {}),
  }));
  jest
    .mocked(fetchTestPaymentAssets)
    .mockResolvedValue([{network: 'ethereum-sepolia', symbol: 'ETH'}]);
  jest
    .mocked(createTestPaymentOrder)
    .mockResolvedValue({
      orderId: ORDER,
      checkoutUrl: `https://test.pqpost.com/checkout.html#${ORDER}`,
    });
  jest.mocked(fetchPaymentOrderStatus).mockResolvedValue('quoted');
  jest.mocked(signupEbpMailbox).mockResolvedValue({
    email: 'longusername@test.pqpost.com',
    fingerprint: 'fp',
    login: 'login',
    imap: endpoint,
    smtp: endpoint,
    mailPassword: 'mail-secret',
    accountId: 'mail',
  });
});
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
  jest.useRealTimers();
});

it('shows the selected schemes and opens one dropdown at a time', async () => {
  await act(async () => {
    tree = renderer.create(<OnboardingWizardScreen />);
  });
  expect(scheme('signing', 'combobox').props.accessibilityValue.text).toBe(
    'ML-DSA (Dilithium)',
  );
  expect(scheme('encryption', 'combobox').props.accessibilityValue.text).toBe(
    'ML-KEM-1024',
  );
  expect(has('onboarding-signing-sphincs')).toBe(false);
  expect(has('onboarding-encryption-frodokem')).toBe(false);

  await toggleScheme('signing');
  expect(scheme('signing-dilithium').props.accessibilityState.selected).toBe(true);
  await toggleScheme('encryption');
  expect(has('onboarding-signing-dilithium')).toBe(false);
  expect(scheme('encryption-hqc').props.disabled).toBe(true);
  await act(async () => scheme('encryption-frodokem').props.onPress());
  expect(scheme('encryption', 'combobox').props.accessibilityValue.text).toBe(
    'FrodoKEM-1344-SHAKE',
  );
  expect(has('onboarding-encryption-frodokem')).toBe(false);
});

it.each([false, true])(
  'skips domain choice with test mail disabled (existing=%s)',
  async existing => {
    await mount(false, existing);
    expect(has('onboarding-username')).toBe(true);
    expect(has('onboarding-domain-test')).toBe(false);
    expect(fetchEbpSignupConfig).toHaveBeenCalledWith(PRODUCTION_KEY_SERVER);
  },
);

it.each([false, true])(
  'offers both domains before the address (existing=%s)',
  async existing => {
    await mount(true, existing);
    expect(has('onboarding-username')).toBe(false);
    expect(has('onboarding-domain-production')).toBe(true);
    expect(has('onboarding-domain-test')).toBe(true);
    await press('onboarding-domain-test');
    expect(field('onboarding-username').props.label).toBe(
      'Username (@test.pqpost.com)',
    );
    expect(fetchEbpSignupConfig).toHaveBeenLastCalledWith(
      PRODUCTION_KEY_SERVER,
      true,
    );
  },
);

it('keeps production signup available when test mail and HQC are enabled', async () => {
  jest.mocked(isExperimentalHqcEnabled).mockReturnValue(true);
  await mount(true);
  await press('onboarding-domain-production');
  await enterUsername('longusername');
  await createMailbox('plaintext');
  expect(checkEbpUsername).toHaveBeenCalledWith(
    PRODUCTION_KEY_SERVER,
    'longusername',
    false,
  );
  expect(signupEbpMailbox).toHaveBeenCalledWith(
    expect.objectContaining({testMode: false, config: config(false), emailPublication: 'plaintext'}),
  );
  expect(createTestPaymentOrder).not.toHaveBeenCalled();
  expect(unlockIdentity).toHaveBeenCalledTimes(1);
  expect(unlockIdentity).toHaveBeenCalledWith('Personal', 'secret');
  expect(publishIdentity).toHaveBeenCalledWith({identityName: 'Personal', server: PRODUCTION_KEY_SERVER});
});

it('creates long test names without payment assets or checkout', async () => {
  await mount(true);
  await press('onboarding-domain-test');
  await enterUsername('longusername');
  await createMailbox();
  expect(signupEbpMailbox).toHaveBeenCalledWith(
    expect.objectContaining({testMode: true, config: config(true), emailPublication: 'opaque'}),
  );
  expect(fetchTestPaymentAssets).not.toHaveBeenCalled();
  expect(createTestPaymentOrder).not.toHaveBeenCalled();
  expect(fetchPaymentOrderStatus).not.toHaveBeenCalled();
});

it.each(['dilithium', 'sphincs'])('uses the %s HQC profile and the test domain when HQC is selected', async signing => {
  jest.mocked(isExperimentalHqcEnabled).mockReturnValue(true);
  const experimentalConfig = {...config(true), noLattices: true as const};
  const mnemonic = 'abandon '.repeat(23) + 'art';
  jest.mocked(fetchEbpSignupConfig).mockImplementation(async (_, mode) =>
    mode === NO_LATTICES_MAIL_MODE ? experimentalConfig : config(!!mode));
  jest.mocked(fetchPaymentOrderStatus).mockResolvedValue('confirmed');
  jest.mocked(validatePassword).mockReturnValue({ok: true, strength: 4});
  jest.mocked(createHdMnemonic).mockReturnValue(mnemonic);
  for (const value of ['0', 'b', '17', '1', '2', '3']) {
    jest.mocked(randomHex).mockReturnValueOnce(value);
  }
  jest.mocked(getMailTestMode).mockResolvedValue(signing === 'sphincs');
  await act(async () => { tree = renderer.create(<OnboardingWizardScreen />); });
  expect(has('onboarding-use-current')).toBe(true);
  await toggleScheme('signing');
  await act(async () => scheme(`signing-${signing}`).props.onPress());
  await toggleScheme('encryption');
  expect(scheme('encryption-hqc').props.disabled).toBe(false);
  await act(async () => scheme('encryption-hqc').props.onPress());
  await press('onboarding-start');
  expect(has('onboarding-domain-production')).toBe(false);
  expect(field('onboarding-username').props.label).toBe('Username (@test.pqpost.com)');
  await enterUsername('alice');
  await press('onboarding-address-next');
  await act(async () => {
    tree.root.findAllByProps({testID: 'onboarding-email-publication-opaque'})[0].props.onPress();
  });
  await press('onboarding-publication-next');
  await act(async () => {
    field('onboarding-password').props.onChangeText('secret');
    field('onboarding-password-confirm').props.onChangeText('secret');
  });
  await act(async () => {
    const next = button('onboarding-password-next').props.onPress;
    next();
    next();
  });
  expect(createHdMnemonic).toHaveBeenCalledTimes(1);
  await press('onboarding-phrase-next');
  await act(async () => {
    field('onboarding-quiz-1').props.onChangeText('1. abandon');
    field('onboarding-quiz-12').props.onChangeText('12. Abandon');
    field('onboarding-quiz-24').props.onChangeText('24. abandon');
  });
  await press('onboarding-create');
  expect(createHdIdentity).not.toHaveBeenCalled();
  expect(tree.root.findAllByProps({children: 'Check word #24.'})).not.toHaveLength(0);
  await press('onboarding-review-phrase');
  expect(has('onboarding-word-24')).toBe(true);
  await press('onboarding-phrase-next');
  expect(field('onboarding-quiz-1').props.value).toBe('1. abandon');
  expect(field('onboarding-quiz-12').props.value).toBe('12. Abandon');
  await act(async () => field('onboarding-quiz-24').props.onChangeText('24. art'));
  await press('onboarding-create');
  expect(fetchEbpSignupConfig).toHaveBeenCalledWith(PRODUCTION_KEY_SERVER, NO_LATTICES_MAIL_MODE);
  expect(createHdIdentity).toHaveBeenCalledWith(expect.objectContaining({mnemonic, profile: `${signing}-hqc`, unlock: true}));
  expect(recoverTestPaymentOrder).not.toHaveBeenCalled();
  expect(createTestPaymentOrder).toHaveBeenCalledWith(expect.objectContaining({username: 'alice', domain: TEST_MAIL_DOMAIN}));
  expect(unlockIdentity).not.toHaveBeenCalled();
  expect(signupEbpMailbox).toHaveBeenCalledWith(expect.objectContaining({config: experimentalConfig, testMode: true}));
});

it('requires eligibility and agreement to the current terms before publishing for a new mailbox', async () => {
  const mailboxTerms = {version: '1', url: 'https://pqpost.com/mailbox-terms/v1'};
  jest.mocked(fetchEbpSignupConfig).mockResolvedValue({...config(false), mailboxTerms});
  await mount();
  await enterUsername('longusername');
  await press('onboarding-address-next');
  await act(async () => {
    tree.root.findAllByProps({testID: 'onboarding-email-publication-opaque'})[0].props.onPress();
  });
  const next = button('onboarding-publication-next');
  const agreement = tree.root.findAllByProps({testID: 'onboarding-accept-mailbox-terms'})[0];
  expect(agreement.props.value).toBe(false);
  expect(next.props.disabled).toBe(true);
  await act(async () => next.props.onPress());
  expect(publishIdentity).not.toHaveBeenCalled();
  expect(signupEbpMailbox).not.toHaveBeenCalled();
  await act(async () => agreement.props.onValueChange(true));
  await press('onboarding-publication-next');
  await act(async () => field('onboarding-unlock-password').props.onChangeText('secret'));
  await press('onboarding-unlock-next');
  expect(signupEbpMailbox).toHaveBeenCalledWith(expect.objectContaining({
    emailPublication: 'opaque', acceptedMailboxTermsVersion: mailboxTerms.version,
  }));
});

it('completes the payment flow for a short test name before creating its mailbox', async () => {
  await mount(true);
  await press('onboarding-domain-test');
  await enterUsername('alice');
  expect(has('onboarding-payment-assets')).toBe(false);
  await createMailbox();
  expect(recoverTestPaymentOrder).toHaveBeenCalledWith(expect.objectContaining({identityName: 'Personal', username: 'alice'}));
  expect(createTestPaymentOrder).toHaveBeenCalledWith(
    expect.objectContaining({
      username: 'alice',
      domain: TEST_MAIL_DOMAIN,
    }),
  );
  expect(has('onboarding-checkout')).toBe(true);
  expect(signupEbpMailbox).not.toHaveBeenCalled();
  jest.mocked(fetchPaymentOrderStatus).mockResolvedValue('confirmed');
  await press('onboarding-retry');
  expect(createTestPaymentOrder).toHaveBeenCalledTimes(1);
  expect(signupEbpMailbox).toHaveBeenCalledWith(
    expect.objectContaining({username: 'alice', testMode: true}),
  );
});

it('keeps the checkout link available for an expired quote', async () => {
  jest.mocked(fetchPaymentOrderStatus).mockResolvedValue('expired');
  await mount(true);
  await press('onboarding-domain-test');
  await enterUsername('alice');
  await createMailbox();
  expect(has('onboarding-open-checkout')).toBe(true);
  expect(button('onboarding-retry').props.title).toBe('Check payment');
  expect(signupEbpMailbox).not.toHaveBeenCalled();
});

it('clears payment state when changing from a short to a long name', async () => {
  await mount(true);
  await press('onboarding-domain-test');
  await enterUsername('alice');
  expect(button('onboarding-address-next').props.disabled).toBe(false);
  await enterUsername('longusername');
  await createMailbox();
  expect(createTestPaymentOrder).not.toHaveBeenCalled();
  expect(signupEbpMailbox).toHaveBeenCalled();
});

it('invalidates an earlier availability check when input becomes invalid', async () => {
  await mount();
  await act(async () =>
    field('onboarding-username').props.onChangeText('longusername'),
  );
  await act(async () => field('onboarding-username').props.onChangeText('ab'));
  await act(async () => {
    jest.advanceTimersByTime(350);
  });
  expect(checkEbpUsername).not.toHaveBeenCalled();
  expect(button('onboarding-address-next').props.disabled).toBe(true);
});

it('switches back to production without retaining a paid test name', async () => {
  await mount(true);
  await press('onboarding-domain-test');
  await enterUsername('alice');
  await press('onboarding-address-back');
  await press('onboarding-domain-production');
  expect(field('onboarding-username').props.value).toBe('');
  expect(has('onboarding-payment-assets')).toBe(false);
  await enterUsername('alice');
  expect(button('onboarding-address-next').props.disabled).toBe(true);
  expect(createTestPaymentOrder).not.toHaveBeenCalled();
});

it('keeps domain choice open if the server returns the wrong test domain', async () => {
  await mount(true);
  jest.mocked(fetchEbpSignupConfig).mockResolvedValue(config(false));
  await press('onboarding-domain-test');
  expect(has('onboarding-domain-production')).toBe(true);
  expect(has('onboarding-username')).toBe(false);
});
