"use client";
// Signing in over the page: one native dialog, held by the frame. Nothing navigates and the address stays as it is.
import { Check, KeyRound, X } from "lucide-react";
import Link from "next/link";
import {
  createContext,
  type FormEvent,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type Book, browserShelf } from "../../lib/ship/private/book";
import { ON } from "../../lib/ship/private/on";
import {
  ALL_PASSKEYS_LOST,
  BACKUP_OPENS,
  KEEP_LINK_FIRST,
  OLD_NAME,
  STAYS,
} from "../../lib/ship/private/words";
import { type Others, SIGN_IN, type SignInStep, type Ways } from "../../lib/ship/sign-in-types";
import { isSolo, type Store, stored, type Unread, watchStore } from "../../lib/ship/store";
import { TEST_MONEY, xlm } from "../../lib/ship/words";
import { useOnline, useSetUp } from "./companies";
import { HEADLINE, holdFocus, WHO } from "./focus";
import { KeptOrders } from "./forget";
import { type Deed, type Flow, type Opening, ofOwn, type Sorry, type View } from "./sign-in-flow";
import { ThemeChoice } from "./theme-choice";
import { nameOf } from "./ticket";
import { Whole } from "./whole";
import "./sign-in.css";

const Context = createContext<Pick<Flow, "open" | "balance" | "justClosed">>({
  open: async () => false,
  balance: async () => null,
  justClosed: () => false,
});
export const SignInContext = Context.Provider;
/** Opens the sign-in over the page. Answers true when it closes with somebody signed in. */
export const useSignIn = (): ((at?: Opening) => Promise<boolean>) => useContext(Context).open;
export const useBalance = () => useContext(Context).balance;
/** Whether the dialog closed a moment ago, so that a press can still have been meant for it. */
export const useJustClosed = () => useContext(Context).justClosed;

/** One way out of a screen: a link, or the button that opens the sign-in over the page. */
export function WayOut({
  to,
  className,
  children,
}: {
  to: string;
  className?: string;
  children?: ReactNode;
}) {
  const signIn = useSignIn();
  return to === SIGN_IN ? (
    <button type="button" className={className} aria-haspopup="dialog" onClick={() => void signIn()}>
      {children}
    </button>
  ) : (
    <Link className={className} href={to}>
      {children}
    </Link>
  );
}

const heldWallet = () => stored().wallet;
/** The person's own company, as this browser keeps it. null while nobody is signed in, and before the page is ready. */
export const useOwn = (): Store["wallet"] => useSyncExternalStore(watchStore, heldWallet, () => null);
export const calledOwn = ({ name, address }: NonNullable<Store["wallet"]>) =>
  name ?? `${address.slice(0, 4)}…${address.slice(-4)}`;

/** The company's XLM, read from Stellar. No wallet app shows a passkey company's address, so Steed does. */
export function Balance({
  read,
  onRead,
  lead,
}: {
  read(): Promise<bigint | null>;
  onRead?(stroops: bigint | null): void;
  /** Stands before the amount, once there is one. */
  lead?: string;
}) {
  const [stroops, setStroops] = useState<bigint | null>();
  const tell = useRef(onRead);
  tell.current = onRead;
  useEffect(() => {
    let gone = false;
    read()
      .catch(() => null)
      .then((found) => {
        if (gone) return;
        setStroops(found);
        tell.current?.(found);
      });
    return () => {
      gone = true;
    };
  }, [read]);
  return <BalanceWords stroops={stroops} lead={lead} />;
}
export const BalanceWords = ({
  stroops,
  lead,
}: {
  stroops: bigint | null | undefined;
  lead?: string;
}) =>
  stroops === undefined ? (
    lead ? (
      "Reading the balance from Stellar."
    ) : (
      "Reading it from Stellar."
    )
  ) : stroops === null ? (
    "Stellar did not answer, so the balance is not shown."
  ) : (
    <>
      {lead} <b>{xlm(stroops)} XLM</b>
    </>
  );

const lastShipment = () =>
  Object.keys(stored().shipments)
    .filter((id) => !isSolo(id))
    .at(-1) ?? null;
const playsDemo = () => stored().companies.some((c) => c.seat !== 9);

