import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { normalizeBatch, type NormalizedRecall } from "../convex/adapters/types";
import { normalizeOpenFdaRecord } from "../convex/adapters/openfda";
import { normalizeFsisRecord } from "../convex/adapters/fsis";
import {
  groupedCoverageLine,
  groupedProductLine,
  recallGroupKey,
} from "../convex/lib/eventGroup";
import { instantSubject, renderInstantText } from "../convex/lib/email";
import { renderPushPayload } from "../convex/lib/push";
import { renderDigestText, type DigestInput } from "../convex/lib/digest";
import { setupConvex } from "./helpers";
import page from "./fixtures/openfda/enforcement-page.json";
import fsisPage from "./fixtures/fsis/recalls.json";

// One alert per recall event (WO-03, audit FR-03). openFDA files one record
// per product; a member must hear about the EVENT once. Covers: the stored
// event id and its place outside the content hash, per-(member, event)
// grouping within an ingest run, "a later record is an update, not a new
// alert", the grouped copy, the push tag, and the dispatch-free backfill.

beforeEach(() => vi.useFakeTimers({ now: new Date("2026-07-11T12:00:00Z") }));
afterEach(() => vi.useRealTimers());

type T = ReturnType<typeof setupConvex>;

const PUSH_SUBSCRIPTION = {
  endpoint: "https://push.example/sub-1",
  keys: { p256dh: "p256dh-key", auth: "auth-key" },
};

async function seedMember(
  t: T,
  over: {
    email?: string;
    allergens?: string[];
    states?: string[];
    pushOptIn?: boolean;
    urgencyThreshold?: "class1_only" | "class1_plus_allergen" | "everything";
  } = {},
): Promise<Id<"members">> {
  return await t.run(async (ctx) => {
    const householdId = await ctx.db.insert("households", { name: "Test household" });
    await ctx.db.insert("householdPreferences", {
      householdId,
      states: over.states ?? ["NC"],
      brands: [],
      keywords: [],
      chains: [],
      allergens: over.allergens ?? [],
      categories: { humanFood: true, petFood: true, outbreaks: true },
      pets: [],
      members: [],
    });
    const memberId = await ctx.db.insert("members", {
      householdId,
      email: over.email ?? "member@example.com",
    });
    await ctx.db.insert("notificationSettings", {
      memberId,
      emailOptIn: true,
      pushOptIn: over.pushOptIn ?? true,
      pushSubscription: PUSH_SUBSCRIPTION,
      urgencyThreshold: over.urgencyThreshold ?? "class1_plus_allergen",
      digestEnabled: true,
      digestHour: 17,
      timezone: "UTC",
    });
    return memberId;
  });
}

/** One openFDA enforcement record, as the API returns it, dated two days ago. */
function rawFda(n: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    recall_number: `F-${String(n).padStart(4, "0")}-2026`,
    event_id: "97001",
    status: "Ongoing",
    classification: "Class I",
    recalling_firm: "Taylor Farms",
    product_description: `Taylor Farms salad kit ${n}`,
    reason_for_recall: "Potential contamination with Listeria monocytogenes",
    distribution_pattern: "NC, SC, VA",
    code_info: "",
    recall_initiation_date: "20260709",
    report_date: "20260710",
    ...over,
  };
}

function normalize(raws: Array<Record<string, unknown>>): NormalizedRecall[] {
  const { records, skipped } = normalizeBatch(raws, normalizeOpenFdaRecord);
  expect(skipped).toHaveLength(0);
  return records;
}

const eventRecords = (from: number, to: number, over: Record<string, unknown> = {}) =>
  normalize(
    Array.from({ length: to - from + 1 }, (_, i) => rawFda(from + i, over)),
  );

type Scheduled = { name: string; args: Array<Record<string, unknown>> };

/**
 * Run everything scheduled, then report every email and push that was handed
 * to a delivery action. The send log has one row per RECORD; this is the only
 * place the number of actual messages shows.
 */
async function drainAndCollect(t: T) {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const jobs = (await t.run((ctx) =>
    ctx.db.system.query("_scheduled_functions").collect(),
  )) as unknown as Scheduled[];
  const emails = jobs
    .filter((j) => j.name.includes("sendInstantEmail"))
    .map((j) => j.args[0]!.message as { to: string; subject: string; text: string });
  const pushes = jobs
    .filter((j) => j.name.includes("sendPushNotification"))
    .map(
      (j) =>
        j.args[0]!.payload as { title: string; body: string; url: string; tag: string },
    );
  const dispatches = jobs.filter((j) => j.name.includes("dispatchFor"));
  return { emails, pushes, dispatches };
}

