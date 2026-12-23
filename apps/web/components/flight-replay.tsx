"use client";
import { type BayCamera, BayScene } from "@steed/bay-scene";
import { FLIGHT_SECONDS } from "@steed/engine/desk";
import { DURATION_SECONDS, EXCEPTION_INDEX, EXCEPTION_PROGRESS, REFERENCE } from "@steed/mission";
import {
  Crosshair,
  Focus,
  Maximize,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  StepBack,
  StepForward,
} from "lucide-react";
import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { createStore, useStore } from "zustand";
import { mmss } from "./parts";

type ReplayState = {
  progress: number;
  mode: "run" | "pause" | "replay";
  camera: BayCamera;
  zoom: number;
};
export const replay = (initial: number, live: boolean) =>
  createStore<ReplayState>(() => ({
    progress: initial,
    mode: live ? "run" : "pause",
    camera: "overview",
    zoom: 1,
  }));
export type Replay = ReturnType<typeof replay>;
const bounded = (p: number) => Math.max(0, Math.min(p, 1));
export const availableFrame = (now: number, endsAt: number) =>
  bounded((now - endsAt + FLIGHT_SECONDS) / FLIGHT_SECONDS);
const lastIndex = REFERENCE.length - 1;
export function lockFrame(track: Replay, p: number) {
  track.setState({ progress: bounded(p), mode: "pause" });
}
export function followMotionPreference(
  preference: EventTarget & { readonly matches: boolean },
  track: Replay,
  change: (reduced: boolean) => void,
) {
  const sync = () => {
    change(preference.matches);
    // Pause the view only. Changing preferences never restarts playback or stops the flight.
    if (preference.matches) track.setState({ mode: "pause" });
  };
  sync();
  preference.addEventListener("change", sync);
  return () => preference.removeEventListener("change", sync);
}

