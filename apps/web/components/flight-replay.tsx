"use client";
import { type BayCamera, BayScene } from "@steed/bay-scene";
import { type DeskState, FLIGHT_SECONDS } from "@steed/engine/desk";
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
import { useReducedMotion } from "motion/react";
import { type CSSProperties, useEffect, useRef } from "react";
import { createStore, useStore } from "zustand";
import { mmss } from "./parts";
import { useWorkspace } from "./workspace";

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
export function lockFrame(track: Replay, p: number) {
  track.setState({ progress: bounded(p), mode: "pause" });
}
export function FlightReplay({
  track,
  s,
  deviation,
  inspect,
}: {
  track: Replay;
  s?: DeskState;
  deviation: boolean;
  inspect: (index: number) => void;
}) {
  const { progress, mode, zoom, camera } = useStore(track);
  const { clock } = useWorkspace();
  const reduced = useReducedMotion();
  const m = s?.mission;
  const duration = FLIGHT_SECONDS;
  const clockRef = useRef(clock);
  useEffect(() => {
    clockRef.current = clock;
  }, [clock]);
  const live = s?.stage === "executing";
  const max = () => (live && m ? bounded((clockRef.current() - (m.endsAt - duration)) / duration) : 1);
  const seek = (p: number) => lockFrame(track, Math.min(p, max()));
  const toggle = () => {
    if (mode === "pause") {
      if (live) track.setState({ mode: "run", progress: max() });
      else track.setState({ mode: "replay", progress: progress >= 0.999 ? 0 : progress });
    } else seek(progress);
  };
  const next = (delta: number) => seek((Math.round(progress * 15) + delta) / 15);
  const rewatch = () => track.setState({ mode: "replay", progress: 0 });
  const fit = () => track.setState({ camera: "overview", zoom: 1 });
  const select = (p: number) => {
    const point = Math.round(p * 15) + 1;
    if (p > max()) return;
    seek(p);
    inspect(point);
  };
  useEffect(() => {
    if (mode === "pause") return;
    const useClock = mode === "run" && m;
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
      const actual = m ? bounded((now - m.endsAt + duration) / duration) : 1;
      const p = useClock
        ? actual
        : Math.min(actual, bounded(initial + (time - start) / 1000 / duration));
      const atEnd = p >= 1 || (mode === "replay" && p >= actual);
      track.setState({ progress: p, mode: atEnd ? "pause" : mode });
      if (!atEnd) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [mode, reduced, track, m]);
  const index = Math.round(progress * 15) + 1;
  return (
    <>
      <div className="scene">
        <BayScene
          progress={progress}
          deviation={deviation}
          camera={camera}
          zoom={zoom}
          onSeek={select}
          reducedMotion={!!reduced}
        />
      </div>
      <div className="map-tools">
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
            disabled={live && max() < EXCEPTION_PROGRESS}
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
      </div>
      <fieldset className="replay" aria-label="Playback controls">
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
            disabled={progress >= max()}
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
          <input
            type="range"
            min={0}
            max={DURATION_SECONDS}
            step={1}
            value={Math.round(progress * DURATION_SECONDS)}
            aria-label="Simulated flight time"
            aria-valuetext={mmss(progress * DURATION_SECONDS) + ", nearest sample " + index}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                next(e.key === "ArrowRight" ? 1 : -1);
              } else if (e.key === " ") {
                e.preventDefault();
                toggle();
              }
            }}
            onChange={(e) => seek(Number(e.currentTarget.value) / DURATION_SECONDS)}
          />
        </div>
        <button
          className="frame-readout"
          type="button"
          title="Inspect nearest sample"
          onClick={() => select((index - 1) / 15)}
        >
          <span>
            {mmss(progress * DURATION_SECONDS)} <span className="muted">/ {mmss(DURATION_SECONDS)}</span>
          </span>
          <small>Point {index} of 16</small>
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
