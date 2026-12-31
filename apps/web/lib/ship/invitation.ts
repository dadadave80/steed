// The invitation that this tab has open. A reload keeps it, and so does the sign-in that it asks for. Whoever sits at this
// tab next could accept it. So it goes when the person leaves, and once it is accepted or over.
export const INVITATION_KEY = "steed.invitation";
/** The link of a result page that this tab has open. It needs no company, so it stays when one signs out. */
export const RESULT_KEY = "steed.result";
type Tab = Pick<Storage, "getItem" | "setItem" | "removeItem">;
/** link: what stood after the address, "#token". who: the company it was open for. */
type Open = { link: string; who: string | null };

export function openedIn(tab: () => Tab | undefined, key = INVITATION_KEY) {
  // A browser that keeps nothing still has it until the page goes.
  let now: Open | null | undefined;
  const hearers = new Set<() => void>();
  const write = (next: Open | null) => {
    now = next;
    try {
      if (next) tab()?.setItem(key, next.link + (next.who ? `@${next.who}` : ""));
      else tab()?.removeItem(key);
    } catch {}
  };
  const read = (): Open | null => {
    if (now !== undefined) return now;
    try {
      const [link, who] = (tab()?.getItem(key) ?? "").split("@");
      now = link ? { link, who: who || null } : null;
    } catch {
      now = null;
    }
    return now;
  };
  /** It was accepted, or the server said that it is over. */
  const drop = () => write(null);
  /** The person signed out, another company took the place, or the keys were deleted. An open page drops it too. */
  const leave = () => {
    drop();
    for (const heard of [...hearers]) heard();
  };
  return {
    link: () => read()?.link ?? null,
    /** who: the company that is signed in, or null. */
    keep: (link: string, who: string | null) => write({ link, who }),
    /** A company is signed in. The first one has it, and it is never shown to the next. */
    claim(who: string) {
      const open = read();
      if (!open || open.who === who) return;
      if (open.who) leave();
      else write({ ...open, who });
    },
    drop,
    leave,
    /** Calls back when the person has left. Answers the way to stop. */
    watch(heard: () => void) {
      hearers.add(heard);
      return () => void hearers.delete(heard);
    },
  };
}
export type Opened = Pick<ReturnType<typeof openedIn>, "link" | "keep">;
export const invitation = openedIn(() => globalThis.sessionStorage);
export const resultLink = openedIn(() => globalThis.sessionStorage, RESULT_KEY);
