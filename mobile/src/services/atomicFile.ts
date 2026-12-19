import {NativeModules} from 'react-native';

/** Publish a complete sibling file: exclusive link for creation, rename for updates. */
export async function writeFileAtomic(
  path: string,
  content: string,
  createNew = false,
): Promise<void> {
  const writer = NativeModules.EbpAtomicFile;
  if (!writer?.write) {
    throw new Error('Atomic identity storage is unavailable; rebuild the app');
  }
  if (createNew) {
    // Older native builds must fail closed rather than replace an identity.
    if (!writer.writeNew) {
      throw new Error('Exclusive identity storage is unavailable; rebuild the app');
    }
    await writer.writeNew(path, content);
  } else {
    await writer.write(path, content);
  }
}
