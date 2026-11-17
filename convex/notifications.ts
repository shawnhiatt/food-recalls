import { internalAction, internalMutation, type MutationCtx } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  decideRoute,
  matchRecall,
  outbreakToMatchable,
  severityOf,
  isFreshForNotification,
  OUTBREAK_ALERT_SEVERITY,
  type MatchDimension,
  type MatchResult,
  type Severity,
} from "./lib/matching";
import {
  digestSubject,
  isDigestDue,
  renderDigestText,
  type DigestInput,
  type DigestItem,
} from "./lib/digest";
import {
  instantSubject,
  outbreakInstantSubject,
  renderInstantText,
  renderOutbreakInstantText,
  sendEmail,
  type EmailMessage,
  type InstantAlert,
  type OutbreakInstantAlert,
} from "./lib/email";
import { renderPushPayload, renderOutbreakPushPayload } from "./lib/push";
import { mostSevere, recallGroupKey, sortByUrgency } from "./lib/eventGroup";
import { computeHealthState, type HealthState } from "./sourceHealth";

// Notification dispatch (SPEC.md §9). The §7 matcher and the §9 decision matrix
// live as pure functions in lib/; this module is the STATEFUL layer: per-member
// dedupe against notificationsSent, instant email/push scheduling, and the
// eager email digest queue. Every send is idempotent on the (member, alert,
// channel, contentHash) tuple — replaying dispatch after a crash sends zero
// duplicates (§14 Phase 2/3).
//
// At-most-once, deliberately: the dedupe row / queue drain is committed BEFORE
// the delivery action runs. A crash between the DB commit and the actual send
// loses that one email/push but never duplicates one — the correct bias for a
// safety tool that must stay trusted (§15 "alert fatigue is the real failure
// mode").
//
// Push (Phase 3) is instant-only — there's no push digest, matching §9's
// model where push is the lock-screen channel and the email digest is the
// sole "quiet" channel. So push only ever fires on `decision.route ===
// "instant"`; it never queues, and it never sends closure/resolution lines
// (§9: "resolved recalls never notify instantly" on ANY channel — email's
// closure line is a digest-only concept). Outbreaks are Phase 4.

function appBase(): string {
  return (process.env.APP_BASE_URL ?? "https://foodrecalls.app").replace(/\/$/, "");
}

function recallUrl(recallId: string): string {
  return `${appBase()}/recalls/${recallId}`;
}

function outbreakUrl(outbreakId: string): string {
  return `${appBase()}/outbreaks/${outbreakId}`;
}

/** One-click email unsubscribe link for a member (§2). Undefined pre-migration. */
function unsubscribeUrl(token: string | undefined): string | undefined {
  return token ? `${appBase()}/unsubscribe?token=${token}` : undefined;
}

/** Has this exact revision already been sent to the member on this channel? */
async function hasSentRevision(
  ctx: MutationCtx,
  memberId: Id<"members">,
  alertId: string,
  contentHash: string,
  channel: "email" | "push",
): Promise<boolean> {
  const sends = await ctx.db
    .query("notificationsSent")
    .withIndex("by_member_alert", (q) =>
      q.eq("memberId", memberId).eq("alertId", alertId).eq("channel", channel),
    )
    .collect();
  return sends.some((s) => s.contentHash === contentHash);
}

async function queueRowsFor(
  ctx: MutationCtx,
  memberId: Id<"members">,
  alertId: string,
): Promise<Doc<"digestQueue">[]> {
  return await ctx.db
    .query("digestQueue")
    .withIndex("by_member_alert", (q) =>
      q.eq("memberId", memberId).eq("alertId", alertId),
    )
    .collect();
}

async function enqueueMatch(
  ctx: MutationCtx,
  params: {
    memberId: Id<"members">;
    recall: Doc<"recalls">;
    match: MatchResult;
    severity: Severity;
    now: number;
  },
): Promise<void> {
  const { memberId, recall, match, severity, now } = params;
  // Already emailed this revision → nothing to queue. (The digest is
  // email-only; push never queues, so this check is always channel "email".)
  if (await hasSentRevision(ctx, memberId, recall._id, recall.contentHash, "email")) {
    return;
  }
  const rows = await queueRowsFor(ctx, memberId, recall._id);
  const existingMatch = rows.find((r) => r.kind === "match");
  const row = {
    memberId,
    alertId: recall._id as string,
    alertType: "recall" as const,
    contentHash: recall.contentHash,
    kind: "match" as const,
    matchedOn: match.matchedOn as string[],
    confidence: match.overallConfidence,
    severity,
    queuedAt: now,
  };
  // Refresh an existing queued line to the latest revision so the digest never
  // shows stale data; otherwise insert a new line.
  if (existingMatch) await ctx.db.patch(existingMatch._id, row);
  else await ctx.db.insert("digestQueue", row);
}

