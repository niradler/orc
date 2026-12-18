import { useParams, useSearchParams } from "react-router-dom";
import { FactoryRunView } from "@/components/flow/FactoryRunView";

import { FlowRunPanel } from "@/components/flow/FlowRunPanel";
import { useSelectedProject } from "@/lib/selected-project";

export default function FlowRun() {
  const { runId, taskId } = useParams();
  const [searchParams] = useSearchParams();
  const selected = useSelectedProject();
  const projectId = searchParams.get("project") ?? selected.projectId;
  return (
    <div className="h-full w-full min-w-0 overflow-y-auto px-4 py-3 sm:p-6">
      <div className="mx-auto max-w-5xl">
        {runId &&
          (taskId ? (
            <FlowRunPanel
              taskId={taskId}
              projectId={projectId === "all" ? undefined : projectId}
              runId={runId}
              inline
            />
          ) : (
            <FactoryRunView runId={runId} />
          ))}
      </div>
    </div>
  );
}
