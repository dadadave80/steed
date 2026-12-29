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
];
export const shipPath = (path: string, archive: boolean) =>
  !archive && (path === "/" || roots.includes(path.split("/")[1] ?? ""));
