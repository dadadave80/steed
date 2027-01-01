import { STATE_WORDS } from "../../lib/ship/words";
import "./story.css";

/**
 * The finished example of Home: what each trip paid, and what it proved. The map above it draws the same three trips.
 * parts: XLM at the pickup, at the next stop, and for the proof. They are the sample's own terms.
 */
const trips = [
  { by: "Brine Line Marine", how: "Boat", way: "cold", end: STATE_WORDS.cold, parts: [10, 50, 20] },
  { by: "Kestrel Freight", how: "Truck", way: "warm", end: STATE_WORDS.warm, parts: [15, 70, 30] },
  { by: "Swift Wing Air", how: "Drone", way: "cold", end: STATE_WORDS.cold, parts: [5, 25, 10] },
] as const;
const sum = (parts: readonly number[]) => parts.reduce((all, part) => all + part, 0);
/** The bars share one scale: the dearest trip is as wide as the column. */
const widest = Math.max(...trips.map(({ parts }) => sum(parts)));

/** A picture beside words that say the same, so it has no words of its own. */
const Picture = ({ name, className }: { name: string; className?: string }) => (
  // biome-ignore lint/performance/noImgElement: a static picture, fetched only when it is near
  <img
    className={className}
    src={`/ship/${name}.webp`}
    alt=""
    width="1160"
    height="840"
    loading="lazy"
  />
);

/** What stands behind the promise: the problem, the money of each trip, the three results, and what no proof covers. */
export function Story() {
  return (
    <div className="story">
      <div className="story-open">
        <div className="story-words">
          <section>
            <h2>One signature at the end cannot tell you.</h2>
            <p>
              Cold medicine can pass through several carriers before it reaches a clinic. If the box
              arrives opened or warm, the last signature says only that it arrived. The shipper is left
              to hold back everyone’s pay, or to pay for the trip that failed.
            </p>
          </section>
          <section>
            <h2>So every trip answers for itself.</h2>
            <p>
              Each trip has its own locked money, its own signed record and its own result. If something
              goes wrong, it is about one trip. The other carriers keep their pay.
            </p>
          </section>
        </div>
        <div className="story-seal">
          <div className="story-turn">
            <Picture name="box-seal-broken" />
            <Picture name="box-sealed" className="before" />
          </div>
        </div>
      </div>

      <section className="story-pay">
        <div className="story-head">
          <h2>Each carrier is paid for its own trip.</h2>
          <p>
            The money is locked before the pickup. Part is paid at the pickup, part the moment the next
            stop signs, and the rest when the proof passes. Nothing that happens on another trip can take
            it back.
          </p>
        </div>
        <ol aria-label="What each trip of the example paid">
          {trips.map(({ by, how, way, end, parts }) => {
            const [pickup, stop, proof] = parts;
            const all = sum(parts);
            const back = way === "warm" ? proof : 0;
            return (
              <li key={by}>
                <p className="by">
                  <b>{by}</b> {how}
                </p>
                <p className="end">
                  <i className={`way ${way}`} aria-hidden="true" />
                  {end}
                </p>
                <p className="paid">
                  <b>
                    Paid {all - back} of {all}.
                  </b>
                  {back > 0 && <span> {back} back to the shipper</span>}
                </p>
                <div className="bar-of" aria-hidden="true" style={{ width: `${(100 * all) / widest}%` }}>
                  <span className="pickup" style={{ flexGrow: pickup }}>
                    {pickup}
                  </span>
                  <span className="stop" style={{ flexGrow: stop }}>
                    {stop}
                  </span>
                  <span className={back ? "back" : "proof"} style={{ flexGrow: proof }}>
                    {proof}
                  </span>
                </div>
              </li>
            );
          })}
        </ol>
        <div className="story-sum">
          <p>
            205 XLM to three carriers + 30 back to the shipper = 235 XLM. Example. Order 204, 400 vaccine
            doses, 2 to 8&nbsp;°C.
          </p>
          <ul aria-label="What the bars show">
            <li className="pickup">At the pickup</li>
            <li className="stop">When the next stop signs</li>
            <li className="proof">When the proof passes</li>
            <li className="back">Back to the shipper</li>
          </ul>
        </div>
      </section>

      <section className="story-ends">
        <h2>Three results, never two.</h2>
        <ul>
          <li>
            <Picture name="box-sealed" />
            <p>{STATE_WORDS.cold}.</p>
          </li>{" "}
          <li>
            <div className="story-turn">
              <Picture name="box-four-warm" />
              <Picture name="box" className="before" />
            </div>
            <p>{STATE_WORDS.warm}.</p>
          </li>{" "}
          <li className="silent">
            <Picture name="box" />
            <p>{STATE_WORDS.noProof}.</p>
          </li>
        </ul>
        <p>A missing proof is not called a broken seal.</p>
      </section>

      <div className="story-edge">
        <section>
          <h2>You get the answer, not the file.</h2>
          <p>
            A carrier keeps its temperature readings. The goods, names and places of your order are
            locked in your browser before they are sent. Addresses, amounts and times are public on
            Stellar.
          </p>
        </section>
        <section>
          <h2>What nobody can check.</h2>
          <p>
            A proof covers the record, not the box. No seal and no record covers a box while it sits at a
            stop. Fool the sensor, or cut into the box without opening the seal, and the proof still
            passes. A seal says the box was opened. It does not say by whom, why, or what was taken.
          </p>
        </section>
      </div>
    </div>
  );
}
