"use client";

// Deleting what this browser keeps: the keys of its companies, and every private order that it wrote or opened.
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { heldSeats, isDemo } from "../../lib/ship/acting";
import { browserShelf } from "../../lib/ship/private/book";
import { FORGETS, NOT_DELETED, STAYS } from "../../lib/ship/private/words";
import type { Session } from "../../lib/ship/session";
import { forget, stored } from "../../lib/ship/store";
import type { Seat } from "../../lib/ship/types";

const EVERY_SEAT: Seat["n"][] = [1, 2, 3, 4, 5, 6, 7, 8, 9];

/** The frame gives this to every page. A call takes the page away and deletes. */
export const Forget = createContext<() => void>(() => {});

/** What the deletion asks first, and what its button says. seats: the companies that this browser can act as. */
export function forgetWords(
  seats: readonly { n: number; name: string }[],
  wallet: { passkey?: unknown } | null,
) {
  const demo = seats.some(isDemo);
  // The person's own company, where the key that signs for it is in this browser and nowhere else.
  const here = seats.some((seat) => !isDemo(seat)) && !wallet;
  const own = wallet
    ? `This signs your company out here. ${
        wallet.passkey
          ? "Your passkey stays on your device and opens the company again."
          : "Your wallet keeps its own key."
      }`
    : "";
  const keys =
    demo || here
      ? `This deletes ${wallet ? "the keys of the demo's companies" : "their keys"}. Money still locked can come back to the shipper's address after its deadline.`
      : "";
  return {
    ask: wallet || !seats.length ? "Delete the orders kept here" : "Forget these companies",
    press: wallet || !seats.length ? "Delete them now" : "Forget them now",
    words: [own, keys, own || keys ? FORGETS : FORGETS.replace("This also deletes", "This deletes")]
      .filter(Boolean)
      .join(" "),
  };
}

/** Whether this browser keeps the text or the key of any order. */
export const keepsOrders = (book = browserShelf.book()) =>
  !!Object.keys(book.written).length ||
  !!Object.keys(book.taken).length ||
  !!Object.keys(stored().shipments).length;

/**
 * said: the page above has said it. Says that orders stay readable here, and deletes them after a second press. It is there when nobody is signed in too:
 * the next person at this computer could read them. Nothing, where nothing is kept.
 */
export function KeptOrders({ className, said = false }: { className?: string; said?: boolean }) {
  const go = useContext(Forget);
  const [kept, setKept] = useState(false);
  const [sure, setSure] = useState(false);
  useEffect(() => setKept(keepsOrders()), []);
  if (!kept) return null;
  const { ask, press, words } = forgetWords(heldSeats(stored()), stored().wallet);
  return (
    <div className={className} role={sure ? "alert" : undefined}>
      {(sure || !said) && <p>{sure ? words : STAYS}</p>}
      <p className="ways">
        <button type="button" className="link" onClick={sure ? go : () => setSure(true)}>
          {sure ? press : ask}
        </button>
        {sure && (
          <button type="button" className="link" onClick={() => setSure(false)}>
            Keep them
          </button>
        )}
      </p>
    </div>
  );
}

/**
 * Closes the page's client, signs all nine seats out, and deletes the keys once all of them are. The page's own list
 * of companies can be old, so it only gives the names, and one last item stands for any seat it does not know. Answers
 * the ones that may still be signed in, and then nothing is deleted. "kept": every one is signed out, and the browser
 * would not let something go, so nothing may be called deleted.
 */
export async function leave(
  {
    seats,
    close,
    signOut,
  }: Pick<Session, "close" | "signOut"> & { seats: readonly { n: number; name: string }[] },
  wipe: () => boolean = forget,
): Promise<string[] | "kept"> {
  close();
  const open = new Set<number>();
  await Promise.all(EVERY_SEAT.map((n) => signOut(n).catch(() => open.add(n))));
  const left = seats.flatMap((seat) => (open.delete(seat.n) ? [seat.name] : []));
  if (open.size) left.push("any other company signed in here");
  return !left.length && !wipe() ? "kept" : left;
}

/** The client of this page is closed, so a link has to load its page anew and not only show it. */
export function afresh(press: MouseEvent, go: (href: string) => void) {
  const link = (press.target as Element | null)?.closest<HTMLAnchorElement>("a[href]");
  const elsewhere = press.button || press.metaKey || press.ctrlKey || press.shiftKey || press.altKey;
  if (!link || link.target || elsewhere) return;
  press.preventDefault();
  go(link.href);
}

/** left: undefined while the server is being asked. */
export function ForgetView({
  left,
  onRetry,
  onDelete,
  onKeep,
}: {
  left: string[] | "kept" | undefined;
  onRetry(): void;
  onDelete(): void;
  onKeep(): void;
}) {
  return (
    <div className="notice" aria-busy={!left}>
      <div role="status">
        {left === "kept" ? (
          <>
            <h1>{NOT_DELETED[0]}</h1>
            <p>{NOT_DELETED[1]}</p>
          </>
        ) : left ? (
          <>
            <h1>Not every company is signed out.</h1>
            <p>
              Steed did not confirm it for {left.join(", ")}. Nothing was deleted. The keys are still in
              this browser.
            </p>
            <p>If you delete the keys now, a sign-in that is still open ends within an hour.</p>
          </>
        ) : (
          <h1>Signing your companies out.</h1>
        )}
      </div>
      {left && (
        <div className="ways">
          {/* After a refused removal everyone is signed out, or was not asked to be. Only the deleting is left. */}
          <button type="button" className="press main" onClick={left === "kept" ? onDelete : onRetry}>
            Try again
          </button>
          {left !== "kept" && (
            <>
              <button type="button" className="press" onClick={onDelete}>
                Delete the keys anyway
              </button>
              <button type="button" className="press" onClick={onKeep}>
                Keep them
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** What signs the companies out. Without its code nobody can be signed out, and then nothing is deleted. */
async function ground(): Promise<Pick<Session, "close" | "signOut">> {
  try {
    // Only a fake build loads the fake. The test is written out here so every other build drops the import.
    if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1") {
      const [fake, { fakeSession }] = await Promise.all([
        import("../../lib/ship/fake"),
        import("../../lib/ship/session"),
      ]);
      return await fakeSession(fake, "stop", 0);
    }
    return await import("../../lib/ship/client");
  } catch {
    return { close() {}, signOut: () => Promise.reject() };
  }
}

/**
 * Takes the place of the page, so that none of its reads signs a company in again, and deletes the keys and the orders
 * of this browser. It starts from the menu of any page.
 */
export function Forgetting() {
  const [left, setLeft] = useState<string[] | "kept">();
  const home = () => location.assign("/");
  const run = useCallback(async () => {
    setLeft(undefined);
    const still = await leave({ ...(await ground()), seats: heldSeats(stored()) });
    if (still === "kept" || still.length) setLeft(still);
    else location.assign("/");
  }, []);
  useEffect(() => {
    run();
  }, [run]);
  useEffect(() => {
    const here = location.href;
    const press = (event: MouseEvent) => afresh(event, (href) => location.assign(href));
    addEventListener("click", press, true);
    return () => {
      removeEventListener("click", press, true);
      // The back button showed another page in this same document.
      if (location.href !== here) location.reload();
    };
  }, []);
  return (
    <ForgetView
      left={left}
      onRetry={run}
      onDelete={() => {
        if (forget()) home();
        else setLeft("kept");
      }}
      // A fresh page signs the companies in again by itself.
      onKeep={() => location.reload()}
    />
  );
}
