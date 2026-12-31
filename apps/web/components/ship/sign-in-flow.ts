// What the sign-in over the page does, without the page: one press at a time, what is on screen, and who is told when
// somebody is signed in. The dialog shows it, and a test can press it.
import {
  type Others,
  type SignedIn,
  type SignIn,
  SignInFault,
  type SignInNext,
  type SignInStep,
  type Ways,
} from "../../lib/ship/sign-in-types";
import type { Store } from "../../lib/ship/store";

/** What a press does. backup, money and out are for a company that is signed in. */
export type Deed = "passkey" | "create" | "check" | "varial" | "backup" | "money" | "out";
/**
 * Where the dialog opens. new: making a company, for somebody who has none. mine: the company that is signed in. backup:
 * a second passkey for it. With none it is the ways to sign in.
 */
export type Opening = "ways" | "new" | "mine" | "backup" | "out";
export type Sorry = {
  head: string;
  line: string;
  next: SignInNext;
  /** The press that did not work. */
  deed: Deed;
  /** Whoever has no passkey yet has the way to one here too. */
  create?: boolean;
  /** Varial is missing, so there is the way to it. */
  install?: boolean;
  /** The wallet's address, to send test XLM to. */
  address?: string;
};
export type View =
  /** making: opened to make a company, so that comes before signing in. */
  | { at: "ways"; making?: true }
  | { at: "wait"; deed: Deed; step: SignInStep }
  | { at: "fault"; sorry: Sorry }
  | { at: "name"; saving: boolean; fault?: string }
  /** What a backup is, before the first prompt, and that it works. */
  | { at: "backup" }
  | { at: "backed" }
  /** landed: the sign-in has just worked, and there is something to read before the dialog closes. */
  | { at: "mine"; landed: boolean };
export type FlowState = {
  open: boolean;
  view: View;
  /** null until Steed has said what can be done here. */
  ways: Ways | null;
  /** What the last sign-in of this page said. */
  last: SignedIn | null;
};
export type Flow = ReturnType<typeof signInFlow>;

const calls = {
  passkey: "continueWithPasskey",
  create: "createPasskey",
  check: "checkCreation",
  varial: "connectVarial",
  backup: "addBackup",
} as const;
const first: Record<Deed, SignInStep> = {
  passkey: "ask",
  create: "ask",
  check: "ask",
  varial: "wallet",
  backup: "ask",
  money: "money",
  out: "ask",
};

/** A press for the company that is signed in, and that leaves it signed in when it does not work. */
export const ofOwn = (deed: Deed) => deed === "backup" || deed === "money" || deed === "out";
/** Anything but a SignInFault means that the code behind the button did not load. */
export function sorryFor(error: unknown, deed: Deed): Sorry {
  if (error instanceof SignInFault) {
    const { head, line, next, code, address } = error;
    const install = code === "NO_WALLET";
    const create = install || (code === "CANCELLED" && deed === "passkey");
    return {
      ...{ head, line, next, deed },
      ...(create && { create }),
      ...(install && { install }),
      ...(address && { address }),
    };
  }
  const still = ofOwn(deed) ? "Nothing was changed." : "Nobody was signed in.";
  return {
    head: "This page did not load fully.",
    line: `${still} Check your connection, then try again.`,
    next: "again",
    deed,
  };
}

