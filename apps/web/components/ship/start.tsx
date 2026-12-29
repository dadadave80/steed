"use client";
import { useRouter } from "next/navigation";
import { type FormEvent, useRef, useState } from "react";
import type { Seat } from "../../lib/ship/types";
import { CompanyList, Go, PLAYED, useOnline, useSetUp } from "./companies";
import "./tokens.css";
import "./home.css";

type Wallet =
  | { at: "idle" | "waiting" }
  | { at: "said"; title: string; more: string; faucet?: boolean }
  | { at: "name"; seat: Seat; saving: boolean; fault?: string };

export function Start() {
  const router = useRouter();
  const online = useOnline();
  const setup = useSetUp(false);
  const [wallet, setWallet] = useState<Wallet>({ at: "idle" });
  const busy = useRef(false);
  const working = setup.state !== "idle";
  const { stopped } = setup;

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
      if ((await shipApi(seat).company()).name) return router.push("/board");
      setWallet({ at: "name", seat, saving: false });
    } catch (error) {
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
      <h1>Who are you today?</h1>
      <div className="start-ways">
        <section className="home-slip start-play">
          <h2 role={stopped && !working ? "alert" : undefined}>
            {working ? "Getting Testnet XLM" : stopped ? stopped[0] : "Play every company."}
          </h2>
          <p>
            {working
              ? "Eight new companies are being set up. This can take 10 seconds."
              : stopped
                ? stopped[1]
                : "This browser makes eight Testnet companies and signs in as each one, the same way a real company does. Their keys stay in this browser."}
          </p>
          <Go off={working || !online} onPress={setup.begin}>
            {!online
              ? "Needs a connection"
              : setup.state === "done"
                ? "Opening the plan"
                : working
                  ? "Setting up the companies"
                  : stopped
                    ? stopped[2]
                    : "Start without a wallet"}
          </Go>
        </section>
        {working ? (
          <CompanyList setup={setup} seats={PLAYED} />
        ) : (
          <section className="start-wallet">
            <h2>Sign in as your company.</h2>
            <p>Connect a Stellar wallet and sign one message. It moves no money.</p>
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
            <div className="start-press">
              {wallet.at === "said" && wallet.faucet && (
                <a
                  className="start-second"
                  href="https://lab.stellar.org/account/fund"
                  target="_blank"
                  rel="noreferrer"
                >
                  Get Testnet XLM<span className="sr-only"> (opens a new tab)</span>
                </a>
              )}
              <button
                type="button"
                className="start-second"
                aria-disabled={wallet.at === "waiting" || !online || undefined}
                onClick={() => online && connect()}
              >
                {online ? "Connect a wallet" : "Needs a connection"}
              </button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
