import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, firefox, type Locator, type Page, webkit } from "@playwright/test";
import { readPart, resultSecret } from "@steed/sdk/private";
import type { Outcome } from "@steed/sdk/private-wire";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { Address, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { GROUND } from "../../../apps/web/components/ship/theme";
import { loggerKey } from "../../../apps/web/lib/ship/agreed";
import { FAKE_KEY, fakeSigner, storedWorld } from "../../../apps/web/lib/ship/fake";
import { ON } from "../../../apps/web/lib/ship/private/on";
import {
  CARRIER_PUBLIC,
  CLOSED,
  FINGERPRINT,
  FORGETS,
  KEPT_HERE,
  NOT_DELETED,
  OLD_ORDER,
  ONE_LINK,
  RESULT,
  SHARE,
  STAYS,
  STOP_PUBLIC,
  WHO_READS,
  whyUsual,
} from "../../../apps/web/lib/ship/private/words";
import { EXAMPLE_RECEIPT, RELEASE } from "../../../apps/web/lib/ship/release";
import { PLAY, SEATS, STOPS, TRIPS } from "../../../apps/web/lib/ship/sample";
import { DELETED_HERE } from "../../../apps/web/lib/ship/store";
import { STATE_WORDS, sealWords, xlm } from "../../../apps/web/lib/ship/words";
import { TESTNET } from "../../../packages/accounts/src/protocol";
import { openResult } from "./result";
import { copied, covered, overclaimed, unsaid } from "./says";
import { filesWith, readBuild, type Site, withSite } from "./serve";

type Money = { toLock: string; locked: string; carriers: string; back: string };
/**
 * One press of a route: the screen it is on, the button, and the money line before it. own: the screen is a carrier's,
 * so the line is that carrier's own money.
 */
type Step = { screen: string; button: string; money: Money; own?: boolean };
type Way = {
  size?: [number, number];
  touch?: boolean;
  keyboard?: boolean;
  still?: boolean;
  /** Loads the page again after every press. */
  reload?: boolean;
};

const usage =
  "Usage: bun --no-env-file scripts/quality/ship/index.ts --fake | --testnet [--solo] | --build [--webkit | --firefox] [--shots <folder>]";
const LIES = ["Change the answer", "Swap the readings"];
const CHEAT = [...LIES, "Settle with the real proof"];
const NEXT = "Go to the next step";
const money = (locked: number, carriers: number, back = 0, toLock = 0): Money => ({
  toLock: String(toLock),
  locked: String(locked),
  carriers: String(carriers),
  back: String(back),
});
/** One trip alone, with the box opened. */
const SOLO: Step[] = (
  [
    ["Lock 80 XLM", money(0, 0, 0, 80)],
    ["Sign the pickup", money(80, 0)],
    ["Open the box", money(70, 10)],
    ["Sign for the box", money(70, 10)],
    ["Change the answer", money(20, 60)],
    ["Swap the readings", money(20, 60)],
    ["Settle with the real proof", money(20, 60)],
    ["Open the receipt", money(0, 60, 20)],
  ] as const
).map(([button, money]) => ({
  screen: "/waybill",
  button,
  money,
  own: button === "Open the box" || CHEAT.includes(button),
}));

const failures: string[] = [];
const started = Date.now();
const said = (words: string) =>
  console.info(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s  ${words}`);
const reason = (error: unknown) =>
  (error instanceof Error ? error.message : String(error))
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Playwright colours its messages
    .replace(/\u001b\[\d+m/g, "")
    .split("\n")
    .filter((line) => line.trim())
    .slice(0, 6)
    .join(" / ");
let shots: string | undefined;

/**
 * What a screen may not lose, whatever it looks like: what a person has to know before a signature, and what Steed
 * cannot promise. A screen that is drawn anew adds its own row here.
 */
const SAYS = {
  Home: [
    "The demo needs no account. Test money only.",
    "Example: Order 204, 400 vaccine doses, 2 to 8 °C.",
    "Proven sealed and cold. Proven opened or out of range. No proof filed.",
    "A proof covers the record, not the box.",
    "Trips, seals and loggers are simulated.",
    "The contract is unaudited.",
    "No customer has been interviewed.",
    "Map data: U.S. Geological Survey.",
  ],
  "every page's foot": [
    "Test money. It has no value and stays in this company. Stellar can reset the test network, and then old shipments are gone.",
    "The contract is not audited. The proving key is a test key.",
  ],
  "making a company": [
    "Your device asks three times.",
    "If you lose this passkey, nobody can open the company again, not even Steed.",
    "Your passkey works only at",
  ],
  "a company with no order": [
    "Each carrier and each stop accepts by its own link. Then you lock each trip's money with your own key.",
    "The demo plays Order 204 with eight companies that this browser makes. Yours stays as it is.",
  ],
  "a new order": [
    "It travels sealed, at 2 to 8 °C. Each carrier proves that for its own trip.",
    WHO_READS,
    FINGERPRINT,
  ],
  "a new route": [
    "The first prices and times are only a start. Change them before you invite anybody.",
    "Lock and invite from this browser. If you clear it, money still comes back, but this order cannot be locked.",
    "Nothing is locked and nobody is asked yet.",
    "Every stop signs for the box.",
    KEPT_HERE,
  ],
  // The pretend company keeps no passkey, so what a lost passkey takes is not said of it here.
  "the company's window": [STAYS],
  "inviting the companies": [
    "Send each company its own link. Every company must accept before you can lock.",
    ONE_LINK,
    "Both companies sign the pickup. On two devices, one signs and sends the other a link.",
    "Nobody can stop a trip after its pickup. If its box is not signed for in time, the money for the delivery and the bonus comes back.",
    "Lock and invite from this browser. If you clear it, money still comes back, but this order cannot be locked.",
  ],
  "an invitation to carry": [
    CARRIER_PUBLIC,
    "This money is not locked yet. You will see it locked before you move.",
    "decides whether your delivery is paid.",
    "Simulated logger.",
    "so it could forge this trip’s record too.",
    "This name is what they call themselves. Check the address.",
    "Both companies sign the pickup. On two devices, one signs and sends the other a link.",
  ],
  "an invitation to be a stop": [
    // The company that is signed in there sent the order itself.
    ON.stops ? whyUsual.shipper : STOP_PUBLIC,
    "Your signature pays the carrier. A report you sign moves no money.",
    "This name is what they call themselves. Check the address.",
  ],
  "check and lock": [
    "Check the names and addresses above.",
    "No price, company or deadline can change after that.",
    "Until its pickup you can take a trip's money back.",
    "Nobody can stop a trip after its pickup. If its box is not signed for in time, the money for the delivery and the bonus comes back.",
    "Lock and invite from this browser. If you clear it, money still comes back, but this order cannot be locked.",
  ],
  "one approval": [
    "Check it here before you sign:",
    "and no other trip",
    "The key that may prove this trip.",
    "The logger is simulated.",
    "Not in the signature, but fixed in the contract: money that is not earned can only go back to you. The contract is not audited.",
    "Until the pickup you can take it back.",
  ],
  "taking a trip back": [
    "Nobody has picked up the box yet, so you can still take the money back.",
    "Take the money back first, then plan the trip again. The other way round, two carriers would have your money waiting for the same trip.",
    "All of it goes back to you, and to nobody else.",
    "After that anybody can send it back to you.",
  ],
  "a trip": [
    "The seal and the logger are simulated. The shipper made the logger's key, so on this test the proof shows how the rule works, not what happened to a real box.",
  ],
  "a trip, to its shipper": [
    "Nobody can stop this trip after the pickup. If the box is not signed for by",
  ],
  "a trip on the road": [
    "The simulated logger runs until the stop signs, also when this page is closed.",
  ],
  "signing for the box": [
    "Is the seal broken? Say so here, then sign. Your signature says the box arrived.",
    "Signing says you have the box. It pays",
    "XLM at once and says nothing about what is inside.",
    "Steed does not check what is in the box.",
    "This box is simulated. A real stop signs for the sealed box, then opens it and counts.",
    "Your count is a second signature. It moves no money.",
    "You may refuse the box. You sign a report then, not a delivery.",
    "Intact",
    "Opened",
    "Damaged",
    "Some missing",
    "How many did you count?",
    "Refuse the box",
  ],
  "refusing the box": [
    "You sign a report, not a delivery.",
    "This report moves no money.",
    "Refused",
    "How many did you count?",
  ],
  "the cheat": [
    "“Proof” is all the contract says. The ledger shows only that the call failed. The reasons here are ours.",
  ],
  "a shipment": [
    SHARE.full.what,
    ...(ON.result ? [SHARE.result.what] : []),
    SHARE.both,
    "Counts are each stop's own statement. They move no money.",
  ],
  "the page of a result link": [
    RESULT.careful,
    RESULT.counts,
    RESULT.prices,
    RESULT.source,
    RESULT.loggers,
    "Test money. Simulated trips, seals and loggers. The contract is not audited. Its proving key came from a test setup with one contributor.",
    "The contract is not audited. The proving key is a test key.",
  ],
  "a closed order, to its shipper": [CLOSED.head, CLOSED.shipper],
  "a closed order, to a company in it": [CLOSED.head, CLOSED.member],
  "the shared page": [
    "The seal and the logger are simulated. The shipper made the logger's key, so on this test the proof shows how the rule works, not what happened to a real box.",
    "Steed does not check what is in the box.",
    "A proof covers the record, not the box. And no record covers a box while it sits at a stop.",
    "Test money. Simulated trips, seals and loggers. The contract is not audited. Its proving key came from a test setup with one contributor.",
    "The contract is not audited. The proving key is a test key.",
  ],
  "a receipt": [
    "The seal and the logger are simulated. The shipper made the logger's key, so on this test the proof shows how the rule works, not what happened to a real box.",
    "Test money. Simulated trips, seals and loggers. The contract is not audited. Its proving key came from a test setup with one contributor.",
    "The contract is not audited. The proving key is a test key.",
  ],
} as const;
/** The screens of a trip that have to say something before this button is pressed. */
const BEFORE: Record<string, (keyof typeof SAYS)[]> = {
  "Sign the pickup": ["a trip"],
  "Open the box": ["a trip", "a trip on the road"],
  "Sign for 400 doses, intact": ["signing for the box"],
  "Sign for 400 doses, opened": ["signing for the box"],
  "File the proof": ["a trip"],
  "Settle with the real proof": ["a trip", "the cheat"],
};

/** One visitor in one browser profile. Each check is told as it ends, and a failed one is kept for the end. */
class Visitor {
  presses = 0;
  firstPress = 0;
  firstRefusal = 0;
  private pictures = 0;
  /** The browser has just read the page, so nothing on it had the focus yet. */
  private anew = true;
  constructor(
    readonly name: string,
    readonly page: Page,
    readonly way: Way,
    /** How long a step may take, and how the fake ledger's clock is moved on. */
    readonly patience: number,
    readonly pass: (seconds: number) => Promise<void>,
    readonly fake: boolean,
  ) {
    page.on("load", () => {
      this.anew = true;
    });
  }

  /** Answers whether the check held. The journey decides whether it can go on without it. */
  async check(what: string, work: () => Promise<unknown>): Promise<boolean> {
    const label = `${this.name}: ${what}`;
    try {
      await work();
      said(`pass  ${label}`);
      return true;
    } catch (error) {
      failures.push(`${label}. At ${new URL(this.page.url()).pathname}. ${reason(error)}`);
      said(`FAIL  ${label}`);
      await this.picture("fail");
      return false;
    }
  }
  /** A check that nothing after it can do without. */
  async must(what: string, work: () => Promise<unknown>) {
    if (!(await this.check(what, work))) throw new Stopped();
  }
  async picture(what: string) {
    if (!shots) return;
    const file = `${this.name}-${String(++this.pictures).padStart(2, "0")}-${what}.png`.replace(
      /[^\w.-]+/g,
      "-",
    );
    // A window that still slides in is not yet where a person reads it.
    const still = this.page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((one) => Number.isFinite(one.effect?.getComputedTiming().endTime))
          .map((one) => one.finished.catch(() => {})),
      ).then(() => {}),
    );
    await Promise.race([still, Bun.sleep(1000)]).catch(() => {});
    await this.page.screenshot({ path: join(shots, file) }).catch(() => {});
  }
  async until(what: string, holds: () => Promise<unknown>, patience = this.patience) {
    for (const end = Date.now() + patience; ; await Bun.sleep(100)) {
      if (await holds().catch(() => false)) return;
      if (Date.now() > end) throw Error(`${what}. The page says: ${await this.words()}`);
    }
  }
  /** Every sentence is on the screen in both themes, in a colour that can be read on what lies behind it. */
  async says(screen: keyof typeof SAYS) {
    assert.deepEqual(await unsaid(this.page, SAYS[screen]), []);
  }
  /** The headline and the slip, for a failure's message. */
  async words() {
    const parts = await this.page
      .locator("h1, [aria-label='What you can do'], [role=alert]")
      .allInnerTexts()
      .catch(() => []);
    return parts.join(" | ").replace(/\s+/g, " ").slice(0, 400);
  }
  async headline() {
    return (await this.page.locator("h1").first().innerText()).replace(/\s+/g, " ").trim();
  }
  readonly slip = () => this.page.getByRole("region", { name: "What you can do" });
  readonly button = (name: string) => this.slip().getByRole("button", { name, exact: true });
  readonly path = () => new URL(this.page.url()).pathname;

  async press(target: Locator) {
    if (this.way.keyboard) {
      const at = (one: Element, mark: string) => one === document.activeElement && one.matches(mark);
      // Safari marks a focus that the page itself gave only after the next key.
      const mark = engine === webkit ? ":focus-visible" : "*";
      // What the last press did may take its button away, and never the place in the page.
      if (!this.anew)
        await this.until(
          "The focus fell to the top of the page",
          () => this.page.evaluate(() => document.activeElement !== document.body),
          2000,
        );
      for (let tabs = 0; ; tabs++) {
        if (await target.evaluate(at, mark)) break;
        assert(tabs < 90, "The Tab key does not reach the button");
        // On a Mac, Safari passes over links and buttons with Tab alone. Firefox without a window does not start at the
        // top when Tab comes round, so there a button that lies behind is reached with Shift.
        const behind =
          engine === firefox &&
          (await target.evaluate(
            (one) =>
              !!document.activeElement &&
              !document.activeElement.contains(one) &&
              !!(document.activeElement.compareDocumentPosition(one) & Node.DOCUMENT_POSITION_PRECEDING),
          ));
        await this.page.keyboard.press(engine === webkit ? "Alt+Tab" : behind ? "Shift+Tab" : "Tab");
        assert.equal(await covered(this.page), null, "The focus is hidden under another part");
      }
      assert(await target.evaluate((one) => one.matches(":focus-visible")), "The focus cannot be seen");
      await this.page.keyboard.press("Enter");
    } else if (this.way.touch) await target.tap({ timeout: this.patience });
    else await target.click({ timeout: this.patience });
    this.anew = false;
    this.presses++;
    this.firstPress ||= Date.now();
  }
  /**
   * What the shipper's own screens say of the money: one bar for what is on the ledger, and by itself what is planned.
   * Null on a screen that has neither.
   */
  async barred(): Promise<Money | null> {
    return this.page.evaluate(() => {
      const flat = (one: Element | null | undefined) => (one?.textContent ?? "").replace(/\s+/g, " ");
      const main = document.querySelector("main .calm");
      const bar = [...(main?.querySelectorAll(".money dl > div") ?? [])].map((row) => [
        flat(row.querySelector("dt")),
        flat(row.querySelector("dd")),
      ]);
      const lines = [...(main?.querySelectorAll(".money .fine, .terms tfoot th") ?? [])].map(flat);
      const plan = lines
        .map((line) => /^(?:You lock )?([\d,.]+) XLM(?: is planned and not locked\.)?$/.exec(line)?.[1])
        .find(Boolean);
      if (!bar.length && !plan) return null;
      const of = (label: string) => bar.find(([name]) => name === label)?.[1] ?? "0";
      return {
        toLock: plan ?? "0",
        locked: of("Locked"),
        carriers: of("Paid to carriers"),
        back: of("Back to you"),
      };
    });
  }
  /** The money line as the visitor reads it, in XLM. own: whether it says that the money is the reader's own. */
  async money(): Promise<Money & { own: boolean }> {
    const barred = await this.barred();
    if (barred) return { ...barred, own: false };
    const rows = await this.page
      .locator("dl.tally > div")
      .evaluateAll((all) =>
        all.map((row) => [
          row.querySelector("dt")?.textContent ?? "",
          row.querySelector("dd")?.textContent ?? "",
        ]),
      );
    const of = (label: RegExp) => rows.find(([name = ""]) => label.test(name))?.[1] ?? "0";
    return {
      toLock: of(/To lock/),
      locked: of(/Locked/),
      carriers: of(/Carriers|You have/),
      back: of(/Returned/),
      own: rows.some(([name = ""]) => /You have/.test(name)),
    };
  }
  /** own: the line has to be a carrier's own money, and otherwise it has to be the whole shipment's. */
  async holds(expected: Money, own = false) {
    const now = await this.money();
    if (now.own !== own) return false;
    return (["toLock", "locked", "carriers", "back"] as const).every(
      (part) => now[part] === expected[part],
    );
  }
  async layout() {
    const { wide, part, moving, mark, over } = await this.page.evaluate(() => ({
      wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      // The part that reaches furthest to the right, for the message.
      part: [...document.querySelectorAll("body *")]
        .map((one) => ({
          right: one.getBoundingClientRect().right,
          name: `${one.tagName} ${one.className}`,
        }))
        .reduce((a, b) => (b.right > a.right ? b : a)).name,
      // The site switches motion off by making it end at once, so a very short change is not a movement.
      moving: document
        .getAnimations()
        .filter(
          (one) => one.playState === "running" && Number(one.effect?.getComputedTiming().duration) > 50,
        ).length,
      // The company's name takes no room from the mark beside it.
      mark: document.querySelector(".top .home img")?.getBoundingClientRect().width ?? 32,
      over:
        (document.querySelector(".top .home")?.getBoundingClientRect().right ?? 0) -
        Math.min(
          9999,
          ...[...document.querySelectorAll(".top .chip > *")]
            .map((one) => one.getBoundingClientRect())
            .flatMap(({ width, left }) => (width ? [left] : [])),
        ),
    }));
    assert(
      mark === 32 && over <= 0,
      `The company's chip lies over the mark, or makes it ${mark} px wide`,
    );
    assert(wide <= 0, `The page scrolls sideways by ${wide} px. Furthest right: ${part}`);
    assert.deepEqual(await overclaimed(this.page), [], "The page claims more than is true");
    if (this.way.still)
      assert.equal(moving, 0, "Something moves although the visitor asked for no motion");
  }
}
class Stopped extends Error {}

