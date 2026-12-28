/** How a suite signs in: the account is named in the job, the password comes from this host's Keychain. */
import { log } from "../fleet-client.js";
import { keychainPassword, KEYCHAIN_SERVICE } from "../secrets.js";
import type { Job } from "../executor.js";

/**
 * Resolve a suite's sign-in details, or explain precisely why it cannot.
 *
 * Shared by both UI-test paths. It used to live only in the XCUITest branch,
 * which meant a Maestro job could set `suite.credentials`, have the collector
 * accept it, and get no sign-in and no error -- the field looked like it should
 * work and silently did nothing, which is the same green-but-vacuous failure
 * this whole mechanism exists to remove.
 */
export async function resolveCredentials(suite: NonNullable<Job["suite"]>, who: string): Promise<{
  account: string; password: string; emailVar: string; passwordVar: string;
} | null> {
  const cred = suite.credentials;
  if (!cred?.account) return null;
  const got = await keychainPassword(cred.account);
  if (!got.ok) {
    throw new Error(
      got.reason === "missing"
        ? `no Keychain item for ${cred.account} (service "${KEYCHAIN_SERVICE}") on ${who}; add one with: ` +
          `security add-generic-password -s ${KEYCHAIN_SERVICE} -a ${cred.account} -w`
        : `the Keychain item for ${cred.account} exists on ${who} but could not be read (${got.detail}); ` +
          "the login keychain is locked, or this agent is not allowed to read it",
    );
  }
  log(`signing in as ${cred.account} (password from the ${who} Keychain)`);
  return {
    account: cred.account,
    password: got.password,
    emailVar: cred.email_var ?? "GREENFOLIO_TEST_EMAIL",
    passwordVar: cred.password_var ?? "GREENFOLIO_TEST_PASSWORD",
  };
}
