"use client";

import {
  createElement,
  type FunctionComponent,
  useCallback,
  useState,
  useSyncExternalStore,
} from "react";
import { signInTurn } from "./acting";

/** Goes up after a sign-in and after a sign-out over the page. */
export const useTurn = () => useSyncExternalStore(signInTurn.watch, signInTurn.now, () => 0);
/** What was found counts in its own turn alone. */
export const ofTurn = <T>(held: { turn: number; found: T } | undefined, turn: number): T | undefined =>
  held?.turn === turn ? held.found : undefined;
/**
 * What a screen has opened for the company that acts. After a sign-in or a sign-out it is undefined at once, so nothing
 * goes on showing the last company, or acting as it, while the next one is loading.
 */
export function useOfTurn<T>(turn: number): [T | undefined, (found: T) => void] {
  const [held, setHeld] = useState<{ turn: number; found: T }>();
  // What comes late from an earlier turn never takes the place of this one's.
  const keep = (found: T) => setHeld((last) => (last && last.turn > turn ? last : { turn, found }));
  // biome-ignore lint/correctness/useExhaustiveDependencies: it changes with the turn alone
  return [ofTurn(held, turn), useCallback(keep, [turn])];
}
/** A screen that starts anew after each sign-in and sign-out, so that nothing it said or read as the last company stays. */
export const eachTurn = <P extends object>(Screen: FunctionComponent<P>) =>
  function EachTurn(props: P) {
    return createElement(Screen, { ...props, key: useTurn() });
  };
