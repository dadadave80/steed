"use client";
import {
  ALLOWANCE_METRES,
  END_LABEL,
  EXCEPTION_INDEX,
  EXCEPTION_PROGRESS,
  flightAt,
  missionTrace,
  REFERENCE,
  START_LABEL,
} from "@steed/mission";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { SECTOR_LABELS, SECTOR_LINES } from "./context";
import {
  type Camera,
  clamp,
  edge,
  exceptionLabel,
  framing,
  polyline,
  type ScreenPoint,
} from "./projection";
import type { Renderer, SceneState } from "./render";
import { SourcePanel } from "./SourcePanel";
import "./bay.steed.css";

export interface BaySceneProps {
  progress: number;
  deviation: boolean;
  camera?: Camera;
  zoom?: number;
  onSeek?: (progress: number) => void;
  /** Latest recorded fraction on a flight still in progress. */
  availableProgress?: number;
  /** A directory on this origin containing ortho.jpg and relief.png. */
  assetBase?: string;
  className?: string;
  reducedMotion?: boolean;
  /** Show only the agreed corridor when the run ended without a signed observation. */
  planOnly?: boolean;
  /** Compact mode leaves the whole frame available to the route. */
  compact?: boolean;
}

const leftEdge = edge(-1);
const rightEdge = edge(1);
const position = ({ x, y }: ScreenPoint): CSSProperties => ({ left: x, top: y });
function Pin({ point, title, atStart }: { point: ScreenPoint; title: string; atStart: boolean }) {
  return (
    <div className="sb-pin" data-start={atStart} style={position(point)}>
      <svg aria-hidden="true" width="23" height="32" viewBox="0 0 24 33">
        <path
          fill="#fafffc"
          fillRule="evenodd"
          d="M12 33C8 25 0 19 0 12a12 12 0 1 1 24 0c0 7-8 13-12 21Zm0-26a5 5 0 1 0 0 10 5 5 0 1 0 0-10Z"
        />
      </svg>
      <span>{title}</span>
    </div>
  );
}

function FlightMarker({ heading }: { heading: number }) {
  return (
    <svg
      aria-hidden="true"
      width="47"
      height="47"
      viewBox="-24 -24 48 48"
      style={{ transform: `rotate(${heading}deg)` }}
    >
      <circle r="21" fill="#101b1f" fillOpacity=".9" stroke="#fafffc" strokeOpacity=".6" />
      <path fill="#e2ff68" stroke="#101b1f" strokeLinejoin="round" d="M0-16 12 12 0 7 -12 12Z" />
    </svg>
  );
}

