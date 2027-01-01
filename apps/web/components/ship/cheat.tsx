import type { CSSProperties } from "react";
import type { Run } from "../../lib/ship/play";
import type { Press } from "../../lib/ship/types";
import { EXPLORER, STATE_WORDS, xlm } from "../../lib/ship/words";

type Lie = Run["refusals"][number]["press"];
export type Move = {
  press: Lie;
  name: string;
  /** What the lie does, before it is tried. */
  how: string;
  /** What was sent, once the contract has refused it. */
  sent: string;
  why: string;
  /** The contract answered this lie with error 307. Nothing else stamps it. */
  stamped: boolean;
  asking: boolean;
  /** Where the same lie stands on the public ledger. */
  ledger: string | null;
  /** Its transaction there, once there is one. */
  tx: string | null;
};
export type CheatWords = {
  opened: boolean;
  title: string;
  lede: string;
  moves: [Move, Move];
  note: string | null;
  /** One for each of the 16 readings, in order. True where the reading fails the rule. */
  lamps: boolean[];
};

const cold = STATE_WORDS.cold.replace("Proven ", "");
const warm = STATE_WORDS.warm.replace("Proven ", "");

/** The cheat of one trip. opened: the seal broke, so the liar is the carrier. Otherwise it is the shipper. */
export function cheatWords(p: {
  position: number;
  opened: boolean;
  lamps: boolean[];
  bonus: bigint;
  lies: Run["refusals"];
  busy: Press | null;
  /** The lies this page is sending to the ledger at this moment. */
  sending: Lie[];
}): CheatWords {
  const failing = p.lamps.filter(Boolean).length;
  const [from, to] = p.opened ? [warm, cold] : [cold, warm];
  const move = (press: Lie, name: string, how: string, sent: string, why: string): Move => {
    const lie = p.lies.find((made) => made.press === press);
    return {
      press,
      name,
      how,
      sent,
      why,
      stamped: !!lie,
      asking: p.busy === press,
      // Only a page that is sending says so, and "no answer" is said only when Stellar gave none. After a reload
      // in the middle the page says what it does not know.
      ledger: !lie
        ? null
        : lie.hash
          ? `It failed on the public ledger too, in transaction ${lie.hash.slice(0, 8)}.`
          : p.sending.includes(press)
            ? "Sending the same lie to the public ledger."
            : lie.ended === "silent"
              ? "Stellar gave no answer about the public ledger."
              : lie.ended === "no"
                ? "This lie was not recorded on the public ledger."
                : "This page does not know if it is on the public ledger.",
      tx: lie?.hash || null,
    };
  };
  return {
    opened: p.opened,
    title: p.opened
      ? `You opened the box on trip ${p.position}. Now say you didn't.`
      : `The box stayed shut on trip ${p.position}. Now say it didn't.`,
    lede: p.opened
      ? `The seal broke, and ${failing} of the 16 readings ${failing === 1 ? "fails" : "fail"} the check. The contract does not know that yet. You want the last ${xlm(p.bonus)} XLM anyway.`
      : `The seal held, and all 16 readings are in range. The contract does not know that yet. You want your last ${xlm(p.bonus)} XLM back.`,
    moves: [
      move(
        "changeAnswer",
        "Change the answer",
        `Take the real proof, cross out “${from}” and write “${to}”.`,
        "You sent the real record, the real proof and a changed answer.",
        "A proof only fits the answer it was made for.",
      ),
      move(
        "swapReadings",
        "Swap the readings",
        p.opened
          ? "Invent 16 cold readings with the seal closed, and make a real proof of those."
          : "Invent 16 readings with the seal opened, and make a real proof of those.",
        "You sent the real record with a proof of 16 invented readings.",
        "That proof is real, but the logger never signed those readings.",
      ),
    ],
    note: p.lies.length
      ? "“Proof” is all the contract says. The ledger shows only that the call failed. The reasons here are ours."
      : null,
    lamps: p.lamps,
  };
}

/** The two lies, what the contract said to each, and the 16 readings as the logger signed them. */
export function Cheat({ words }: { words: CheatWords }) {
  const [from, to] = words.opened ? [warm, cold] : [cold, warm];
  return (
    <>
      <figure className="signed" data-opened={words.opened || undefined}>
        <figcaption>The 16 signed readings. {words.opened ? "Seal opened." : "Seal closed."}</figcaption>
        <p aria-hidden="true">
          {words.lamps.map((fails, n) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a mark is its reading's number
            <i key={n} data-bad={fails || undefined} style={{ "--n": n } as CSSProperties} />
          ))}
        </p>
      </figure>
      <ol className="moves">
        {words.moves.map((move) => (
          <li key={move.press} data-stamped={move.stamped || undefined}>
            <h2>{move.name}</h2>
            <p>{move.stamped ? move.sent : move.how}</p>
            <p className="forged" data-asking={move.asking || undefined} aria-hidden="true">
              {move.press === "changeAnswer" ? (
                <>
                  <s>{from}</s> <b>{to}</b>
                </>
              ) : (
                <b>16 invented readings</b>
              )}
            </p>
            {move.stamped && (
              <>
                <strong className="stamp">
                  REFUSED <em>Proof, error 307</em>
                </strong>
                <p className="why">{move.why}</p>
              </>
            )}
            {move.ledger && (
              <p className="led">
                {move.ledger}
                {move.tx && (
                  <>
                    {" "}
                    <a href={`${EXPLORER}${move.tx}`} target="_blank" rel="noopener noreferrer">
                      See it on Stellar
                    </a>
                  </>
                )}
              </p>
            )}
          </li>
        ))}
      </ol>
      {words.note && <p className="or">{words.note}</p>}
    </>
  );
}
