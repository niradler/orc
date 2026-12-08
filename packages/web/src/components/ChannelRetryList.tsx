import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import { Button } from "@/components/ui/button";

export function ChannelRetryList({
  connection,
  connected,
}: {
  connection: string;
  connected: boolean;
}) {
  const client = useQueryClient();
  const queryKey = ["channel-retries", connection] as const;
  const retries = useQuery({ queryKey, queryFn: () => api.channels.retries(connection) });
  const retry = useMutation({
    mutationFn: (id: string) => api.channels.retry(connection, id),
    onSuccess: () => client.invalidateQueries({ queryKey }),
  });
  if (!retries.data?.length && !retry.isSuccess && !retry.error) return null;
  return (
    <details>
      <summary className="min-h-11 cursor-pointer py-3 text-sm" data-testid="channel-retry-list">
        Failed starts ({retries.data?.length ?? 0})
      </summary>
      {!!retries.data?.length && (
        <p className="mt-2 text-xs text-muted-foreground">
          {connected
            ? "Retry uses the current agent and permissions."
            : "Enable and connect GitHub to retry."}
        </p>
      )}
      <ul className="divide-y divide-border">
        {retries.data?.map((item) => (
          <li key={item.id} className="flex min-w-0 items-center justify-between gap-2 py-1">
            <a
              className="truncate text-sm underline"
              href={item.comment_url}
              target="_blank"
              rel="noreferrer"
              title={item.preview}
            >
              {item.preview}
            </a>
            <Button
              variant="outline"
              disabled={!connected || retry.isPending}
              onClick={() => retry.mutate(item.id)}
              data-testid="channel-retry"
            >
              Retry
            </Button>
          </li>
        ))}
      </ul>
      {retry.error && (
        <p className="text-sm text-error" role="alert">
          {retry.error.message}
        </p>
      )}
      {retry.isSuccess && (
        <p className="text-sm" role="status">
          Retry queued.
        </p>
      )}
    </details>
  );
}
