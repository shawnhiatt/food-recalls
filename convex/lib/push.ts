// Web Push payload copy (SPEC.md §9). Pure, so it's testable without the
// transport. Deliberately narrow: a lock-screen/push notification may only
// carry product name, severity, and a deep link — NEVER the matchedOn
// reasons that name allergens, risk groups, pregnancy, or immunocompromise
// (those stay in-app only, per the §9 push redaction rule). This function's
// signature has no way to accept `matchedOn`, so that rule is enforced by
// construction, not by convention. (`moreCount` is a bare number of further
// products in the same recall event — it names nothing about the household.)

import type { Severity } from "./matching";
import { groupedProductLine } from "./eventGroup";

const SEVERITY_LABEL: Record<Severity, string> = {
  class1: "High risk",
  class2: "Moderate risk",
  class3: "Low risk",
  unknown: "Risk level unknown",
};

export type PushAlert = {
  title: string;
  severity: Severity;
  url: string;
  /** The recall's group key (lib/eventGroup.ts `recallGroupKey`): the source
   *  event id when there is one, else the recall id. Used as the notification
   *  tag, so a later push for the same event (another product, or a new
   *  revision) replaces the earlier one on the lock screen instead of
   *  stacking. The APNs `apns-collapse-id` will use this same value (iOS
   *  ticket B-08). */
  tag: string;
  /** Other products of the same event this push also covers; `title` is the
   *  lead product. 0 or unset = a single product. */
  moreCount?: number;
};

export type PushPayload = {
  title: string;
  body: string;
  url: string;
  tag: string;
};

export function renderPushPayload(alert: PushAlert): PushPayload {
  return {
    title: `${SEVERITY_LABEL[alert.severity]} recall`,
    body: groupedProductLine(alert.title, alert.moreCount ?? 0),
    url: alert.url,
    tag: alert.tag,
  };
}

/**
 * Outbreak push (§4 Phase 4/§11). Same redaction rule — product/title, deep
 * link, tag only, never match reasons — but a "be aware" framing rather than a
 * recall severity label, since a CDC investigation isn't a confirmed recall.
 */
export type OutbreakPushAlert = {
  title: string;
  url: string;
  /** Outbreak id — the notification tag, so a later revision replaces the earlier. */
  tag: string;
};

export function renderOutbreakPushPayload(alert: OutbreakPushAlert): PushPayload {
  return {
    title: "Active outbreak — be aware",
    body: alert.title,
    url: alert.url,
    tag: alert.tag,
  };
}