const upsert = (t: T, records: NormalizedRecall[]) =>
  t.mutation(internal.recalls.upsertBatch, { records });
const sentRows = (t: T) => t.run((ctx) => ctx.db.query("notificationsSent").collect());
const queueRows = (t: T) => t.run((ctx) => ctx.db.query("digestQueue").collect());

describe("eventId on the record", () => {
  test("openFDA adapter stores event_id; FSIS records have none", () => {
    const [fda] = normalize([page.results[0] as Record<string, unknown>]);
    expect(fda!.eventId).toBe("95001");

    const fsis = normalizeFsisRecord((fsisPage as unknown[])[0]);
    expect(fsis.ok).toBe(true);
    if (fsis.ok) expect("eventId" in fsis.record).toBe(false);
  });

  test("a record with no event_id omits the field rather than storing an empty one", () => {
    const [record] = normalize([rawFda(1, { event_id: undefined })]);
    expect("eventId" in record!).toBe(false);
  });

  test("eventId is not part of the content hash", () => {
    const [a] = normalize([rawFda(1, { event_id: "97001" })]);
    const [b] = normalize([rawFda(1, { event_id: "97999" })]);
    const [c] = normalize([rawFda(1, { event_id: undefined })]);
    expect(a!.contentHash).toBe(b!.contentHash);
    expect(a!.contentHash).toBe(c!.contentHash);
  });

  test("group key: the event when there is one, else the record itself", () => {
    expect(recallGroupKey({ _id: "abc", source: "fda", eventId: "97001" })).toBe(
      "fda-event-97001",
    );
    expect(recallGroupKey({ _id: "abc", source: "fsis" })).toBe("abc");
  });
});

describe("one alert per (member, event) within a run", () => {
  test("25 records of one event → one email and one push per matched member", async () => {
    const t = setupConvex();
    await seedMember(t, { email: "a@example.com" });
    await seedMember(t, { email: "b@example.com" });
    await seedMember(t, { email: "elsewhere@example.com", states: ["WA"] }); // no match

    const counts = await upsert(t, eventRecords(1, 25));
    expect(counts).toEqual({ inserted: 25, materialUpdates: 0, touched: 0 });
    const { emails, pushes, dispatches } = await drainAndCollect(t);

    expect(dispatches).toHaveLength(1); // one dispatch for the event, not 25
    expect(emails.map((e) => e.to).sort()).toEqual(["a@example.com", "b@example.com"]);
    expect(pushes).toHaveLength(2);

    expect(emails[0]!.subject).toBe(
      "[High risk] Recall: Taylor Farms salad kit 1 and 24 more products",
    );
    expect(emails[0]!.text).toContain("This alert covers 25 products from the same recall.");
    expect(pushes[0]).toMatchObject({
      title: "High risk recall",
      body: "Taylor Farms salad kit 1 and 24 more products",
      tag: "fda-event-97001", // the event, so a later push replaces this one
    });

    // Dedupe stays per record: every covered record is logged on both channels.
    const sent = await sentRows(t);
    expect(sent).toHaveLength(2 * 25 * 2);
    expect(sent.every((s) => s.mode === "instant")).toBe(true);
  });

  test("replaying the run sends nothing more", async () => {
    const t = setupConvex();
    await seedMember(t);
    const records = eventRecords(1, 25);
    await upsert(t, records);
    await drainAndCollect(t);

    // Same data again (hash unchanged → touch only), then the dispatch itself
    // replayed directly, as after a crash.
    expect(await upsert(t, records)).toEqual({ inserted: 0, materialUpdates: 0, touched: 25 });
    const ids = await t.run(async (ctx) => (await ctx.db.query("recalls").collect()).map((r) => r._id));
    await t.mutation(internal.notifications.dispatchForEvent, {
      items: ids.map((recallId) => ({ recallId, event: "new" as const })),
    });
    const { emails, pushes } = await drainAndCollect(t);
    expect(emails).toHaveLength(1);
    expect(pushes).toHaveLength(1);
    expect(await sentRows(t)).toHaveLength(50);
  });

  test("the group takes its most urgent route, led by the most urgent record", async () => {
    const t = setupConvex();
    // class1_only: a Class II state match alone would only reach the digest.
    await seedMember(t, { urgencyThreshold: "class1_only", pushOptIn: false });
    const records = normalize([
      rawFda(1, { classification: "Class II" }),
      rawFda(2, { classification: "Class II" }),
      rawFda(3, { classification: "Class I" }),
    ]);
    await upsert(t, records);
    const { emails } = await drainAndCollect(t);

    expect(emails).toHaveLength(1);
    expect(emails[0]!.subject).toBe(
      "[High risk] Recall: Taylor Farms salad kit 3 and 2 more products",
    );
    expect(await queueRows(t)).toHaveLength(0); // the Class II ones rode along
    expect(await sentRows(t)).toHaveLength(3);
  });

  test("an event below every threshold makes one digest line, not 25", async () => {
    const t = setupConvex();
    await seedMember(t, { pushOptIn: false });
    await upsert(t, eventRecords(1, 25, { classification: "Class II" }));
    const { emails } = await drainAndCollect(t);
    expect(emails).toHaveLength(0);
    expect(await queueRows(t)).toHaveLength(25); // queued per record...

    const due = Date.UTC(2026, 6, 11, 17, 0, 0);
    const { messages } = await t.mutation(internal.notifications.drainDueDigests, { now: due });
    expect(messages).toHaveLength(1);
    // ...and folded into one line and one counted recall in the digest.
    expect(messages[0]!.subject).toBe("1 new recall affects your household");
    expect(messages[0]!.text).toContain(
      "• [Moderate risk] Taylor Farms salad kit 1 and 24 more products — Taylor Farms",
    );
    expect(messages[0]!.text.match(/^• /gm)).toHaveLength(1);
    expect(await sentRows(t)).toHaveLength(25); // each record logged as digested
  });

  test("two events in one run are two alerts", async () => {
    const t = setupConvex();
    await seedMember(t);
    await upsert(t, [
      ...eventRecords(1, 3),
      ...eventRecords(4, 5, { event_id: "97002", recalling_firm: "Other Farms" }),
    ]);
    const { emails, pushes } = await drainAndCollect(t);
    expect(emails).toHaveLength(2);
    expect(pushes.map((p) => p.tag).sort()).toEqual(["fda-event-97001", "fda-event-97002"]);
  });
});

