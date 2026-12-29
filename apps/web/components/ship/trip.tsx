"use client";

import type { Press } from "../../lib/ship/types";
import { usePlay } from "../../lib/ship/types";
import { Desk } from "./desk";
import { StripMap } from "./strip-map";

export type TripScreenProps = { id: string; position: number; solo?: false } | { solo: true };

const actions: Partial<Record<Press, string>> = {
  lock: "Lock the money",
  pickup: "Sign the pickup",
  deliver: "Sign for the box",
  prove: "File the proof",
  refund: "Return the money",
};

export function TripScreen(props: TripScreenProps) {
  const play = usePlay(props.solo ? "" : props.id, props.solo);
  const { next, shipment } = play;
  return (
    <>
      <p>{props.solo ? "TripScreen, one trip" : `TripScreen ${props.id} ${props.position}`}</p>
      <StripMap stops={shipment.stops} trips={shipment.trips} box={null} />
      <Desk
        money={play.money}
        trips={shipment.trips}
        slip={{
          who: `You are ${play.me.name}`,
          action: (next && actions[next.press]) ?? "Nothing to do now",
          small: next ? `Trip ${next.position}` : "",
          done: play.done,
          busy: play.busy !== null,
          onPress: () => next && void play.press(next.press, next.position),
        }}
      />
    </>
  );
}
