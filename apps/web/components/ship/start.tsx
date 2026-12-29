"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useRef, useState, useSyncExternalStore } from "react";
import { afterSignIn, keepActing } from "../../lib/ship/acting";
import { type Store, stored, watchStore } from "../../lib/ship/store";
import type { Seat } from "../../lib/ship/types";
import { useInteractive } from "../parts";
import { CompanyList, PLAYED, useOnline, useSetUp } from "./companies";
import { lastHeld } from "./home";
import "./tokens.css";
import "./home.css";

type Wallet =
  | { at: "idle" | "waiting" }
  | { at: "said"; title: string; more: string; faucet?: boolean }
  | { at: "name"; seat: Seat; saving: boolean; fault?: string };

/**
 * The small way into the demo under the sign-in. It starts the same set-up as Home. last: the shipment this browser
 * started last, when it already plays the companies.
 */
export function Demo({
  plays,
  last,
  online,
  onBegin,
}: {
  plays: boolean;
  last: string | null;
  online: boolean;
  onBegin(): void;
}) {
  const begin = (words: string) => (
    <button type="button" aria-disabled={!online || undefined} onClick={() => online && onBegin()}>
      {words}
    </button>
  );
  if (!plays)
    return (
      <p className="home-fine start-demo">
        No wallet? {begin("Ship Order 204 in the demo.")} You play all eight companies.
      </p>
    );
  // The demo's shipper opens both, whoever acts now: a wallet or a carrier has no such shipment.
  const carryOn = last ? `/shipments/${encodeURIComponent(last)}?seat=1` : "/board?seat=1";
  return (
    <p className="home-fine start-demo">
      The demo is under way in this browser.{" "}
      <Link href={carryOn}>{last ? "Carry on with Order 204" : "Open the demo board"}</Link>, or{" "}
      {begin("start again")}. Starting again makes a new shipment with the same companies, or goes on
      with the last one if nothing was locked yet. Every key stays in this browser.
    </p>
  );
}

/**
 * The buttons of the sign-in. A wallet that is signed in already is told so and goes to its own board. Connecting stays
 * possible, as the second way. off: a press would do nothing now.
 */
export function Press({
  wallet,
  off,
  online,
  faucet,
  onConnect,
}: {
  wallet: Store["wallet"];
  off: boolean;
  online: boolean;
  faucet: boolean;
  onConnect(): void;
}) {
  const name = wallet && (wallet.name ?? `${wallet.address.slice(0, 4)}…${wallet.address.slice(-4)}`);
  return (
    <>
      {name && (
        <p>
          <b>You are signed in as {name}.</b>
        </p>
      )}
      <div className="start-press">
        {name && (
          <Link className="start-second start-first" href="/board?seat=9">
            Go to your board
          </Link>
        )}
        <button
          type="button"
          className={name ? "start-second" : "start-second start-first"}
          aria-disabled={off || !online || undefined}
          onClick={() => online && onConnect()}
        >
          {online ? "Connect Varial" : "Needs a connection"}
        </button>
        {faucet && (
          <a
            className="start-second"
            href="https://lab.stellar.org/account/fund"
            target="_blank"
            rel="noreferrer"
          >
            Get Testnet XLM<span className="sr-only"> (opens a new tab)</span>
          </a>
        )}
      </div>
    </>
  );
}

