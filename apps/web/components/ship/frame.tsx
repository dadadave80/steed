"use client";

import type { Shipment } from "@steed/sdk/shipment-wire";
import { Menu } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  forAnyone,
  heldSeats,
  isDemo,
  keepActing,
  keepKnown,
  keepRead,
  leftElsewhere,
  namedOnce,
  pageSignedIn,
  screenOf,
  seatInAddress,
  seatShown,
  signedElsewhere,
  whenBack,
  whoActs,
} from "../../lib/ship/acting";
import { invitation, resultLink } from "../../lib/ship/invitation";
import { RELEASE } from "../../lib/ship/release";
import { DELETED_HERE, deletedElsewhere, type Store, stored, watchStore } from "../../lib/ship/store";
import type { Seat } from "../../lib/ship/types";
import { NOT_AUDITED, TEST_MONEY } from "../../lib/ship/words";
import { HEADLINE, holdFocus, keepFocus } from "./focus";
import { Forget, Forgetting } from "./forget";
import { partOf, type Role, SeatChip } from "./seat";
import { SignInContext, SignInDialog } from "./sign-in";
import { dropSeat, type Opening, signInFlow } from "./sign-in-flow";
import { keepTheme } from "./theme";
import { OneLook, ThemeChip, ThemeChoice } from "./theme-choice";
import "./ship.css";

/** What a screen tells the header. seat: null is nobody, and "anyone" is a public page. */
export type Header = {
  seat: Seat | "anyone" | null;
  seats?: Seat[];
  /**
   * The shipment on screen. The seat menu reads from it what each company is and can do. A member's answer holds only its
   * own trips, so there only the member's own row is filled. Pass the shipper's answer to fill every row.
   */
  shipment?: Shipment | null;
  onLook?(n: Seat["n"]): void;
  /** How many things wait under Work and under Arrivals. */
  waiting?: { work?: number; arrivals?: number };
  /** Stellar gave no answer. */
  silent?: boolean;
};
const nobody: Header = { seat: null };
type Frame = { show(header: Header): void; say(text: string): void };
const Context = createContext<Frame>({ show() {}, say() {} });

/** Speaks one sentence in the page's one live region. */
export const useSay = () => useContext(Context).say;
/** A screen calls this on every render. When the screen goes, the header forgets it. */
export function useShipHeader(header: Header) {
  const { show } = useContext(Context);
  useEffect(() => show(header));
  useEffect(() => () => show(nobody), [show]);
}

type Named = { n: number; name: string };
/**
 * The menu. A visitor sees the way in. A company of the demo sees the one list that is its own: the shipper its board,
 * a carrier its work, a stop its arrivals. A person's own company can ship, carry and receive, so it has all three,
 * named by what they are for. The earlier demos are not in the menu: Docs links to them.
 */
export function destinations(company: Named | null): [string, string][] {
  const lists: Record<string, string> = { "/board": "Board", "/work": "Work", "/arrivals": "Arrivals" };
  const own: [string, string][] = !company
    ? []
    : isDemo(company)
      ? [[screenOf(company), lists[screenOf(company)] as string]]
      : [
          ["/board", "Shipping"],
          ["/work", "Carrying"],
          ["/arrivals", "Receiving"],
        ];
  return [
    ...(company && RELEASE === "shipments" ? own : ([["/", "Home"]] as [string, string][])),
    ["/verify", "Check a link"],
    ["/docs", "Docs"],
  ];
}
/** The menu item a path belongs to. A shipment belongs to the list its reader came from. */
export function current(path: string, role: Role | undefined): string {
  const [, root, , , , end] = path.split("/");
  if (root === "board" || root === "orders") return "/board";
  if (["work", "arrivals", "verify", "docs"].includes(root ?? "")) return `/${root}`;
  if (root !== "shipments") return "/";
  if (end === "sign" || end === "report" || role === "stop") return "/arrivals";
  return role === "carrier" ? "/work" : "/board";
}

/**
 * The company a page names in its header when its own screen names none: Home, an invitation, a page for anyone. It is
 * read from this browser's store alone. null: this browser has no company. A page for anyone shows everybody the same,
 * so there only the person's own company counts, and never one that the demo plays.
 */
