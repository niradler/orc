import { useParams } from "react-router-dom";
import { FactoryRunView } from "@/components/flow/FactoryRunView";

export default function FlowRun() {
  const { runId } = useParams();
  return (
    <div className="h-full w-full min-w-0 overflow-y-auto px-4 py-3 sm:p-6">
      <div className="mx-auto max-w-5xl">{runId && <FactoryRunView runId={runId} />}</div>
    </div>
  );
}
