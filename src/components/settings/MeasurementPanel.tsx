import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { productMeasurementService } from "@/lib/services/productMeasurementService";

type Service = Pick<typeof productMeasurementService, "status" | "choose">;

/** The opt-in for product measurement (FFB-021). Nothing is recorded until it is granted. */
export function MeasurementPanel({ service = productMeasurementService }: { service?: Service }) {
  const queryClient = useQueryClient();
  const key = ["product-measurement"];
  const status = useQuery({ queryKey: key, queryFn: () => service.status() });
  const choose = useMutation({
    mutationFn: (state: "granted" | "revoked") =>
      service.choose(state, status.data?.noticeVersion ?? ""),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  });

  if (status.isLoading) return <p role="status">Loading your choice…</p>;
  if (status.isError) {
    return (
      <Panel>
        <p role="alert" className="type-value text-destructive">
          {status.error.message}
        </p>
        <Button className="mt-3" variant="outline" onClick={() => void status.refetch()}>
          Try again
        </Button>
      </Panel>
    );
  }
  const data = status.data;
  if (!data?.enabled || !data.noticeVersion) {
    return (
      <Panel>
        <p className="type-value text-on-surface-variant">
          Measurement is switched off for everyone. Nothing is recorded.
        </p>
      </Panel>
    );
  }
  const on = data.consent === "granted";
  return (
    <Panel>
      <p className="type-value text-on-surface-variant">
        With your permission we record that a step happened, such as saving a version or finishing a
        backtest, and when. We never record rules, instruments, prices, results or notes. Turning
        this off stops new records; earlier ones stay until their retention period ends or you
        delete your account.
      </p>
      <p className="mt-3 type-value font-medium text-on-surface" role="status">
        {on ? "On: you allowed this." : "Off: nothing is recorded about you."}
      </p>
      <Button
        className="mt-3"
        variant="outline"
        disabled={choose.isPending}
        onClick={() => choose.mutate(on ? "revoked" : "granted")}
      >
        {on ? "Stop recording" : "Allow recording"}
      </Button>
      {choose.isError ? (
        <p role="alert" className="mt-2 type-meta text-destructive">
          {choose.error.message}
        </p>
      ) : null}
    </Panel>
  );
}
