// What a device calls a passkey in its own list. The passkey is made before the company has a name, so the device is
// told the name later, where the browser can. Everywhere else it keeps the day and the time it was made.
import type { BrowserPasskeys } from "@steed/accounts/sign";

/** The browser's way to tell a device what an account is called now. TypeScript's own list does not have it yet. */
type Details = { rpId: string; userId: string; name: string; displayName: string };
type Signals = { signalCurrentUserDetails?(details: Details): Promise<void> };

/** The same passkeys, and a way to name one that was made or used on this page. */
export function namedPasskeys(
  passkeys: BrowserPasskeys,
  signals: () => Signals | undefined = () => globalThis.PublicKeyCredential as Signals | undefined,
) {
  /** The device's own handle of each passkey, by its id. It is not kept: the next sign-in brings it again. */
  const handles = new Map<string, string>();
  return {
    passkeys: {
      supported: () => passkeys.supported(),
      async register(options) {
        const made = await passkeys.register(options);
        handles.set(made.id, options.user.id);
        return made;
      },
      async assert(options) {
        const used = await passkeys.assert(options);
        if (used.response.userHandle) handles.set(used.id, used.response.userHandle);
        return used;
      },
    } satisfies BrowserPasskeys,
    /** Never throws and never waits: the name in the device's list decides nothing. */
    call(rpId: string, credentialId: string, name: string) {
      const userId = handles.get(credentialId);
      if (!userId) return;
      void (async () =>
        signals()?.signalCurrentUserDetails?.({ rpId, userId, name, displayName: name }))().catch(
        () => {},
      );
    },
  };
}
