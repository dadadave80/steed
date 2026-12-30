// What a press of the person's own company waits for: the account that pays the network fees, the person, or the ledger.
// Its signer tells it, and the page that waits says it. The demo's companies sign without asking anybody, so they never
// come here.
import type { Act } from "@steed/sdk/waybill-types";

/**
 * fee: the small account that pays the network fees is made ready. device, wallet: the person is asked now. signed: what
 * the person signed is checked. sent: it is on its way to the ledger.
 */
export type Step = "fee" | "device" | "wallet" | "signed" | "sent";
/** act: the call it is about. null is a signed message, which is a company's own report. */
export type Asking = { step: Step; act: Act | null };

const hearers = new Set<() => void>();
let act: Act | null = null;
let now: Asking | null = null;
const set = (next: Asking | null) => {
  now = next;
  for (const heard of [...hearers]) heard();
};
export const asking = {
  /** null: nobody has been asked since the last press was over. */
  now: () => now,
  /** Answers the way to stop. */
  watch(heard: () => void) {
    hearers.add(heard);
    return () => void hearers.delete(heard);
  },
  /** The call that is asked for from here on. */
  about(next: Act | null) {
    act = next;
  },
  at: (step: Step) => set({ step, act }),
  over() {
    act = null;
    if (now) set(null);
  },
};
/** Says each step of asking a signer, around the signer itself. after: where it stands once it has answered. */
export function telling<A extends unknown[], R>(
  step: Step,
  after: Step,
  ask: (...given: A) => Promise<R>,
) {
  return async (...given: A): Promise<R> => {
    asking.at(step);
    try {
      const answer = await ask(...given);
      asking.at(after);
      return answer;
    } catch (error) {
      asking.over();
      throw error;
    }
  };
}
