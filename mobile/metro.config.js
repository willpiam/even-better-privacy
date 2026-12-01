const path = require('path');
const {getDefaultConfig, mergeConfig} = require('@react-native/metro-config');

/**
 * Metro configuration
 * https://reactnative.dev/docs/metro
 *
 * @type {import('@react-native/metro-config').MetroConfig}
 */
const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '..');
const defaults = getDefaultConfig(__dirname);

function escape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * EBP crypto runs in libebp_core.so on Android. The TypeScript crypto
 * modules stay in the repo for Deno, CLI, GUI, server and Jest, but must
 * never resolve into the app bundle.
 */
const coreCryptoModules = [
  'AES',
  'Dilithium',
  'FrodoKem',
  'Hd',
  'Hqc',
  'Identity',
  'Kem',
  'Kyber',
  'Mnemonic',
  'MultiRecipientCipher',
  'NativePq',
  'PeerVerification',
  'Sphincs',
];
const coreDir = escape(path.join(workspaceRoot, 'core') + path.sep);
const blockedCrypto = [
  new RegExp(`^${coreDir}(${coreCryptoModules.join('|')})\\.ts$`),
  /[\\/]node_modules[\\/]@noble[\\/](post-quantum|ciphers)[\\/].*/,
  /[\\/]node_modules[\\/]@webpqc[\\/].*/,
  /[\\/]mailCryptoBundle\.js$/,
];
const defaultBlockList = defaults.resolver.blockList;

const config = {
  watchFolders: [workspaceRoot],
  resolver: {
    disableHierarchicalLookup: true,
    nodeModulesPaths: [
      path.resolve(projectRoot, 'node_modules'),
      path.resolve(workspaceRoot, 'node_modules'),
    ],
    blockList: [
      ...(Array.isArray(defaultBlockList)
        ? defaultBlockList
        : defaultBlockList
        ? [defaultBlockList]
        : []),
      ...blockedCrypto,
    ],
  },
};

module.exports = mergeConfig(defaults, config);
