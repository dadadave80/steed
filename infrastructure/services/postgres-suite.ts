// SPDX-License-Identifier: GPL-3.0-only
// Paths accepted by bun test. CI uses the same list to select the socket-backed suite.
export const postgresSuite = [
  "packages/db",
  "packages/auth-service/test/busy.test.ts",
  "packages/auth-service/test/quota.test.ts",
  "packages/auth-service/test/startup.test.ts",
  "packages/auth-service/test/unsubmitted.test.ts",
  "apps/api/test/api.test.ts",
  "apps/api/test/seats.test.ts",
  "apps/worker/test/expired-claim.test.ts",
  "apps/worker/test/expired-close.test.ts",
  "apps/worker/test/lease.test.ts",
  "packages/paid-service/test/quarantine.test.ts",
  "packages/shipments",
];
