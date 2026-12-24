import {
  ALLOWANCE_METRES,
  DURATION_SECONDS,
  missionTrace,
  REFERENCE,
  sampleDistance,
} from "@steed/mission";
import { useId, useRef } from "react";
import { SOURCES } from "./context";
import type { SceneState } from "./render";

type Props = {
  deviation: boolean;
  planOnly?: boolean;
  reserved: number;
  airspace: boolean;
  onAirspace: (enabled: boolean) => void;
  onSeek?: (progress: number) => void;
  availableProgress: number;
  state: SceneState;
  flat: boolean;
  onFlat: (flat: boolean) => void;
};

export function SourcePanel({
  deviation,
  planOnly,
  reserved,
  airspace,
  onAirspace,
  onSeek,
  availableProgress,
  state,
  flat,
  onFlat,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  return (
    <>
      <button
        type="button"
        className="sb-source"
        aria-haspopup="dialog"
        style={{ bottom: reserved + 12 }}
        onClick={() => dialog.current?.showModal()}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          <circle cx="8" cy="8" r="6.4" />
          <path d="M8 7v5m0-8v1.5" />
        </svg>
        <span>Map data</span>
        {airspace && <strong>Class B</strong>}
      </button>
      <dialog className="sb-data" ref={dialog} aria-labelledby={title}>
        <header>
          <h2 id={title}>San Francisco Bay</h2>
          <button type="button" aria-label="Close map data" onClick={() => dialog.current?.close()}>
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              width="16"
              height="16"
              stroke="currentColor"
              strokeWidth="1.6"
            >
              <path d="M2 2l12 12M14 2L2 14" />
            </svg>
          </button>
        </header>
        <section>
          <h3>Simulated delivery</h3>
          <p>
            West hub and East dock are fictional sites. Light, mist and waves are simulated.{" "}
            {planOnly
              ? "The dashed line marks the planned route."
              : "The aircraft marker is enlarged. The line between observations shows playback only."}
          </p>
          <label>
            <input
              type="checkbox"
              checked={flat || state === "flat"}
              disabled={state === "flat"}
              onChange={(event) => onFlat(event.currentTarget.checked)}
            />{" "}
            Flat projection
          </label>
          <h3>Airspace snapshot</h3>
          <p>
            <a href={SOURCES.airspace.url} target="_blank" rel="noreferrer">
              FAA Class Airspace
            </a>{" "}
            · Oct 29 – Dec 24, 2026 at 09:01 UTC. This limited historical layer cannot establish flight
            clearance.
          </p>
          <label>
            <input
              type="checkbox"
              checked={airspace}
              onChange={(event) => onAirspace(event.currentTarget.checked)}
            />{" "}
            Show Class B sector edges
          </label>
          <p>
            Floors above mean sea level range from 3,000 ft in G to 4,000 ft in I and 5,000 ft in J. The
            upper limit is 10,000 ft.
          </p>
          <h3>Weather observation</h3>
          <p>
            KSFO · Dec 23, 2026 at 04:56 UTC. San Francisco International Airport reported 8.9 °C and
            wind from 220° at 3 kt. This airport observation is historical and outside the route.
          </p>
          <p>
            <a href={SOURCES.weather.url} target="_blank" rel="noreferrer">
              NOAA Aviation Weather Center
            </a>
          </p>
          <h3>Geographic coverage</h3>
          <p>
            37.805° to 37.895° N · 122.51° to 122.41° W. Data retrieved Dec 23, 2026. The relief view
            exaggerates heights 2.25× for readability.
          </p>
          <p>
            <a href={SOURCES.aerial.url} target="_blank" rel="noreferrer">
              USGS and USDA · NAIP
            </a>{" "}
            · Orthoimagery service dated Jan 9, 2025. Individual capture dates vary.
          </p>
          <p>
            <a href={SOURCES.terrain.url} target="_blank" rel="noreferrer">
              USGS · The National Map
            </a>{" "}
            · 3DEP elevation service dated Nov 24, 2026.
          </p>
          {planOnly ? (
            <>
              <h3>Planned corridor</h3>
              <p>The dock did not confirm a handoff. No recorded flight is available to replay.</p>
            </>
          ) : (
            <>
              <h3>Scheduled observations</h3>
              <p>
                Only the sixteen sampled distances affect the {ALLOWANCE_METRES} m test. Weather and
                airspace are context only.
                {availableProgress < 1 && " Each point opens when the flight reaches it."}
              </p>
              <table>
                <caption>Distances from reference in metres</caption>
                <thead>
                  <tr>
                    <th scope="col">Point</th>
                    <th scope="col">Elapsed</th>
                    <th scope="col">Offset</th>
                    <th scope="col">Result</th>
                  </tr>
                </thead>
                <tbody>
                  {missionTrace(deviation).map((p, i) => {
                    const distance = sampleDistance(p, REFERENCE[i]!);
                    const pending = p.t / DURATION_SECONDS > availableProgress;
                    return (
                      <tr key={p.index} data-outside={!pending && distance > ALLOWANCE_METRES}>
                        <th scope="row">
                          {onSeek ? (
                            <button
                              type="button"
                              aria-label={
                                pending
                                  ? `Inspect point ${p.index}, pending`
                                  : `Inspect point ${p.index}, ${distance.toFixed(1)} metres from plan`
                              }
                              aria-haspopup="dialog"
                              disabled={pending}
                              onClick={() => {
                                dialog.current?.close();
                                onSeek(p.t / DURATION_SECONDS);
                              }}
                            >
                              {p.index}
                            </button>
                          ) : (
                            p.index
                          )}
                        </th>
                        <td>
                          {Math.floor(p.t / 60)}:{(p.t % 60).toString().padStart(2, "0")}
                        </td>
                        <td>{pending ? "—" : `${+distance.toFixed(1)} m`}</td>
                        <td>
                          {pending ? "Pending" : distance > ALLOWANCE_METRES ? "Outside" : "Inside"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}
        </section>
      </dialog>
    </>
  );
}