describe("a later record for an already-alerted event is an update", () => {
  test("a 26th record in a later run → no new instant alert; it goes to the digest", async () => {
    const t = setupConvex();
    await seedMember(t);
    await upsert(t, eventRecords(1, 25));
    const first = await drainAndCollect(t);
    expect(first.emails).toHaveLength(1);
    expect(first.pushes).toHaveLength(1);

    vi.setSystemTime(new Date("2026-07-12T12:00:00Z")); // the next day's run
    await upsert(t, eventRecords(26, 26));
    const second = await drainAndCollect(t);
    expect(second.emails).toHaveLength(1); // still just the first one
    expect(second.pushes).toHaveLength(1);

    const queue = await queueRows(t);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ kind: "match", severity: "class1" });
    expect((await sentRows(t)).filter((s) => s.mode === "instant")).toHaveLength(50);
  });

  test("the hard floor survives: the event's first Class I + allergen record still goes instant, once", async () => {
    const t = setupConvex();
    await seedMember(t, { allergens: ["milk"], pushOptIn: false });
    await upsert(t, eventRecords(1, 2)); // state match only
    expect((await drainAndCollect(t)).emails).toHaveLength(1);

    // A later product of the same event names the household's allergen: they
    // were never told the event touches it, so the hard floor still applies.
    await upsert(t, eventRecords(3, 3, { reason_for_recall: "Undeclared milk" }));
    const second = await drainAndCollect(t);
    expect(second.emails).toHaveLength(2);
    expect(second.emails[1]!.text).toContain("an allergen in your household");

    // After that, further allergen records of the event are updates again.
    await upsert(t, eventRecords(4, 4, { reason_for_recall: "Undeclared milk" }));
    expect((await drainAndCollect(t)).emails).toHaveLength(2);
    const queue = await queueRows(t);
    expect(queue).toHaveLength(1);
    expect(queue[0]!.matchedOn).toContain("allergen");
  });

  test("an event the member only had in a digest can still escalate to one instant alert", async () => {
    const t = setupConvex();
    await seedMember(t, { pushOptIn: false });
    await upsert(t, eventRecords(1, 2, { classification: "Class II" }));
    expect((await drainAndCollect(t)).emails).toHaveLength(0);
    await t.mutation(internal.notifications.drainDueDigests, {
      now: Date.UTC(2026, 6, 11, 17, 0, 0),
    });

    await upsert(t, eventRecords(3, 3)); // Class I this time
    const { emails } = await drainAndCollect(t);
    expect(emails).toHaveLength(1);
    expect(emails[0]!.subject).toBe("[High risk] Recall: Taylor Farms salad kit 3");
  });

  test("a material revision of the event's records re-notifies once, not per record", async () => {
    const t = setupConvex();
    await seedMember(t, { pushOptIn: false });
    await upsert(t, eventRecords(1, 5, { classification: "Class II" }));
    expect((await drainAndCollect(t)).emails).toHaveLength(0);

    // FDA raises the whole event to Class I: five material updates, one run.
    const counts = await upsert(t, eventRecords(1, 5, { classification: "Class I" }));
    expect(counts).toEqual({ inserted: 0, materialUpdates: 5, touched: 0 });
    const { emails } = await drainAndCollect(t);
    expect(emails).toHaveLength(1);
    expect(emails[0]!.subject).toMatch(/and 4 more products$/);
  });
});