async function enqueueClosure(
  ctx: MutationCtx,
  params: {
    memberId: Id<"members">;
    recall: Doc<"recalls">;
    severity: Severity;
    now: number;
  },
): Promise<void> {
  const { memberId, recall, severity, now } = params;
  const rows = await queueRowsFor(ctx, memberId, recall._id);
  const existingClosure = rows.find((r) => r.kind === "closure");
  const row = {
    memberId,
    alertId: recall._id as string,
    alertType: "recall" as const,
    contentHash: recall.contentHash,
    kind: "closure" as const,
    matchedOn: [] as string[],
    confidence: "high" as const,
    severity,
    queuedAt: now,
  };
  if (existingClosure) await ctx.db.patch(existingClosure._id, row);
  else await ctx.db.insert("digestQueue", row);
}

async function enqueueOutbreakMatch(
  ctx: MutationCtx,
  params: {
    memberId: Id<"members">;
    outbreak: Doc<"outbreaks">;
    match: MatchResult;
    now: number;
  },
): Promise<void> {
  const { memberId, outbreak, match, now } = params;
  if (await hasSentRevision(ctx, memberId, outbreak._id, outbreak.contentHash, "email")) {
    return;
  }
  const rows = await queueRowsFor(ctx, memberId, outbreak._id);
  const existingMatch = rows.find((r) => r.kind === "match");
  const row = {
    memberId,
    alertId: outbreak._id as string,
    alertType: "outbreak" as const,
    contentHash: outbreak.contentHash,
    kind: "match" as const,
    matchedOn: match.matchedOn as string[],
    confidence: match.overallConfidence,
    severity: OUTBREAK_ALERT_SEVERITY,
    queuedAt: now,
  };
  if (existingMatch) await ctx.db.patch(existingMatch._id, row);
  else await ctx.db.insert("digestQueue", row);
}

async function enqueueOutbreakClosure(
  ctx: MutationCtx,
  params: {
    memberId: Id<"members">;
    outbreak: Doc<"outbreaks">;
    now: number;
  },
): Promise<void> {
  const { memberId, outbreak, now } = params;
  const rows = await queueRowsFor(ctx, memberId, outbreak._id);
  const existingClosure = rows.find((r) => r.kind === "closure");
  const row = {
    memberId,
    alertId: outbreak._id as string,
    alertType: "outbreak" as const,
    contentHash: outbreak.contentHash,
    kind: "closure" as const,
    matchedOn: [] as string[],
    confidence: "high" as const,
    severity: OUTBREAK_ALERT_SEVERITY,
    queuedAt: now,
  };
  if (existingClosure) await ctx.db.patch(existingClosure._id, row);
  else await ctx.db.insert("digestQueue", row);
}

const recallDispatchEvent = v.union(
  v.literal("new"),
  v.literal("material"),
  v.literal("closure"),
);

type RecallDispatchEvent = "new" | "material" | "closure";

type RecallDispatchResult = {
  dispatched: number;
  reason?: "stale-new" | "closed-material";
};

/**
 * Match recall revisions against every household and route notifications per
 * the §9 matrix — ONE alert per member per recall event (WO-03). openFDA files
 * one record per product, so the records are grouped by `recallGroupKey` (the
 * source event id; a record without one is its own group and behaves exactly
 * as a lone record always has):
 *
 *  - Within a group, each record is still matched and routed on its own by
 *    `decideRoute` (threshold + hard floor). The group takes its most urgent
 *    route: if any record goes instant, the member gets one email and one push
 *    covering the group's not-yet-sent matched records, led by the most urgent
 *    one ("… and 24 more products"). Otherwise the records queue for the
 *    digest, which folds them into one line at drain time.
 *  - Chain-only ("possible") records are never folded into an instant alert;
 *    they keep their own digest line and its "possible" label (§7).
 *  - A NEW record for an event the member already had an instant alert about
 *    (on that channel) is an update, not a new alert: no second instant send.
 *    It goes to the email digest instead. "Already alerted" is read from the
 *    existing send log — any instant row for a sibling record of the event —
 *    so it needs no extra state. Exception: the first hard-floor record of an
 *    event still goes instant (see planChannel). A material revision still
 *    re-notifies (§9 "Material update"), once for the event.
 *  - Dedupe stays per (member, record, channel, contentHash): a send row is
 *    written for every record an alert covers, so a replay sends nothing.
 */