const at = (screen: string) =>
  new RegExp(`^${screen.replace(/[/.]/g, "\\$&").replace(/\[\w+\]/g, "[^/]+")}$`);

/** Brings the visitor to the screen of the next step, the way the page offers. */
async function arrive(v: Visitor, step: Step, id: string, before?: string) {
  const here = () => at(step.screen).test(v.path());
  if (step.screen.endsWith("/sign")) await v.pass(16);
  // After the last trip the slip leads to the shipment page.
  // After a stop signs, the seat moves by itself, so no button counts.
  const ways = before?.startsWith("Sign for")
    ? []
    : [NEXT, ...(step.screen === "/shipments/[id]" ? ["Open the shipment page"] : [])];
  const way = async () => {
    for (const name of ways) if (await v.button(name).count()) return v.button(name);
    return null;
  };
  const offered = async () => here() || (await way()) !== null;
  const moved = await v.check(`the page leads to ${step.screen}`, async () => {
    // The page's own trip and the 15 seconds before a signature take their time. Any other step is on the slip at once.
    const long = step.screen.endsWith("/sign") || before?.startsWith("or let the page");
    await v.until(
      "The seat did not move on",
      offered,
      long ? v.patience + 20_000 : Math.min(v.patience, 10_000),
    );
    const next = here() ? null : await way();
    // After a lock the page goes on by itself, also while this press is on its way to a button that is then gone.
    if (next)
      await v.press(next).catch((error) => {
        if (!here()) throw error;
      });
    await v.until("The page did not open the next screen", async () => here());
  });
  // The failure stands. Opening the screen by its address shows whether the steps after it work.
  if (!moved) await v.page.goto(step.screen.replace("[id]", id));
}

/** Waits for the cheat. When the page has put it away, that is a failure, and the link under the slip opens it. */
async function openCheat(v: Visitor) {
  const link = v.button("or try to cheat first");
  const shown = () => v.page.getByRole("region", { name: "The cheat" }).isVisible();
  await v.until("No cheat", async () => (await shown()) || (await link.isVisible()));
  if (await shown()) return;
  await v.check("the cheat is on the page by itself", async () => {
    throw Error("The slip says File the proof, and the cheat is only a link under it");
  });
  await v.press(link);
  await v.until("The link did not open the cheat", shown);
}

/** The newest refused lie stands above the button, with its reason and its line about the ledger. */
const lieInView = (v: Visitor, what: string) =>
  v.check(`the refused lie is in view: ${what}`, () =>
    v.until("The button lies over it", () =>
      v.page.evaluate(() => {
        const lie = [...document.querySelectorAll(".moves > li[data-stamped]")].at(-1);
        const act = document.querySelector("[aria-label='What you can do']");
        if (!lie || !act) return false;
        const { top, bottom, left } = lie.getBoundingClientRect();
        const over = act.getBoundingClientRect();
        // On a wide screen the button stands beside the lies and not over them.
        return (
          top >= 0 && bottom <= Math.min(innerHeight, left < over.right ? over.top : innerHeight) + 1
        );
      }),
    ),
  );

/** What the fake ledger holds, from the copy that outlives a reload. */
async function fakeLedger(v: Visitor) {
  const words = await v.page.evaluate(() => sessionStorage.getItem("steed.ship.fake.1"));
  const { chain } = JSON.parse(words ?? "{}");
  const [, held] = chain.balances.$map.find(([who]: [string]) => who === WAYBILL_PIN.contract) ?? [];
  type Row = {
    state: string;
    terms: { carrier: string } & Record<"pickup_fee" | "delivery_fee" | "bonus", { $big: string }>;
  };
  /** What one carrier's waybills still hold, by how far each has got. */
  const heldFor = (carrier: string) =>
    (chain.rows.$map as [string, Row][])
      .filter(([, row]) => row.terms.carrier === carrier)
      .reduce((sum, [, { state, terms }]) => {
        const [pickup, delivery, bonus] = [terms.pickup_fee, terms.delivery_fee, terms.bonus].map(
          (part) => BigInt(part.$big),
        ) as [bigint, bigint, bigint];
        const left: Record<string, bigint> = {
          Open: pickup + delivery + bonus,
          Moving: delivery + bonus,
          Delivered: bonus,
        };
        return sum + (left[state] ?? 0n);
      }, 0n);
  const locks = chain.sent.filter((act: { kind: string }) => act.kind === "open");
  return {
    held: xlm(BigInt(held?.$big ?? 0)),
    /** What is locked for the carrier of each trip, in the order the trips were locked. */
    heldFor: locks.map((act: { terms: { carrier: string } }) =>
      xlm(heldFor(act.terms.carrier)),
    ) as string[],
    ids: chain.rows.$map.map(([id]: [string]) => id) as string[],
    waybills: chain.rows.$map.map(
      ([, { terms }]: [string, { terms: { nonce: string } }]) => terms.nonce,
    ) as string[],
    sent: chain.sent.map((act: { kind: string }) => act.kind) as string[],
    opens: chain.sent.flatMap((act: { kind: string; terms: { nonce: string } }) =>
      act.kind === "open" ? [act.terms.nonce] : [],
    ) as string[],
  };
}
/** The page's Locked is what the fake contract holds, for a carrier what it holds for that carrier, and every lock that was sent has its waybill there. */
const agrees = (v: Visitor, when: string) =>
  v.must(`the ledger holds what the page says, ${when}`, () =>
    v.until("Locked is not what the contract holds, or a waybill is gone", async () => {
      const { held, heldFor, waybills, opens } = await fakeLedger(v);
      const { locked, own } = await v.money();
      const trip = Number(/\/trips\/(\d)/.exec(v.path())?.[1] ?? 1);
      return (
        opens.every((nonce) => waybills.includes(nonce)) &&
        ((await v.barred()) !== null || (await v.page.locator("dl.tally").count()) > 0) &&
        locked === (own ? heldFor[trip - 1] : held)
      );
    }),
  );
/** Every trip was locked by one transaction of its own. */
const lockedOnce = (v: Visitor, trips: number) =>
  v.must(trips === 1 ? "one lock was sent" : `${trips} locks were sent, one a trip`, async () => {
    const { opens } = await fakeLedger(v);
    assert.equal(opens.length, trips);
    assert.equal(new Set(opens).size, trips);
  });

/**
 * The question about the seal and the count stand whole in the window before anybody has scrolled, on a laptop and on a
 * small phone, and so does the button with what it pays. A box that is not intact asks for a note between them.
 */
async function readBeforeSigning(v: Visitor) {
  const own = v.page.viewportSize();
  for (const [width, height] of [
    [1280, 720],
    [390, 664],
  ] as const) {
    await v.page.setViewportSize({ width, height });
    const notSeen = () =>
      v.page.evaluate(() => {
        scrollTo(0, 0);
        const act = document.querySelector("[aria-label='What you can do']");
        const parts = [
          ...document.querySelectorAll(
            "main :is(h1, .choose legend, .choose .hint, .choose label, .count)",
          ),
          ...(document.querySelector("#note")
            ? []
            : (act?.querySelectorAll(".before, button.main") ?? [])),
        ].filter((part) => part.textContent?.trim() || part.querySelector("input"));
        return parts
          .filter((part) => {
            const { top, bottom, left, right } = part.getBoundingClientRect();
            const seen = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
            const whole = top >= 0 && bottom <= innerHeight + 1;
            return !whole || !seen || !(part.contains(seen) || seen.contains(part));
          })
          .map((part) => (part.textContent ?? "").slice(0, 60));
      });
    // The browser lays the page out anew for the other size in its own time.
    let hidden = await notSeen();
    for (let n = 0; hidden.length && n < 10; n++) {
      await Bun.sleep(100);
      hidden = await notSeen();
    }
    assert.deepEqual(hidden, [], `Not in view at ${width} by ${height}`);
  }
  if (own) await v.page.setViewportSize(own);
}

/** Plays one route, press by press. Before each press the screen, the money and the button have to be right. */
async function play(v: Visitor, steps: readonly Step[], id: string) {
  const { page } = v;
  for (const [n, step] of steps.entries()) {
    if (step.screen !== "/waybill" && n > 0 && !at(step.screen).test(v.path()))
      await arrive(v, step, id, steps[n - 1]?.button);
    if (steps[n - 1]?.button.startsWith("Sign for") && step.screen !== "/waybill" && !v.way.reload)
      await v.check("the slip says that the box was signed for", () =>
        v.until("It says something else", async () =>
          /Done as .+: box signed for\. .+ has \d+\./.test(await v.slip().innerText()),
        ),
      );
    if (step.button === "Sign for the box") await v.pass(16);
    await v.must(`${step.button}, with ${Object.values(step.money).join(" + ")}`, async () => {
      await v.until("The money line is wrong", () => v.holds(step.money, step.own));
      if (CHEAT.includes(step.button)) await openCheat(v);
      await v.until(
        "The button is not there",
        () => v.button(step.button).isVisible(),
        v.patience + 20_000,
      );
    });
    await v.check(`the layout before ${step.button}`, () => v.layout());
    for (const screen of BEFORE[step.button] ?? [])
      await v.check(`${screen} says what it must, in both themes`, () => v.says(screen));
    if (step.button.startsWith("Sign for 4"))
      await v.check("the seal question and the price are read before the button", () =>
        readBeforeSigning(v),
      );
    await v.picture(step.button);
    if (step.button === "Open the box")
      await v.check(sealWords(false), () =>
        v.until("No closed seal", () => page.getByText(sealWords(false)).first().isVisible()),
      );
    const pressed = async () => {
      await v.press(v.button(step.button));
      await v.until("The press did nothing", async () => !(await v.button(step.button).isVisible()));
      await v.until(
        "The press never ended",
        async () => !(await v.slip().and(page.locator("[data-busy]")).count()),
      );
      assert(!(await v.button(step.button).isVisible()), `The press was dropped. ${await v.words()}`);
    };
    // A lost press stays a failure. A second one, once nothing is on its way, shows whether the rest works.
    if (!(await v.check(`press ${step.button}`, pressed))) {
      await v.until(
        "The lie before never got to the ledger",
        async () => !(await page.getByText("Sending the same lie").count()),
      );
      // The page still reads the ledger once more after the lie is on it.
      if (!v.way.reload) await Bun.sleep(5000);
      await v.must(`press ${step.button} again`, pressed);
    }
    if (step.button.startsWith("or let the page")) {
      // The page goes on playing the trip after a reload in the middle of it.
      if (v.way.reload) await v.page.reload();
      await v.pass(40);
    }
    const lie = LIES.indexOf(step.button) + 1;
    if (lie) await lieInView(v, step.button);
    if (v.way.reload) {
      await v.page.reload();
      if (v.fake && step.button !== "Open the receipt") await agrees(v, `after ${step.button}`);
    }
    if (step.button === "Open the box")
      await v.check(sealWords(true), () =>
        v.until("No opened seal", () => page.getByText(sealWords(true)).first().isVisible()),
      );
    if (step.button === "Open the box" && v.way.reload)
      await v.check("the broken seal is not spoken again after a reload", async () => {
        await Bun.sleep(300);
        const spoken = await page.locator(".vh[role=status]").allTextContents();
        assert(!/Seal opened\./.test(spoken.join(" ")), spoken.join(" "));
      });
    if (lie) {
      if (v.way.reload) {
        await openCheat(v);
        await lieInView(v, `${step.button}, after a reload`);
        await v.check(`${step.button} is not spoken again after a reload`, async () => {
          const spoken = await page.locator(".vh[role=status]").allTextContents();
          assert(!/Refused\.|Seal opened\./.test(spoken.join(" ")), spoken.join(" "));
        });
      }
      await v.must(`${step.button} is refused with error 307`, async () => {
        await v.until("No stamp", async () => (await page.locator(".stamp").count()) === lie);
        assert.match(
          (await page.locator(".stamp").last().textContent()) ?? "",
          /^REFUSED\s+Proof, error 307$/,
        );
        v.firstRefusal ||= Date.now();
      });
    }
  }
}