describe("records with no eventId behave as before", () => {
  test("each record is its own alert, tagged with its own id, with the old copy", async () => {
    const t = setupConvex();
    await seedMember(t);
    await upsert(t, eventRecords(1, 3, { event_id: undefined }));
    const { emails, pushes, dispatches } = await drainAndCollect(t);

    expect(dispatches).toHaveLength(3);
    expect(emails).toHaveLength(3);
    expect(pushes).toHaveLength(3);
    expect(emails.map((e) => e.subject).sort()).toEqual([
      "[High risk] Recall: Taylor Farms salad kit 1",
      "[High risk] Recall: Taylor Farms salad kit 2",
      "[High risk] Recall: Taylor Farms salad kit 3",
    ]);
    expect(emails[0]!.text).not.toContain("This alert covers");

    const ids = await t.run(async (ctx) =>
      (await ctx.db.query("recalls").collect()).map((r) => r._id as string),
    );
    expect(pushes.map((p) => p.tag).sort()).toEqual([...ids].sort());
    expect(await sentRows(t)).toHaveLength(6);
  });

  test("a later record with no eventId still alerts on its own", async () => {
    const t = setupConvex();
    await seedMember(t, { pushOptIn: false });
    await upsert(t, eventRecords(1, 1, { event_id: undefined }));
    await drainAndCollect(t);
    await upsert(t, eventRecords(2, 2, { event_id: undefined }));
    expect((await drainAndCollect(t)).emails).toHaveLength(2);
  });
});

