import { useParams } from "react-router-dom";
import { FactoryRunView } from "@/components/flow/FactoryRunView";

import { FlowRunPanel } from "@/components/flow/FlowRunPanel";

export default function FlowRun() {
  const { runId, taskId } = useParams();
  return (
    <div className="h-full w-full min-w-0 overflow-y-auto px-4 py-3 sm:p-6">
      <div className="mx-auto max-w-5xl">
        {runId &&
          (taskId ? (
            <FlowRunPanel taskId={taskId} runId={runId} inline />
          ) : (
            <FactoryRunView runId={runId} />
          ))}
      </div>
    </div>
  );
}