export function signInFlow({
  load,
  held,
  changed,
  read,
  say,
  know,
}: {
  load(): Promise<SignIn>;
  /** The company that is signed in, as this browser keeps it. */
  held(): Store["wallet"];
  /** Somebody signed in or out, and the dialog is closed: the pages open their company again. */
  changed(how: "in" | "out"): void;
  /** Continue was pressed, so what held() has to be read is read. */
  read(): void;
  /** Speaks a sentence on the page. */
  say(words: string): void;
  /** The person called these passkeys of this company theirs, so a warning about them has been read. */
  know(address: string, passkeys: string[]): void;
}) {
  let state: FlowState = { open: false, view: { at: "ways" }, ways: null, last: null };
  const heard = new Set<() => void>();
  const set = (next: Partial<FlowState>) => {
    state = { ...state, ...next };
    for (const hear of [...heard]) hear();
  };
  const show = (view: View) => set({ view });
  let busy = false;
  /** What the dialog was opened for. A way back leads there. */
  let ways: Extract<View, { at: "ways" }> = { at: "ways" };
  let closedAt = 0;
  /** Signed in since the dialog opened, and the page does not know it yet. */
  let fresh = false;
  /** What a sign-in said is worth reading, and nobody has pressed Continue under it yet, on this page or another. */
  const unread = () => !!held()?.unread;
  /** The company that was signed in when the last press began. */
  let before: string | undefined;
  let asked: Promise<Ways | null> = Promise.resolve(null);
  let waiting: ((signedIn: boolean) => void)[] = [];

  function ask() {
    asked = load()
      .then((nine) => nine.ways())
      .then(
        (ways) => {
          set({ ways });
          return ways;
        },
        () => null,
      );
    return asked;
  }
  function tellPage() {
    fresh = false;
    changed("in");
    say(`Signed in${held()?.name ? ` as ${held()?.name}` : ""}.`);
  }
  const message = () => show({ at: "mine", landed: true });
  /** The company from before is signed in no longer, so no page goes on as it, also while the dialog is still at work. */
  function left() {
    if (!before || held()?.address === before) return;
    before = undefined;
    changed("out");
  }
  function close() {
    if (!state.open) return;
    left();
    // Leaving the name, or the news of a backup, does not skip what has to be read after it.
    if (unread() && (state.view.at === "name" || state.view.at === "backed")) return message();
    set({ open: false });
    closedAt = Date.now();
    const signedIn = fresh;
    if (fresh) tellPage();
    const all = waiting;
    waiting = [];
    for (const done of all) done(signedIn);
  }
  /** After the name: the dialog closes by itself, unless there is something to read first or it was open to be read. */
  function settle() {
    if (unread()) message();
    else if (fresh) close();
    else show({ at: "mine", landed: false });
  }

  async function press(deed: Deed) {
    if (busy) return;
    busy = true;
    before = held()?.address;
    show({ at: "wait", deed, step: first[deed] });
    try {
      const nine = await load();
      if (deed === "money") {
        await nine.testMoney();
        show({ at: "mine", landed: fresh || unread() });
        return;
      }
      if (deed === "out") {
        await nine.signOut();
        fresh = false;
        before = undefined;
        set({ last: null, view: { at: "ways" } });
        changed("out");
        close();
        say("Signed out.");
        return;
      }
      if (deed === "create") {
        // Said before the first prompt: a day that is used up would leave a passkey that opens nothing.
        const ways = await asked;
        if (ways && !ways.create) {
          const [head, line] = ways.why ?? ["Steed cannot make a new company right now.", ""];
          show({ at: "fault", sorry: { head, line, next: "ways", deed } });
          return;
        }
      }
      const last = await nine[calls[deed]]((step) => {
        left();
        show({ at: "wait", deed, step });
      });
      left();
      if (deed === "backup") {
        // The same company goes on with the same passkey, so no page has to open it again.
        set({ last, open: true, view: { at: "backed" } });
        return;
      }
      fresh = true;
      set({ last });
      if (state.open && !last.name) show({ at: "name", saving: false });
      else if (state.open) settle();
      // The dialog was closed while the prompt was open. The sign-in counts all the same, and what has to be read opens
      // the dialog again.
      else if (unread()) set({ open: true, view: { at: "mine", landed: true } });
      else {
        show({ at: "ways" });
        tellPage();
      }
    } catch (error) {
      left();
      show({ at: "fault", sorry: sorryFor(error, deed) });
    } finally {
      busy = false;
    }
  }

  return {
    now: () => state,
    watch(hear: () => void) {
      heard.add(hear);
      return () => void heard.delete(hear);
    },
    /** Answers when the dialog has closed: whether somebody signed in while it was open. */
    open(at: Opening = "ways"): Promise<boolean> {
      // A press that is still on its way is shown again as it stands.
      if (!busy) {
        const own = held() && (unread() || at === "mine");
        ways = at === "new" ? { at: "ways", making: true } : { at: "ways" };
        if (at === "backup" && !unread() && held()?.passkey) show({ at: "backup" });
        else show(own ? { at: "mine", landed: unread() } : ways);
        if (at === "out") void press("out");
        else if (state.view.at === "ways") void ask();
      }
      set({ open: true });
      return new Promise((done) => waiting.push(done));
    },
    close,
    /**
     * For a second after the dialog has closed. The second press of a double press, or a key that is still held down,
     * was meant for the dialog. A button that agrees to something does nothing with it.
     */
    justClosed: () => Date.now() - closedAt < 1000,
    /** Continue: what the sign-in said has been read. */
    done() {
      read();
      close();
    },
    /**
     * The person says that the passkeys on the screen are theirs. others: what the screen showed. It names its company,
     * so what was said of one company never counts for another that has signed in since.
     */
    known({ address, passkeys }: Others) {
      if (!passkeys || held()?.address !== address) return;
      const before = unread();
      know(address, passkeys);
      // Late test money has still to be read.
      if (before && !unread()) close();
    },
    /** What a backup is, before anything is asked. */
    backup: () => show({ at: "backup" }),
    press,
    ask,
    settle,
    /** From a fault or a name back to where it began. */
    back() {
      if (busy) return;
      const deed = state.view.at === "fault" ? state.view.sorry.deed : null;
      if (held() && (fresh || state.view.at === "backup" || (deed && ofOwn(deed))))
        return show({ at: "mine", landed: fresh || unread() });
      show(ways);
      void ask();
    },
    rename: () => show({ at: "name", saving: false }),
    async name(typed: string) {
      if (busy) return;
      const name = typed.trim();
      if (!name) return show({ at: "name", saving: false, fault: "Write a name, or skip this." });
      busy = true;
      show({ at: "name", saving: true });
      try {
        await (await load()).nameCompany(name);
        if (state.last) set({ last: { ...state.last, name } });
        // The page knows this company already, under its address.
        if (!fresh) changed("in");
        if (state.open) settle();
      } catch (error) {
        const { head, line } = sorryFor(error, "money");
        show({ at: "name", saving: false, fault: `${head} ${line}`.trim() });
      } finally {
        busy = false;
      }
    },
    balance: async () => (await load()).balance(),
    others: async () => (await load()).others(),
  };
}

/**
 * Takes a seat of the demo out of the address after a sign-in, and any seat after a sign-out. A seat in the address
 * wins over the company that acts, so the page would go on showing the other company.
 */
export function dropSeat(
  how: "in" | "out",
  place: { pathname: string; search: string; hash: string },
  history: Pick<History, "state" | "replaceState">,
) {
  const query = new URLSearchParams(place.search);
  const seat = query.get("seat");
  if (seat === null || (how === "in" && seat === "9")) return;
  query.delete("seat");
  // A bare word such as "refused" keeps its form.
  const rest = query.toString().replace(/=(?=&|$)/g, "");
  history.replaceState(history.state, "", `${place.pathname}${rest && `?${rest}`}${place.hash}`);
}