describe("existing rows", () => {
  /** Rows as they were before the field existed: same data, no eventId. */
  async function insertLegacyRows(t: T, records: NormalizedRecall[]) {
    await t.run(async (ctx) => {
      for (const record of records) {
        const { eventId: _dropped, ...legacy } = record;
        await ctx.db.insert("recalls", {
          ...legacy,
          updateHistory: [
            { date: record.recallDate, label: "Recall", summary: "Initial notice", contentHash: record.contentHash },
          ],
          firstSeenAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
    });
  }

  test("re-ingest fills eventId silently: no revision, no timeline entry, no dispatch", async () => {
    const t = setupConvex();
    await seedMember(t);
    const records = eventRecords(1, 3);
    await insertLegacyRows(t, records);

    expect(await upsert(t, records)).toEqual({ inserted: 0, materialUpdates: 0, touched: 3 });
    const { emails, pushes, dispatches } = await drainAndCollect(t);
    expect(dispatches).toHaveLength(0);
    expect(emails).toHaveLength(0);
    expect(pushes).toHaveLength(0);

    const docs = await t.run((ctx) => ctx.db.query("recalls").collect());
    expect(docs.every((d) => d.eventId === "97001")).toBe(true);
    expect(docs.every((d) => d.updateHistory.length === 1)).toBe(true);
  });

  test("the backfill sets eventId from raw and dispatches nothing", async () => {
    const t = setupConvex();
    await seedMember(t);
    const records = eventRecords(1, 3);
    await insertLegacyRows(t, records);
    await insertLegacyRows(t, eventRecords(4, 4, { event_id: undefined }));

    const result = await t.action(internal.migrations.runRecallEventIdBackfill, {});
    expect(result).toEqual({ updated: 3 });
    const { emails, pushes, dispatches } = await drainAndCollect(t);
    expect(dispatches).toHaveLength(0);
    expect(emails).toHaveLength(0);
    expect(pushes).toHaveLength(0);
    expect(await queueRows(t)).toHaveLength(0);

    const docs = await t.run((ctx) => ctx.db.query("recalls").collect());
    expect(docs.filter((d) => d.eventId === "97001")).toHaveLength(3);
    expect(docs.every((d) => d.updateHistory.length === 1)).toBe(true);
    expect(docs.map((d) => d.contentHash).sort()).toEqual(
      [...records, ...eventRecords(4, 4)].map((r) => r.contentHash).sort(),
    );

    // Idempotent.
    expect(await t.action(internal.migrations.runRecallEventIdBackfill, {})).toEqual({
      updated: 0,
    });
  });
});

describe("grouped copy (one place: lib/eventGroup.ts)", () => {
  test("product line", () => {
    expect(groupedProductLine("Taylor Farms salad kits", 0)).toBe("Taylor Farms salad kits");
    expect(groupedProductLine("Taylor Farms salad kits", 1)).toBe(
      "Taylor Farms salad kits and 1 more product",
    );
    expect(groupedProductLine("Taylor Farms salad kits", 24)).toBe(
      "Taylor Farms salad kits and 24 more products",
    );
    expect(groupedCoverageLine(0)).toBeNull();
    expect(groupedCoverageLine(24)).toBe(
      "This alert covers 25 products from the same recall. The link opens the first one.",
    );
  });

  test("instant email: subject and body carry the count; a single product is unchanged", () => {
    const alert = {
      title: "Taylor Farms salad kits",
      firm: "Taylor Farms",
      severity: "class1" as const,
      matchedOn: ["state" as const],
      url: "https://foodrecalls.app/recalls/abc",
    };
    expect(instantSubject({ ...alert, moreCount: 24 })).toBe(
      "[High risk] Recall: Taylor Farms salad kits and 24 more products",
    );
    const grouped = renderInstantText({ ...alert, moreCount: 24 }, "the Hiatts");
    expect(grouped).toContain("High risk: Taylor Farms salad kits and 24 more products");
    expect(grouped).toContain("This alert covers 25 products from the same recall.");
    expect(grouped).not.toContain("!");

    expect(renderInstantText({ ...alert, moreCount: 0 }, "the Hiatts")).toBe(
      renderInstantText(alert, "the Hiatts"),
    );
    expect(instantSubject(alert)).toBe("[High risk] Recall: Taylor Farms salad kits");
  });

  test("push: the count goes in the body; the payload still has only four keys", () => {
    const payload = renderPushPayload({
      title: "Taylor Farms salad kits",
      severity: "class1",
      url: "https://foodrecalls.app/recalls/abc",
      tag: "fda-event-97001",
      moreCount: 24,
    });
    expect(payload).toEqual({
      title: "High risk recall",
      body: "Taylor Farms salad kits and 24 more products",
      url: "https://foodrecalls.app/recalls/abc",
      tag: "fda-event-97001",
    });
  });

  test("digest: match and closure lines carry the count", () => {
    const input: DigestInput = {
      householdName: "the Hiatts",
      allSourcesCurrent: true,
      sources: [],
      now: Date.UTC(2026, 6, 11),
      items: [
        {
          kind: "match",
          title: "Taylor Farms salad kits",
          firm: "Taylor Farms",
          severity: "class2",
          matchedOn: ["state"],
          confidence: "high",
          url: "https://foodrecalls.app/recalls/abc",
          moreCount: 24,
        },
        {
          kind: "closure",
          title: "Acme snack bars",
          lifecycle: "terminated",
          url: "https://foodrecalls.app/recalls/def",
          moreCount: 1,
        },
      ],
    };
    const text = renderDigestText(input);
    expect(text).toContain(
      "• [Moderate risk] Taylor Farms salad kits and 24 more products — Taylor Farms",
    );
    expect(text).toContain("• Acme snack bars and 1 more product — resolved");
  });
});
