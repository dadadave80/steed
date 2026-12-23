import type { PolicyAdapter, PolicyRegistration } from "@steed/sdk";

/** Third-policy exercise. A transparent report checks a temperature band at each checkpoint.
 * This example has neither a deployed verifier nor authority over any v1 reserve.
 */
type Reading = { checkpoint: number; tenthsCelsius: number };
type Report = { context: string; readings: Reading[]; compliant: boolean };

function compliance(readings: Reading[]) {
  return (
    readings.length === 3 &&
    readings.every(
      ({ checkpoint, tenthsCelsius }, index) =>
        checkpoint === index + 1 &&
        Number.isSafeInteger(tenthsCelsius) &&
        tenthsCelsius >= 20 &&
        tenthsCelsius <= 80,
    )
  );
}
export function inspectionPolicy(registration: PolicyRegistration): PolicyAdapter<Reading[], Report> {
  if (registration.policy !== "inspection-v1") throw Error("A separate inspection policy is required.");
  return {
    registration: Object.freeze({ ...registration }),
    async prove(readings, context) {
      return { context, readings: structuredClone(readings), compliant: compliance(readings) };
    },
    async verify(report, context) {
      return report.context === context && report.compliant === compliance(report.readings);
    },
  };
}
