import { DispatchTimeline } from "../../components/dispatch-timeline";
import { budgetStory } from "../../lib/budget-story";
import { samplePin } from "../../lib/samples";
export const metadata = { title: "Dispatch budgets" };
export default function Budgets() {
  return <DispatchTimeline story={budgetStory(samplePin)} pin={samplePin} />;
}