const plays = () => stored().companies.some((c) => c.seat !== 9);
const walletHeld = () => stored().wallet;
export function Start() {
  const router = useRouter();
  const online = useOnline();
  const setup = useSetUp(false);
  const [wallet, setWallet] = useState<Wallet>({ at: "idle" });
  const busy = useRef(false);
  const working = setup.state !== "idle";
  const { stopped } = setup;
  // The server does not know this browser's companies, so the line about the demo stays out of sight until the page does.
  const ready = useInteractive();
  const playing = useSyncExternalStore(watchStore, plays, () => false);
  const last = useSyncExternalStore(
    watchStore,
    () => lastHeld(false),
    () => null,
  );
  const signed = useSyncExternalStore(watchStore, walletHeld, () => null);

  async function connect() {
    if (busy.current || working) return;
    busy.current = true;
    setWallet({ at: "waiting" });
    let connecting = true;
    try {
      const [{ connectWallet, walletSeat }, { onTestnet }, { shipApi, signIn }] = await Promise.all([
        import("../../lib/ship/wallet"),
        import("../../lib/ship/setup"),
        import("../../lib/ship/client"),
      ]);
      const address = await connectWallet();
      connecting = false;
      if (!(await onTestnet(address).catch(() => true))) {
        setWallet({
          at: "said",
          title: "This address is not on Testnet yet.",
          more: "An account must exist before it can be paid.",
          faucet: true,
        });
        return;
      }
      const seat = walletSeat(address, null);
      await signIn(seat);
      // From here on the wallet's own company acts on every screen, and never a company of the demo.
      keepActing(9, { address, name: null });
      const { name } = await shipApi(seat).company();
      keepActing(9, { address, name: name || null });
      if (name) return router.push("/board");
      setWallet({ at: "name", seat, saving: false });
    } catch (error) {
      // A sign-in that Steed refused leaves nobody in the wallet's seat. Silence and a closed wallet change nothing.
      if (!connecting) afterSignIn(error);
      const [{ walletWords }, { faultWords }] = await Promise.all([
        import("../../lib/ship/wallet"),
        import("../../lib/ship/client"),
      ]);
      const [title, more] = walletWords(error, connecting) ?? faultWords(error);
      setWallet({ at: "said", title, more });
    } finally {
      busy.current = false;
    }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (wallet.at !== "name" || wallet.saving) return;
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    if (!name) return setWallet({ ...wallet, fault: "Write a name, or skip this." });
    setWallet({ ...wallet, saving: true, fault: undefined });
    const { faultWords, shipApi } = await import("../../lib/ship/client");
    try {
      await shipApi(wallet.seat).nameCompany(name);
      keepActing(9, { address: wallet.seat.signer.address, name });
      router.push("/board");
    } catch (error) {
      setWallet({ ...wallet, saving: false, fault: faultWords(error)[0] });
    }
  }

  if (wallet.at === "name")
    return (
      <div className="home start">
        <h1>What is your company called?</h1>
        <form className="start-name" onSubmit={save}>
          <label htmlFor="company-name">Company name</label>
          <input
            id="company-name"
            name="name"
            maxLength={60}
            autoComplete="organization"
            aria-describedby="company-hint"
            aria-invalid={wallet.fault ? true : undefined}
            // biome-ignore lint/a11y/noAutofocus: the field is the one thing on this screen, and a press led here
            autoFocus
          />
          <p id="company-hint">
            This is what you say about yourself. Your address is always shown beside it.
          </p>
          <p className="start-address">{wallet.seat.signer.address}</p>
          {wallet.fault && <p role="alert">{wallet.fault}</p>}
          <div>
            <button type="submit" className="start-second" aria-disabled={wallet.saving || undefined}>
              {wallet.saving ? "Saving the name" : "Save the name"}
            </button>
            <button type="button" className="start-skip" onClick={() => router.push("/board")}>
              Skip
            </button>
          </div>
        </form>
      </div>
    );
  return (
    <div className="home start">
      <h1>Sign in with your wallet.</h1>
      <div className="start-ways">
        <section className="start-wallet" aria-label="Sign in">
          <p>
            Steed works with one wallet, the Varial browser extension. Connect it and sign one message.
            It moves no money.
          </p>
          <p>
            You get your own company and your own board. From there you write an order and invite your
            carriers and stops.
          </p>
          <div role="status">
            {wallet.at === "waiting" && (
              <p>
                <b>Waiting for your wallet.</b> It will show one message to sign. The message moves no
                money.
              </p>
            )}
            {wallet.at === "said" && (
              <p>
                <b>{wallet.title}</b> {wallet.more}
              </p>
            )}
          </div>
          <Press
            wallet={ready ? signed : null}
            off={wallet.at === "waiting" || working}
            online={online}
            faucet={wallet.at === "said" && !!wallet.faucet}
            onConnect={connect}
          />
          <div className="start-play" data-ready={ready || undefined}>
            {working ? (
              <p className="home-fine start-demo" role="status">
                <b>Getting Testnet XLM.</b> Eight new companies are being set up. This can take 10
                seconds.
              </p>
            ) : stopped ? (
              <p className="home-fine start-demo" role="alert">
                <b>{stopped[0]}</b> {stopped[1]}{" "}
                <button type="button" onClick={() => online && setup.begin()}>
                  {stopped[2]}
                </button>
              </p>
            ) : (
              <Demo plays={playing} last={last} online={online} onBegin={setup.begin} />
            )}
          </div>
        </section>
        {working && <CompanyList setup={setup} seats={PLAYED} />}
      </div>
    </div>
  );
}