export function FlightReplay({
  clock,
  track,
  endsAt,
  deviation,
  inspect,
}: {
  clock: () => number;
  track: Replay;
  endsAt?: number;
  deviation: boolean;
  inspect: (index: number) => void;
}) {
  const { progress, mode, zoom, camera } = useStore(track);
  const instructions = useId();
  const [reduced, setReduced] = useState<boolean | null>(null);
  useEffect(
    () =>
      followMotionPreference(window.matchMedia("(prefers-reduced-motion: reduce)"), track, setReduced),
    [track],
  );
  const duration = FLIGHT_SECONDS;
  const clockRef = useRef(clock);
  useEffect(() => {
    clockRef.current = clock;
  }, [clock]);
  const live = endsAt !== undefined;
  const max = () => (live ? availableFrame(clock(), endsAt) : 1);
  const available = max();
  const latest = Math.floor(available * lastIndex);
  const index = Math.min(latest, Math.round(progress * lastIndex)) + 1;
  const seek = (p: number) => lockFrame(track, Math.min(p, max()));
  const toggle = () => {
    if (mode === "pause") {
      if (live) track.setState({ mode: "run", progress: max() });
      else track.setState({ mode: "replay", progress: progress >= 0.999 ? 0 : progress });
    } else seek(progress);
  };
  const next = (delta: number) => {
    const target = index - 1 + delta;
    if (target <= latest) seek(target / lastIndex);
  };
  const rewatch = () => track.setState({ mode: "replay", progress: 0 });
  const fit = () => track.setState({ camera: "overview", zoom: 1 });
  const select = (p: number) => {
    const point = Math.round(p * lastIndex) + 1;
    if (p > max()) return;
    seek(p);
    inspect(point);
  };
  useEffect(() => {
    if (mode === "pause" || reduced === null) return;
    const useClock = mode === "run";
    const start = performance.now(),
      initial = track.getState().progress;
    let frame = 0,
      last = 0;
    const tick = (time: number) => {
      if (time - last < (reduced ? 300 : 1000 / 40)) {
        frame = requestAnimationFrame(tick);
        return;
      }
      last = time;
      const now = clockRef.current();
      const actual = endsAt !== undefined ? availableFrame(now, endsAt) : 1;
      const p = useClock
        ? actual
        : Math.min(actual, bounded(initial + (time - start) / 1000 / duration));
      const atEnd = p >= 1 || (mode === "replay" && p >= actual);
      const frameProgress = reduced ? Math.floor(p * lastIndex) / lastIndex : p;
      track.setState({ progress: frameProgress, mode: atEnd ? "pause" : mode });
      if (!atEnd) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [mode, reduced, track, endsAt]);
  const sample = `Point ${index} of ${REFERENCE.length}, ${deviation && index === EXCEPTION_INDEX ? "outside corridor" : "inside corridor"}`;
  const time = mmss(progress * DURATION_SECONDS);
  const inspectCurrent = () => select((index - 1) / lastIndex);
  return (
    <>
      <div className="scene">
        <BayScene
          progress={progress}
          deviation={deviation}
          camera={camera}
          zoom={zoom}
          onSeek={select}
          reducedMotion={reduced ?? true}
          availableProgress={available}
        />
      </div>
      <fieldset className="map-tools" aria-label="Map controls">
        <span className="sr-only" role="status">
          Map zoom {zoom} times
        </span>
        <div>
          <button
            type="button"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={zoom >= 4}
            onClick={() => track.setState({ zoom: Math.min(4, zoom + 0.5) })}
          >
            <Plus />
          </button>
          <button
            type="button"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={zoom <= 1}
            onClick={() => track.setState({ zoom: Math.max(1, zoom - 0.5) })}
          >
            <Minus />
          </button>
          <button type="button" aria-label="Fit route" title="Fit route" onClick={fit}>
            <Maximize />
          </button>
        </div>
        <div>
          <button
            type="button"
            aria-label="Follow drone"
            title="Follow drone"
            aria-pressed={camera === "follow"}
            onClick={() =>
              track.setState({ camera: camera === "follow" ? "overview" : "follow", zoom: 1 })
            }
          >
            <Crosshair />
          </button>
          <button
            type="button"
            aria-label="Focus on point 11"
            title="Focus on point 11"
            disabled={available < EXCEPTION_PROGRESS}
            aria-pressed={camera === "exception"}
            onClick={() => {
              if (camera === "exception") return fit();
              seek(EXCEPTION_PROGRESS);
              track.setState({ camera: "exception", zoom: 1 });
            }}
          >
            <Focus />
          </button>
        </div>
      </fieldset>
      <fieldset className="replay" aria-label="Playback controls">
        <span className="sr-only" role="status">
          {mode === "pause"
            ? `Paused at ${time}. ${sample}.${live ? " The flight continues." : ""}`
            : ""}
        </span>
        <div className="transport">
          <button
            type="button"
            className="icon-btn smaller"
            aria-label="Previous sample"
            onClick={() => next(-1)}
            disabled={progress <= 0}
          >
            <StepBack />
          </button>
          <button
            className="play icon-btn"
            type="button"
            aria-label={
              mode !== "pause" ? "Pause playback" : live ? "Follow live progress" : "Play flight"
            }
            onClick={toggle}
          >
            {mode === "pause" ? <Play fill="currentColor" /> : <Pause fill="currentColor" />}
          </button>
          <button
            type="button"
            className="icon-btn smaller"
            aria-label="Next sample"
            onClick={() => next(1)}
            disabled={index - 1 >= latest}
          >
            <StepForward />
          </button>
        </div>
        <div className="timeline" style={{ "--played": progress * 100 + "%" } as CSSProperties}>
          <div className="progress-line" />
          <div className="ticks">
            {REFERENCE.map((r) => (
              <i key={r.index} className={deviation && r.index === EXCEPTION_INDEX ? "breach" : ""} />
            ))}
          </div>
          <span className="sr-only" id={instructions}>
            Use arrow keys to move between samples, Space to play or pause and Enter to inspect.
            {live && " Playback controls do not stop the flight."}
          </span>
          <input
            type="range"
            min={0}
            max={DURATION_SECONDS}
            step={1}
            value={Math.round(progress * DURATION_SECONDS)}
            aria-label="Simulated flight time"
            aria-valuetext={`${time}. ${sample}`}
            aria-describedby={instructions}
            aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Space Enter"
            onKeyDown={(e) => {
              if (e.altKey || e.ctrlKey || e.metaKey) return;
              if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
                e.preventDefault();
                next(e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : -1);
              } else if (e.key === " " || e.key === "Enter") {
                e.preventDefault();
                if (e.repeat) return;
                if (e.key === " ") toggle();
                else inspectCurrent();
              }
            }}
            onChange={(e) => seek(Number(e.currentTarget.value) / DURATION_SECONDS)}
          />
        </div>
        <button
          className="frame-readout"
          type="button"
          title="Inspect nearest sample"
          aria-label={`Inspect ${sample} at ${time}`}
          aria-haspopup="dialog"
          onClick={inspectCurrent}
        >
          <span>
            {mmss(progress * DURATION_SECONDS)} <span className="muted">/ {mmss(DURATION_SECONDS)}</span>
          </span>
          <small>
            Point {index} of {REFERENCE.length}
          </small>
        </button>
        <button
          className="btn ghost small replay-btn"
          type="button"
          onClick={live ? () => track.setState({ mode: "run", progress: max() }) : rewatch}
          disabled={live && mode === "run"}
        >
          {live ? <Crosshair /> : <RotateCcw />}
          {live ? "Live" : "Replay"}
        </button>
      </fieldset>
    </>
  );
}