/** The quiet line that starts the demo. last: the shipment this browser started last, when it plays the companies. */
export function Demo({
  plays,
  last,
  online,
  onBegin,
  onGo,
}: {
  plays: boolean;
  last: string | null;
  online: boolean;
  onBegin(): void;
  /** A link was followed, so what lies over the page goes. */
  onGo?(): void;
}) {
  const begin = (words: string) => (
    <button type="button" aria-disabled={!online || undefined} onClick={() => online && onBegin()}>
      {words}
    </button>
  );
  if (!plays) return <>No account? {begin("Try the demo")}</>;
  // The demo's shipper opens both, whoever acts now: another company has no such shipment.
  const carryOn = last ? `/shipments/${encodeURIComponent(last)}?seat=1` : "/board?seat=1";
  return (
    <>
      The demo is under way in this browser.{" "}
      <Link href={carryOn} onClick={onGo}>
        {last ? "Carry on with Order 204" : "Open the demo board"}
      </Link>
      , or {begin("start it again")}.
    </>
  );
}

/** Which button does what, and what each one needs. */
export function WaysView({
  ways,
  making = false,
  able,
  online,
  onPress,
  onAsk,
  children,
}: {
  ways: Ways | null;
  /** The dialog was opened to make a company, so that is the main button. */
  making?: boolean;
  /** Whether this browser has passkeys at all. */
  able: boolean;
  online: boolean;
  onPress(deed: Deed): void;
  onAsk(): void;
  /** The demo's line. */
  children?: ReactNode;
}) {
  const off = !online || undefined;
  const press = (deed: Deed) => () => online && onPress(deed);
  const passkey = able && (ways?.passkey ?? true);
  const why = ways?.why ?? null;
  // What the browser itself cannot do stays the reason, whatever Steed says besides.
  const [head, line] = (able && why) || [
    "This browser cannot use passkeys.",
    "Connect Varial, or start the demo.",
  ];
  const [cannot, instead] =
    ways && !ways.create ? (why ?? ["Steed cannot make a new company right now.", ""]) : [];
  // Said wherever a new company can begin, before the first prompt.
  const before = (
    <p className="hint">
      {!making && "New here? Create a passkey. "}Your device asks three times.{" "}
      <b>If you lose this passkey, nobody can open the company again, not even Steed.</b> Your passkey
      works only at {here()}.
    </p>
  );
  const enter = (
    <button
      key="enter"
      type="button"
      className={making ? "press" : "press main"}
      aria-disabled={off}
      onClick={press("passkey")}
    >
      {!making && <KeyRound aria-hidden="true" />}
      {making ? "I already have a passkey" : "Continue with a passkey"}
    </button>
  );
  const create = ways?.unfinished ? (
    <button
      key="create"
      type="button"
      className={making ? "press main" : "press"}
      aria-disabled={off}
      onClick={press("check")}
    >
      Check on your new company
    </button>
  ) : (
    <button
      key="create"
      type="button"
      className={making ? "press main" : "press"}
      aria-disabled={off || !!cannot || undefined}
      onClick={() => !cannot && press("create")()}
    >
      {making && <KeyRound aria-hidden="true" />}
      Create a passkey
    </button>
  );
  return (
    <>
      {passkey ? (
        <>
          <p className="lead">
            A passkey is your face, your finger or your screen lock. There is no password.
          </p>
          <div className="does">
            {making ? [create, enter] : [enter, create]}
            {ways?.unfinished ? (
              <p className="hint">
                You were making a company here and the answer got lost. This sends nothing.
              </p>
            ) : cannot ? (
              <p className="hint">
                <b>{cannot}</b> {instead}{" "}
                <button type="button" aria-disabled={off} onClick={() => online && onAsk()}>
                  Ask again
                </button>
              </p>
            ) : (
              before
            )}
          </div>
        </>
      ) : (
        <p className="lead">
          <b>{head}</b> {line}
        </p>
      )}
      <div className="other">
        <button
          type="button"
          className={passkey ? "link" : "press main"}
          aria-disabled={off}
          onClick={press("varial")}
        >
          Connect Varial
        </button>
        <p className="varial">
          Needs the Varial browser extension. You sign one message. It moves no money.
        </p>
        <p className="varial-phone">Have a Varial wallet? It works on a computer.</p>
        <p className="demo">{children}</p>
      </div>
    </>
  );
}
/** Browsers tie a passkey to the address it was made at. */
const here = () => (typeof location === "undefined" ? "usesteed.vercel.app" : location.hostname);

