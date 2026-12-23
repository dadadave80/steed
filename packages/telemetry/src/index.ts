/** A read-only telemetry adapter. No message or command is sent to a vehicle. */
export const BAY_FRAME = Object.freeze({
  id: "steed.bay.v1",
  originLatitudeE7: 378500000,
  originLongitudeE7: -1224600000,
  eastMetresPerDegree: 88011,
  northMetresPerDegree: 110994,
  maxCoordinateMetres: 25000,
  samples: 16,
  secondsPerSample: 30,
} as const);

export interface Horizontal {
  /** East and north offsets from BAY_FRAME, in metres. */
  x: number;
  y: number;
}

export interface Sample extends Horizontal {
  index: number;
  /** Simulated elapsed seconds, first sample at zero. */
  t: number;
}

export interface Observation {
  frame: "WGS84";
  units: "degE7";
  latitudeE7: number;
  longitudeE7: number;
  /** Milliseconds from a single monotonic source clock. */
  timeMs: number;
  fixValid: boolean;
}

/** Only decoded, timestamped position fields are accepted from message #33. */
export interface GlobalPositionInt {
  id: 33;
  time_boot_ms: number;
  lat: number;
  lon: number;
}

function integer(n: number, low: number, high: number): boolean {
  return Number.isSafeInteger(n) && n >= low && n <= high;
}

/** The source adapter must establish fix quality separately from GLOBAL_POSITION_INT. */
export function fromMavlink(message: GlobalPositionInt, fixValid: boolean): Observation {
  if (message.id !== 33 || !integer(message.time_boot_ms, 0, 0xffffffff)) {
    throw new Error("Invalid GLOBAL_POSITION_INT message");
  }
  return {
    frame: "WGS84",
    units: "degE7",
    timeMs: message.time_boot_ms,
    latitudeE7: message.lat,
    longitudeE7: message.lon,
    fixValid,
  };
}

function roundMetres(e7: number, scale: number): number {
  // Half ties round away from zero. Products stay exact safe integers.
  const magnitude = Math.floor((Math.abs(e7) * scale + 5000000) / 10000000);
  if (magnitude > BAY_FRAME.maxCoordinateMetres) throw new RangeError("Outside Bay frame");
  return e7 < 0 && magnitude ? -magnitude : magnitude;
}

export function toBayPoint(latitudeE7: number, longitudeE7: number): Horizontal {
  if (!integer(latitudeE7, -900000000, 900000000) || !integer(longitudeE7, -1800000000, 1800000000)) {
    throw new RangeError("Invalid WGS84 position");
  }
  return {
    x: roundMetres(longitudeE7 - BAY_FRAME.originLongitudeE7, BAY_FRAME.eastMetresPerDegree),
    y: roundMetres(latitudeE7 - BAY_FRAME.originLatitudeE7, BAY_FRAME.northMetresPerDegree),
  };
}

/** Coordinates for presentation only. Never re-sample a rendered route for settlement. */
export function toGeographic({ x, y }: Horizontal) {
  return {
    longitude: BAY_FRAME.originLongitudeE7 / 1e7 + x / BAY_FRAME.eastMetresPerDegree,
    latitude: BAY_FRAME.originLatitudeE7 / 1e7 + y / BAY_FRAME.northMetresPerDegree,
  };
}

export interface ObservationLog {
  frame: typeof BAY_FRAME.id;
  launchMs: number;
  observations: readonly Observation[];
}

/** v1 requires exact slots. Never interpolate, sort, drop or repair an invalid record. */
export function mapFlight(log: ObservationLog): readonly Readonly<Sample>[] {
  const { observations, launchMs } = log;
  const periodMs = BAY_FRAME.secondsPerSample * 1000;
  if (
    log.frame !== BAY_FRAME.id ||
    !Array.isArray(observations) ||
    observations.length !== BAY_FRAME.samples ||
    !integer(launchMs, 0, Number.MAX_SAFE_INTEGER - periodMs * (BAY_FRAME.samples - 1))
  ) {
    throw new Error("Expected one complete Bay v1 log");
  }
  return Object.freeze(
    Array.from(observations, (position, i) => {
      if (
        position?.fixValid !== true ||
        position.frame !== "WGS84" ||
        position.units !== "degE7" ||
        position.timeMs !== launchMs + i * periodMs
      )
        throw new Error(`Invalid observation in slot ${i + 1}`);
      return Object.freeze({
        index: i + 1,
        t: i * BAY_FRAME.secondsPerSample,
        ...toBayPoint(position.latitudeE7, position.longitudeE7),
      });
    }),
  );
}