/** What the carrier of one trip reads once the trip is on its way, or signed for: the money of that trip alone. */
function ownMoney(position: number, delivered: boolean): Money {
  const { pickupFee, deliveryFee, bonus } = TRIPS[position - 1]!;
  const [first, second, last] = [pickupFee, deliveryFee, bonus].map((part) => Number(part) / 1e7);
  return delivered ? money(last!, first! + second!) : money(second! + last!, first!);
}
/** The routes of the sample, without the rows that only wait and without the first screen. */
const route = (name: keyof typeof PLAY): Step[] =>
  PLAY[name]
    .filter((step) => step.button && step.screen !== "/")
    .map(({ screen, button, money, seat, states }) => {
      const position = Number(/\/trips\/(\d)$/.exec(screen)?.[1]);
      // Seats 2, 3 and 4 carry. The page is theirs from the pickup to the proof of their own trip.
      return position && seat === position + 1
        ? { screen, button, money: ownMoney(position, states[position - 1] === "delivered"), own: true }
        : { screen, button, money };
    });

/** The end of a shipment on its own page. Answers the link it shares. */
async function finish(v: Visitor, name: keyof typeof PLAY): Promise<string> {
  const { money, states } = PLAY[name].at(-1)!;
  let link = "";
  await v.must("the shipment page has every trip's end and the shared link", async () => {
    await v.until("The money line is wrong", () => v.holds(money));
    const ends = await v.page.locator(".tickets > li:not(.old) .now").allTextContents();
    assert.deepEqual(
      ends,
      states.map((state) => `${state === "warm" ? STATE_WORDS.warm : STATE_WORDS.cold}.`),
    );
    link = await v.page.getByLabel("Full link").inputValue();
    assert.match(link, /\/shipment\/[0-9a-f]{64}#.{40,}/);
  });
  await v.check("the layout of the shipment page", () => v.layout());
  await v.check("the shipment page says what it must, in both themes", () => v.says("a shipment"));
  await v.picture("shipment");
  return link;
}
/** Waits until the questions of a paper page have the right verdicts. An empty verdict is a check still at work. */
async function claims(v: Visitor, right: (rows: string[][]) => boolean) {
  let rows: string[][] = [];
  try {
    await v.until("A verdict is wrong, or does not come", async () => {
      rows = await v.page
        .locator(".doc-claims > div")
        .evaluateAll((all) =>
          all.map((row) =>
            ["dt", "dd.doc-verdict"].map((part) => row.querySelector(part)?.textContent ?? ""),
          ),
        );
      return right(rows);
    });
  } catch (error) {
    throw Error(`${rows.map((row) => row.join(" ")).join(". ")}. ${reason(error)}`);
  }
}
/** What the shared page has to answer. Only the order and the reports need Steed. */
const answers = (steed: boolean) => [
  ["Is every trip on Stellar?", "Holds"],
  ["Are they one shipment?", "Holds"],
  ["Did the box change hands with no gap?", "Holds"],
  ["Did it reach the last stop the shipper named?", "Holds"],
  ["Does the money add up?", "Holds"],
  ["Is each trip's result the contract's own?", "Holds"],
  ["Is this the order they were opened for?", steed ? "Holds" : "Cannot check now"],
  ["Did the stops sign these reports?", steed ? "Holds" : "Cannot check now"],
  ["Is anything hidden?", "Holds"],
  ["Did the loggers tell the truth?", "Cannot be checked"],
];
/** The page behind the shared link. steed: whether the server answers. Only its copy can tell the order's number. */
async function stranger(v: Visitor, name: keyof typeof PLAY, steed: boolean) {
  await v.must("the shared link checks", async () => {
    const bad = PLAY[name].at(-1)!.states.indexOf("warm") + 1;
    const title = `${steed ? "Order 204" : "This shipment"} arrived. ${
      bad ? `Trip ${bad} was proven opened or out of range.` : "Every trip is proven sealed and cold."
    }`;
    await v.until(`The headline is not: ${title}`, async () => (await v.headline()) === title);
    await claims(v, (rows) => Bun.deepEquals(rows, answers(steed)));
  });
  await v.check("the layout of the shared link", () => v.layout());
  await v.check("the shared page says what it must, in both themes", () => v.says("the shared page"));
  await v.picture("shared-link");
}

type Hosts = {
  /** Whether the Steed server answers. "blocked" is a visitor's network that does not let it through. */
  steed: "on" | "off" | "blocked";
  /** The hosts a page may ask besides its own. None of them in a fake build, where the clock is the run's. */
  others: string[];
  fake?: boolean;
};
/** A new browser profile. Asking any other host is a failure. */
async function profile(site: Site, name: string, way: Way, { steed, others, fake = false }: Hosts) {
  const [width, height] = way.size ?? [1440, 900];
  const context = await browser.newContext({
    baseURL: site.origin,
    viewport: { width, height },
    hasTouch: way.touch,
    // Firefox has no phone to play. It gets the phone's window and its touch.
    isMobile: way.touch && engine !== firefox,
    reducedMotion: way.still ? "reduce" : "no-preference",
    serviceWorkers: "block",
    locale: "en-US",
    timezoneId: "UTC",
  });
  if (fake) await context.clock.install();
  await context.route("**/*", (route) => {
    const { origin, host, pathname } = new URL(route.request().url());
    const server = origin === site.origin && pathname.startsWith("/api/");
    if (server ? steed === "on" : origin === site.origin || others.includes(host))
      return route.continue();
    if (!server || steed !== "blocked") failures.push(`${name}: the page asked ${origin}${pathname}`);
    return route.abort();
  });
  const page = await context.newPage();
  if (engine !== chromium) {
    // Safari and Firefox give up on an address when the page goes on to its next screen at that very moment.
    const again = <T>(load: () => Promise<T>) =>
      load().catch((error) => {
        if (/interrupted|NS_BINDING_ABORTED/.test(String(error))) return load();
        throw error;
      });
    const [goto, reload] = [page.goto.bind(page), page.reload.bind(page)];
    page.goto = (...to) => again(() => goto(...to));
    page.reload = (...how) => again(() => reload(...how));
  }
  // Leaving a page cancels what it still loads for the next one, and Safari calls that an error of the page.
  const dropped = new Set<string>();
  page.on("requestfailed", (request) => {
    if (/cancel|abort/i.test(request.failure()?.errorText ?? ""))
      dropped.add(new URL(request.url()).pathname);
  });
  page.on("pageerror", (error) => {
    const file = /^Failed to load chunk (\S+)/.exec(error.message)?.[1];
    if (file && dropped.has(file)) return;
    failures.push(`${name}: the page broke at ${new URL(page.url()).pathname}. ${reason(error)}`);
  });
  const pass = async (seconds: number) => {
    if (fake) await context.clock.runFor(seconds * 1000);
  };
  return new Visitor(name, page, way, fake ? 6000 : 60_000, pass, fake);
}
async function journey(made: Promise<Visitor>, work: (v: Visitor) => Promise<void>) {
  const v = await made;
  try {
    await work(v);
    said(`done  ${v.name}: ${v.presses} presses`);
  } catch (error) {
    if (!(error instanceof Stopped)) failures.push(`${v.name}: ${reason(error)}`);
    said(`STOP  ${v.name}`);
  }
  if (v.firstRefusal)
    said(
      `      ${v.name}: ${((v.firstRefusal - v.firstPress) / 1000).toFixed(1)} s from the first press to the first refusal`,
    );
  if (v.fake) await v.page.context().close();
}

/** From the home page to a plan that can be locked. Answers the companies the page says it made. */
async function setUp(v: Visitor): Promise<Map<string, string>> {
  const solo = RELEASE === "trip";
  await v.page.goto("/");
  const go = v.page.getByRole("button", { name: solo ? "Move the box" : "Try the demo" });
  await v.check("the home page fits the screen and shows its button", async () => {
    await v.layout();
    const { bottom, tall } = await go.evaluate((one) => ({
      bottom: one.getBoundingClientRect().bottom,
      tall: innerHeight,
    }));
    assert(bottom <= tall, `The button ends ${Math.round(bottom - tall)} px below the first screen`);
  });
  await v.picture("home");
  if (v.fake)
    await v.check("home has no link to a sample on the real ledger", async () =>
      assert.equal(await v.page.locator('a[href^="/shipment/"], a[href^="/waybill/"]').count(), 0),
    );
  if (solo)
    await v.check("home has no sign-in in this release", async () =>
      assert.equal(await v.page.locator('[aria-haspopup="dialog"]').count(), 0),
    );
  await v.press(go);
  const made = new Map<string, string>();
  await v.until("The page did not go on from the home page", async () => {
    const rows = await v.page
      .locator(".companies li")
      .evaluateAll((all) =>
        all.map((one) => [
          one.querySelector("b")?.textContent ?? "",
          one.querySelector("[title]")?.getAttribute("title") ?? "",
        ]),
      );
    for (const [name = "", address = ""] of rows) if (address) made.set(name, address);
    return at(solo ? "/waybill" : "/shipments/[id]/plan").test(v.path());
  });
  await v.until("The page has no Lock button", () =>
    v.button(solo ? "Lock 80 XLM" : "Lock 235 XLM").isVisible(),
  );
  return made;
}
/**
 * Copies the result link of the order on the page, and opens it for somebody who has nothing else. Answers the link, or
 * null where this release has none: then nothing offers it.
 */
async function resultOf(
  site: Site,
  v: Visitor,
  outcome: Outcome,
  waybills: readonly string[],
): Promise<string | null> {
  const share = v.page.getByRole("region", { name: "Share", exact: true });
  const make = share.getByRole("button", { name: SHARE.result.press, exact: true });
  if (!ON.result) {
    await v.check("nothing offers a result link", async () =>
      assert(!/result link/i.test(await v.page.locator("main").innerText())),
    );
    return null;
  }
  let link = "";
  await v.must("a press makes the result link, and the next one gives the same", async () => {
    await copied(make);
    const field = v.page.getByLabel(SHARE.result.label, { exact: true });
    await v.until("There is no field with the link", () => field.isVisible());
    link = await field.inputValue();
    assert.match(link, /^http:\/\/localhost:\d+\/result#r1\.[\w-]{43}$/);
    await v.until("Another link was copied", async () => (await copied(make)) === link);
  });
  // The full link opens everything. Nobody may get from the one to the other.
  const root = await v.page.evaluate(() => Object.entries(localStorage).join("\n"));
  const secret = readPart("r1", link.split("#")[1] ?? "") ?? "";
  await v.check("the link is the order's own and is not the full one", async () => {
    const roots = [...new Set(root.match(/\b[0-9a-f]{64}\b/g))];
    assert(roots.some((one) => resultSecret(one) === secret));
    assert(!roots.includes(secret));
  });
  // What the result does not say. The first seat is the shipper, and the last stop is where the goods went.
  const never = new Map<string, string>([
    ...SEATS.slice(1)
      .filter(({ name }) => name !== STOPS.at(-1)?.name)
      .map(({ name }) => [name, `the company ${name}`] as const),
    ...STOPS.slice(0, -1).map(({ place }) => [place, `the place ${place}`] as const),
    ...waybills.map((id) => [id, "a waybill's id"] as const),
  ]);
  const name = `${v.name}, a customer whose result is ${outcome}`;
  const customer = v.fake ? reader(site, v, name) : profile(site, name, {}, { steed: "on", others: [] });
  await journey(customer, async (other) => {
    await other.must("the result link opens, and nothing around it says more", async () => {
      const answered = await openResult(other.page, link, outcome, never);
      if (!other.fake) assert(answered >= 3, "Steed was not asked");
    });
    await other.check("the layout of the result", () => other.layout());
    await other.check("the result says what it must, in both themes", async () => {
      await other.says("the page of a result link");
      const { name, place } = STOPS.at(-1)!;
      const facts = [
        RESULT.head[outcome],
        "Ordered: 400 doses of vaccine, single-dose vials.",
        `${RESULT.to(`${name}, ${place}`)}.`,
        `${RESULT.from(SEATS[0]!.name)}.`,
      ];
      assert.deepEqual(await unsaid(other.page, facts), []);
    });
    await other.check("the one number on it is how much was ordered", async () => {
      const words = await other.page.locator("main .doc-result").innerText();
      assert.deepEqual(words.match(/\d+/g), ["400"]);
    });
    await other.picture("result");
  });
  return link;
}
async function shipment(site: Site, v: Visitor, name: keyof typeof PLAY): Promise<string> {
  const steps = route(name);
  const last = steps.pop()!;
  const id = v.path().split("/")[2] ?? "";
  await play(v, steps, id);
  await arrive(v, last, id);
  const link = await finish(v, name);
  if (v.fake) {
    await agrees(v, "at the end");
    await lockedOnce(v, 3);
  }
  const mine = await carried(v, "the shipment page", 3);
  const bad = PLAY[name].at(-1)!.states.includes("warm");
  const ids = mine.map((href) => href.slice("/waybill/".length).split("#")[0] as string);
  await resultOf(site, v, bad ? "not-proven" : "proven", ids);
  await v.must(
    `${last.button} copies the link of the shared page, and a quiet way opens it`,
    async () => {
      const button = v.button(last.button);
      assert.equal(await copied(button, () => v.press(button)), link);
      await v.until("No word about the copy", async () =>
        (await v.slip().innerText()).includes("The link is copied."),
      );
      assert(await v.slip().getByRole("link", { name: "Back to your company" }).isVisible());
      await v.press(v.button("Open the shared page"));
      await v.until("The shared link did not open", async () => at("/shipment/[id]").test(v.path()));
    },
  );
  await stranger(v, name, true);
  await carried(v, "the shared page", 3);
  for (const [list, seat] of [
    ["work", 2],
    ["arrivals", 5],
  ] as const) {
    await v.page.goto(`/${list}?seat=${seat}`);
    await carried(v, `the list ${list}`, 1);
  }
  await journey(reader(site, v, `${v.name}, a stranger with a receipt's link`), async (other) => {
    await other.page.goto(mine[0]!);
    await other.must("the proof of trip 1 holds", () =>
      claims(other, (rows) =>
        rows.some(([claim, verdict]) => claim === "The proof fits this waybill" && verdict === "Holds"),
      ),
    );
    await other.must("the receipt of trip 1 lists the lock, both signatures and the proof", () =>
      other.until("A transaction is not there", async () => {
        const words = await other.page.locator(".doc-transactions").innerText();
        return [
          "Shipper locked",
          "Giver and carrier signed",
          "Receiver signed",
          "Real proof accepted",
        ].every((one) => words.includes(one));
      }),
    );
    await other.picture("receipt");
  });
  return link;
}

/** What the run reaches of the fake world, once a carrier's or a stop's list has put it on the window. */
type Fake = {
  chain: Record<
    "fund" | "time" | "read" | "ask" | "send" | "recordRefusal",
    (...given: unknown[]) => unknown
  > & {
    sent: { kind: string }[];
  };
  api: { as(address: string): { get(id: string): Promise<unknown> } };
};
type FakeWindow = typeof globalThis & { steedShip: Fake; mend(): void };
const fakeId = (v: Visitor) =>
  v.page.evaluate(() => String(JSON.parse(sessionStorage.getItem("steed.ship.fake.1") ?? "{}").id));
const world = (v: Visitor) => v.page.waitForFunction(() => "steedShip" in window);

async function faucetDown(v: Visitor) {
  await v.page.goto("/work");
  await world(v);
  await v.page.evaluate(() => {
    const { chain } = (window as unknown as FakeWindow).steedShip;
    const { fund } = chain;
    chain.fund = () => {
      throw Error("The faucet is down");
    };
    (window as unknown as FakeWindow).mend = () => {
      chain.fund = fund;
    };
  });
  await v.press(v.page.getByRole("link", { name: "Steed, home" }));
  await v.must("a dead faucet says that no money has moved", async () => {
    await v.press(v.page.getByRole("button", { name: "Try the demo" }));
    await v.until("No word about the faucet", async () => {
      const words = await v.page.locator(".home-slip").first().innerText();
      return (
        words.includes("The Testnet faucet is not answering.") && words.includes("No money has moved.")
      );
    });
  });
  await v.picture("faucet");
  await v.must("the set-up goes on when the faucet is back", async () => {
    await v.page.evaluate(() => (window as unknown as FakeWindow).mend());
    await v.press(v.page.getByRole("button", { name: "Try the faucet again" }));
    await v.until("The plan did not open", async () => at("/shipments/[id]/plan").test(v.path()));
  });
}
/** Locks the fake world's own shipment and opens trip 1 from the factory's list, where the run can reach the world. */
async function firstPickup(v: Visitor) {
  await v.page.goto("/work");
  await world(v);
  const id = await fakeId(v);
  await v.page.goto(`/shipments/${id}/plan`);
  await v.must("the money is locked", async () => {
    await v.press(v.button("Lock 235 XLM"));
    await v.until("The money line is wrong", () => v.holds(money(235, 0)));
  });
  await v.page.goto("/arrivals?seat=5");
  await world(v);
  await v.press(v.page.getByRole("link", { name: "Hand over to Brine Line Marine" }));
  await v.must("trip 1 waits for its pickup", () =>
    v.until("No pickup", () => v.button("Sign the pickup").isVisible()),
  );
}
/** The tab goes away while the second of three locks is on its way. */
async function tabClosed(v: Visitor) {
  const { page } = v;
  await page.goto("/work");
  await world(v);
  await page.evaluate(() => {
    const { chain } = (window as unknown as FakeWindow).steedShip;
    const { send } = chain;
    let opens = 0;
    chain.send = (...given) =>
      (given[0] as { kind: string }).kind === "open" && ++opens === 2
        ? new Promise(() => {})
        : send(...given);
  });
  await v.must("the plan opens from the board", async () => {
    await v.press(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Board" }));
    await v.press(page.getByRole("link", { name: "Open the plan" }));
    await v.until("No plan", () => v.button("Lock 235 XLM").isVisible());
  });
  await v.must("the tab closes after one lock", async () => {
    await v.press(v.button("Lock 235 XLM"));
    await v.until("Not one lock", () => v.holds(money(80, 0, 0, 155)));
    await v.page.reload();
    await v.until("The first lock is lost", () => v.holds(money(80, 0, 0, 155)));
  });
  await agrees(v, "after one lock");
  await v.must("the next press sends the two locks that are missing", async () => {
    await v.press(v.slip().getByRole("button", { name: /^Lock / }));
    await v.until("The money line is wrong", () => v.holds(money(235, 0)));
    await v.page.reload();
  });
  await agrees(v, "after three locks");
  await lockedOnce(v, 3);
}
/** The server answers from a copy that is a few seconds old, as the real one may, just after the locks landed. */
async function oldCopy(v: Visitor) {
  const { page } = v;
  await page.goto("/work");
  await world(v);
  await page.evaluate(() => {
    const { api, chain } = (window as unknown as FakeWindow).steedShip;
    const as = api.as.bind(api);
    let landed = 0;
    api.as = (address) => {
      const real = as(address);
      return {
        ...real,
        async get(id) {
          const answer = (await real.get(id)) as { trips: { position: number; status: string }[] };
          if (chain.sent.filter((act) => act.kind === "open").length === 3) landed ||= Date.now();
          if (!landed || Date.now() - landed > 3000) return answer;
          const old = (trip: (typeof answer.trips)[number]) =>
            trip.position === 3 ? { ...trip, status: "waiting" } : trip;
          return { ...answer, trips: answer.trips.map(old) };
        },
      };
    };
  });
  await v.must("the plan opens from the board", async () => {
    await v.press(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Board" }));
    await v.press(page.getByRole("link", { name: "Open the plan" }));
    await v.until("No plan", () => v.button("Lock 235 XLM").isVisible());
  });
  await v.must("an old copy does not keep the visitor on the plan", async () => {
    await v.press(v.button("Lock 235 XLM"));
    let wrong = false;
    await v.until("The seat did not move on", async () => {
      wrong ||= (await v.words()).includes("did not go through");
      return at("/shipments/[id]/trips/1").test(v.path());
    });
    assert(!wrong, "The page said that a lock which landed did not go through");
  });
}
async function stellarDown(v: Visitor) {
  await firstPickup(v);
  await v.page.evaluate(() => {
    const { chain } = (window as unknown as FakeWindow).steedShip;
    const { time, read } = chain;
    chain.time = chain.read = async () => ({ kind: "silent", why: "down" });
    (window as unknown as FakeWindow).mend = () => Object.assign(chain, { time, read });
  });
  await v.pass(4);
  await v.must("silence is not called a refusal", async () => {
    await v.until(
      "The page does not say it",
      async () => (await v.headline()) === "Stellar is not answering.",
    );
    await v.press(v.button("Sign the pickup"));
    await v.until("No word about the press", async () =>
      (await v.slip().innerText()).includes("That is not a refusal."),
    );
    assert(!/\brefused\b/i.test(await v.page.locator("main").innerText()), "The page says refused");
    assert(await v.holds(money(235, 0)), "The money line changed");
  });
  await v.picture("silent");
  await v.must("the page comes back with Stellar", async () => {
    await v.page.evaluate(() => (window as unknown as FakeWindow).mend());
    await v.pass(4);
    await v.until(
      "The trip did not come back",
      async () => (await v.headline()) !== "Stellar is not answering.",
    );
  });
  await v.must("a pickup whose answer is lost is sent once", async () => {
    await v.page.evaluate(() => {
      const { chain } = (window as unknown as FakeWindow).steedShip;
      const { send } = chain;
      chain.send = async (...given) => {
        await send(...given);
        return { kind: "silent", why: "timeout", hash: "0".repeat(64) };
      };
    });
    await v.press(v.button("Sign the pickup"));
    await v.until("The pickup is not on the page", () => v.button("Open the box").isVisible());
    const sent = await v.page.evaluate(
      () =>
        (window as unknown as FakeWindow).steedShip.chain.sent.filter((act) => act.kind === "pickup")
          .length,
    );
    assert.equal(sent, 1);
  });
  await silentCheat(v);
}
/** Goes on from the pickup to the cheat of trip 1, with the box opened. The page can still reach the fake world. */
async function toCheat(v: Visitor) {
  await v.must("the box is opened and delivered", async () => {
    await v.press(v.button("Open the box"));
    await v.until("No opened seal", () => v.page.getByText(sealWords(true)).first().isVisible());
    await v.page.goto(`/shipments/${await fakeId(v)}/trips/1/sign`);
    await v.pass(16);
    await v.press(v.button("Sign for 400 doses, opened"));
    // The stop's screen has the whole shipment's money. The seat may already have moved on to the carrier.
    await v.until(
      "Not signed",
      async () => (await v.holds(money(175, 60))) || (await v.holds(ownMoney(1, true), true)),
    );
  });
  await v.page.goto("/work?seat=2");
  await world(v);
  await v.press(v.page.getByRole("link", { name: "File the proof" }));
  await v.must("the cheat of trip 1 opens", () => openCheat(v));
}
/** The carrier of an opened box files nothing. The shipment goes on, and the bonus goes back after the deadline. */
async function sayNothing(v: Visitor) {
  await firstPickup(v);
  await v.must("the pickup is signed", async () => {
    await v.press(v.button("Sign the pickup"));
    await v.until("The pickup is not on the page", () => v.button("Open the box").isVisible());
  });
  await toCheat(v);
  await v.picture("or-say-nothing");
  await v.must("the carrier can say nothing, and trip 2 goes on", async () => {
    await v.press(v.button("Or say nothing."));
    await v.until("Trip 2 did not open", async () => at("/shipments/[id]/trips/2").test(v.path()));
    await v.until("No pickup", () => v.button("Sign the pickup").isVisible());
    await v.until("The money line is wrong", () => v.holds(money(175, 60)));
  });
  await v.picture("said-nothing");
  await v.must("the trip without a proof can still be proven, also after a reload", async () => {
    await v.page.goto(`/shipments/${await fakeId(v)}/trips/1`);
    await v.until("No way back", () => v.button("or file the proof after all").isVisible());
  });
  await v.picture("trip-without-a-proof");
  await v.must("the bonus goes back after the deadline", async () => {
    await v.pass(301);
    await v.press(v.button("Return the 20 XLM"));
    await v.until("The money line is wrong", () => v.holds(money(155, 60, 20)));
    await v.until("The state is wrong", () => v.page.getByText(STATE_WORDS.noProof).first().isVisible());
  });
  await v.picture("returned");
}
/** Trip 2 is left without a proof and trip 3 ends. Nobody is led back to the proof, and the shipper gets the bonus. */
async function leftBehind(v: Visitor) {
  const itself = "or let the page play this trip";
  await firstPickup(v);
  await v.must("the page plays trip 1", async () => {
    await v.press(v.button(itself));
    await v.pass(40);
    await v.until("Trip 1 is not over", () => v.holds(money(155, 80)));
  });
  const trip = async (n: number) => v.page.goto(`/shipments/${await fakeId(v)}/trips/${n}`);
  await trip(2);
  await v.must("the carrier of trip 2 opens the box and says nothing", async () => {
    await v.press(v.button("Sign the pickup"));
    await v.press(v.button("Open the box"));
    await v.until("No opened seal", () => v.page.getByText(sealWords(true)).first().isVisible());
    await v.page.goto(`/shipments/${await fakeId(v)}/trips/2/sign`);
    await v.pass(16);
    const sign = v.button("Sign for 400 doses, opened");
    await v.press(sign);
    await v.until("Not signed", async () => !(await sign.count()));
    await trip(2);
    await v.press(v.button("Or say nothing."));
    await v.until("Trip 3 did not open", async () => at("/shipments/[id]/trips/3").test(v.path()));
  });
  await v.must("the page plays trip 3", async () => {
    await v.press(v.button(itself));
    await v.pass(40);
    await v.until("Trip 3 is not over", async () =>
      (await v.slip().innerText()).includes("Trip 3 is closed."),
    );
  });
  await v.must("trip 3 does not lead back to the proof of trip 2", async () => {
    await v.until("No way on", () => v.button("Open the shipment page").isVisible());
    assert.equal(await v.button("File the proof").count(), 0);
    await v.picture("left-behind");
    await v.press(v.button("Open the shipment page"));
    await v.until("The shipper does not wait for its money", () =>
      v.button("Return 30 XLM").isVisible(),
    );
  });
  await v.check("the layout while the money waits", () => v.layout());
  await v.picture("the-money-waits");
  await v.must("the proof can still be filed from there", async () => {
    await v.press(v.button("or open trip 2 to file its proof"));
    await v.until("No quiet way", () => v.button("or file the proof after all").isVisible());
    assert.equal(await v.button("File the proof").count(), 0);
  });
  await v.picture("trip-2-left");
  await v.must("the shipper gets the bonus back after the deadline", async () => {
    await v.pass(301);
    await v.press(v.button("Return the 30 XLM"));
    await v.until("The money line is wrong", () => v.holds(money(0, 205, 30)));
  });
}
/** A ledger that takes its time to record a refused lie, as Testnet does. No press may be lost meanwhile. */
async function slowLedger(v: Visitor) {
  await firstPickup(v);
  await v.must("the pickup is signed", async () => {
    await v.press(v.button("Sign the pickup"));
    await v.until("The pickup is not on the page", () => v.button("Open the box").isVisible());
  });
  await toCheat(v);
  await v.page.evaluate(() => {
    const { chain } = (window as unknown as FakeWindow).steedShip;
    const { recordRefusal } = chain;
    chain.recordRefusal = async (...given) => {
      await new Promise((done) => setTimeout(done, 3000));
      return recordRefusal(...given);
    };
  });
  await v.must("the presses after a refused lie are not lost", async () => {
    for (const [n, lie] of LIES.entries()) {
      await v.press(v.button(lie));
      await v.until("No stamp", async () => (await v.page.locator(".stamp").count()) === n + 1);
      assert(await v.page.getByText("Sending the same lie").count(), "The ledger was not slow");
    }
    await v.press(v.button("Settle with the real proof"));
    await v.until("The trip is not settled", () => v.holds(money(155, 60, 20)), v.patience + 6000);
  });
  await v.must("the proof lands after both lies", async () => {
    const acts = await v.page.evaluate(() =>
      (window as unknown as FakeWindow).steedShip.chain.sent.flatMap((act) =>
        act.kind === "prove" ? [(act as { cold?: boolean }).cold] : [],
      ),
    );
    assert.deepEqual(acts, [true, true, false]);
  });
}
/** Goes on to the cheat of trip 1 and tells a lie that Stellar does not answer. */
async function silentCheat(v: Visitor) {
  await toCheat(v);
  await v.must("a lie with no answer is not refused", async () => {
    await v.page.evaluate(() => {
      const { chain } = (window as unknown as FakeWindow).steedShip;
      const silent = async () => ({ kind: "silent", why: "down" });
      const { ask } = chain;
      // Every read and the question about the real proof are answered, so only the lie itself is not. The box was
      // opened, so the lie is the one that says cold.
      chain.ask = (act) => ((act as { cold?: boolean }).cold ? silent() : ask(act));
      Object.assign(chain, { send: silent, recordRefusal: silent });
    });
    await v.press(v.button("Change the answer"));
    await v.until("No word about the press", async () =>
      (await v.slip().innerText()).includes("That is not a refusal."),
    );
    assert.equal(await v.page.locator(".stamp").count(), 0, "The lie is stamped as refused");
  });
  await v.picture("silent-cheat");
}
async function steedDown(v: Visitor) {
  await firstPickup(v);
  await v.page.evaluate(async () => {
    const { api } = (window as unknown as FakeWindow).steedShip;
    // The page's own fault class, so the screens read it as a server that does not answer.
    const fault = await api
      .as("")
      .get("")
      .catch((error: Error) => error.constructor as new (...given: unknown[]) => Error);
    api.as = () =>
      new Proxy({} as ReturnType<typeof api.as>, {
        // Without a "then", or an await would take the stand-in for a promise.
        get: (_, name) =>
          name === "then"
            ? undefined
            : async () => {
                throw new (fault as new (...given: unknown[]) => Error)(
                  0,
                  "NO_ANSWER",
                  "Steed is not answering.",
                  true,
                );
              },
      });
  });
  await v.must("a trip goes on without Steed", async () => {
    await v.press(v.button("Sign the pickup"));
    await v.until("The pickup is not on the page", () => v.button("Open the box").isVisible());
    await v.until("The money line is wrong", () => v.holds(ownMoney(1, false), true));
  });
  await v.picture("steed-trip");
  await v.must("a list says that Steed is not answering", async () => {
    // The menu has the one list of the company on screen: the carrier's work, or the next stop's arrivals.
    const own = /^(Board|Work|Arrivals)/;
    await v.press(v.page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: own }));
    await v.until("The company's list did not open", async () =>
      ["/board", "/work", "/arrivals"].includes(v.path()),
    );
    await v.until("The list does not say it", async () =>
      (await v.page.locator("main").innerText()).includes("Steed is not answering."),
    );
  });
  await v.picture("steed-board");
}

/** Who the header says acts now: "Demo, Brine Line Marine, carrier of trip 1. Change company." */
const acting = async (v: Visitor) =>
  (await v.page.locator("header.top .chip .seat").first().getAttribute("aria-label")) ?? "";
/**
 * One acting company on every screen. A carrier acts, and Home's one button still opens the shipper's plan. Then the
 * board's "Go on as" opens the pickup as the company in the button, and the next plain link shows the same one.
 */
async function goOnAs(v: Visitor) {
  await v.must("Try the demo opens a plan that can be locked", () => setUp(v));
  await v.page.goto("/work?seat=2");
  await v.must("a carrier chosen by its address acts on its work list", () =>
    v.until("The header does not name it", async () =>
      (await acting(v)).startsWith("Demo, Brine Line Marine"),
    ),
  );
  await v.check("a person can still sign in beside a company of the demo, also on a phone", async () => {
    const dialog = v.page.getByRole("dialog", { name: "Sign in", exact: true });
    const opens = async (inside: string) => {
      await v.press(v.page.locator(inside).getByRole("button", { name: "Sign in", exact: true }));
      await dialog.waitFor();
      await v.page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(v.path(), "/work");
    };
    await opens("header.top .chip");
    const size = v.page.viewportSize();
    await v.page.setViewportSize({ width: 390, height: 844 });
    await v.press(v.page.getByRole("button", { name: "Menu" }));
    await v.picture("sign-in-in-the-menu");
    await opens("#ship-menu");
    if (size) await v.page.setViewportSize(size);
  });
  await v.page.goto("/");
  await v.must("Carry on with Order 204 opens the plan while a carrier acts", async () => {
    const slip = v.page.locator(".home-slip").first();
    await v.until("Home does not say who is next", async () =>
      (await slip.innerText()).includes("Next: Alder Vale Medical locks 235 XLM"),
    );
    await v.press(slip.getByRole("button", { name: "Carry on with Order 204" }));
    await v.until("The plan did not open", async () => at("/shipments/[id]/plan").test(v.path()));
    await v.until("The plan has no Lock button", () => v.button("Lock 235 XLM").isVisible());
  });
  await v.must("the money is locked", async () => {
    await v.press(v.button("Lock 235 XLM"));
    await v.until("The money line is wrong", () => v.holds(money(235, 0)));
  });
  // The plan opens trip 1 by itself after the lock, and that screen names the stop that hands over. The shipper's
  // board is asked for by its seat, as the company menu does.
  await v.page.goto("/board?seat=1");
  const press = v.page.locator("main").getByRole("link", { name: "Go on as Brine Line Marine" });
  await v.must("the board says who is next and offers to go on as them", async () => {
    await v.until("No next step on the board", async () =>
      (await v.headline()).startsWith("Next: Brine Line Marine picks up the box by"),
    );
    await v.until("No button to go on", () => press.isVisible());
  });
  await v.picture("go-on-board");
  await v.must("Go on as Brine Line Marine opens the pickup as Brine Line Marine", async () => {
    await v.press(press);
    await v.until("The trip did not open", async () => at("/shipments/[id]/trips/1").test(v.path()));
    await v.until("No pickup to sign", () => v.button("Sign the pickup").isVisible());
    await v.until("The header names another company", async () =>
      (await acting(v)).startsWith("Demo, Brine Line Marine"),
    );
  });
  await v.picture("go-on-trip");
  await v.must("the next plain link shows the same company", async () => {
    await v.page.goto("/work");
    await v.until("The work list is another company's", async () =>
      (await acting(v)).startsWith("Demo, Brine Line Marine"),
    );
    assert.equal(await v.headline(), "Your work");
  });
}

/**
 * An address that is no page. The server builds that page once, without the address, and the browser has the address.
 * Both show the product's header, so the page does not break while it loads: a page that broke fails the run.
 */
async function noPage(v: Visitor) {
  // The last ones are not there in this release, or have no such trip. They stand in the frame of the shipments' pages.
  const gone = ["/shipments/none/trips/0", ...(ON.result ? [] : ["/result"])];
  for (const path of ["/nope", "/missions/none/at/all", "/board/none", ...gone]) {
    await v.page.goto(path);
    await v.check(`${path} is no page and has the product's menu`, async () => {
      // The header is ready once the browser has the whole page. A page that broke on the way has said so by then.
      await v.page.locator(".chip[data-ready]").waitFor();
      const menu = await v.page.locator("nav.bar a").allTextContents();
      assert.deepEqual(menu, ["Home", "Check a link", "Docs"]);
      // A shared page belongs to Home, also where it is not there.
      if (path !== "/result") assert.equal(await v.page.locator(".top [aria-current]").count(), 0);
      assert.equal(await v.page.getByRole("link", { name: "Steed, home" }).count(), 1);
      assert.equal(await v.headline(), "Page not found.");
      await v.layout();
    });
  }
  await v.picture("no-page");
  await Bun.sleep(300);
}

/** Signing in lies over the page: it opens and closes in place, and an old link opens it over Home. */
async function signInOver(v: Visitor) {
  const dialog = v.page.getByRole("dialog", { name: "Sign in", exact: true });
  const opener = v.page.locator(".chip").getByRole("button", { name: "Sign in", exact: true });
  const shut = () => v.until("The dialog is still open", async () => !(await dialog.isVisible()));
  const back = () =>
    v.until("The focus is not back on the button", () =>
      opener.evaluate((one) => one === document.activeElement),
    );
  // A browser with no passkeys still has a way in.
  await v.page.addInitScript(() => Reflect.deleteProperty(window, "PublicKeyCredential"));
  await v.page.goto("/");
  await v.page.locator(".chip[data-ready]").waitFor();
  const before = v.page.url();
  await v.must("Sign in opens over the page", async () => {
    await v.press(opener);
    await dialog.waitFor();
    assert.equal(v.page.url(), before);
    assert(await dialog.evaluate((one) => one.contains(document.activeElement)), "The focus is outside");
  });
  await v.check("a browser without passkeys is offered Varial and the demo", async () => {
    await dialog.getByText("This browser cannot use passkeys.").waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Continue with a passkey" }).count(), 0);
    assert(await dialog.getByRole("button", { name: "Connect Varial" }).isVisible());
    assert(await dialog.getByRole("button", { name: "Try the demo" }).isVisible());
  });
  await v.check("the layout with the dialog open", () => v.layout());
  await v.picture("sign-in");
  await v.check("Escape closes it", async () => {
    await v.page.keyboard.press("Escape");
    await shut();
    await back();
  });
  await v.check("its Close button closes it", async () => {
    await v.press(opener);
    await v.press(dialog.getByRole("button", { name: "Close" }));
    await shut();
    await back();
    assert.equal(v.page.url(), before);
  });
  await v.check("a press outside closes it", async () => {
    await v.press(opener);
    await dialog.waitFor();
    await v.page.mouse.click(8, 8);
    await shut();
    await back();
  });
  await v.check("an old link to the sign-in is Home with the dialog open", async () => {
    await v.page.goto("/start");
    await dialog.waitFor();
    assert.equal(await v.headline(), "Prove every trip. Pay every carrier.");
  });
}

/**
 * Light, dark, or as the device says. The page follows the device until somebody chooses, a choice outlives a reload,
 * and the page never shows the other theme on its way in.
 */
async function themes(v: Visitor) {
  type Seen = typeof globalThis & { grounds: string[] };
  // Every ground the page has shown, frame by frame, from the moment it has one.
  await v.page.addInitScript(() => {
    const seen = window as unknown as Seen;
    seen.grounds = [];
    const look = () => {
      if (document.querySelector(".ship")) {
        const now = getComputedStyle(document.documentElement).backgroundColor;
        if (seen.grounds.at(-1) !== now) seen.grounds.push(now);
      }
      requestAnimationFrame(look);
    };
    look();
  });
  const grounds = () => v.page.evaluate(() => (window as unknown as Seen).grounds);
  const bar = () =>
    v.page.evaluate(
      () =>
        [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].find(
          (one) => !one.media || matchMedia(one.media).matches,
        )?.content,
    );
  const [light, dark] = [GROUND.light, GROUND.dark].map((hex) => {
    const [r, g, b] = [1, 3, 5].map((n) => Number.parseInt(hex.slice(n, n + 2), 16));
    return `rgb(${r}, ${g}, ${b})`;
  }) as [string, string];
  const choose = async (name: string) => {
    if (!v.way.touch) {
      // The header's button turns light and dark. System is in the foot.
      if (name === "System")
        await v.press(v.page.locator(".choose").getByText(name, { exact: true }).last());
      else await v.press(v.page.getByRole("button", { name: "Switch between light and dark" }));
      return;
    }
    await v.press(v.page.getByRole("button", { name: "Menu" }));
    const choice = v.page.locator(".pop:popover-open").getByText(name, { exact: true });
    await v.press(choice);
    await v.page.keyboard.press("Escape");
  };
  // Styles that come late are where another theme would show.
  await v.page.route("**/*.css", async (route) => {
    await Bun.sleep(250);
    await route.fallback();
  });
  await v.page.emulateMedia({ colorScheme: "dark" });
  await v.page.goto("/");
  await v.page.locator(".chip[data-ready]").waitFor();
  await v.check("a new visitor gets the device's theme, and no other for a moment", async () => {
    assert.deepEqual(await grounds(), [dark]);
    assert.equal(await bar(), GROUND.dark);
  });
  await v.check("the page follows the device while it is open", async () => {
    await v.page.emulateMedia({ colorScheme: "light" });
    await v.until("It stays dark", async () => (await grounds()).at(-1) === light);
    assert.equal(await bar(), GROUND.light);
  });
  await v.check(
    "a choice wins over the device, and is there from the start after a reload",
    async () => {
      await choose("Dark");
      await v.until("It stays light", async () => (await grounds()).at(-1) === dark);
      await v.page.reload();
      await v.page.locator(".chip[data-ready]").waitFor();
      assert.deepEqual(await grounds(), [dark]);
      assert.equal(await bar(), GROUND.dark);
    },
  );
  await v.check("System gives the page back to the device", async () => {
    await choose("System");
    await v.until("It stays dark", async () => (await grounds()).at(-1) === light);
    await v.page.reload();
    await v.page.locator(".chip[data-ready]").waitFor();
    assert.deepEqual(await grounds(), [light]);
  });
  await v.check("Home says what it must, in both themes", () => v.says("Home"));
  await v.check("the foot says what it must, in both themes", () => v.says("every page's foot"));
  await v.check("Get started says what a passkey costs, before the first prompt", async () => {
    await v.press(v.page.getByRole("button", { name: "Get started" }));
    await v.page.getByRole("dialog", { name: "Create your company", exact: true }).waitFor();
    // The window fades in.
    await v.until("It does not", () => v.says("making a company").then(() => true));
    await v.layout();
  });
  await v.picture("get-started");
}

const says = (v: Visitor, words: string) =>
  v.until(`The page does not say "${words}"`, async () =>
    (await v.page.locator("main").innerText()).replace(/\s+/g, " ").includes(words),
  );
const pressed = (v: Visitor, role: "button" | "link", name: string) =>
  v.press(v.page.getByRole(role, { name, exact: true }).first());

/** A wrong company is taken off, an invitation is cancelled, and the order is copied into a draft that is deleted. */
async function wrongCompany(v: Visitor) {
  await v.must("Try the demo opens a plan that can be locked", () => setUp(v));
  const plan = v.path();
  await v.must("a wrong company is taken off the plan", async () => {
    await v.press(v.page.locator("summary", { hasText: "Change a company or the route" }));
    await says(v, "Is one of them wrong? Remove it now and invite again. After the lock you cannot.");
    await pressed(v, "button", "Remove Kestrel Freight from trip 2");
    await says(v, "Kestrel Freight is off this plan. Invite a company for trip 2.");
    await says(v, "6 of 7 have accepted.");
  });
  await v.must("another company is invited, and that invitation is cancelled", async () => {
    const place = v.page.locator("#trip-2");
    await place.getByLabel("Carrier's name").fill("Marlow Haulage");
    await v.press(place.getByRole("button", { name: /^Make link/ }));
    const copy = place.getByRole("button", { name: "Copy link" });
    await v.until("No link to copy", () => copy.isVisible());
    await v.check("the layout of a plan with an invitation", () => v.layout());
    await v.picture("plan-invited");
    // The link can be copied again later, also after the page was closed.
    const link = await copied(copy);
    // It carries its token and no logger's key.
    assert.match(link, /\/invite#[\w.-]+$/);
    await v.page.reload();
    await v
      .press(v.page.locator("summary", { hasText: "Change a company or the route" }))
      .catch(() => {});
    assert.equal(await copied(copy), link);
    await pressed(v, "button", "Cancel the invitation for Marlow Haulage");
    await says(v, "The invitation for Marlow Haulage is cancelled. Its link opens nothing now.");
    await v.until("The old link is still offered", async () => !(await copy.count()));
  });
  await v.must("the order is copied into a new one", async () => {
    await pressed(v, "link", "Copy into a new order");
    await says(v, "Copied from order 204, with its goods, its stops and its prices.");
    await v.check("the layout of a copied order", () => v.layout());
    await v.picture("order-copied");
    const number = v.page.getByLabel("Order number");
    assert.equal(await number.inputValue(), "");
    assert.equal(await v.page.getByLabel("Deliver to").inputValue(), "Harbor Street Clinic");
    await v.page.getByLabel("Needed by").fill("2031-01-15T09:00");
    await number.fill("205");
    await pressed(v, "button", "Next: the route");
    assert.equal(await v.page.getByLabel("Stop 1, company").inputValue(), "Sorrel Biologics");
    await v.check("the layout of a copied route", () => v.layout());
    await v.picture("order-copied-route");
    await pressed(v, "button", "Next: the companies");
    await says(v, "Order 205. You are Alder Vale Medical, the shipper.");
    assert.notEqual(v.path(), plan);
    await v.check("the layout of a copied plan", () => v.layout());
    await v.picture("plan-copied");
  });
  await v.must("the draft is deleted in two presses, and the first order stays", async () => {
    const draft = v.path();
    await pressed(v, "button", "Delete this draft");
    await says(
      v,
      "Delete order 205? Its invitations stop working. Nothing was locked, so no money moves.",
    );
    await v.picture("plan-delete");
    await pressed(v, "button", "Yes, delete it");
    await v.until("The board did not open", async () => at("/board").test(v.path()));
    await v.until("Order 205 is still on the board", async () => {
      const words = await v.page.locator("main").innerText();
      return words.includes("Order 204") && !words.includes("Order 205");
    });
    await v.page.goto(draft);
    await says(v, "There is no shipment here for Alder Vale Medical.");
  });
}

/**
 * A person's own company, from making it to money that is locked and comes back. Every trip is approved by itself, and
 * what was closed is never signed.
 */
async function ownCompany(v: Visitor) {
  const { page } = v;
  const dialog = page.getByRole("dialog");
  const seen = async (screen: keyof typeof SAYS, picture: string) => {
    await v.check(`the layout: ${screen}`, () => v.layout());
    await v.check(`${screen} says what it must, in both themes`, () => v.says(screen));
    await v.picture(picture);
  };
  const write = (label: string, words: string) => page.getByLabel(label, { exact: true }).fill(words);
  await v.must("a company is made and named", async () => {
    await page.goto("/start");
    await v.press(dialog.getByRole("button", { name: "Create a passkey" }));
    await dialog.getByLabel("Company name").fill("North Pier Foods");
    await v.press(dialog.getByRole("button", { name: "Save the name" }));
    await v.until("The dialog is still open", async () => !(await dialog.isVisible()));
  });
  await v.must("its board offers a first order, and the demo beside it", async () => {
    await page.goto("/board");
    await v.until("No headline", async () => (await v.headline()) === "Send your first order.");
    await says(v, "You have 10,000 test XLM. Write what you send, and who carries it.");
    assert(await page.getByRole("button", { name: "Try the demo" }).isVisible());
    await seen("a company with no order", "own-nothing-yet");
    await page.locator(".chip[data-ready] button.seat").click();
    await v.press(dialog.page().getByRole("button", { name: /^Address( and balance)?$/ }));
    // The window slides in, and its words cannot be read until it has.
    await v.until("No window", () => v.says("the company's window").then(() => true));
    await seen("the company's window", "own-window");
    await page.keyboard.press("Escape");
    await v.until("The window stays", async () => !(await dialog.isVisible()));
    await pressed(v, "link", "Write an order");
  });
  await v.must("what is missing is said at its own field", async () => {
    await v.until("No first step", async () => (await v.headline()) === "What are you sending?");
    await seen("a new order", "own-order-1");
    await pressed(v, "button", "Next: the route");
    await says(v, "Say what it is.");
    assert.equal(await v.headline(), "What are you sending?");
  });
  await v.must("the goods, the place and the date lead to the route", async () => {
    await write("What", "Insulin");
    await write("How many", "1200");
    await write("Unit", "pens");
    await write("Deliver to", "Harbor Street Clinic");
    await write("Town or place", "North point");
    await page.getByLabel("Needed by").fill("2031-01-18T09:00");
    await write("Order number", "205");
    await pressed(v, "button", "Next: the route");
    await v.until("No second step", async () => (await v.headline()) === "Which way does it go?");
    await seen("a new route", "own-order-2");
  });
  await v.must("a stop is added, and trip 2 gets a price of its own", async () => {
    await write("Stop 1, company", "Sorrel Biologics");
    await write("Stop 1, town or place", "West pier");
    await pressed(v, "button", "Add a stop before the last");
    await write("Stop 2, company", "Bayline Depot");
    await write("Stop 2, town or place", "East shore");
    await pressed(v, "button", "Change trip 2");
    await write("At delivery", "35");
    await write("Sealed and cold", "10");
    await v.check("the layout of a trip's price and deadlines", () => v.layout());
    await v.picture("own-order-2-trip");
    // An open form is not lost by going on.
    assert.equal(
      await page.getByRole("button", { name: "Next: the companies" }).getAttribute("aria-disabled"),
      "true",
    );
    await pressed(v, "button", "Save trip 2");
    await says(v, "Trip 2, 55 XLM");
  });
  await v.must("Back in the browser keeps what was written", async () => {
    await page.goBack();
    await v.until("Not the first step", async () => (await v.headline()) === "What are you sending?");
    assert.equal(await page.getByLabel("Order number").inputValue(), "205");
    await page.goForward();
    await v.until("Not the second step", async () => (await v.headline()) === "Which way does it go?");
    assert.equal(await page.getByLabel("Stop 2, company").inputValue(), "Bayline Depot");
    await pressed(v, "button", "Next: the companies");
    await v.until("No plan", async () => (await v.headline()) === "Invite the companies.");
  });
  const plan = v.path();
  const links: string[] = [];
  await v.must("every company gets a link of its own", async () => {
    await v.press(page.locator("summary", { hasText: "What to know before the lock" }));
    await seen("inviting the companies", "own-order-3");
    const places = page.getByRole("list", { name: "Stops and trips, in order" }).locator(":scope > li");
    for (const [n, carrier] of [null, "Kestrel Freight", null, "Swift Wing Air", null].entries()) {
      // A stop already has its name on the route.
      if (carrier) await places.nth(n).getByLabel("Carrier's name").fill(carrier);
      await v.press(places.nth(n).getByRole("button", { name: /^Make link/ }));
      const copy = places.nth(n).getByRole("button", { name: "Copy link" });
      links.push(await copied(copy, () => v.press(copy)));
    }
    assert.equal(new Set(links).size, 5);
    await v.check("the layout with every link", () => v.layout());
    await v.picture("own-invited");
  });
  await v.must("a carrier reads what is paid, and that nothing is locked yet", async () => {
    await page.goto("about:blank");
    await page.goto(links[1]!);
    await v.until("No invitation", async () =>
      (await v.headline()).startsWith("North Pier Foods invites you to carry trip 1 of 2"),
    );
    for (const words of ["10 XLM", "50 XLM", "20 XLM", "Nobody has accepted as Bayline Depot yet."])
      await says(v, words);
    await seen("an invitation to carry", "own-invitation");
    await page.goto("about:blank");
    await page.goto(links[2]!);
    await v.until("No invitation", async () => (await v.headline()).includes("to be the stop"));
    await seen("an invitation to be a stop", "own-invitation-stop");
  });
  await v.must("every company accepts, and the plan can be checked", async () => {
    await page.goto("/work");
    await world(v);
    // Each company has a browser of its own. Here the fake server is told what theirs would send.
    await page.evaluate(
      async (tokens) => {
        type Own = {
          seats: { signer: { address: string } }[];
          api: { as(address: string): { accept(token: string): Promise<unknown> } };
        };
        const { seats, api } = (window as unknown as { steedShip: Own }).steedShip;
        for (const [n, token] of tokens.entries())
          await api.as(seats[n + 1]!.signer.address).accept(token);
      },
      links.map((link) => new URL(link).hash.slice(1)),
    );
    await page.goto(plan);
    await v.until("No Lock button", () => v.button("Lock 135 XLM").isVisible());
    assert(await v.holds(money(0, 0, 0, 135)), "The page does not say 135 XLM");
    await seen("check and lock", "own-check-and-lock");
  });
  const opens = async () => (await fakeLedger(v)).opens.length;
  await v.must("the first approval closed locks nothing", async () => {
    await v.press(v.button("Lock 135 XLM"));
    await v.until("No approval", () => dialog.getByText("Trip 1 of 2. Lock 80 XLM?").isVisible());
    await seen("one approval", "own-approval-1");
    // What the button does not say stands under it, on the screen and not below its edge.
    const back = dialog.getByText("Until the pickup you can take it back.");
    await v.until("The last words are below the edge", async () => {
      const { y, height } = (await back.boundingBox())!;
      return y + height <= page.viewportSize()!.height;
    });
    await page.keyboard.press("Escape");
    await v.until("The window stays", async () => !(await dialog.isVisible()));
    await says(v, "You closed the approval. Nothing was signed.");
    // Why nothing happened stands where the person is looking: over the button that was pressed.
    const said = (await page.getByRole("alert").getByText("Nothing was signed.").boundingBox())!;
    const lock = (await v.button("Lock 135 XLM").boundingBox())!;
    const above = lock.y - said.y - said.height;
    assert(said.y >= 0 && above >= 0 && above < 120, `The words are ${above} px over the button`);
    assert.equal(await opens(), 0);
  });
  await v.must("the second approval closed leaves one trip locked", async () => {
    await v.press(v.button("Lock 135 XLM"));
    await v.press(dialog.getByRole("button", { name: "Approve 80 XLM" }));
    await v.until("No second approval", () => dialog.getByText("Trip 2 of 2. Lock 55 XLM?").isVisible());
    assert.equal(await opens(), 1);
    assert.match(await dialog.innerText(), /Trip 1 is locked\. Closing this leaves it locked/);
    await v.picture("own-approval-2");
    await v.press(dialog.getByRole("button", { name: "Close" }));
    await v.until("Not one lock", () => v.holds(money(80, 0, 0, 55)));
    await says(v, "80 XLM is locked in 1 waybill. You closed the approval. Trip 2 was not locked.");
    assert.equal(await opens(), 1);
    await v.check("the layout with one of two trips locked", () => v.layout());
    await v.picture("own-one-of-two");
  });
  await agrees(v, "with one of two trips locked");
  await v.must("the board says which trip has no money", async () => {
    await page.goto("/board");
    await v.until("No headline", async () => (await v.headline()) === "Trip 2 is not locked.");
    assert(await v.holds(money(80, 0, 0, 55)), "The board's money is wrong");
    await v.check("the layout of a board with a trip to lock", () => v.layout());
    await v.picture("own-board");
  });
  await v.must("only the missing trip is asked for and locked", async () => {
    await page.goto(plan);
    await v.press(v.button("Lock trip 2, 55 XLM"));
    await v.press(dialog.getByRole("button", { name: "Approve 55 XLM" }));
    await v.until("The money line is wrong", () => v.holds(money(135, 0)));
  });
  await lockedOnce(v, 2);
  await v.must("trip 1 is taken back before its pickup", async () => {
    await page.goto(plan);
    await v.press(page.locator("#trip-1").getByRole("button", { name: "Take back 80 XLM" }));
    await v.until("No window", () => dialog.getByText("Take back 80 XLM?").isVisible());
    await seen("taking a trip back", "own-take-back");
    assert(await v.holds(money(135, 0)), "The money moved before the press");
    await v.press(dialog.getByRole("button", { name: "Take back 80 XLM" }));
    await v.until("The money line is wrong", () => v.holds(money(55, 0, 80)));
    await says(v, "Plan trip 1, second try");
    await v.picture("own-taken-back");
  });
  await agrees(v, "after a trip was taken back");
  await v.must("a sign-out in another tab leaves nothing of what this company had open", async () => {
    const said = page.getByText("80 XLM is back from trip 1.");
    await v.until("The page does not say what came back", () => said.first().isVisible());
    await v.press(page.locator("#trip-2").getByRole("button", { name: "Take back 55 XLM" }));
    await v.until("No window", () => dialog.getByText("Take back 55 XLM?").isVisible());
    const other = await page.context().newPage();
    await other.goto("/board");
    const chip = other.locator(".chip[data-ready] button.seat");
    const out = other.getByRole("button", { name: "Sign out" });
    // A press is lost while the header goes from the name it kept to the company it loaded. A person presses again.
    await v.until("The company's menu did not open", async () => {
      if (!(await out.isVisible())) await chip.click({ timeout: 1000 });
      return out.isVisible();
    });
    await out.click();
    // With a private order kept here, the company's window says what stays before it signs out.
    await other
      .getByRole("dialog")
      .getByRole("button", { name: "Sign out" })
      .click({ timeout: 2000 })
      .catch(() => {});
    await v.until("The window stays", async () => !(await dialog.isVisible()));
    await other.close();
    const { sent } = await fakeLedger(v);
    assert.equal(sent.filter((kind) => kind === "refund").length, 1);
    // The same company comes back to a page that starts anew.
    const phone = page.getByRole("button", { name: "Menu", exact: true });
    if (await phone.isVisible()) await v.press(phone);
    await v.press(
      page.locator("header").getByRole("button", { name: "Sign in" }).filter({ visible: true }),
    );
    await v.press(dialog.getByRole("button", { name: "Continue with a passkey" }));
    await v.until("The plan did not come back", () => page.locator("#trip-2").isVisible());
    assert.equal(await said.count(), 0);
  });
}

/** The stop does not take the box. It signs a report, and the money stays where it was. */
async function refuses(v: Visitor, trip: string) {
  await v.must("the stop refuses the box with a signed report", async () => {
    await v.page.goto(`${trip}/sign?seat=6`);
    await v.press(v.slip().getByRole("link", { name: "Refuse the box" }));
    await v.until("The report did not open", async () => v.path() === `${trip}/report`);
    await v.until("Refused is not chosen", () => v.page.getByLabel("Refused").isChecked());
    await v.check("the report says what it must, in both themes", () => v.says("refusing the box"));
    await v.check("the layout of the report", () => v.layout());
    await v.picture("report");
    await v.page.context().setOffline(true);
    await v.until("The button can be pressed with no connection", async () =>
      Bun.deepEquals(await v.button("Needs a connection").getAttribute("aria-disabled"), "true"),
    );
    await v.picture("no-connection");
    await v.page.context().setOffline(false);
    await v.press(v.button("Sign the report"));
    await says(v, "You refused the box.");
    await says(v, "Brine Line Marine still has it. Steed does not order it back");
    await says(v, "You can still sign for it. That pays Brine Line Marine 50 XLM.");
    await says(v, "70 XLM can go back to Alder Vale Medical, and to nobody else.");
    await v.check("the layout of a refused box", () => v.layout());
    await v.picture("refused");
    await v.press(v.button("See it as the shipper"));
    await says(v, "Pier 9 Cold Store refused the box. Brine Line Marine still has it.");
    assert(await v.holds(money(225, 10)), "The report moved money");
    await v.picture("refused-to-its-shipper");
    await v.page.goto(trip);
    await says(v, "Pier 9 Cold Store refused the box.");
    await v.picture("refused-trip");
  });
}

/** Nobody signs for the box. The plan asks who has it, the same carrier goes on, and the shared page finds no gap. */
async function missedDelivery(v: Visitor) {
  await v.must("Try the demo opens a plan that can be locked", () => setUp(v));
  const id = v.path().split("/")[2];
  const trip = `/shipments/${id}/trips/1`;
  await v.must("trip 1 is picked up and its delivery is missed", async () => {
    await v.press(v.button("Lock 235 XLM"));
    await v.until("Trip 1 did not open", async () => v.path() === trip);
    await v.press(v.button("Sign the pickup"));
    await says(v, "The simulated logger runs until the stop signs, also when this page is closed.");
    await v.check("the layout of a trip on the road", () => v.layout());
    await v.picture("trip-moving");
    await refuses(v, trip);
    // Fifteen seconds after a pickup the demo goes on to the stop's screen by itself. This trip is too late before that.
    await v.pass(1300);
    await v.page.goto(trip);
    await says(v, "Too late to sign for");
    await v.check("the shipper reads that nobody can stop the trip, in both themes", () =>
      v.says("a trip, to its shipper"),
    );
    await v.check("the layout of a late trip", () => v.layout());
    await v.picture("trip-late");
  });
  await v.must("the money comes back, and the plan asks who has the box", async () => {
    await v.page.goto(`/shipments/${id}/plan?seat=1`);
    await v.press(v.page.locator("#trip-1").getByRole("button", { name: "Return 70 XLM" }));
    await says(v, "Who has the box now?");
    await says(v, "Brine Line Marine keeps it and tries again");
    await says(v, "Another carrier takes it from Brine Line Marine");
    await says(
      v,
      "Is neither true? Steed cannot record a box that went back. Write a new order for it.",
    );
    await v.check("the layout of the question", () => v.layout());
    await v.picture("plan-who-has-the-box");
  });
  await v.must("the same carrier is locked again", async () => {
    await v.press(v.page.locator("#trip-1").getByRole("button", { name: "Save trip 1" }));
    await v.until("Trip 1 cannot be locked", () => v.button("Lock trip 1 again, 80 XLM").isVisible());
    await v.picture("plan-again");
    await v.press(v.button("Lock trip 1 again, 80 XLM"));
    await v.until("Trip 1 is not locked", async () =>
      /^Locked/.test(await v.page.locator("#trip-1 .stand").innerText()),
    );
  });
  await v.must("the second try is picked up and delivered", async () => {
    await v.page.goto(trip);
    await says(v, "The box is with Brine Line Marine.");
    await v.picture("trip-again");
    await v.press(v.button("Sign the pickup"));
    await says(v, "The simulated logger runs until the stop signs, also when this page is closed.");
    await v.pass(20);
    await v.until("The stop's screen did not open", async () => v.path() === `${trip}/sign`);
    await v.press(v.button("Sign for 400 doses, intact"));
    await v.until("Trip 1 is not delivered", () => v.holds(money(175, 70, 70)));
  });
  await v.must("the shared page finds no gap between the two tries", async () => {
    await v.page.goto(`/shipments/${id}?seat=1`);
    await v.check("the layout of a shipment with two tries of a trip", () => v.layout());
    await v.picture("shipment-again");
    await v.page.goto(await v.page.getByLabel("Full link").inputValue());
    await claims(
      v,
      (rows) =>
        rows.some(
          ([claim, verdict]) => claim === "Did the box change hands with no gap?" && verdict === "Holds",
        ) && rows.every(([, verdict]) => verdict !== "Does not hold"),
    );
    await v.check("the layout of the shared page of two tries", () => v.layout());
    await v.picture("shared-again");
  });
}

/**
 * An order from before private ones, which the server can read, goes on. Its first carrier is on another device, so the
 * plan and the trip hand over the key of its logger, and nothing on them speaks of a private order.
 */
async function olderOrder(site: Site, v: Visitor) {
  const { page } = v;
  const name = "Marlow Haulage";
  const tab = new Map<string, string>();
  const world = await storedWorld(
    { getItem: (key) => tab.get(key) ?? null, setItem: (key, words) => void tab.set(key, words) },
    undefined,
    { sample: "older" },
  );
  const { id, key, box } = world;
  const outside = world.api.as(fakeSigner("7a".repeat(32)).address);
  const shipper = world.api.as((world.seats[0] as (typeof world.seats)[number]).signer.address);
  await shipper.removeInvite(id, "carrier:1");
  const [invited] = await shipper.invite(id, [{ slot: "carrier:1", label: name }]);
  await outside.nameCompany(name);
  await outside.accept((invited as { token: string }).token);
  const order = world.kept.shipment(id)?.order as string;
  await page.addInitScript(
    ([at, ledger, own]) => {
      if (sessionStorage.getItem(at as string)) return;
      sessionStorage.setItem(at as string, ledger as string);
      localStorage.setItem("steed.ship.1", own as string);
    },
    [FAKE_KEY, tab.get(FAKE_KEY), JSON.stringify({ shipments: { [id]: { key, box, order } } })] as const,
  );
  const main = page.locator("main");
  await v.must("its plan locks as before, and says that the server can read it", async () => {
    await page.goto(`/shipments/${id}/plan?seat=1`);
    await v.until("No Lock button", () => v.button("Lock 235 XLM").isVisible());
    await v.check("the layout of an older order's plan", () => v.layout());
    await v.picture("older-plan");
    await v.press(v.button("Lock 235 XLM"));
    await v.until("Not three locks", async () => (await fakeLedger(v)).opens.length === 3);
    await page.goto(`/shipments/${id}?seat=1`);
    await says(v, OLD_ORDER);
    await v.check("the layout of an older order", () => v.layout());
    await v.picture("older-order");
  });
  /** The key in the link is the one that the waybill on the ledger names as its logger. */
  const handed = async (link: string) => {
    const [address, seed = ""] = link.split("#l1.");
    assert.equal(address, `${site.origin}/shipments/${id}/trips/1`);
    const { chain } = JSON.parse(
      (await page.evaluate((at) => sessionStorage.getItem(at), FAKE_KEY)) ?? "{}",
    );
    const loggers = chain.sent.map((act: { terms?: { logger: string } }) => act.terms?.logger);
    assert(loggers.includes(loggerKey(seed)), "The key is not the locked logger's");
  };
  const only = "Send it only to the company with this address.";
  await v.must("the plan hands over the logger's key, with the address it is for", async () => {
    await page.goto(`/shipments/${id}/plan?seat=1`);
    const hand = page.locator("#trip-1 .logger-link");
    await hand.getByText(only).waitFor();
    assert.deepEqual(await unsaid(page, [only]), []);
    await v.check("the layout of a plan with a logger link", () => v.layout());
    await v.picture("older-logger-link");
    await handed(
      await copied(hand.getByRole("button", { name: `Copy the logger link for ${name}`, exact: true })),
    );
  });
  await v.must("the trip does too", async () => {
    await page.goto(`/shipments/${id}/trips/1?seat=1`);
    await main.getByText(only).waitFor();
    await v.check("the layout of a trip with a logger link", () => v.layout());
    await v.picture("older-trip");
    await handed(
      await copied(
        main.getByRole("button", { name: new RegExp(`^Copy the (logger )?link for ${name}$`) }).first(),
      ),
    );
  });
  await v.must("its share link opens for a stranger", async () => {
    await page.goto(`/shipments/${id}?seat=1`);
    await main.getByRole("button", { name: "Copy the share link" }).waitFor();
    const link = await page.getByLabel("Shipment link").inputValue();
    assert.match(link, /#s1\./);
    await journey(reader(site, v, `${v.name}, its reader`), async (stranger) => {
      await stranger.page.goto(link);
      await stranger.must("the page reads all three waybills", () =>
        claims(stranger, (rows) => rows.length > 2 && rows.every(([, one]) => one !== "Does not hold")),
      );
      await stranger.check("the layout of an older order's shared page", () => stranger.layout());
      await stranger.picture("older-shared");
    });
  });
}

/** What the sample says in words, and the order's keys as this browser has them. */
async function ofTheOrder(v: Visitor, id: string) {
  const { key, box, order } = await v.page.evaluate(
    (id) => JSON.parse(localStorage.getItem("steed.ship.1") ?? "{}").shipments[id],
    id,
  );
  const { goods, deliverTo } = JSON.parse(order);
  return [key, box, goods[0].name, deliverTo, ...STOPS.map((stop) => stop.place)] as string[];
}
/** Everything that this browser keeps, without the pretend server and the pretend ledger of its tab. */
const keeps = (v: Visitor, page = v.page) =>
  page.evaluate(() =>
    [localStorage, sessionStorage]
      .flatMap((kept) => Object.entries(kept))
      .filter(([key]) => !key.startsWith("steed.ship.fake."))
      .flat()
      .join("\n"),
  );

/** The shipper's device lost what it kept. Its order's pages show the money and no word, and the money comes back. */
async function closedOrder(v: Visitor) {
  const { page } = v;
  await v.must("Try the demo opens a plan that can be locked", () => setUp(v));
  const id = v.path().split("/")[2] as string;
  const words = await ofTheOrder(v, id);
  await v.must("the order is locked, and then this browser forgets it", async () => {
    await v.press(v.button("Lock 235 XLM"));
    await v.until("Not three locks", async () => (await fakeLedger(v)).opens.length === 3);
    // A page that has no order open, so that nothing writes in between.
    await page.goto("/orders/new");
    await v.until("No form", async () => (await v.headline()) === "What are you sending?");
    await page.evaluate(
      ([at, id]) => {
        const world = JSON.parse(sessionStorage.getItem(at) ?? "{}");
        delete world.book;
        sessionStorage.setItem(at, JSON.stringify(world));
        localStorage.removeItem("steed.ship.private.1");
        const kept = JSON.parse(localStorage.getItem("steed.ship.1") ?? "{}");
        delete kept.shipments[id];
        localStorage.setItem("steed.ship.1", JSON.stringify(kept));
      },
      [FAKE_KEY, id] as const,
    );
  });
  const main = page.locator("main");
  const nothing = async () => {
    const shown = await main.innerText();
    assert.deepEqual(
      words.filter((one) => shown.includes(one)),
      [],
    );
  };
  for (const [screen, seat, row] of [
    ["", 1, "a closed order, to its shipper"],
    ["/plan", 1, "a closed order, to its shipper"],
    ["/trips/1", 1, "a closed order, to its shipper"],
    ["/trips/1/sign", 6, "a closed order, to a company in it"],
    ["/trips/1/report", 6, "a closed order, to a company in it"],
  ] as const)
    await v.check(`${screen || "the order"} is closed to seat ${seat}`, async () => {
      await page.goto(`/shipments/${id}${screen}?seat=${seat}`);
      await v.until("It is not closed", async () => (await v.headline()) === CLOSED.head);
      await says(v, SAYS[row][1]);
      await v.says(row);
      await nothing();
      await v.layout();
      await v.picture(`closed${screen.replaceAll("/", "-") || "-order"}-${seat}`);
    });
  for (const [screen, seat, name] of [
    ["/board", 1, CLOSED.head],
    ["/work", 2, CLOSED.open],
    ["/arrivals", 6, CLOSED.open],
  ] as const)
    await v.check(`${screen} has a row for the closed order`, async () => {
      await page.goto(`${screen}?seat=${seat}`);
      await v.until("No such row", () => main.getByRole("link", { name }).first().isVisible());
      assert.equal(await main.locator(".nextstep").count(), 0, "It sends to a page that is closed");
      await nothing();
      await v.layout();
      await v.picture(`closed-row-${seat}`);
    });
  await v.must("the shipper takes late money back without reading the order", async () => {
    await page.goto(`/shipments/${id}?seat=1`);
    const back = main.getByRole("button", { name: /^Take back 80 XLM/ }).first();
    // The box of trip 1 is never picked up.
    for (let n = 0; n < 40 && !(await back.isVisible()); n++) await v.pass(900);
    await v.press(back);
    await v.until("No money came back", async () => (await fakeLedger(v)).sent.includes("refund"));
    await nothing();
    await v.picture("closed-taken-back");
  });
}

/** A whole result link of an order that was never there. */
const NO_ORDER = `/result#r1.${"A".repeat(42)}E`;
/** An order that goes no further: its result is open, and then nobody signed for the goods. Then links that open nothing. */
async function unhappyResults(site: Site, v: Visitor) {
  const { page } = v;
  await v.must("Try the demo opens a plan that can be locked", () => setUp(v));
  const id = v.path().split("/")[2] as string;
  await v.must("three trips are locked", async () => {
    await v.press(v.button("Lock 235 XLM"));
    await v.until("Not three locks", async () => (await fakeLedger(v)).opens.length === 3);
  });
  const own = `/shipments/${id}?seat=1`;
  await page.goto(own);
  const { ids: waybills } = await fakeLedger(v);
  const link = await resultOf(site, v, "open", waybills);
  await v.must("nobody picks a box up, and all the money comes back", async () => {
    await page.goto(`/shipments/${id}/plan?seat=1`);
    const dialog = page.getByRole("dialog");
    for (let n = 1; n <= 3; n++) {
      await v.press(page.locator(`#trip-${n}`).getByRole("button", { name: /^Take back \d+ XLM$/ }));
      await v.press(dialog.getByRole("button", { name: /^Take back \d+ XLM$/ }));
      await v.until(`Trip ${n} is not back`, async () => {
        const { sent } = await fakeLedger(v);
        return sent.filter((kind) => kind !== "open").length === n && !(await dialog.count());
      });
    }
  });
  await page.goto(own);
  const later = await resultOf(site, v, "not-arrived", waybills);
  if (!link) return;
  await v.check("the order has one result link, whatever comes of it", async () => {
    assert.equal(later, link);
  });
  await journey(reader(site, v, `${v.name}, a reader with bad links`), async (other) => {
    const { page } = other;
    const nothing = async (words: readonly [string, string]) => {
      await other.until(
        `It does not say "${words[0]}"`,
        async () => (await other.headline()) === words[0],
      );
      assert.deepEqual(await unsaid(page, words), []);
      assert.equal(await page.evaluate(() => location.href), `${site.origin}/result`);
      await other.layout();
    };
    await page.goto(link);
    await other.until(
      "The result did not open",
      async () => (await other.headline()) === RESULT.head["not-arrived"],
    );
    await other.check("half a link opens nothing, also over an order that was open", async () => {
      // The same tab, so the page does not load again.
      await page.evaluate((half) => location.assign(half), link.slice(0, -4));
      await nothing(RESULT.broken);
      await other.picture("result-half-a-link");
      await page.reload();
      await nothing(RESULT.broken);
    });
    await other.check("a link of no order says so", async () => {
      await page.goto(NO_ORDER);
      await nothing(RESULT.none);
      await other.picture("result-of-no-order");
    });
    await other.check("the page alone, without a link, opens nothing", async () => {
      await page.evaluate(() => sessionStorage.removeItem("steed.result"));
      await page.goto("/result");
      await nothing(RESULT.broken);
    });
  });
}

/** "Delete the keys" leaves no word and no key of an order in the browser, also where another tab still shows it. */
async function deletesKeys(v: Visitor) {
  const { page } = v;
  await v.must("Try the demo opens a plan that can be locked", () => setUp(v));
  const id = v.path().split("/")[2] as string;
  const words = await ofTheOrder(v, id);
  const left = async () => {
    const kept = await keeps(v);
    return words.filter((one) => kept.includes(one));
  };
  assert.deepEqual(await left(), words, "The search does not find what is there");
  const other = await page.context().newPage();
  const old = new Visitor(`${v.name}, its other tab`, other, v.way, v.patience, v.pass, v.fake);
  const plan = v.path();
  await v.must("another tab has an order open too", async () => {
    await other.goto(plan);
    // A tab has a pretend ledger of its own, and the order in it is another one.
    await other.goto("/orders/new");
    await other.getByLabel("What", { exact: true }).fill("Insulin of the other tab");
  });
  // A result link that was opened here is a key as well. A tab that shows it lets it go with the others.
  const third = await page.context().newPage();
  const customer = new Visitor(
    `${v.name}, a tab with a result`,
    third,
    v.way,
    v.patience,
    v.pass,
    v.fake,
  );
  const opened = () => third.evaluate(() => sessionStorage.getItem("steed.result"));
  if (ON.result)
    await v.must("a third tab has a result link open", async () => {
      await third.goto(NO_ORDER);
      await customer.until("It is not open", async () => (await customer.headline()) === RESULT.none[0]);
      assert(await opened());
    });
  const forgets = async () => {
    await v.press(page.locator(".chip[data-ready] button.seat[popovertarget]"));
    await v.press(page.getByRole("button", { name: "Forget these companies" }));
    await v.until("It does not say what goes", async () =>
      (await page.getByRole("dialog").innerText()).replace(/\s+/g, " ").includes(FORGETS),
    );
    await v.picture("forget-asks");
    await v.press(page.getByRole("button", { name: "Forget them now" }));
  };
  await v.must("a browser that lets nothing go says so, and the next press deletes", async () => {
    await page.goto("/work");
    await page.locator(".chip[data-ready]").waitFor();
    await page.evaluate(() => {
      const { removeItem } = Storage.prototype;
      Storage.prototype.removeItem = () => {};
      Object.assign(window, {
        letsGo: () => {
          Storage.prototype.removeItem = removeItem;
        },
      });
    });
    await forgets();
    await v.until("It says that all is deleted", async () => (await v.headline()) === NOT_DELETED[0]);
    await says(v, NOT_DELETED[1]);
    await v.check("the layout of a deletion that did not go through", () => v.layout());
    await v.picture("not-deleted");
    // The browser refuses the second press too, and the page has to go on saying so.
    await pressed(v, "button", "Try again");
    await v.until("It says that all is deleted", async () => (await v.headline()) === NOT_DELETED[0]);
    assert.deepEqual(await left(), words, "Something is gone that the page says is there");
    await page.evaluate(() => (window as never as { letsGo(): void }).letsGo());
    await pressed(v, "button", "Try again");
    await v.until("Home did not open", async () => v.path() === "/");
  });
  await v.must("no word and no key is left", async () => assert.deepEqual(await left(), []));
  await v.must("the other tab says so, and writes nothing any more", async () => {
    await old.until("No notice", () =>
      other.getByRole("alert").getByText(DELETED_HERE[0], { exact: true }).isVisible(),
    );
    assert.deepEqual(await unsaid(other, [DELETED_HERE[0]]), []);
    await old.check("the layout with the notice", () => old.layout());
    await old.picture("deleted-in-another-tab");
    await other.getByLabel("Deliver to", { exact: true }).fill("Harbor Street Clinic");
    await other.getByRole("button", { name: "Next: the route" }).click();
    await Bun.sleep(500);
    assert.deepEqual(await left(), []);
    assert(!(await keeps(v)).includes("Insulin"), "The old tab wrote its order");
  });
  if (ON.result)
    await v.must("the tab with the result has let its link go", async () => {
      await customer.until("It stays", async () => (await customer.headline()) === RESULT.broken[0]);
      assert.equal(await opened(), null);
      await third.close();
    });
  await v.must("a page that is loaded again starts anew", async () => {
    await other.getByRole("button", { name: DELETED_HERE[1] }).click();
    await old.until("The notice stays", async () => !(await other.getByText(DELETED_HERE[0]).count()));
    await other.close();
  });
}

async function fake(site: Site) {
  // Forty pages that all draw at once keep each other waiting, so a journey begins when there is room for it.
  let room = Math.min(16, Math.max(2, availableParallelism() >> 1));
  const waiting: (() => void)[] = [];
  const open = async (name: string, way: Way) => {
    if (room) room--;
    else await new Promise<void>((go) => waiting.push(go));
    const v = await profile(site, name, way, { steed: "off", others: [], fake: true });
    v.page.context().once("close", () => {
      const next = waiting.shift();
      if (next) next();
      else room++;
    });
    return v;
  };
  const whole = (name: keyof typeof PLAY) => async (v: Visitor) => {
    if (!(await v.check("Try the demo opens a plan that can be locked", () => setUp(v))))
      // The failure stands. The fake world has a shipment of its own, and the rest is played on that one.
      await v.page.goto(`/shipments/${await fakeId(v)}/plan`);
    await shipment(site, v, name);
  };
  const phone: Way = { size: [390, 844], touch: true, reload: true };
  const oneTrip = () =>
    journey(open("one trip, phone, reload", phone), async (v) => {
      await v.page.goto("/waybill");
      await play(v, SOLO, "");
      await receipt(v);
      await lockedOnce(v, 1);
      const link = v.page.url();
      await journey(reader(site, v, "a stranger with the receipt's link"), async (stranger) => {
        await stranger.page.goto(link);
        await receipt(stranger);
      });
      await v.check("the plain address gets its proof back in the browser that filed it", async () => {
        await v.page.goto(new URL(link).pathname);
        await receipt(v);
      });
    });
  if (RELEASE === "trip") {
    said("left out: the shipments and the outages. This release has one trip and no shipment screens");
    return oneTrip();
  }
  await Promise.all([
    journey(open("own hands, desktop, reload", { reload: true }), whole("trip1Warm")),
    journey(open("brief route, phone, reload", phone), whole("pagePlaysTrip1")),
    journey(
      open("own hands, box shut, keyboard, no motion", {
        keyboard: true,
        still: true,
        size: [1280, 720],
      }),
      whole("shut"),
    ),
    oneTrip(),
    journey(open("tab closed after one lock", {}), tabClosed),
    journey(open("an old copy", {}), oldCopy),
    journey(open("faucet down", {}), faucetDown),
    journey(open("Stellar down", {}), stellarDown),
    journey(open("a slow ledger", {}), slowLedger),
    journey(open("the carrier says nothing", {}), sayNothing),
    journey(open("the carrier says nothing, phone", { size: [390, 844], touch: true }), sayNothing),
    journey(open("trip 2 is left without a proof", {}), leftBehind),
    journey(
      open("trip 2 is left without a proof, phone", { size: [390, 844], touch: true }),
      leftBehind,
    ),
    journey(open("Steed down", {}), steedDown),
    journey(open("go on as the next company", {}), goOnAs),
    journey(open("a wrong company, desktop", {}), wrongCompany),
    journey(open("a wrong company, phone", { size: [390, 844], touch: true }), wrongCompany),
    journey(open("a company of its own, desktop", {}), ownCompany),
    journey(open("a company of its own, phone", { size: [390, 844], touch: true }), ownCompany),
    journey(
      open("a company of its own, low phone, keyboard", { size: [390, 664], keyboard: true }),
      ownCompany,
    ),
    journey(open("a missed delivery, desktop", {}), missedDelivery),
    journey(open("a missed delivery, phone", { size: [390, 844], touch: true }), missedDelivery),
    ...(
      [
        ["desktop", {}],
        ["phone", { size: [390, 844], touch: true }],
      ] as [string, Way][]
    ).flatMap(([on, way]) => [
      journey(open(`an older order, ${on}`, way), (v) => olderOrder(site, v)),
      journey(open(`a closed order, ${on}`, way), closedOrder),
      journey(open(`nobody signs for the goods, ${on}`, way), (v) => unhappyResults(site, v)),
      journey(open(`the keys are deleted, ${on}`, way), deletesKeys),
    ]),
    // No page scrolls sideways on the smallest phone either.
    ...[ownCompany, missedDelivery, closedOrder].map((work, n) =>
      journey(open(`the smallest phone, ${n + 1}`, { size: [320, 720], touch: true }), work),
    ),
    journey(
      open("brief route, the smallest phone", { size: [320, 720], touch: true }),
      whole("pagePlaysTrip1"),
    ),
    journey(open("sign in over the page, keyboard, still", { keyboard: true, still: true }), signInOver),
    journey(open("sign in over the page, phone", phone), signInOver),
    // The run's clock would draw frames of its own, so these two use the browser's.
    ...[{}, phone].map((way: Way) =>
      journey(
        profile(site, `light, dark and system${way.touch ? ", phone" : ""}`, way, {
          steed: "off",
          others: [],
        }),
        themes,
      ),
    ),
    // The header of that page is the earlier demos' and asks Steed for its network. This run has no server.
    journey(
      profile(site, "an address that is no page", {}, { steed: "blocked", others: [], fake: true }),
      noPage,
    ),
  ]);
}
/** A receipt's address with a whole proof and at least four transactions after the "#": lock, pickup, delivery, proof. */
const WHOLE = /^\/waybill\/[0-9a-f]{64}#w1\.[\w-]{470}\.[\w-]{171,}$/;
/** The receipt of the trip played above: its proof checks, and its six transactions are there, both lies among them. */
async function receipt(v: Visitor) {
  await v.must("the receipt says how the trip ended", async () => {
    await v.until("No receipt", async () => at("/waybill/[id]").test(v.path()));
    await v.until("The receipt does not say it", async () =>
      (await v.page.locator("main").innerText()).includes(STATE_WORDS.warm),
    );
  });
  await v.check("the receipt's own link carries the proof", async () => {
    const { pathname, hash } = new URL(v.page.url());
    assert.match(pathname + hash, WHOLE);
  });
  await v.must("the receipt checks", () =>
    claims(v, (rows) =>
      Bun.deepEquals(rows, [
        ["This waybill is on Stellar", "Holds"],
        ["The money adds up", "Holds"],
        ["The proof fits this waybill", "Holds"],
        ["The limit was 2 to 8\u00a0°C", "Holds"],
        ["The logger told the truth", "Cannot be checked"],
      ]),
    ),
  );
  await v.must("the receipt lists the trip's transactions, refused ones too", () =>
    v.until("A transaction is not there", async () => {
      const rows = v.page.locator(".doc-transactions > li");
      const words = await v.page.locator("main").innerText();
      return (
        (await rows.count()) === 6 &&
        (await v.page.locator(".doc-transactions > li.is-refused").count()) === 2 &&
        words.includes("Answer changed to “sealed and cold”") &&
        words.includes("Proof of 16 invented readings")
      );
    }),
  );
  if (RELEASE === "trip")
    await v.check("the receipt has no sign-in in this release", async () =>
      assert.equal(await v.page.locator('[aria-haspopup="dialog"]').count(), 0),
    );
  await v.check("the layout of the receipt", () => v.layout());
  await v.check("the receipt says what it must, in both themes", () => v.says("a receipt"));
  await v.picture("receipt");
}
/** Every receipt this page links to carries its proof and its transactions. Answers the links. */
async function carried(v: Visitor, where: string, least: number): Promise<string[]> {
  let links: string[] = [];
  await v.check(`the receipts on ${where} carry their proofs`, () =>
    v.until("A receipt's link carries no proof", async () => {
      links = await v.page
        .locator('a[href^="/waybill/"]')
        .evaluateAll((all) => all.map((one) => one.getAttribute("href") ?? ""));
      return links.length >= least && links.every((link) => WHOLE.test(link));
    }),
  );
  return links;
}
/** A reader who has only the link: a new profile, and no way to the Steed server. */
async function reader(site: Site, from: Visitor, name: string): Promise<Visitor> {
  if (!from.fake) return profile(site, name, {}, { steed: "blocked", others: [rpcHost] });
  // The fake ledger lives in the tab, so the reader is given a copy of it, and nothing the player's browser kept.
  const key = "steed.ship.fake.1";
  const copy = await from.page.evaluate((key) => sessionStorage.getItem(key) ?? "", key);
  const v = await profile(site, name, from.way, { steed: "blocked", others: [], fake: true });
  await v.page.addInitScript(([key, copy]) => sessionStorage.setItem(key!, copy!), [key, copy]);
  return v;
}

const { hostname: rpcHost } = new URL(TESTNET.rpcUrl);
const server = new rpc.Server(TESTNET.rpcUrl);
/** What the Waybill contract took from and paid to these companies since a ledger, from the asset's own transfers. */
async function moved(since: number, companies: ReadonlySet<string>) {
  const topic = (value: xdr.ScVal) => value.toXdr("base64");
  const contract = new Address(WAYBILL_PIN.contract).toScVal();
  const name = xdr.ScVal.scvSymbol("transfer");
  const filters = [
    [topic(name), topic(contract), "*", "*"],
    [topic(name), "*", topic(contract), "*"],
  ].map((topics) => ({ type: "contract" as const, contractIds: [WAYBILL_PIN.asset], topics: [topics] }));
  const paid = new Map<string, bigint>();
  let took = 0n;
  const { sequence } = await server.getLatestLedger();
  for (let cursor = ""; ; ) {
    const page = await server.getEvents(
      cursor ? { filters, cursor, limit: 200 } : { filters, startLedger: since, limit: 200 },
    );
    for (const event of page.events) {
      const [, from, to] = event.topic.map((part) => String(scValToNative(part)));
      const value = scValToNative(event.value) as bigint;
      if (from === WAYBILL_PIN.contract && companies.has(to!))
        paid.set(to!, (paid.get(to!) ?? 0n) + value);
      if (to === WAYBILL_PIN.contract && companies.has(from!)) took += value;
    }
    const reached = Number(BigInt(page.cursor.split("-")[0]!) >> 32n);
    if (page.cursor === cursor || (reached >= sequence && page.events.length < 200)) break;
    cursor = page.cursor;
  }
  return { paid, took, held: [...paid.values()].reduce((left, value) => left - value, took) };
}

async function testnet(site: Site, solo: boolean) {
  const name = solo ? "one trip on Testnet" : "brief route on Testnet";
  const others = [rpcHost, "friendbot.stellar.org"];
  const steed = RELEASE === "trip" ? "off" : "on";
  const since = (await server.getLatestLedger()).sequence;
  let companies = new Map<string, string>();
  let link = "";
  await journey(profile(site, name, {}, { steed, others }), async (v) => {
    let faucet = 0;
    v.page.on("request", (request) => {
      if (new URL(request.url()).host === "friendbot.stellar.org") faucet++;
    });
    await v.must("the companies are set up", async () => {
      companies = await setUp(v);
    });
    // One account pays for the companies. Each address that a stop made for the order gets its own.
    const asked = ON.stops && RELEASE !== "trip" ? 1 + STOPS.length : 1;
    await v.check(`the faucet was asked ${asked === 1 ? "once" : `${asked} times`}`, async () =>
      assert.equal(faucet, asked),
    );
    if (solo) {
      if (v.path() !== "/waybill") await v.page.goto("/waybill");
      await play(v, SOLO, "");
      await receipt(v);
      link = v.page.url();
    } else link = await shipment(site, v, "pagePlaysTrip1");
  });

  // Whatever the page said, the ledger has the last word. It is read also when the journey stopped.
  const { paid, took, held } = await moved(since, new Set(companies.values()));
  const got = (seat: number) => xlm(paid.get(companies.get(SEATS[seat - 1]!.name) ?? "") ?? 0n);
  const [shipper, a, b, c] = [1, 2, 3, 4].map(got);
  const ledger = `A ${a}, B ${b}, C ${c}, shipper ${shipper}, contract ${xlm(held)}, locked ${xlm(took)}`;
  const due = solo
    ? "A 60, B 0, C 0, shipper 20, contract 0, locked 80"
    : "A 80, B 85, C 40, shipper 30, contract 0, locked 235";
  said(`${ledger === due ? "pass" : "FAIL"}  the ledger says ${ledger}`);
  if (ledger !== due) failures.push(`${name}: the ledger says ${ledger}. It should say ${due}.`);

  if (!link) return;
  said(`      ${link}`);
  await journey(
    profile(site, "a stranger, with /api/ blocked", {}, { steed: "blocked", others: [rpcHost] }),
    async (v) => {
      await v.page.goto(link);
      if (solo) {
        await receipt(v);
        await v.page.goto(EXAMPLE_RECEIPT);
        await receipt(v);
        await v.check("our own sample says that it is ours", async () =>
          assert(await v.page.getByText("This is Steed’s own sample.").isVisible()),
        );
      } else await stranger(v, "pagePlaysTrip1", false);
    },
  );
}

const args = Bun.argv.slice(2);
const folder = args.indexOf("--shots");
if (folder >= 0) {
  [, shots] = args.splice(folder, 2);
  assert(shots, usage);
  mkdirSync(shots, { recursive: true });
}
const other = args.findIndex((one) => one === "--webkit" || one === "--firefox");
const engine = other < 0 ? chromium : args.splice(other, 1)[0] === "--webkit" ? webkit : firefox;
const mode = args.join(" ");
let browser: Browser;
try {
  assert(["--fake", "--testnet", "--testnet --solo", "--build"].includes(mode), usage);
  const build = await readBuild();
  assert.equal(
    build.fake,
    mode === "--fake",
    build.fake
      ? "This is a fake build. Build again without STEED_SHIP_FAKE"
      : "This is a real build. Build it with STEED_SHIP_FAKE=1",
  );
  if (!build.fake) {
    const files = await filesWith("fakeChain");
    said(`${files.length ? "FAIL" : "pass"}  the_real_build_has_no_fake`);
    if (files.length) failures.push(`the_real_build_has_no_fake: fakeChain is in ${files.join(", ")}`);
  }
  if (mode !== "--build") {
    browser = await engine.launch();
    try {
      await withSite(!build.fake && RELEASE !== "trip", (site) =>
        build.fake ? fake(site) : testnet(site, mode.endsWith("--solo") || RELEASE === "trip"),
      );
    } finally {
      await browser.close();
    }
  }
} catch (error) {
  failures.push(reason(error));
}
for (const failure of failures) console.error(`FAILED  ${failure}`);
said(failures.length ? `${failures.length} checks failed` : "every check passed");
// The store and the sign-in router can keep a timer.
process.exit(failures.length ? 1 : 0);
