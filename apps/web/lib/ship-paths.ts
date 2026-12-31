const roots = [
  "start",
  "invite",
  "board",
  "work",
  "arrivals",
  "orders",
  "shipments",
  "shipment",
  "waybill",
  "result",
];
/** Pages of the earlier demos that the shipments use too. Their own layout gives them the shipments' header. */
export const sharedPath = (path: string, archive: boolean) =>
  !archive && ["/docs", "/verify"].includes(path);
export const shipPath = (path: string, archive: boolean) =>
  !archive && (path === "/" || roots.includes(path.split("/")[1] ?? ""));