const stages: [SignInStep, string][] = [
  ["make", "Make the passkey"],
  ["prove", "Check the passkey"],
  ["build", "Make the company on Stellar"],
  ["enter", "Sign in with the passkey"],
  ["money", "Get test XLM"],
];
/** A backup's five prompts, and Stellar between the last two. The passkey of this browser is asked first and fourth. */
const backing: [SignInStep, string][] = [
  ["enter", "Use the passkey you have"],
  ["make", "Make the new passkey on the other device"],
  ["prove", "Check that the new one works"],
  ["approve", "Approve it with the passkey you have"],
  ["build", "Add it to the company on Stellar"],
  ["open", "Open the company with the new one"],
];
const backupWords: Partial<Record<SignInStep, [string, string]>> = {
  enter: ["Use the passkey you have.", "It shows that this is your company. This is 1 of 5."],
  make: [
    "Make the new passkey.",
    "Choose another phone, another computer or a security key. This is 2 of 5.",
  ],
  prove: ["Use the new passkey.", "The other device asks, to check that it works. This is 3 of 5."],
  approve: [
    "Approve the new passkey.",
    "Use the passkey you have. It lets the new one open the company. This is 4 of 5.",
  ],
  build: [
    "Adding the new passkey.",
    "Stellar takes about 5 seconds. Your device asks once more after it.",
  ],
  open: ["Use the new passkey once more.", "It opens the company. This is 5 of 5."],
};
/** What is going on, and whether the device or Varial is waiting for the person. */
export function waitWords(deed: Deed, step: SignInStep): [string, string] {
  if (deed === "out") return ["Signing out.", "One moment."];
  const backup = deed === "backup" && backupWords[step];
  if (backup) return backup;
  if (step === "make") return ["Make your passkey.", "Your device asks now. This is 1 of 3."];
  if (step === "prove")
    return ["Use your new passkey.", "Your device asks again, to check that it works. This is 2 of 3."];
  if (step === "build")
    return [
      "Making your company.",
      "Stellar takes about 5 seconds. Your device asks once more after it.",
    ];
  if (step === "enter")
    return deed === "create"
      ? ["Use your passkey once more.", "It signs you in. This is 3 of 3."]
      : ["Use your passkey.", "Your device asks now. It signs you in and moves no money."];
  if (deed === "varial" && step === "money")
    return ["Your wallet is new on Testnet.", "It gets test XLM. Then Varial asks you to sign in."];
  if (step === "wallet")
    return ["Look at Varial.", "It shows one message to sign. The message moves no money."];
  if (step === "money") return ["Getting test XLM.", "The Testnet faucet takes a few seconds."];
  return ["One moment.", deed === "check" ? "Asking Stellar for your company." : "Asking Steed."];
}
export function WaitView({ deed, step }: { deed: Deed; step: SignInStep }) {
  const [, line] = waitWords(deed, step);
  const list = deed === "backup" ? backing : stages;
  const at = list.findIndex(([name]) => name === step);
  return (
    <>
      <p className="lead">{line}</p>
      {(deed === "create" || deed === "backup") && (
        <ol className="steps">
          {list.map(([name, words], n) => (
            <li key={name} data-done={n < at || undefined} aria-current={n === at ? "step" : undefined}>
              {n < at ? <Check aria-hidden="true" /> : <i aria-hidden="true" />}
              {words}
              {n < at && <span className="vh">, done</span>}
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

/** A whole address, and a way to copy it. */
function Address({ of }: { of: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <Whole address={of} />{" "}
      <button
        type="button"
        onClick={() =>
          navigator.clipboard?.writeText(of).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        {copied ? "Copied" : "Copy the address"}
      </button>
    </>
  );
}

/** What went wrong, the one button that goes on, and the way back. */
export function FaultView({
  sorry,
  online,
  onPress,
  onBack,
}: {
  sorry: Sorry;
  online: boolean;
  onPress(deed: Deed): void;
  onBack(): void;
}) {
  const { line, next, deed, create, install, address } = sorry;
  const goes: Partial<Record<NonNullable<Sorry["next"]>, [string, Deed]>> = {
    again: ["Try again", deed],
    enter: ["Sign in with the passkey", "passkey"],
    create: ["Create a passkey", "create"],
    check: ["Check again", "check"],
    fund: ["Try the faucet again", "money"],
  };
  const to = next ? goes[next] : undefined;
  // After the last prompt of a backup nobody is signed in, and its button signs in again.
  const own = ofOwn(deed) && next !== "enter";
  return (
    <>
      {line && <p className="lead">{line}</p>}
      {address && (
        <p className="lead">
          <Address of={address} />
        </p>
      )}
      <div className="does">
        {install ? (
          <a className="press main" href="https://varialwallet.com/" target="_blank" rel="noreferrer">
            <span>
              Get Varial<span className="vh"> (opens a new tab)</span>
            </span>
          </a>
        ) : (
          to && (
            <button
              type="button"
              className="press main"
              aria-disabled={!online || undefined}
              onClick={() => online && onPress(to[1])}
            >
              {to[0]}
            </button>
          )
        )}
        {create && (
          <button
            type="button"
            className="press"
            aria-disabled={!online || undefined}
            onClick={() => online && onPress("create")}
          >
            Create a passkey
          </button>
        )}
        <button type="button" className="press" onClick={onBack}>
          {own ? "Back to your company" : "Other ways to sign in"}
        </button>
      </div>
    </>
  );
}

export function NameView({
  address,
  lead,
  saving,
  fault,
  onName,
  onSkip,
}: {
  address: string;
  /** What has just worked, when the name comes right after it. */
  lead?: string;
  saving: boolean;
  fault?: string;
  onName(name: string): void;
  onSkip(): void;
}) {
  const id = useId();
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onName(String(new FormData(event.currentTarget).get("name") ?? ""));
  };
  return (
    <form onSubmit={save} noValidate>
      {lead && <p className="lead">{lead}</p>}
      <div className="entry">
        <label htmlFor={id}>Company name</label>
        <input
          id={id}
          name="name"
          maxLength={60}
          autoComplete="organization"
          placeholder="For example, Alder Vale Medical"
          aria-describedby={`${id}-hint${fault ? ` ${id}-fault` : ""}`}
          aria-invalid={fault ? true : undefined}
        />
        {fault && (
          <p id={`${id}-fault`} role="alert">
            {fault}
          </p>
        )}
        <p id={`${id}-hint`} className="hint">
          The companies you ship with see this name beside your address,{" "}
          {nameOf({ address, name: null })}.
        </p>
      </div>
      <div className="does">
        <button
          type="submit"
          className="press main"
          aria-disabled={saving || undefined}
          aria-busy={saving || undefined}
        >
          {saving && <i className="wait" aria-hidden="true" />}
          {saving ? "Saving the name" : "Save the name"}
        </button>
        <button type="button" className="press" onClick={onSkip}>
          Skip
        </button>
      </div>
    </form>
  );
}

const LOSS = "If you lose this passkey, nobody can open the company again, not even Steed.";
/** What a backup is and what it asks, before the first prompt. */
export function BackupView({
  online,
  onPress,
  onBack,
}: {
  online: boolean;
  onPress(deed: Deed): void;
  onBack(): void;
}) {
  return (
    <>
      <p className="lead">
        <b>{LOSS}</b> A second passkey opens it too.
      </p>
      <p>
        You are asked five times. When your device asks where to keep the new passkey, choose another
        phone, another computer or a security key.
      </p>
      <ol className="steps">
        {backing.map(([name, words]) => (
          <li key={name}>
            <i aria-hidden="true" />
            {words}
          </li>
        ))}
      </ol>
      <p className="note">
        {ON.stops
          ? BACKUP_OPENS
          : "The new passkey can do everything that this one can. Make it only on a device of your own."}
      </p>
      <div className="does">
        <button
          type="button"
          className="press main"
          aria-disabled={!online || undefined}
          onClick={() => online && onPress("backup")}
        >
          Add a passkey on another device
        </button>
        <button type="button" className="press" onClick={onBack}>
          Not now
        </button>
      </div>
    </>
  );
}
export function BackedView({ name, onDone }: { name: string; onDone(): void }) {
  return (
    <>
      <p className="lead">
        Either passkey now opens {name}. This browser goes on with the passkey it had.
      </p>
      <div className="does">
        <button type="button" className="press main" onClick={onDone}>
          Continue
        </button>
      </div>
    </>
  );
}

/**
 * What the company's own view says of other passkeys. now: Stellar's answer to this view, null while there is none. A
 * warning that was not read yet stays whatever Stellar says later.
 */
export function sharedNow(
  { passkey, unread }: NonNullable<Store["wallet"]>,
  now: Pick<Others, "shared"> | null,
) {
  const warns = !!passkey && (now?.shared === true || unread?.shared === true);
  return { warns, unsure: !!passkey && !warns && (now ?? unread)?.shared === null };
}
/** The warning. Only passkeys that Stellar has just listed can be called one's own, and only by how many they are. */
export function OtherPasskeys({ now, onKnow }: { now: Others | null; onKnow(shown: Others): void }) {
  const news = now?.passkeys ? (now.news ?? 0) : 0;
  const several = news > 1;
  return (
    <>
      <b>{several ? `${news} other passkeys` : "Another passkey"} can open this company too.</b> Did you
      add {several ? "all of them" : "it"}? If not, do not send this company any money.{" "}
      {now?.passkeys ? (
        <button type="button" onClick={() => onKnow(now)}>
          Yes, I added {several ? "all of them" : "it"}
        </button>
      ) : now ? (
        "Steed could not read which one it is."
      ) : (
        "Reading which one it is from Stellar."
      )}
    </>
  );
}
/** The faucet fills an account up to this and no further. */
const FULL = 100_000_000_000n;
/** none: say that the company has no test XLM. offer: the button that asks for some. stroops: Stellar's own answer. */
export const moneyNow = (unread: Unread | null | undefined, stroops: bigint | null | undefined) => ({
  none: unread?.late === true && stroops === 0n,
  offer: typeof stroops === "bigint" ? stroops < FULL : unread?.late === true,
});
export function MineView({
  own,
  landed,
  online,
  balance,
  others,
  onPress,
  onName,
  onKnow,
  onBackup,
  onDone,
  book = browserShelf.book(),
}: {
  own: NonNullable<Store["wallet"]>;
  /** What this browser keeps of private orders. A test brings its own. */
  book?: Book;
  landed: boolean;
  online: boolean;
  balance(): Promise<bigint | null>;
  /** Whether another passkey opens the company now: one can have been added since the sign-in. */
  others(): Promise<Others | null>;
  onPress(deed: Deed): void;
  onName(): void;
  /** The other passkeys that the page shows are the person's own. */
  onKnow(others: Others): void;
  onBackup(): void;
  onDone(): void;
}) {
  const [stroops, setStroops] = useState<bigint | null>();
  const [now, setNow] = useState<Others | null>(null);
  const { address } = own;
  useEffect(() => {
    let gone = false;
    others()
      .catch(() => ({ address, shared: null }))
      // Another tab can have signed in as another company by now, and what is said of that one is not said here.
      .then((found) => gone || setNow(found?.address === address ? found : null));
    return () => {
      gone = true;
    };
  }, [others, address]);
  const off = !online || undefined;
  const money = moneyNow(own.unread, stroops);
  const { warns, unsure } = sharedNow(own, now);
  const holds = Object.values(book.taken).some((places) => places.some((p) => p.company === address));
  return (
    <>
      <p className="lead">Signed in with {own.passkey ? "a passkey" : "Varial"}.</p>
      {money.none && (
        <p className="note">
          <b>The Testnet faucet is not answering.</b> Your company is there, with no test XLM yet. You
          can write an order now.
        </p>
      )}
      {warns && (
        <p className="note">
          <OtherPasskeys
            now={now}
            onKnow={(shown) => {
              onKnow(shown);
              setNow({ ...shown, shared: false });
            }}
          />
        </p>
      )}
      {unsure && (
        <p className="note">
          Stellar did not answer, so Steed could not check whether another passkey opens this company.
        </p>
      )}
      {own.passkey && <p className="hint">{ALL_PASSKEYS_LOST}</p>}
      {book.named.includes(address) && <p className="hint">{OLD_NAME}</p>}
      <dl>
        {own.passkey && (
          <div>
            <dt>Balance</dt>
            <dd>
              <Balance read={balance} onRead={setStroops} />
            </dd>
          </div>
        )}
        <div>
          <dt>Address</dt>
          <dd>
            <Address of={own.address} />
          </dd>
        </div>
      </dl>
      <p className="hint">{TEST_MONEY}</p>
      {/* This is the company's menu. Right after a sign-in it only has what has to be read. */}
      {!landed && <ThemeChoice />}
      <p className="note">
        {STAYS}
        {holds && ` ${KEEP_LINK_FIRST}`}
      </p>
      {!landed && <KeptOrders className="hint" said />}
      <div className="does">
        {landed && (
          <button type="button" className="press main" onClick={onDone}>
            Continue
          </button>
        )}
        {own.passkey && money.offer && (
          <button
            type="button"
            className="press"
            aria-disabled={off}
            onClick={() => online && onPress("money")}
          >
            Get test XLM
          </button>
        )}
        {!own.name && (
          <button type="button" className="press" onClick={onName}>
            Name your company
          </button>
        )}
        {own.passkey && !landed && (
          <button type="button" className="press" onClick={onBackup}>
            Add a passkey on another device
          </button>
        )}
        <button
          type="button"
          className="press"
          aria-disabled={off}
          onClick={() => online && onPress("out")}
        >
          Sign out
        </button>
      </div>
    </>
  );
}

/** The headline of what the dialog shows. */
export function headOf(view: View, own: Store["wallet"]): string {
  if (view.at === "wait") return waitWords(view.deed, view.step)[0];
  if (view.at === "fault") return view.sorry.head;
  if (view.at === "name") return "What is your company called?";
  if (view.at === "backup") return "Add a backup passkey";
  if (view.at === "backed") return "Your backup works.";
  if (view.at === "mine" && own) return calledOwn(own);
  return view.at === "ways" && view.making ? "Create your company" : "Sign in";
}

const OFFLINE = "You are offline. Nothing is sent while you are.";
const SETTING_UP =
  "Eight new companies are being set up. This takes about 20 seconds. The plan opens by itself.";
/** onDemo: the demo's plan is open, so the dialog goes and its set-up can be used again. */
export function SignInDialog({ flow, onDemo }: { flow: Flow; onDemo(): void }) {
  const { open, view, ways, last } = useSyncExternalStore(flow.watch, flow.now, flow.now);
  const online = useOnline();
  const own = useOwn();
  const setup = useSetUp(false);
  const plays = useSyncExternalStore(watchStore, playsDemo, () => false);
  const begun = useSyncExternalStore(watchStore, lastShipment, () => null);
  const title = useId();
  const box = useRef<HTMLDialogElement>(null);
  const head = useRef<HTMLHeadingElement>(null);
  const outside = useRef(false);
  /** Who was signed in when the dialog opened, and whether a button of the page, and not of the header, opened it. */
  const came = useRef<{ who?: string; page: boolean }>({ page: false });
  /** The dialog was closed from here, and not by Escape. */
  const ours = useRef(false);
  const working = setup.state !== "idle";
  const shown = view.at === "mine" && !own ? ({ at: "ways" } as Extract<View, { at: "ways" }>) : view;
  const words = working ? "Getting Testnet XLM." : headOf(shown, own);

  useEffect(() => {
    const dialog = box.current;
    if (!dialog || dialog.open === open) return;
    if (open) {
      came.current = {
        who: stored().wallet?.address,
        page: !!document.activeElement?.closest("main"),
      };
      dialog.showModal();
    } else {
      ours.current = true;
      dialog.close();
    }
  }, [open]);
  /**
   * The browser gives the focus back to what opened the dialog. That can be gone: a company took its place, or the page
   * starts anew. After a sign-in from the page the headline has it, and never the button that now does something else.
   */
  function closed() {
    // The browser tells of a close a moment later. By then the dialog can be open again, and must stay so.
    if (ours.current) ours.current = false;
    else flow.close();
    // Escape closes the dialog by itself, also where something has still to be read in it.
    if (flow.now().open) {
      if (!box.current?.open) box.current?.showModal();
      return;
    }
    const { who, page } = came.current;
    const now = stored().wallet?.address;
    const landed = page && !!now && now !== who;
    requestAnimationFrame(() => holdFocus(landed ? HEADLINE : WHO, landed));
  }
  // The focused button goes with the view it was in, so the focus goes to the new headline, or into the name's field.
  const at = `${shown.at}${shown.at === "fault" ? shown.sorry.head : ""}${working}`;
  const before = useRef({ at, open });
  useEffect(() => {
    const last = before.current;
    before.current = { at, open };
    if (open && last.open && last.at !== at)
      (box.current?.querySelector("input") ?? head.current)?.focus({ preventScroll: true });
  }, [at, open]);
  // Back on line: what can be done here is asked again.
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current && open) void flow.ask();
    wasOnline.current = online;
  }, [online, open, flow]);
  const { state } = setup;
  useEffect(() => {
    if (state !== "done") return;
    flow.close();
    onDemo();
  }, [state, flow, onDemo]);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: a press outside is the pointer's way, and Escape is the keyboard's
    <dialog
      ref={box}
      className="window signin"
      aria-labelledby={title}
      // Escape. The page hears of it now and not a moment later, when the button may have been pressed again.
      onCancel={() => {
        ours.current = true;
        flow.close();
      }}
      onClose={closed}
      // Only a press that starts and ends outside counts, so marking text up to the edge closes nothing.
      onPointerDown={(event) => {
        outside.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (outside.current && event.target === event.currentTarget) flow.close();
        outside.current = false;
      }}
    >
      <div className="sheet">
        {(working || shown.at === "wait") && <i className="wait" aria-hidden="true" />}
        <h2 id={title} ref={head} tabIndex={-1}>
          {words}
        </h2>
        {working ? (
          <p className="lead">{SETTING_UP}</p>
        ) : (
          shown.at === "wait" && <WaitView deed={shown.deed} step={shown.step} />
        )}
        {!online && (
          <p className="note" aria-hidden="true">
            {OFFLINE}
          </p>
        )}
        {/* The page's own live region lies under the dialog, where nothing is read aloud. This one is only read aloud. */}
        <p className="vh" role="status">
          {!online
            ? OFFLINE
            : working
              ? SETTING_UP
              : shown.at === "wait"
                ? waitWords(shown.deed, shown.step).join(" ")
                : shown.at === "fault"
                  ? shown.sorry.line
                  : ""}
        </p>
        {!working && shown.at === "ways" && (
          <WaysView
            ways={ways}
            making={shown.making}
            able={typeof window === "undefined" || "PublicKeyCredential" in window}
            online={online}
            onPress={flow.press}
            onAsk={() => void flow.ask()}
          >
            {setup.stopped ? (
              <>
                <b>{setup.stopped[0]}</b> {setup.stopped[1]}{" "}
                <button type="button" onClick={() => online && setup.begin()}>
                  {setup.stopped[2]}
                </button>
              </>
            ) : (
              <Demo plays={plays} last={begun} online={online} onBegin={setup.begin} onGo={flow.close} />
            )}
          </WaysView>
        )}
        {!working && shown.at === "ways" && !shown.making && <KeptOrders className="hint" />}
        {!working && shown.at === "fault" && (
          <FaultView sorry={shown.sorry} online={online} onPress={flow.press} onBack={flow.back} />
        )}
        {!working && shown.at === "name" && (
          <NameView
            address={own?.address ?? last?.seat.signer.address ?? ""}
            lead={
              own && !own.name && last
                ? own.passkey
                  ? "Your passkey works, and your company is on Stellar Testnet."
                  : "Your Varial wallet is connected."
                : undefined
            }
            saving={shown.saving}
            fault={shown.fault}
            onName={(name) => void flow.name(name)}
            onSkip={flow.settle}
          />
        )}
        {!working && shown.at === "mine" && own && (
          <MineView
            key={own.address}
            own={own}
            landed={shown.landed}
            online={online}
            balance={flow.balance}
            others={flow.others}
            onPress={flow.press}
            onName={flow.rename}
            onKnow={flow.known}
            onBackup={flow.backup}
            onDone={flow.done}
          />
        )}
        {!working && shown.at === "backup" && (
          <BackupView online={online} onPress={flow.press} onBack={flow.close} />
        )}
        {!working && shown.at === "backed" && (
          <BackedView name={own ? calledOwn(own) : "your company"} onDone={flow.close} />
        )}
        <button type="button" className="shut" aria-label="Close" onClick={flow.close}>
          <X aria-hidden="true" />
        </button>
      </div>
    </dialog>
  );
}