export function actingHere(
  path: string,
  store: Pick<Store, "companies" | "wallet" | "acting">,
): Named | null {
  if (RELEASE !== "shipments") return null;
  const held = heldSeats(store);
  if (forAnyone(path)) return (store.wallet && held.find((s) => s.n === 9)) ?? null;
  return whoActs(held, 0, store.acting);
}

/**
 * The next press can stay at the foot of the window, over the rest of the page. No browser counts that as hidden, so a
 * field that the keyboard reaches under it is brought up here. A CSS margin does this in Chrome and not in Safari.
 */
function clearOfFoot({ target }: FocusEvent) {
  requestAnimationFrame(() => {
    if (!(target instanceof Element) || !target.matches(":focus-visible") || target.closest("dialog"))
      return;
    // A form inside the page has a foot of its own. One that stands where it belongs lies below the field.
    for (const foot of document.querySelectorAll("main .act")) {
      const [field, over] = [target.getBoundingClientRect(), foot.getBoundingClientRect()];
      const beside = field.right <= over.left || field.left >= over.right;
      const after = foot.compareDocumentPosition(target) === Node.DOCUMENT_POSITION_PRECEDING;
      if (after && !beside && field.bottom > over.top) scrollBy(0, field.bottom - over.top + 32);
    }
  });
}

/** Opens the sign-in over the page. The header has it as long as the person's own company is not signed in. */
function SignInButton({ className, onOpen }: { className?: string; onOpen(): void }) {
  // The one-trip release has no company to sign in as.
  if (RELEASE !== "shipments") return null;
  return (
    <button type="button" className={className} aria-haspopup="dialog" onClick={onOpen}>
      <b>Sign in</b>
    </button>
  );
}
/**
 * Who is shown in the header. header: what the screen names. own: the company of a page that names none. signedIn: the
 * person's own company is signed in in this browser. A demo company beside it is only played, so the way in stays.
 */
export function Chip({
  header: { seat, seats, shipment, onLook },
  own,
  signedIn,
  onOpen,
}: {
  header: Header;
  own: Named | null;
  signedIn: boolean;
  onOpen(at?: Opening): void;
}) {
  const beside = !signedIn && <SignInButton className="seat beside" onOpen={() => onOpen()} />;
  if (seat !== null && seat !== "anyone")
    return (
      <>
        <SeatChip
          seat={seat}
          seats={seats ?? [seat]}
          shipment={shipment}
          onLook={onLook ?? (() => {})}
        />
        {beside}
      </>
    );
  if (seat === "anyone")
    return (
      <>
        <button type="button" className="seat" popoverTarget="ship-anyone">
          <b>Anyone with the link</b>
        </button>
        <div id="ship-anyone" popover="auto" className="pop seats">
          <p className="note">No company is signed in on this page.</p>
        </div>
      </>
    );
  if (!own)
    return (
      <>
        <ThemeChip />
        <SignInButton className="seat" onOpen={() => onOpen()} />
      </>
    );
  if (!isDemo(own))
    return (
      <button
        type="button"
        className="seat"
        aria-haspopup="dialog"
        aria-label={`Signed in, ${own.name}. Your company.`}
        onClick={() => onOpen("mine")}
      >
        <span className="lg own">Signed in</span>
        <b>{own.name}</b>
      </button>
    );
  return (
    <>
      <Link
        className="seat"
        href={screenOf(own)}
        aria-label={`Demo, ${own.name}. Open its ${screenOf(own).slice(1)}.`}
      >
        <span>Demo</span>
        <b>{own.name}</b>
      </Link>
      {beside}
    </>
  );
}
/** Another tab deleted the keys. This page still shows what it had, and nothing that is pressed on it is kept or signed. */
export const Outlived = () => (
  <div className="outlived" role="alert">
    <p>{DELETED_HERE[0]}</p>
    <button type="button" className="press" onClick={() => location.reload()}>
      {DELETED_HERE[1]}
    </button>
  </div>
);
type Kept = Pick<Store, "companies" | "wallet" | "acting">;
const nothing: Kept = { companies: [], wallet: null, acting: null };
const SOURCE = "https://github.com/dadadave80/steed";
// The server draws no layout and says so when it is asked to.
const useEarly = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * apart: the page has the look of the earlier demos. It gets the same header and sign-in, and keeps its look. It names
 * the class that makes the shipments' fonts known, because no layout around it does.
 * lost: the page for an address that is no page. It is built once for all of them, so its header never follows the
 * address, which only the browser knows.
 */
