// One alert per recall event (WO-03, audit FR-03). openFDA files one
// enforcement record per PRODUCT, and one recall event often has dozens of
// them; a member should hear about the event once. This module holds the two
// things every channel shares: the key records are grouped by, and the copy
// for an alert that covers more than one product. Pure, no I/O.
//
// ALL grouped-alert strings live in this file (email subject and body, push
// body, digest line), so they can be reviewed and changed in one place. Copy
// follows SPEC §11: calm, plain, no exclamation points.

import type { Severity } from "./matching";

/**
 * The key a recall is grouped by for notifications. Records that share a
 * source event share a key; a record with no `eventId` (all of FSIS, where one
 * record already is one recall) is its own group, keyed by its own id, and
 * behaves exactly as it did before grouping existed.
 *
 * This value is also the web push `tag`, so a later push for the same event
 * replaces the earlier one on the lock screen instead of stacking. The APNs
 * `apns-collapse-id` will use the same value (iOS ticket B-08); keep it short
 * (APNs allows 64 bytes) and stable.
 */
export function recallGroupKey(recall: {
  _id: string;
  source: string;
  eventId?: string;
}): string {
  return recall.eventId ? `${recall.source}-event-${recall.eventId}` : recall._id;
}

/**
 * The product line for an alert that covers `moreCount` products beyond the
 * lead one: "Taylor Farms salad kits and 24 more products". With nothing more
 * it is the lead title unchanged, so single-record alerts read as before.
 */
export function groupedProductLine(leadTitle: string, moreCount: number): string {
  if (moreCount <= 0) return leadTitle;
  return moreCount === 1
    ? `${leadTitle} and 1 more product`
    : `${leadTitle} and ${moreCount} more products`;
}

/**
 * Extra sentence in the instant email body when one alert covers several
 * products. Null for a single product (the body is then unchanged).
 */
export function groupedCoverageLine(moreCount: number): string | null {
  if (moreCount <= 0) return null;
  return `This alert covers ${moreCount + 1} products from the same recall. The link opens the first one.`;
}

const SEVERITY_RANK: Record<Severity, number> = {
  class1: 0,
  class2: 1,
  class3: 2,
  unknown: 3,
};

/** The most severe of a group's severities (Class I first; unknown last). */
export function mostSevere(severities: Severity[]): Severity {
  return severities.reduce<Severity>(
    (worst, s) => (SEVERITY_RANK[s] < SEVERITY_RANK[worst] ? s : worst),
    "unknown",
  );
}

/**
 * Order a group so its lead (first) item is the most urgent: hard-floor
 * records first, then by severity. The sort is stable, so ties keep the order
 * the source listed them in.
 */
export function sortByUrgency<T extends { severity: Severity; hardFloor?: boolean }>(
  items: T[],
): T[] {
  return [...items].sort(
    (a, b) =>
      Number(b.hardFloor ?? false) - Number(a.hardFloor ?? false) ||
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
  );
}
