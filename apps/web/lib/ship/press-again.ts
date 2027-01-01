// Safari opens a passkey's prompt only for a press, and one press is good for one prompt. A new company needs two, and a
// lock one for each trip. So a prompt that the browser did not open waits here for a press of its own, and the page that
// shows it is in components/ship/press-again.tsx.
import type { BrowserPasskeys } from "@steed/accounts/sign";

/** Nobody reads a prompt and closes it faster than this, so what ends sooner was ended by the browser. */
const TOO_SOON = 1000;
/** go has to be called in the press itself. */
type Waiting = { go(): void; stop(): void };

const hearers = new Set<() => void>();
let waiting: Waiting | null = null;
const set = (next: Waiting | null) => {
  waiting = next;
  for (const heard of [...hearers]) heard();
};
export const pressAgain = {
  /** null: no prompt waits for a press. */
  now: () => waiting,
  /** Answers the way to stop. */
  watch(heard: () => void) {
    hearers.add(heard);
    return () => void hearers.delete(heard);
  },
};

const refused = (error: unknown) => error instanceof Error && error.name === "NotAllowedError";
/** ask opens the prompt. It is called at most twice: a refusal of a press's own prompt is the answer. */
async function pressed<T>(ask: () => Promise<T>, clock: () => number): Promise<T> {
  const began = clock();
  try {
    return await ask();
  } catch (error) {
    // With no page that listens there is nobody to press.
    if (!refused(error) || clock() - began > TOO_SOON || !hearers.size) throw error;
    waiting?.stop();
    return new Promise<T>((done, fail) => {
      set({
        go() {
          set(null);
          ask().then(done, fail);
        },
        stop() {
          set(null);
          fail(error);
        },
      });
    });
  }
}
/** The same passkeys, where a prompt that the browser did not open gets a press of its own. */
export const withPress = (
  passkeys: BrowserPasskeys,
  clock = () => performance.now(),
): BrowserPasskeys => ({
  supported: () => passkeys.supported(),
  register: (options) => pressed(() => passkeys.register(options), clock),
  assert: (options) => pressed(() => passkeys.assert(options), clock),
});
