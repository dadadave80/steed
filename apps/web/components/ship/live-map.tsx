"use client";
import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Handle, Pose } from "./chart";
import type { MapFacts } from "./map-facts";
import "./live-map.css";

// Two maps are never alive at once. A new one tells the one before it to go back to the still picture.
let alive: (() => void) | null = null;

/** True when this browser should not be given the map: no WebGL 2, or the visitor asked to save data. */
function spared() {
  const link = (navigator as { connection?: { saveData?: boolean } }).connection;
  return typeof WebGL2RenderingContext === "undefined" || link?.saveData === true;
}
const keys: { [key: string]: (map: Handle) => void } = {
  ArrowLeft: (map) => map.turn(-0.2, 0),
  ArrowRight: (map) => map.turn(0.2, 0),
  ArrowUp: (map) => map.turn(0, -0.12),
  ArrowDown: (map) => map.turn(0, 0.12),
  "+": (map) => map.zoom(0.82),
  "=": (map) => map.zoom(0.82),
  "-": (map) => map.zoom(1.22),
  "0": (map) => map.reset(),
};

/**
 * Whether the window fits a media query. null on the server and at the first paint, so both draw the same page.
 * A page uses it to give the map one place, because two maps are never alive at once.
 */
export function useFits(query: string): boolean | null {
  const watch = useCallback(
    (changed: () => void) => {
      const list = matchMedia(query);
      list.addEventListener("change", changed);
      return () => list.removeEventListener("change", changed);
    },
    [query],
  );
  return useSyncExternalStore(
    watch,
    () => matchMedia(query).matches,
    () => null,
  );
}

/**
 * The bay in 3D, drawing the facts it is given and nothing else. children is the still picture or the strip map
 * that stands until the first frame is drawn, and again whenever the map cannot run. With facts null it is all there is.
 */