export function ShipFrame(props: { children?: ReactNode; apart?: string; lost?: boolean }) {
  const { children, apart, lost } = props;
  const address = usePathname() ?? "/";
  const path = lost ? "/" : address;
  const [header, setHeader] = useState<Header>(nobody);
  const [said, setSaid] = useState({ n: 0, text: "" });
  /** The keys and the orders of this browser are being deleted, in the place of the page. */
  const [forgets, setForgets] = useState(false);
  const [forget] = useState(() => () => {
    signIn.shut();
    setForgets(true);
  });
  // The server does not know the seat, so the chip stays out of sight until the page does.
  const [ready, setReady] = useState(false);
  const store = useSyncExternalStore<Kept>(watchStore, stored, () => nothing);
  const old = useSyncExternalStore(watchStore, deletedElsewhere, () => false);
  const [frame] = useState<Frame>(() => {
    const named = namedOnce();
    return {
      show(next) {
        // At a pickup the seat in the address wins over the company the trip screen names.
        const seat = seatShown(next.seat, next.shipment, location.pathname, location.search, stored());
        setHeader(seat === next.seat ? next : { ...next, seat });
        // The company a screen shows is the one that acts from here on, on every other screen too.
        named(seat !== null && seat !== "anyone" ? seat.n : null);
      },
      say: (text) => setSaid((last) => ({ n: last.n + 1, text })),
    };
  });
  useEffect(() => setReady(true), []);
  // The script in the page did this before the first paint. A page the browser came to by itself has no script.
  useEarly(keepTheme, []);
  useEffect(() => {
    const elsewhere = (event: StorageEvent) => {
      if (leftElsewhere(event)) invitation.leave();
      if (deletedElsewhere()) resultLink.leave();
      if (signedElsewhere(event)) pageSignedIn();
    };
    window.addEventListener("storage", elsewhere);
    const cameBack = whenBack(stored, () => location.reload());
    return () => {
      cameBack();
      window.removeEventListener("storage", elsewhere);
    };
  }, []);
  // An invitation is open for the company that is signed in, and for no other one after it.
  const holder = store.wallet?.address;
  useEffect(() => {
    if (holder) invitation.claim(holder);
  }, [holder]);
  // The dialog is one for every screen, so a sign-in goes on while the page under it changes. Its code comes with the
  // page, and what signs comes with the first opening.
  const [flow] = useState(() =>
    signInFlow({
      load: () => import("../../lib/ship/sign-in").then(({ seatNine }) => seatNine),
      held: () => stored().wallet,
      changed(how) {
        dropSeat(how, location, history);
        pageSignedIn();
      },
      read: keepRead,
      know: keepKnown,
      say: (text) => frame.say(text),
    }),
  );
  const [signIn] = useState(() => ({
    balance: flow.balance,
    justClosed: flow.justClosed,
    shut: () => flow.close(),
    open(at?: Opening) {
      // Safari gives no focus to a button that is pressed. The dialog gives the focus back to what had it.
      const pressed = window.event?.target;
      if (pressed instanceof Element)
        pressed.closest<HTMLElement>("button, a")?.focus({ preventScroll: true });
      setUsed((was) => was || 1);
      return flow.open(at);
    },
  }));
  /** 0 until the dialog is first opened. A demo that was started from it makes it anew. */
  const [used, setUsed] = useState(0);
  const again = useCallback(() => setUsed((was) => was + 1), []);
  // What the last sign-in said and nobody has read yet opens again, also after a reload.
  useEffect(() => {
    if (stored().wallet?.unread) void signIn.open("mine");
  }, [signIn]);
  useEffect(() => {
    document.addEventListener("focusin", clearOfFoot);
    return () => document.removeEventListener("focusin", clearOfFoot);
  }, []);
  useEffect(() => keepFocus(), []);
  // A new page starts at its headline, also for who does not see it. The browser does this only for a page of its own.
  const last = useRef(path);
  useEffect(() => {
    if (last.current !== path) holdFocus(HEADLINE);
    last.current = path;
  }, [path]);
  // A seat in an address becomes the acting company on every screen, also on the ones that read no seat themselves.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the address is read again on every new path
  useEffect(() => {
    const asked = seatInAddress(location.pathname, location.search, stored());
    if (asked) keepActing(asked.n as Seat["n"]);
  }, [path]);
  const menu = useRef<HTMLDivElement>(null);
  const { seat, shipment, waiting, silent } = header;
  const company = seat !== null && seat !== "anyone" ? seat : null;
  const own = ready ? actingHere(path, store) : null;
  const at = current(path, company && shipment ? partOf(shipment, company).role : undefined);
  const count: Record<string, number | undefined> = {
    "/work": waiting?.work,
    "/arrivals": waiting?.arrivals,
  };
  const links = destinations(company ?? (seat === null ? own : null)).map(([to, label]) => (
    <Link
      key={to}
      href={to}
      aria-current={!lost && to === at ? (to === path ? "page" : "true") : undefined}
      onClick={() => menu.current?.hidePopover()}
    >
      {label}
      {count[to] ? (
        <sup>
          {count[to]}
          <span className="vh"> waiting</span>
        </sup>
      ) : null}
    </Link>
  ));
  const top = (
    <>
      <header className="top" id="ship-top">
        <Link className="home" href="/" aria-label="Steed, home">
          {/* biome-ignore lint/performance/noImgElement: a drawing of 600 bytes needs no other size */}
          <img src="/icon.svg" alt="" width="32" height="32" />
          <span>Steed</span>
        </Link>
        <p className="network" data-silent={silent || undefined}>
          {silent ? "Stellar is not answering" : "Stellar Testnet"}
        </p>
        <nav className="bar" aria-label="Main">
          {links}
        </nav>
        <div className="chip" data-ready={ready || undefined}>
          <Chip
            header={header}
            own={own}
            signedIn={!!store.wallet}
            onOpen={(at) => void signIn.open(at)}
          />
        </div>
        <button
          type="button"
          className="menu chip-press round"
          popoverTarget="ship-menu"
          aria-label="Menu"
        >
          <Menu aria-hidden="true" />
        </button>
        <div id="ship-menu" ref={menu} popover="auto" className="pop">
          <nav aria-label="Menu">{links}</nav>
          {/* The header of a phone has no room for it beside the name of a company of the demo. */}
          {!store.wallet && (
            <SignInButton
              className="into"
              onOpen={() => {
                menu.current?.hidePopover();
                void signIn.open();
              }}
            />
          )}
          <ThemeChoice />
        </div>
      </header>
      {old && <Outlived />}
    </>
  );
  const over = (
    <>
      <div className="vh" role="status">
        <span key={said.n}>{said.text}</span>
      </div>
      {used > 0 && <SignInDialog key={used} flow={flow} onDemo={again} />}
    </>
  );
  return (
    <Context value={frame}>
      <Forget value={forget}>
        <SignInContext value={signIn}>
          <OneLook value={apart !== undefined}>
            {apart === undefined ? top : <div className={`ship over ${apart}`}>{top}</div>}
            <main id="main">
              {!forgets ? (
                children
              ) : apart === undefined ? (
                <Forgetting />
              ) : (
                <div className={`ship ${apart}`}>
                  <Forgetting />
                </div>
              )}
            </main>
            {apart === undefined && (
              <footer className="ship-foot">
                <div>
                  <p>{TEST_MONEY}</p>
                  <p>{NOT_AUDITED}</p>
                  <nav aria-label="More">
                    <Link className="link" href="/verify">
                      Check a link
                    </Link>
                    <Link className="link" href="/docs">
                      Docs
                    </Link>
                    <a className="link" href={SOURCE}>
                      Source on GitHub
                    </a>
                  </nav>
                </div>
                <ThemeChoice />
              </footer>
            )}
            {apart === undefined ? over : <div className={`ship over ${apart}`}>{over}</div>}
          </OneLook>
        </SignInContext>
      </Forget>
    </Context>
  );
}
