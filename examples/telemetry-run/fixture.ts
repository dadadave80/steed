// Synthetic, already decoded GLOBAL_POSITION_INT fields. The boot clock is in ms,
// followed by WGS84 latitude and longitude in ten-millionths of a degree.
// These are fixed examples of the simulator's scheduled samples, never live data.
import type { GlobalPositionInt } from "../../packages/telemetry/src";

const inside: readonly [bootMs: number, lat: number, lon: number][] = [
  [4500, 378325216, -1224730665],
  [34500, 378339000, -1224708282],
  [64500, 378353776, -1224685557],
  [94500, 378369993, -1224663742],
  [124500, 378388643, -1224643517],
  [154500, 378407653, -1224624088],
  [184500, 378428915, -1224609772],
  [214500, 378449367, -1224598409],
  [244500, 378468737, -1224585456],
  [274500, 378487837, -1224570117],
  [304500, 378508289, -1224554324],
  [334500, 378527659, -1224539212],
  [364500, 378549102, -1224524100],
  [394500, 378570454, -1224507398],
  [424500, 378591176, -1224486264],
  [454500, 378609916, -1224461381],
];

export type SyntheticLog = {
  origin: "synthetic";
  launchMs: number;
  records: { message: GlobalPositionInt; fixValid: boolean }[];
};

export function fixture(route: "inside" | "exception"): SyntheticLog {
  // Launch and fix quality are separate synthetic recorder assertions.
  return {
    origin: "synthetic",
    launchMs: 4500,
    records: inside.map(([time_boot_ms, lat, lon]) => ({
      message: {
        id: 33,
        time_boot_ms,
        ...(route === "exception" && time_boot_ms === 304500
          ? { lat: 378512343, lon: -1224561141 }
          : { lat, lon }),
      },
      fixValid: true,
    })),
  };
}