async function dispatchRecallItems(
  ctx: MutationCtx,
  requested: Array<{ recallId: Id<"recalls">; event: RecallDispatchEvent }>,
): Promise<RecallDispatchResult> {
  const now = Date.now();
  let reason: RecallDispatchResult["reason"];

  type Item = {
    recall: Doc<"recalls">;
    event: RecallDispatchEvent;
    severity: Severity;
  };
  const groups = new Map<string, Item[]>();
  const seen = new Set<string>();
  for (const { recallId, event } of requested) {
    if (seen.has(recallId)) continue;
    seen.add(recallId);
    const recall = await ctx.db.get(recallId);
    if (!recall) continue;

    // Backfill guard: a NEW alert only notifies if recently published. Old
    // records surface in the feed's household section (re-rank) but never blast
    // the digest (§7, §17.11).
    if (event === "new" && !isFreshForNotification(recall.recallDate, now)) {
      reason = "stale-new";
      continue;
    }

    // §17.12 / §10: a material update to an already-closed recall is timeline
    // only — resolved/withdrawn recalls never notify, and non-active records
    // are excluded from matching. Transitions INTO a closed lifecycle arrive
    // as their own 'closure' event and are handled below; this guards the
    // closed→closed edit that upsertBatch no longer schedules (defense in
    // depth, like the freshness guard above).
    if (event === "material" && recall.lifecycle !== "active") {
      reason = "closed-material";
      continue;
    }

    const key = recallGroupKey(recall);
    const item = { recall, event, severity: severityOf(recall.classification) };
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  if (groups.size === 0) return { dispatched: 0, ...(reason ? { reason } : {}) };

  const households = await ctx.db.query("households").collect();
  let dispatched = 0;
  const matchedRecalls = new Map<Id<"recalls">, Doc<"recalls">>(); // §15 image mirror

  for (const [groupKey, items] of groups) {
    // Sibling records of this group's source event, for the "already alerted
    // about this event" check. Loaded once per group, only if asked for.
    const eventSource = items[0]!.recall;
    let siblings: Doc<"recalls">[] | undefined;
    /** The event's records this member already had an instant alert about. */
    const instantAlertedSiblings = async (
      memberId: Id<"members">,
      channel: "email" | "push",
    ): Promise<Doc<"recalls">[]> => {
      if (!eventSource.eventId) return [];
      siblings ??= await ctx.db
        .query("recalls")
        .withIndex("by_event", (q) =>
          q.eq("source", eventSource.source).eq("eventId", eventSource.eventId),
        )
        .collect();
      const alerted: Doc<"recalls">[] = [];
      for (const sibling of siblings) {
        const sends = await ctx.db
          .query("notificationsSent")
          .withIndex("by_member_alert", (q) =>
            q.eq("memberId", memberId).eq("alertId", sibling._id).eq("channel", channel),
          )
          .collect();
        if (sends.some((s) => s.mode === "instant")) alerted.push(sibling);
      }
      return alerted;
    };

    for (const household of households) {
      const prefs = await ctx.db
        .query("householdPreferences")
        .withIndex("by_household", (q) => q.eq("householdId", household._id))
        .unique();
      if (!prefs) continue;

      const matches = items.map((item) => ({
        ...item,
        match: matchRecall(item.recall, prefs),
      }));
      for (const m of matches) {
        if (m.match.matched) matchedRecalls.set(m.recall._id, m.recall);
      }
      const members = await ctx.db
        .query("members")
        .withIndex("by_household", (q) => q.eq("householdId", household._id))
        .collect();

      for (const member of members) {
        const settings = await ctx.db
          .query("notificationSettings")
          .withIndex("by_member", (q) => q.eq("memberId", member._id))
          .unique();
        // No channel opted in → no notification on any path below.
        if (!settings || (!settings.emailOptIn && !settings.pushOptIn)) continue;

        for (const { recall, severity, match } of matches.filter(
          (m) => m.event === "closure",
        )) {
          // A now-closed recall must never announce itself as new: drop any
          // still-pending match line for it first.
          const rows = await queueRowsFor(ctx, member._id, recall._id);
          for (const r of rows.filter((r) => r.kind === "match")) {
            await ctx.db.delete(r._id);
          }
          // Closure lines are an email-digest concept only (push never
          // fires for closures — see the module header); go only to members
          // previously emailed for this alert, and only while the category
          // stays enabled (absolute gate §7).
          if (!settings.emailOptIn || !match.categoryEnabled) continue;
          const priorSends = await ctx.db
            .query("notificationsSent")
            .withIndex("by_member_alert", (q) =>
              q
                .eq("memberId", member._id)
                .eq("alertId", recall._id)
                .eq("channel", "email"),
            )
            .collect();
          if (priorSends.length === 0) continue; // never notified → timeline only
          await enqueueClosure(ctx, { memberId: member._id, recall, severity, now });
          dispatched++;
        }

        // Everything else: matched records only (unmatched = national feed
        // only, no notification), each routed on its own by the §9 matrix,
        // most urgent first so the lead of any alert is the one that matters.
        const routed = sortByUrgency(
          matches
            .filter((m) => m.event !== "closure" && m.match.matched)
            .map((m) => {
              const decision = decideRoute({
                match: m.match,
                severity: m.severity,
                threshold: settings.urgencyThreshold,
              });
              return { ...m, route: decision.route, hardFloor: decision.hardFloor };
            }),
        );
        if (routed.length === 0) continue;

        /**
         * For one channel: which not-yet-sent records does an instant alert
         * cover (empty = no instant alert on this channel), and which are left
         * for the digest.
         */
        const planChannel = async (channel: "email" | "push") => {
          const unsent: typeof routed = [];
          for (const m of routed) {
            if (
              !(await hasSentRevision(ctx, member._id, m.recall._id, m.recall.contentHash, channel))
            ) {
              unsent.push(m);
            }
          }
          let triggers = unsent.filter((m) => m.route === "instant");
          // A new record for an event this member already had an instant
          // alert about is an update: it can't trigger a second one. The one
          // exception keeps the §9 hard floor whole: if the new record is a
          // hard-floor match (Class I + allergen / risk group) and nothing
          // they were alerted about in this event was, they have not yet been
          // told the event touches that — so it still goes instant, once.
          if (triggers.some((m) => m.event === "new")) {
            const alerted = await instantAlertedSiblings(member._id, channel);
            if (alerted.length > 0) {
              const hardFloorAlerted = alerted.some(
                (sibling) =>
                  decideRoute({
                    match: matchRecall(sibling, prefs),
                    severity: severityOf(sibling.classification),
                    threshold: settings.urgencyThreshold,
                  }).hardFloor,
              );
              triggers = triggers.filter(
                (m) => m.event !== "new" || (m.hardFloor && !hardFloorAlerted),
              );
            }
          }
          if (triggers.length === 0) return { covered: [], rest: unsent };
          // The alert is going out for this event anyway, so it carries the
          // group's other unsent records too — except chain-only "possible"
          // ones, which stay digest-only and labeled (§7).
          const covers = (m: (typeof routed)[number]) =>
            m.route === "instant" || m.match.overallConfidence !== "possible";
          return {
            covered: unsent.filter(covers),
            rest: unsent.filter((m) => !covers(m)),
          };
        };

        if (settings.emailOptIn) {
          const { covered, rest } = await planChannel("email");
          if (covered.length > 0) {
            // Dedupe claim BEFORE the send (at-most-once): record, then schedule.
            for (const m of covered) {
              await ctx.db.insert("notificationsSent", {
                memberId: member._id,
                alertId: m.recall._id,
                alertType: "recall",
                contentHash: m.recall.contentHash,
                channel: "email",
                mode: "instant",
                sentAt: now,
              });
            }
            const lead = covered[0]!;
            const alert: InstantAlert = {
              title: lead.recall.title,
              firm: lead.recall.firm,
              severity: mostSevere(covered.map((m) => m.severity)),
              matchedOn: [...new Set(covered.flatMap((m) => m.match.matchedOn))],
              url: recallUrl(lead.recall._id),
              moreCount: covered.length - 1,
            };
            const message: EmailMessage = {
              to: member.email,
              subject: instantSubject(alert),
              text: renderInstantText(
                alert,
                household.name,
                unsubscribeUrl(settings.unsubscribeToken),
              ),
            };
            await ctx.scheduler.runAfter(
              0,
              internal.notifications.sendInstantEmail,
              { message },
            );
            dispatched++;
          }
          // The email digest is the sole "quiet" channel — push is
          // instant-only and simply doesn't fire below its threshold.
          if (settings.digestEnabled) {
            for (const m of rest) {
              await enqueueMatch(ctx, {
                memberId: member._id,
                recall: m.recall,
                match: m.match,
                severity: m.severity,
                now,
              });
              dispatched++;
            }
          }
        }

        if (settings.pushOptIn && settings.pushSubscription) {
          const { covered } = await planChannel("push");
          if (covered.length > 0) {
            for (const m of covered) {
              await ctx.db.insert("notificationsSent", {
                memberId: member._id,
                alertId: m.recall._id,
                alertType: "recall",
                contentHash: m.recall.contentHash,
                channel: "push",
                mode: "instant",
                sentAt: now,
              });
            }
            const lead = covered[0]!;
            const payload = renderPushPayload({
              title: lead.recall.title,
              severity: mostSevere(covered.map((m) => m.severity)),
              url: recallUrl(lead.recall._id),
              // The event id when there is one, else the recall id: a later
              // push for the same event replaces this one. The APNs collapse
              // id will be this same value (iOS ticket B-08).
              tag: groupKey,
              moreCount: covered.length - 1,
            });
            await ctx.scheduler.runAfter(0, internal.push.sendPushNotification, {
              memberId: member._id,
              subscription: settings.pushSubscription,
              payload,
            });
            dispatched++;
          }
        }
      }
    }
  }

  // §15: a matched recall is one a household cares about — mirror its image so
  // the card keeps its photo after the press-release URL rots. Idempotent.
  for (const recall of matchedRecalls.values()) {
    if (recall.imageUrl && !recall.imageStorageId) {
      await ctx.scheduler.runAfter(0, internal.images.mirrorRecallImage, {
        recallId: recall._id,
      });
    }
  }

  return { dispatched };
}

/**
 * Dispatch for a single recall revision. Kept for operators and tests; ingest
 * goes through `dispatchForEvent`. Same rules either way: this is a group of
 * one, and it still honors "already alerted about this event".
 */
export const dispatchForRecall = internalMutation({
  args: { recallId: v.id("recalls"), event: recallDispatchEvent },
  handler: async (ctx, { recallId, event }) =>
    await dispatchRecallItems(ctx, [{ recallId, event }]),
});

/**
 * Dispatch for the records of one recall event that changed in one upsert
 * batch. Scheduled by `recalls.upsertBatch` — once per event, not per record —
 * on insert ('new'), material revision ('material'), and lifecycle-into-closed
 * transition ('closure'). Runs after the upsert commits, so the recalls are
 * readable here.
 */
export const dispatchForEvent = internalMutation({
  args: {
    items: v.array(v.object({ recallId: v.id("recalls"), event: recallDispatchEvent })),
  },
  handler: async (ctx, { items }) => await dispatchRecallItems(ctx, items),
});

/**
 * Match one outbreak revision against every household and route notifications
 * (§4 Phase 4/§9). The outbreak analog of dispatchForRecall: an active outbreak
 * is Class I-equivalent for alerting (§4), gated by the household's `outbreaks`
 * category toggle (checked upstream — the matcher itself only knows audience,
 * and outbreaks present as human-audience). Scheduled by `outbreaks.upsertBatch`
 * on insert ('new'), material revision ('material'), and an active→resolved
 * transition ('resolution', the outbreak analog of a recall closure).
 */
export const dispatchForOutbreak = internalMutation({
  args: {
    outbreakId: v.id("outbreaks"),
    event: v.union(
      v.literal("new"),
      v.literal("material"),
      v.literal("resolution"),
    ),
  },
  handler: async (ctx, { outbreakId, event }) => {
    const outbreak = await ctx.db.get(outbreakId);
    if (!outbreak) return { dispatched: 0 };
    const now = Date.now();
    const severity = OUTBREAK_ALERT_SEVERITY;

    // Backfill guard: a NEW outbreak only notifies if recently published.
    if (event === "new" && !isFreshForNotification(outbreak.publishedAt, now)) {
      return { dispatched: 0, reason: "stale-new" as const };
    }
    // A material edit to an already-resolved outbreak is timeline-only —
    // resolved investigations never notify (mirrors the closed-recall guard).
    if (event === "material" && outbreak.status !== "active") {
      return { dispatched: 0, reason: "resolved-material" as const };
    }

    const households = await ctx.db.query("households").collect();
    let dispatched = 0;
    let anyMatch = false; // §15: mirror this outbreak's image if it matched anyone

    for (const household of households) {
      const prefs = await ctx.db
        .query("householdPreferences")
        .withIndex("by_household", (q) => q.eq("householdId", household._id))
        .unique();
      if (!prefs) continue;
      // §7 outbreaks category toggle — the upstream gate the matcher can't see.
      if (!prefs.categories.outbreaks) continue;

      const match = matchRecall(outbreakToMatchable(outbreak), prefs);
      if (match.matched) anyMatch = true;
      const members = await ctx.db
        .query("members")
        .withIndex("by_household", (q) => q.eq("householdId", household._id))
        .collect();

      for (const member of members) {
        const settings = await ctx.db
          .query("notificationSettings")
          .withIndex("by_member", (q) => q.eq("memberId", member._id))
          .unique();
        if (!settings || (!settings.emailOptIn && !settings.pushOptIn)) continue;

        if (event === "resolution") {
          // A now-resolved outbreak must never re-announce as new: drop any
          // still-pending match line first.
          const rows = await queueRowsFor(ctx, member._id, outbreakId);
          for (const r of rows.filter((r) => r.kind === "match")) {
            await ctx.db.delete(r._id);
          }
          // Resolution lines are email-digest-only, for previously-emailed
          // members, while the category stays enabled.
          if (!settings.emailOptIn || !match.categoryEnabled) continue;
          const priorSends = await ctx.db
            .query("notificationsSent")
            .withIndex("by_member_alert", (q) =>
              q
                .eq("memberId", member._id)
                .eq("alertId", outbreakId)
                .eq("channel", "email"),
            )
            .collect();
          if (priorSends.length === 0) continue; // never notified → timeline only
          await enqueueOutbreakClosure(ctx, { memberId: member._id, outbreak, now });
          dispatched++;
          continue;
        }

        if (!match.matched) continue;

        const decision = decideRoute({
          match,
          severity,
          threshold: settings.urgencyThreshold,
        });

        if (decision.route === "instant") {
          if (
            settings.emailOptIn &&
            !(await hasSentRevision(ctx, member._id, outbreakId, outbreak.contentHash, "email"))
          ) {
            await ctx.db.insert("notificationsSent", {
              memberId: member._id,
              alertId: outbreakId,
              alertType: "outbreak",
              contentHash: outbreak.contentHash,
              channel: "email",
              mode: "instant",
              sentAt: now,
            });
            const alert: OutbreakInstantAlert = {
              title: outbreak.title,
              pathogen: outbreak.pathogen,
              matchedOn: match.matchedOn,
              url: outbreakUrl(outbreakId),
            };
            const message: EmailMessage = {
              to: member.email,
              subject: outbreakInstantSubject(alert),
              text: renderOutbreakInstantText(
                alert,
                household.name,
                unsubscribeUrl(settings.unsubscribeToken),
              ),
            };
            await ctx.scheduler.runAfter(
              0,
              internal.notifications.sendInstantEmail,
              { message },
            );
            dispatched++;
          }

          if (
            settings.pushOptIn &&
            settings.pushSubscription &&
            !(await hasSentRevision(ctx, member._id, outbreakId, outbreak.contentHash, "push"))
          ) {
            await ctx.db.insert("notificationsSent", {
              memberId: member._id,
              alertId: outbreakId,
              alertType: "outbreak",
              contentHash: outbreak.contentHash,
              channel: "push",
              mode: "instant",
              sentAt: now,
            });
            const payload = renderOutbreakPushPayload({
              title: outbreak.title,
              url: outbreakUrl(outbreakId),
              tag: outbreakId,
            });
            await ctx.scheduler.runAfter(0, internal.push.sendPushNotification, {
              memberId: member._id,
              subscription: settings.pushSubscription,
              payload,
            });
            dispatched++;
          }
        } else if (
          decision.route === "digest" &&
          settings.emailOptIn &&
          settings.digestEnabled
        ) {
          // In practice unreached today: an active outbreak is Class I (§4), so
          // decideRoute always returns "instant" for a match. Kept as the
          // faithful mirror of the recall path — routing stays owned by
          // decideRoute, not duplicated here — so a future severity change
          // Just Works instead of silently dropping the alert.
          await enqueueOutbreakMatch(ctx, {
            memberId: member._id,
            outbreak,
            match,
            now,
          });
          dispatched++;
        }
      }
    }

    // §15: mirror a matched outbreak's image (rare — CDC pages seldom carry one,
    // but the path mirrors recalls). Idempotent.
    if (anyMatch && outbreak.imageUrl && !outbreak.imageStorageId) {
      await ctx.scheduler.runAfter(0, internal.images.mirrorOutbreakImage, {
        outbreakId,
      });
    }

    return { dispatched };
  },
});

// ---------------------------------------------------------------------------
// Source status for the digest footer / reassurance gate (§10). Mirrors
// sourceHealth.getPublicStatus: read-time staleness recompute, worst-of stored
// vs. time-based, so a dead scheduler can never leave the gate green.
// ---------------------------------------------------------------------------

const STATE_RANK: Record<HealthState, number> = {
  current: 0,
  delayed: 1,
  unavailable: 2,
};

async function computeSourceStatus(ctx: MutationCtx, now: number) {
  const all = await ctx.db.query("sourceHealth").collect();
  const sources = all.map((s) => {
    const timeBased = computeHealthState({
      source: s.source,
      now,
      lastSuccessAt: s.lastSuccessAt,
      consecutiveFailures: s.consecutiveFailures,
      anomaly: false,
    });
    const state: HealthState =
      STATE_RANK[timeBased] > STATE_RANK[s.state] ? timeBased : s.state;
    return { source: s.source, state, lastSuccessAt: s.lastSuccessAt };
  });
  return {
    sources,
    allCurrent: sources.length > 0 && sources.every((s) => s.state === "current"),
  };
}

/**
 * Build every due member's digest, drain their queue, and record the sends —
 * all in one transaction so a replay can't double-send. Returns the composed
 * messages for the action to deliver. An empty queue still produces a message:
 * the empty digest is the trust mechanism (§9), with reassurance vs.
 * incompleteness copy gated by source health (§10). `now` is injectable for
 * deterministic tests.
 */
export const drainDueDigests = internalMutation({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ messages: EmailMessage[] }> => {
    const now = args.now ?? Date.now();
    const status = await computeSourceStatus(ctx, now);
    const allSettings = await ctx.db.query("notificationSettings").collect();
    const messages: EmailMessage[] = [];

    for (const settings of allSettings) {
      if (!settings.digestEnabled || !settings.emailOptIn) continue;
      if (
        !isDigestDue({
          now,
          timezone: settings.timezone,
          digestHour: settings.digestHour,
          lastDigestAt: settings.lastDigestAt,
        })
      ) {
        continue;
      }

      const member = await ctx.db.get(settings.memberId);
      if (!member) continue;
      const household = await ctx.db.get(member.householdId);
      const householdName = household?.name ?? "your household";

      const queueRows = await ctx.db
        .query("digestQueue")
        .withIndex("by_member", (q) => q.eq("memberId", settings.memberId))
        .collect();

      const items: DigestItem[] = [];
      const recallLines = new Map<
        string,
        Array<{ row: Doc<"digestQueue">; recall: Doc<"recalls"> }>
      >();
      for (const row of queueRows) {
        if (row.alertType === "outbreak") {
          const outbreak = await ctx.db.get(row.alertId as Id<"outbreaks">);
          if (!outbreak) continue; // outbreak vanished → drop the line
          if (row.kind === "closure") {
            if (outbreak.status === "active") continue; // reopened → stale closure
            items.push({
              kind: "outbreak_closure",
              title: outbreak.title,
              url: outbreakUrl(row.alertId),
            });
          } else {
            items.push({
              kind: "outbreak",
              title: outbreak.title,
              pathogen: outbreak.pathogen,
              matchedOn: row.matchedOn as MatchDimension[],
              url: outbreakUrl(row.alertId),
            });
          }
          continue;
        }
        const recall = await ctx.db.get(row.alertId as Id<"recalls">);
        if (!recall) continue; // recall vanished → drop the line
        if (row.kind === "closure" && recall.lifecycle === "active") continue; // reopened → stale closure
        // One line per recall event (WO-03): rows for products of the same
        // event fold together, matches and closures separately.
        const lineKey =
          row.kind === "closure"
            ? `closure|${recall.lifecycle}|${recallGroupKey(recall)}`
            : `match|${recallGroupKey(recall)}`;
        recallLines.set(lineKey, [...(recallLines.get(lineKey) ?? []), { row, recall }]);
      }

      for (const entries of recallLines.values()) {
        const ordered = sortByUrgency(
          entries.map((e) => ({ ...e, severity: e.row.severity })),
        );
        const lead = ordered[0]!;
        if (lead.row.kind === "closure") {
          if (lead.recall.lifecycle === "active") continue; // narrowed above
          items.push({
            kind: "closure",
            title: lead.recall.title,
            lifecycle: lead.recall.lifecycle,
            url: recallUrl(lead.recall._id),
            moreCount: ordered.length - 1,
          });
        } else {
          items.push({
            kind: "match",
            title: lead.recall.title,
            firm: lead.recall.firm,
            severity: lead.severity,
            matchedOn: [
              ...new Set(ordered.flatMap((e) => e.row.matchedOn)),
            ] as MatchDimension[],
            // "possible" only when every folded line is a possible match.
            confidence: ordered.some((e) => e.row.confidence === "high")
              ? "high"
              : "possible",
            url: recallUrl(lead.recall._id),
            moreCount: ordered.length - 1,
          });
        }
      }

      const input: DigestInput = {
        householdName,
        items,
        allSourcesCurrent: status.allCurrent,
        sources: status.sources,
        now,
        unsubscribeUrl: unsubscribeUrl(settings.unsubscribeToken),
      };
      messages.push({
        to: member.email,
        subject: digestSubject(input),
        text: renderDigestText(input),
      });

      // Log matched sends so a later revision can still notify but this one
      // won't repeat; closures are informational and aren't logged.
      for (const row of queueRows) {
        if (row.kind !== "match") continue;
        await ctx.db.insert("notificationsSent", {
          memberId: settings.memberId,
          alertId: row.alertId,
          alertType: row.alertType,
          contentHash: row.contentHash,
          channel: "email",
          mode: "digest",
          sentAt: now,
        });
      }
      for (const row of queueRows) await ctx.db.delete(row._id);
      await ctx.db.patch(settings._id, { lastDigestAt: now });
    }

    return { messages };
  },
});

