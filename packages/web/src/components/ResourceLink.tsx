import type { SessionDeliveryLink } from "@orcai/core/session-messages";
import { ArrowUpRight } from "lucide-react";
import { deliveryLinkHref, deliveryLinkLabel } from "@/lib/session-links";

export function ResourceLink({
  link,
  testId,
  plain = false,
}: {
  link: SessionDeliveryLink;
  testId?: string;
  plain?: boolean;
}) {
  return (
    <a
      href={deliveryLinkHref(link)}
      data-testid={testId}
      data-kind={link.kind}
      {...(link.kind === "url" ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className={`inline-flex min-h-8 min-w-0 max-w-full items-center gap-1 rounded-md text-xs text-on-surface-variant hover:bg-surface hover:text-on-surface focus-visible:outline-2 focus-visible:outline-focus max-md:min-h-11 ${plain ? "" : "border border-outline-variant px-2"}`}
    >
      <span className="truncate">{deliveryLinkLabel(link)}</span>
      <ArrowUpRight aria-hidden="true" size={12} className="shrink-0" />
    </a>
  );
}
