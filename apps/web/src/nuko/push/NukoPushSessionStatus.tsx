import type { NukoPushStatus } from "@t3tools/contracts";
import { useGT } from "gt-react";

export function NukoPushSessionStatus({ status }: { status: NukoPushStatus | undefined }) {
  const gt = useGT();
  if (status === undefined) return null;

  const delivery = status.lastAppleError
    ? gt("Apple push error: {code}", { code: status.lastAppleError })
    : status.lastSucceededAt
      ? gt("Last accepted by Apple: {time}", {
          time: new Date(status.lastSucceededAt).toLocaleString(),
        })
      : null;

  return (
    <p className="text-xs text-muted-foreground">
      {status.registered ? gt("Push registered") : gt("Push not registered")}
      {delivery ? <> · {delivery}</> : null}
    </p>
  );
}
