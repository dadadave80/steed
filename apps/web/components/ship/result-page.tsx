"use client";

import { readPart } from "@steed/sdk/private";
import { useEffect, useState } from "react";
import type { PublicApi } from "../../lib/ship/client";
import { type openedIn, resultLink } from "../../lib/ship/invitation";
import { OPENING, RESULT } from "../../lib/ship/private/words";
import { ShipFault } from "../../lib/ship/types";
import { HEADLINE, holdFocus } from "./focus";
import { useSay } from "./frame";
import { goodsWords, noteLine } from "./order-text";
import { PaperEnd, TryAgain } from "./paper";

type Result = Awaited<ReturnType<PublicApi["result"]>>;
/** What the page has: the result, that it waits for it, or why there is none. */
type Found = Result | "reading" | "broken" | "none" | "silent" | "old";

/**
 * Takes the link out of the address bar and answers its secret. This tab keeps the link, so the page can be loaded again.
 * null: there is none, or something of it is missing. Then an older one goes too: a reload must not show another order.
 */
export function takeSecret(
  place: { pathname: string; search: string; hash: string },
  history: Pick<History, "state" | "replaceState">,
  kept: Pick<ReturnType<typeof openedIn>, "link" | "keep" | "drop"> = resultLink,
): string | null {
  // Read once: the address bar has it no more after the next step.
  const { hash } = place;
  if (hash) history.replaceState(history.state, "", place.pathname + place.search);
  const link = hash || kept.link() || "";
  const secret = link.startsWith("#") ? readPart("r1", link.slice(1)) : null;
  if (!secret) kept.drop();
  else if (hash) kept.keep(link, null);
  return secret;
}

const askSteed: PublicApi["result"] = async (secret) =>
  (await import("../../lib/ship/client")).publicApi.result(secret);
/** Asks Steed for the result. The secret is not sent: the server gets a token that is worked out from it. */
export async function readResult(secret: string, ask = askSteed): Promise<Found> {
  try {
    return await ask(secret);
  } catch (error) {
    if (!(error instanceof ShipFault)) return "silent";
    if (error.status === 404) return "none";
    return error.code === "DAMAGED" ? "broken" : error.code === "NO_LOCK" ? "old" : "silent";
  }
}

/** The page as it stands. It says what came of the order and what that rests on, and nothing that leads to a trip. */
export function ResultView({ found, again }: { found: Found; again?: () => void }) {
  const result = typeof found === "object" ? found : null;
  if (!result) {
    const [head, line] =
      found === "reading" ? [OPENING] : RESULT[found as Exclude<Found, Result | "reading">];
    return (
      <div className="on-paper doc" aria-busy={found === "reading"}>
        <header className="doc-head">
          <h1 className="doc-title">{head}</h1>
          {line && <p className="doc-story">{line}</p>}
          {found === "silent" && again && (
            <div className="doc-act">
              <TryAgain onPress={again} />
            </div>
          )}
        </header>
        <PaperEnd />
      </div>
    );
  }
  const { outcome, goods, to, shipper } = result;
  const bad = outcome === "not-proven" || outcome === "not-arrived";
  return (
    <div className="on-paper doc">
      <div className="doc-result">
        <header>
          <h1 className={bad ? "doc-title is-bad" : "doc-title"}>{RESULT.head[outcome]}</h1>
          <p className="doc-story">{RESULT.ordered(goodsWords(goods))}</p>
          <p className="doc-story">
            {noteLine(RESULT.to([to.name, to.place].filter(Boolean).join(", ")))}
          </p>
          {shipper && <p className="doc-story">{noteLine(RESULT.from(shipper))}</p>}
        </header>
        <div className="doc-rests">
          <p>
            <strong>{RESULT.careful}</strong>
          </p>
          {[RESULT.counts, RESULT.prices, RESULT.source, RESULT.loggers].map((words) => (
            <p key={words}>{words}</p>
          ))}
        </div>
      </div>
      <PaperEnd />
    </div>
  );
}

export function ResultPage() {
  const [found, set] = useState<Found>("reading");
  const [turn, setTurn] = useState(0);
  const say = useSay();
  // biome-ignore lint/correctness/useExhaustiveDependencies: turn asks once more
  useEffect(() => {
    let gone = false;
    const show = (next: Found) => {
      if (gone) return;
      set(next);
      if (typeof next === "object") say(RESULT.head[next.outcome]);
    };
    const secret = takeSecret(location, history);
    show(secret ? "reading" : "broken");
    if (secret) void readResult(secret).then(show);
    // Another result link that is opened in this tab loads no page. A place on this page is no link.
    const opened = () => {
      if (location.hash && !document.getElementById(location.hash.slice(1))) setTurn((n) => n + 1);
    };
    // The keys were deleted in another tab, and with them everything that a link opened here.
    const left = resultLink.watch(() => {
      show("broken");
      gone = true;
    });
    window.addEventListener("hashchange", opened);
    return () => {
      gone = true;
      left();
      window.removeEventListener("hashchange", opened);
    };
  }, [turn]);
  return (
    <ResultView
      found={found}
      again={() => {
        setTurn((n) => n + 1);
        // The button goes with the answer, and it had the focus.
        holdFocus(HEADLINE);
      }}
    />
  );
}