// ---------------------------------------------------------------------------
// Delivery actions. Kept thin: all matching / dedupe / queue writes happen in
// the mutations above; these only talk to Resend.
// ---------------------------------------------------------------------------

const emailMessageValidator = v.object({
  to: v.string(),
  subject: v.string(),
  text: v.string(),
});

export const sendInstantEmail = internalAction({
  args: { message: emailMessageValidator },
  handler: async (_ctx, { message }) => {
    const result = await sendEmail(message);
    if (!result.ok) {
      console.error(`[instant] send failed to ${message.to}: ${result.error}`);
    }
    return result;
  },
});

/** Hourly cron target (§9 digest). Drains due members, then delivers. */
export const sendDigests = internalAction({
  args: {},
  handler: async (ctx): Promise<{ sent: number }> => {
    const { messages } = await ctx.runMutation(
      internal.notifications.drainDueDigests,
      {},
    );
    for (const message of messages) {
      const result = await sendEmail(message);
      if (!result.ok) {
        console.error(`[digest] send failed to ${message.to}: ${result.error}`);
      }
    }
    return { sent: messages.length };
  },
});

/**
 * Operator self-alert when a source degrades (§10). Scheduled by
 * sourceHealth.reportRun on a current → delayed/unavailable transition. Skips
 * (with a log) when OPERATOR_EMAIL is unset.
 */
export const sendOperatorAlert = internalAction({
  args: {
    source: v.string(),
    previousState: v.string(),
    state: v.string(),
    error: v.optional(v.string()),
  },
  handler: async (_ctx, args) => {
    const to = process.env.OPERATOR_EMAIL;
    if (!to) {
      console.warn(
        "[operator] OPERATOR_EMAIL unset — skipping degradation alert for " +
          args.source,
      );
      return { ok: true as const, skipped: true };
    }
    const message: EmailMessage = {
      to,
      subject: `[Food Recalls] source ${args.source} degraded → ${args.state}`,
      text:
        `Source "${args.source}" changed health: ${args.previousState} → ${args.state}.` +
        (args.error ? `\nLast error: ${args.error}` : "") +
        `\n\nPer the §10 data-health contract, all-clear reassurance copy is now ` +
        `suppressed until this source is Current again.`,
    };
    const result = await sendEmail(message);
    if (!result.ok) console.error(`[operator] send failed: ${result.error}`);
    return result;
  },
});
