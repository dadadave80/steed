"use client";

import { moneyOf } from "@steed/sdk/shipment";
import { useEffect, useState } from "react";
import { SEATS, SHIPMENT } from "./sample";
import type { Play } from "./types";

const none = () => Promise.reject(Error("This build holds no keys."));
/** The sample shipment standing still: planned, nothing locked, and a press that sends nothing. */
function still(solo: boolean): Play {
  const seat = SEATS[0];
  const shipment = solo
    ? { ...SHIPMENT, tripCount: 1, stops: SHIPMENT.stops.slice(0, 2), trips: SHIPMENT.trips.slice(0, 1) }
    : SHIPMENT;
  return {
    shipment,
    me: {
      n: 1,
      name: seat?.name ?? "",
      short: seat?.short ?? "",
      what: seat?.what ?? "",
      signer: { address: SHIPMENT.me, message: none, authorize: none, transaction: none },
    },
    money: moneyOf(shipment.trips),
    next: { press: "lock", position: 1, seat: 1 },
    busy: null,
    done: null,
    press: async () => ({ kind: "failed", why: "other" }),
  };
}

/**
 * The shared play of one shipment. This is the stand-in until the real play replaces this file:
 * a fake build plays the sample in memory, and every other build shows the sample standing still.
 */
export function usePlay(id: string, solo = false): Play {
  const [play, setPlay] = useState(() => still(solo));
  useEffect(() => {
    let stop = () => {};
    let gone = false;
    // Only a fake build loads the fake. The test is written out here so every other build drops the import.
    if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1")
      import("./fake").then(async ({ fakePlay, pageWorld }) => {
        const world = await pageWorld();
        if (!gone) stop = fakePlay(world, id, solo).subscribe(setPlay);
      });
    return () => {
      gone = true;
      stop();
    };
  }, [id, solo]);
  return play;
}
