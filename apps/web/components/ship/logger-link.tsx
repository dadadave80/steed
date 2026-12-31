// The place on the shipper's pages where a trip's carrier gets the key of its logger. Whoever has the key can file the
// proof, so the page says who may have it by the address in the lock. A name on a page is only the server's word.
import type { ReactNode } from "react";
import type { ToHand } from "../../lib/ship/agreed";
import { shortAddress } from "../../lib/ship/board";
import { Whole } from "./whole";

/** The carrier as the shipper locked for it, whatever the server calls it now. */
export const keptName = ({ name, address }: ToHand) => name ?? shortAddress(address);

type Handed = {
  hand: ToHand;
  /** What the server calls the carrier now. */
  now: string | null | undefined;
};
/** What the shipper has to know before it sends a link with a logger's key. */
export const KeyWords = ({ hand, now }: Handed) => (
  <>
    <p>
      The link for {keptName(hand)} carries the key of this trip's logger. Without that key the carrier
      cannot earn the bonus.
    </p>
    <p className="only">Send it only to the company with this address.</p>
    <Whole address={hand.address} />
    {!hand.name && <p>This browser kept no name for this company. Compare the address.</p>}
    {hand.name && hand.name !== now && (
      <p className="renamed">
        You locked this trip for {hand.name}. Steed now{" "}
        {now ? `calls that company ${now}` : "gives that company no name"}.
      </p>
    )}
  </>
);

/** children: the button that copies the link. quiet: it stands behind a line that says when it is needed. */
export const LoggerLink = ({
  quiet,
  children,
  ...handed
}: Handed & { quiet: boolean; children: ReactNode }) =>
  quiet ? (
    <details className="logger-link">
      <summary className="link">Does the carrier need the logger’s key?</summary>
      <KeyWords {...handed} />
      {children}
    </details>
  ) : (
    <div className="logger-link">
      <KeyWords {...handed} />
      {children}
    </div>
  );
