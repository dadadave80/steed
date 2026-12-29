export type TripScreenProps = { id: string; position: number; solo?: false } | { solo: true };

export function TripScreen(props: TripScreenProps) {
  return <p>{props.solo ? "TripScreen, one trip" : `TripScreen ${props.id} ${props.position}`}</p>;
}