export function LiveMap({
  facts,
  note,
  credit = false,
  caption,
  full = false,
  place = full,
  pose,
  className = "",
  children,
}: {
  facts: MapFacts | null;
  /** Said before the caption, like "Trip 1 of 3." */
  note?: string;
  /** Print the map's source under it. A screen that already prints it leaves this out. */
  credit?: boolean;
  /** Under the map in place of its own words. It must say what is an example, and whose map it is. */
  caption?: ReactNode;
  /** Keep the map's whole place from the first paint, with children in it, so nothing under it ever moves. */
  place?: boolean;
  /** The map fills what it stands in, and the page's words lie over it. It keeps its place too. */
  full?: boolean;
  /** The view, the names and the places of one screen. Give the same object on every render. */
  pose?: Pose;
  className?: string;
  children?: ReactNode;
}) {
  // still: not tried yet. off: it cannot run here, or it stopped. Both show what the page had before the map.
  const [state, setState] = useState<"still" | "trying" | "on" | "off">("still");
  const canvas = useRef<HTMLCanvasElement>(null);
  const tags = useRef<HTMLDivElement>(null);
  const map = useRef<Handle | null>(null);
  const mine = useRef<(() => void) | null>(null);
  const ending = useRef<AbortController | null>(null);
  const latest = useRef(facts);
  latest.current = facts;
  const posed = useRef(pose);
  const can = facts !== null;
  const said = facts ? JSON.stringify(facts) : "";

  // Try only after the page can be used, and only where the map can run.
  useEffect(() => {
    if (!can) return;
    setState(spared() ? "off" : "trying");
    return () => {
      // The page was left, or its stops are no longer the sample's. A map that is still loading must not finish.
      ending.current?.abort();
      setState("still");
    };
  }, [can]);

  useEffect(() => {
    if (state !== "trying") return;
    const stop = new AbortController();
    ending.current = stop;
    const back = () => {
      stop.abort();
      if (alive === back) alive = null;
      // A try that was ended for a newer one must not switch the newer one off.
      if (ending.current === stop) setState("off");
    };
    let slow = 0;
    let idle = 0;
    const begin = () => {
      const facts = latest.current;
      if (!canvas.current || !tags.current || !facts || stop.signal.aborted) return;
      // A tab that is not looked at draws nothing, so the map waits for it.
      if (document.visibilityState !== "visible") {
        document.addEventListener("visibilitychange", begin, { once: true, signal: stop.signal });
        return;
      }
      // Where WebGL cannot start, or would be drawn by the processor alone, the still picture stays and nothing
      // more is loaded. A map that is slow would hold up the page's own buttons.
      const probe = document
        .createElement("canvas")
        .getContext("webgl2", { failIfMajorPerformanceCaveat: true });
      const names = probe?.getExtension("WEBGL_debug_renderer_info");
      const drawer = probe && names ? String(probe.getParameter(names.UNMASKED_RENDERER_WEBGL)) : "";
      if (!probe || /swiftshader|llvmpipe|softpipe|software|basic render/i.test(drawer)) return back();
      probe.getExtension("WEBGL_lose_context")?.loseContext();
      if (alive !== back) alive?.();
      alive = back;
      mine.current = back;
      slow = window.setTimeout(back, 8000);
      const at = { canvas: canvas.current, tags: tags.current };
      // The drawing's code comes only to a browser that can run it.
      const made = import("./chart").then(({ start }) => {
        stop.signal.throwIfAborted();
        return start({
          ...at,
          facts: latest.current ?? facts,
          pose: posed.current,
          calm: matchMedia("(prefers-reduced-motion: reduce)").matches,
          signal: stop.signal,
          drawn: () => {
            clearTimeout(slow);
            setState("on");
          },
          lost: back,
        });
      });
      made.then(
        (handle) => {
          if (stop.signal.aborted) return handle.dispose();
          map.current = handle;
          if (latest.current) handle.set(latest.current);
        },
        () => back(),
      );
    };
    // The map waits until its place is near the screen, and then for a quiet moment.
    const near = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        near.disconnect();
        idle = window.setTimeout(begin, 120);
      },
      { rootMargin: "200px" },
    );
    if (canvas.current) near.observe(canvas.current);
    return () => {
      near.disconnect();
      clearTimeout(idle);
      clearTimeout(slow);
    };
  }, [state]);

  // Free everything when the map goes back to the still picture or the page is left.
  useEffect(() => {
    if (state !== "still" && state !== "off") return;
    map.current?.dispose();
    map.current = null;
  }, [state]);
  useEffect(
    () => () => {
      ending.current?.abort();
      if (alive === mine.current) alive = null;
      map.current?.dispose();
      map.current = null;
    },
    [],
  );
  // The picture follows the page's facts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: said is the facts as text, so the same facts do not redraw.
  useEffect(() => {
    if (latest.current) map.current?.set(latest.current);
  }, [said]);

  const running = state === "trying" || state === "on";
  const [turned, setTurned] = useState(false);
  const act = (does: (map: Handle) => void) => () => map.current && does(map.current);
  return (
    <div
      className={`live-map ${className}`}
      data-state={state}
      data-place={place || undefined}
      data-full={full || undefined}
      data-turned={turned || undefined}
    >
      {state !== "on" && !place && children}
      {(running || place) && facts && (
        <figure
          className="live-map-scene"
          onKeyDown={(event) => {
            const does = keys[event.key];
            if (!does || !map.current || event.altKey || event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            does(map.current);
          }}
        >
          <div className="live-map-view">
            {state !== "on" && place && children}
            {running && (
              <div aria-hidden="true">
                <canvas ref={canvas} onPointerDown={() => setTurned(true)} />
                <div className="live-map-tags" ref={tags} />
              </div>
            )}
          </div>
          <fieldset className="live-map-keys" disabled={place && state !== "on"}>
            <legend className="live-map-said">
              Turn and zoom the map. The arrow keys, plus and minus work here too.
            </legend>
            <button
              type="button"
              className="live-map-turn"
              aria-label="Turn left"
              onClick={act((m) => m.turn(-0.35, 0))}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M4 10a6 6 0 1 0 2-4.5M6 2.5v3.2h3.2" />
              </svg>
            </button>
            <button
              type="button"
              className="live-map-turn"
              aria-label="Turn right"
              onClick={act((m) => m.turn(0.35, 0))}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M16 10a6 6 0 1 1-2-4.5M14 2.5v3.2h-3.2" />
              </svg>
            </button>
            <button
              type="button"
              className="live-map-zoom"
              aria-label="Zoom in"
              onClick={act((m) => m.zoom(0.8))}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 4v12M4 10h12" />
              </svg>
            </button>
            <button
              type="button"
              className="live-map-zoom"
              aria-label="Zoom out"
              onClick={act((m) => m.zoom(1.25))}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M4 10h12" />
              </svg>
            </button>
            <button type="button" className="live-map-back" onClick={act((m) => m.reset())}>
              Reset view
            </button>
          </fieldset>
          <figcaption>
            {caption ?? (
              <>
                {note && `${note} `}The places are invented names on a real bay. The picture is
                illustrative.
                {credit &&
                  " Map services and data available from U.S. Geological Survey, National Geospatial Program."}
              </>
            )}
          </figcaption>
          <ul className="live-map-said">
            {facts.summary.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </figure>
      )}
    </div>
  );
}
