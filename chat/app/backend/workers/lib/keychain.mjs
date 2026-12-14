// Secrets the development server reads from the Mac's login keychain, so they stay out of files and the environment

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** The password of the login keychain's generic password item filed under `service` */
export async function keychainPassword(service) {
  try {
    // Time out instead of waiting on a keychain prompt that nobody sees
    const { stdout } = await promisify(execFile)('security', ['find-generic-password', '-s', service, '-w'], { timeout: 10_000 });
    return stdout.trim();
  } catch (e) {
    const reason = String(e?.stderr ?? '').trim() || (e?.killed ? 'it timed out, perhaps waiting on a keychain prompt' : e?.message);
    throw new Error(`Couldn’t read the keychain item filed under “${service}”: ${reason}. Add it with \`security add-generic-password -s ${service} -a "$USER" -w\`, or unlock the login keychain.`);
  }
}