export function BayScene({
  progress,
  deviation: scheduledDeviation,
  planOnly = false,
  camera = "overview",
  zoom = 1,
  assetBase = "/bay/",
  className = "",
  reducedMotion = false,
  compact = false,
  onSeek: inspectPoint,
  availableProgress = 1,
}: BaySceneProps) {
  const onSeek = planOnly ? undefined : inspectPoint;
  const deviation = !planOnly && scheduledDeviation && availableProgress >= EXCEPTION_PROGRESS;
  const wrap = useRef<HTMLElement>(null);
  const terrainHost = useRef<HTMLDivElement>(null);
  const droneHost = useRef<HTMLDivElement>(null);
  const renderer = useRef<Renderer | null>(null);
  const [screen, setScreen] = useState({ width: 0, height: 0 });
  const [mode, setMode] = useState<SceneState>("flat");
  const [flat, setFlat] = useState(false);
  const [airspace, setAirspace] = useState(false);
  const [systemReduced, setSystemReduced] = useState(true);
  const base = assetBase.endsWith("/") ? assetBase : `${assetBase}/`;
  const time = !planOnly && Number.isFinite(progress) ? clamp(progress, 0, 1) : 0;
  const frame = framing(
    { width: Math.max(1, screen.width), height: Math.max(1, screen.height), compact, camera, zoom },
    time,
    deviation,
  );
  const { width, height, project, reserved, usable, mobile } = frame;
  const log = planOnly ? REFERENCE : missionTrace(deviation);
  const vehicle = flightAt(time, deviation);
  const points = log.map(project);
  const first = points[0]!,
    last = points.at(-1)!,
    exception = points[EXCEPTION_INDEX - 1]!;
  const left = leftEdge.map(project),
    right = rightEdge.map(project);
  const current = project(vehicle);
  const relief = mode === "relief" && !flat;
  const visible = (point: ScreenPoint, edge = 0) =>
    point.x >= edge && point.x <= width - edge && point.y >= edge && point.y <= usable - edge;
  const ready = screen.width > 1 && screen.height > 1;
  const showCallout = deviation && visible(exception, 12) && !compact;
  const callout = exceptionLabel(frame, points);
  const { short } = callout;
  const labelStyle = { ...position(callout), width: callout.width, fontSize: short ? 13 : 15 };
  const reference = REFERENCE[EXCEPTION_INDEX - 1]!;
  const planned = project(reference);
  const altitude = compact ? 46 : mobile ? 56 : 78;
  const markerPosition = { x: current.x, y: Math.max(altitude * 0.59, current.y - altitude) };
  useEffect(() => {
    const element = wrap.current;
    if (!element) return;
    const update = () => setScreen({ width: element.clientWidth, height: element.clientHeight });
    update();
    const resize = new ResizeObserver(update);
    resize.observe(element);
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const applyPreference = () => setSystemReduced(preference.matches);
    applyPreference();
    preference.addEventListener("change", applyPreference);
    return () => {
      resize.disconnect();
      preference.removeEventListener("change", applyPreference);
    };
  }, []);

  useEffect(() => {
    const board = terrainHost.current,
      marker = droneHost.current;
    if (!board || !marker || !window.WebGL2RenderingContext) return;
    const controller = new AbortController();
    setMode("flat");
    function release() {
      renderer.current?.destroy();
      renderer.current = null;
    }
    function fallback() {
      release();
      if (!controller.signal.aborted) setMode("flat");
    }
    import("./render")
      .then(async ({ createRenderer }) => {
        if (controller.signal.aborted) return;
        const scene = await createRenderer(board, marker, base, controller.signal, fallback);
        if (!scene) return;
        if (controller.signal.aborted) {
          scene.destroy();
          return;
        }
        renderer.current = scene;
        setMode("relief");
      })
      .catch(fallback);
    return () => {
      controller.abort();
      release();
    };
  }, [base]);

  // Rotor motion follows only the caller's playback clock. Pausing, seeking
  // or changing motion preferences never starts another timer.
  const rotorAngle = reducedMotion || systemReduced ? 0 : vehicle.t * 0.49;
  useEffect(() => {
    if (!relief || !ready) return;
    try {
      renderer.current?.draw(frame, vehicle.heading, rotorAngle);
    } catch {
      renderer.current?.destroy();
      renderer.current = null;
      setMode("flat");
    }
  }, [frame, vehicle.heading, rotorAngle, relief, ready]);
  const theta = (vehicle.heading * Math.PI) / 180;
  const ahead = project({ x: vehicle.x + Math.sin(theta), y: vehicle.y + Math.cos(theta) });
  const projectedHeading = (Math.atan2(ahead.x - current.x, current.y - ahead.y) * 180) / Math.PI;

  const inspect = () => onSeek?.(EXCEPTION_PROGRESS);
  const summary = planOnly
    ? "Route plan only. No signed handoff was recorded."
    : deviation
      ? "Point 11 is 75 metres from the planned position, outside the 50 metre allowance."
      : availableProgress < 1
        ? "The flight is in progress. Later observations are pending."
        : "All 16 scheduled observations are inside the allowance.";
  const calloutText =
    camera === "exception"
      ? short
        ? "11 · 75 m offset"
        : "Point 11 · 75 m offset"
      : short
        ? "11 · Outside corridor"
        : "Point 11 · Outside corridor";
  return (
    <section
      ref={wrap}
      className={`steed-bay ${className}`}
      aria-label={`Simulated San Francisco Bay delivery from ${START_LABEL} to ${END_LABEL}. ${summary}`}
      data-mode={relief ? "relief" : "flat"}
      data-compact={compact}
      data-mobile={mobile}
      data-dock-below={frame.dockBelow}
    >
      {!relief && ready && (
        <div
          aria-hidden="true"
          className="sb-photo"
          style={{
            backgroundImage: `url("${base}ortho.jpg")`,
            maskImage: `url("${base}relief.png")`,
            transform: `matrix3d(${frame.mapMatrix.join(",")})`,
          }}
        />
      )}
      <div ref={terrainHost} className="sb-terrain" aria-hidden="true" />
      {ready && (
        <>
          <div aria-hidden="true" className="sb-light" />
          <svg
            aria-hidden="true"
            className="sb-route"
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            fill="none"
            strokeLinejoin="round"
            strokeLinecap="round"
          >
            {airspace &&
              SECTOR_LINES.map(([a, b]) => (
                <polyline
                  key={b.x}
                  points={polyline([project(a), project(b)])}
                  stroke="#a1e9fb"
                  strokeWidth="2"
                  strokeDasharray="11 4 2 4"
                />
              ))}
            <polygon
              points={polyline([...left, ...right.toReversed()])}
              fill="#b3f7ff"
              fillOpacity=".22"
            />
            <polyline points={polyline(left)} className="sb-edge" />
            <polyline points={polyline(right)} className="sb-edge" />
            <polyline points={polyline(points)} className="sb-shadow" />
            {points.slice(1).map((p, i) => {
              const outside = deviation && (i === EXCEPTION_INDEX - 2 || i === EXCEPTION_INDEX - 1);
              return (
                <line
                  key={log[i]!.index}
                  x1={points[i]!.x}
                  y1={points[i]!.y}
                  x2={p.x}
                  y2={p.y}
                  stroke={planOnly ? "#f1f8fb" : outside ? "#ff821f" : "#caff28"}
                  strokeDasharray={planOnly ? "5 7" : undefined}
                  className="sb-track"
                />
              );
            })}
            {camera === "exception" && deviation && (
              <g>
                <polygon
                  points={polyline(
                    Array.from({ length: 48 }, (_, i) => {
                      const theta = (i * Math.PI) / 24;
                      return project({
                        x: reference.x + Math.cos(theta) * ALLOWANCE_METRES,
                        y: reference.y + Math.sin(theta) * ALLOWANCE_METRES,
                      });
                    }),
                  )}
                  fill="#caff28"
                  fillOpacity=".12"
                  stroke="#f4ffe1"
                  strokeWidth="1.5"
                  strokeDasharray="3 5"
                />
                <line
                  x1={exception.x}
                  y1={exception.y}
                  x2={planned.x}
                  y2={planned.y}
                  stroke="#ff9c3c"
                  strokeWidth="2"
                  strokeDasharray="4 3"
                />
                <circle
                  cx={planned.x}
                  cy={planned.y}
                  r={mobile ? 3 : 4}
                  fill="#0b1515"
                  stroke="#fff"
                  strokeWidth="1.5"
                />
              </g>
            )}
            {points.map((p, i) => {
              const outside = deviation && i === EXCEPTION_INDEX - 1;
              return (
                <circle
                  key={log[i]!.index}
                  cx={p.x}
                  cy={p.y}
                  r={outside ? (mobile ? 5 : 6.5) : mobile || compact ? 2.8 : 4.3}
                  fill={planOnly ? "#253644" : outside ? "#ff821f" : "#caff28"}
                  stroke={planOnly ? "#f1f8fb" : outside ? "#371500" : "#baff28"}
                  strokeWidth={outside ? 1.1 : 1.5}
                />
              );
            })}
            {!planOnly && visible(current) && (
              <g>
                <ellipse
                  cx={current.x}
                  cy={current.y}
                  rx={mobile ? 11 : 19}
                  ry={mobile ? 7 : 11}
                  stroke="#fbfff3"
                  strokeWidth="1.4"
                  strokeOpacity=".9"
                  fill="#c6fa55"
                  fillOpacity=".12"
                />
                <line
                  x1={current.x}
                  y1={current.y - 5}
                  x2={current.x}
                  y2={markerPosition.y}
                  stroke="#f6fff4"
                  strokeWidth="1.5"
                  strokeDasharray="2 5"
                  strokeOpacity=".87"
                />
              </g>
            )}
            {showCallout && (
              <line
                x1={exception.x}
                y1={exception.y}
                x2={callout.leaderX}
                y2={callout.leaderY}
                stroke="#ff821f"
                strokeWidth="2"
              />
            )}
          </svg>
          {airspace &&
            SECTOR_LABELS.map(({ name, floor, at }) => {
              const p = project(at);
              const obscured =
                showCallout &&
                p.x > callout.x - 65 &&
                p.x < callout.x + callout.width + 65 &&
                p.y > callout.y - 18 &&
                p.y < callout.y + callout.height + 18;
              return visible(p, 34) &&
                p.x >= 66 &&
                p.x <= width - 66 &&
                (!mobile || p.y > 66) &&
                !obscured ? (
                <span key={name} className="sb-sector" style={position(p)}>
                  B · {name} · {floor.toLocaleString("en-US")} ft
                </span>
              ) : null;
            })}
          {visible(first) && <Pin point={first} title={START_LABEL} atStart />}
          {visible(last) && <Pin point={last} title={END_LABEL} atStart={false} />}
          {onSeek &&
            !compact &&
            points.map((p, i) =>
              visible(p, 8) ? (
                <button
                  key={log[i]!.index}
                  type="button"
                  className="sb-target"
                  disabled={i / (log.length - 1) > availableProgress}
                  aria-haspopup="dialog"
                  style={position(p)}
                  onClick={() => onSeek(i / (log.length - 1))}
                  aria-label={`Inspect point ${i + 1}, ${log[i]!.t} seconds`}
                  tabIndex={-1}
                />
              ) : null,
            )}
          {showCallout &&
            (onSeek ? (
              <button
                style={labelStyle}
                type="button"
                className="sb-callout"
                disabled={EXCEPTION_PROGRESS > availableProgress}
                aria-haspopup="dialog"
                onClick={inspect}
                aria-label="Inspect point 11, 75 metres from reference, outside corridor"
              >
                {calloutText}
              </button>
            ) : (
              <span className="sb-callout" style={labelStyle}>
                {calloutText}
              </span>
            ))}
        </>
      )}
      <div
        aria-hidden="true"
        className="sb-drone"
        style={{
          ...position(markerPosition),
          visibility: !planOnly && ready && visible(current) ? "visible" : "hidden",
        }}
      >
        <div ref={droneHost} />
        {!relief && <FlightMarker heading={projectedHeading} />}
      </div>
      {ready && !compact && (
        <SourcePanel
          deviation={deviation}
          planOnly={planOnly}
          reserved={reserved}
          airspace={airspace}
          onAirspace={setAirspace}
          flat={flat}
          onFlat={setFlat}
          state={mode}
          availableProgress={availableProgress}
          onSeek={onSeek}
        />
      )}
    </section>
  );
}
