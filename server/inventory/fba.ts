// FBA shipments with Amazon's Fulfillment Inbound API (2024-03-20). Amazon
// works in steps, and each takes a few seconds to a few minutes:
//   plan      tell Amazon what's coming
//   packing   choose how it groups the books, then
//   boxes     say which book is in which box
//   placement choose which warehouses (some choices cost a fee)
//   transport choose a carrier; confirming buys the labels
//   labels    print them
// Each step runs in the background and its result is saved, so the page can be
// closed and picked up again. Nothing is charged before confirmTransport.
import { DEFAULT_FBA_SETTINGS, fbaSettingsSchema, packingProblem } from "@shared/selling";
import type { FbaSettings, FbaShipment, PackedBox, PlanItem, PlanShipment, ShipmentStep } from "@shared/selling";
import { sqlite } from "../storage";
import { marketplaceId, spRequest } from "./amazon";
import { getBatch } from "./batches";
import { inventoryStore } from "./store";

const BASE = "/inbound/fba/2024-03-20";
const POLL_MS = Number(process.env.FBA_POLL_MS) || 3000;
const OPERATION_TIMEOUT_MS = 10 * 60_000;
const SETTINGS_KEY = "fba_settings";
const enc = encodeURIComponent;

export class FbaError extends Error {}

export function getSettings(): FbaSettings {
  try {
    return fbaSettingsSchema.parse({ ...DEFAULT_FBA_SETTINGS, ...JSON.parse(inventoryStore.getState(SETTINGS_KEY) ?? "{}") });
  } catch {
    return DEFAULT_FBA_SETTINGS;
  }
}

export function saveSettings(s: FbaSettings): void {
  inventoryStore.setState(SETTINGS_KEY, JSON.stringify(s));
}

// ---- Saved shipments ----------------------------------------------------------------

type Data = Omit<FbaShipment, "id" | "name" | "step" | "createdAt">;
interface Row { id: number; name: string; step: ShipmentStep; data: string; created_at: string }

const toShipment = (r: Row): FbaShipment => ({ id: r.id, name: r.name, step: r.step, createdAt: r.created_at, ...(JSON.parse(r.data) as Data) });

export function listShipments(): FbaShipment[] {
  return (sqlite.prepare("SELECT * FROM fba_shipments ORDER BY id DESC").all() as Row[]).map(toShipment);
}

export function getShipment(id: number): FbaShipment {
  const row = sqlite.prepare("SELECT * FROM fba_shipments WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new FbaError("Shipment not found");
  return toShipment(row);
}

function update(id: number, patch: Partial<Omit<FbaShipment, "id" | "createdAt">>): FbaShipment {
  const { id: _id, createdAt: _c, name, step, ...data } = { ...getShipment(id), ...patch };
  sqlite.prepare("UPDATE fba_shipments SET name = ?, step = ?, data = ? WHERE id = ?").run(name, step, JSON.stringify(data), id);
  return getShipment(id);
}

function guard(s: FbaShipment, ...steps: ShipmentStep[]): void {
  if (s.busy) throw new FbaError(`Still working: ${s.busy}`);
  if (!steps.includes(s.step)) throw new FbaError("This shipment isn't at that step");
}

// Runs a step in the background. A failure is kept on the shipment, with
// everything done so far, so it can be tried again.
function inBackground(id: number, what: string, fn: () => Promise<void>): FbaShipment {
  const s = update(id, { busy: what, error: null });
  void fn()
    .then(() => update(id, { busy: null }))
    .catch((e) => {
      const message = (e as Error).message;
      inventoryStore.log("error", `FBA shipment "${s.name}": ${message}`);
      update(id, { busy: null, error: message });
    });
  return s;
}

export function recoverInterruptedShipments(): void {
  for (const s of listShipments()) {
    if (s.busy) update(s.id, { busy: null, error: "The server restarted during this step. Check it, then try again." });
  }
}

// ---- Talking to Amazon -----------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Inbound calls allow about two a second; a busy answer is tried again.
async function call<T>(method: string, path: string, what: string, body?: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await spRequest<T>(method, `${BASE}${path}`, what, body);
    } catch (e) {
      if (attempt >= 5 || !/is busy/.test((e as Error).message)) throw e;
      await sleep(POLL_MS * (attempt + 1));
    }
  }
}

async function all<T>(path: string, key: string, what: string): Promise<T[]> {
  const out: T[] = [];
  let token: string | undefined;
  do {
    const joiner = path.includes("?") ? "&" : "?";
    const page = await call<Record<string, unknown> & { pagination?: { nextToken?: string } }>(
      "GET", `${path}${token ? `${joiner}paginationToken=${enc(token)}` : ""}`, what,
    );
    out.push(...((page[key] as T[] | undefined) ?? []));
    token = page.pagination?.nextToken;
  } while (token);
  return out;
}

interface Problem { code: string; message: string; details?: string; severity: string }

class OperationFailed extends FbaError {
  constructor(what: string, public problems: Problem[]) {
    super(`Amazon couldn't ${what}: ${problems.map((p) => [p.message, p.details].filter(Boolean).join(" ")).join(" ") || "no reason given"}`);
  }
}

async function finish(operation: { operationId: string }, what: string): Promise<void> {
  const deadline = Date.now() + OPERATION_TIMEOUT_MS;
  for (;;) {
    const s = await call<{ operationStatus: string; operationProblems?: Problem[] }>("GET", `/operations/${enc(operation.operationId)}`, "status check");
    if (s.operationStatus === "SUCCESS") return;
    if (s.operationStatus === "FAILED") throw new OperationFailed(what, (s.operationProblems ?? []).filter((p) => p.severity !== "WARNING"));
    if (Date.now() > deadline) throw new FbaError(`Amazon took too long to ${what}. Try again in a few minutes.`);
    await sleep(POLL_MS);
  }
}

interface Incentive { type: string; value: { amount: number } }
const net = (o: { fees?: Incentive[]; discounts?: Incentive[] }) =>
  Math.round(((o.fees ?? []).reduce((n, f) => n + f.value.amount, 0) - (o.discounts ?? []).reduce((n, f) => n + f.value.amount, 0)) * 100) / 100;

// ---- Step 1: the plan ---------------------------------------------------------------------

// Every FBA book listed in the batches, one line per SKU.
export function createFromBatches(name: string, batchIds: number[]): FbaShipment {
  if (getSettings().addresses.length === 0) throw new FbaError("Add your ship-from address first, under Settings");
  const items = new Map<string, PlanItem>();
  for (const b of batchIds.map(getBatch)) {
    for (const i of b.items) {
      if (i.fulfillment !== "fba" || !i.amazonResult?.ok) continue;
      const line = items.get(i.sku) ?? { sku: i.sku, fnsku: null, asin: i.amazon?.asin ?? null, title: i.title, isbn13: i.isbn13, quantity: 0 };
      line.quantity += i.quantity;
      items.set(i.sku, line);
    }
  }
  if (items.size === 0) throw new FbaError("No FBA books are listed in that batch yet. List it first.");
  if (items.size > 1500) throw new FbaError("Amazon takes up to 1,500 different books in one shipment");
  const data: Data = {
    busy: null, error: null, planId: null, batchIds, items: Array.from(items.values()), packingChoices: [], groups: [], boxes: [],
    placements: [], placementId: null, placementConfirmed: false, readyDate: null, transports: [], shipments: [],
  };
  const r = sqlite
    .prepare("INSERT INTO fba_shipments (name, step, data, created_at) VALUES (?, 'plan', ?, ?)")
    .run(name, JSON.stringify(data), new Date().toISOString());
  return getShipment(Number(r.lastInsertRowid));
}

type Owner = "SELLER" | "AMAZON" | "NONE";

// Amazon names the SKU and the owners it accepts when it disagrees with ours,
// e.g. "SKU-1 does not require prepOwner but SELLER was assigned. Accepted values: [NONE]".
// Exported for testing.
export function ownerFixes(problems: Pick<Problem, "message" | "details">[], skus: string[]): Map<string, { prepOwner?: Owner; labelOwner?: Owner }> {
  const fixes = new Map<string, { prepOwner?: Owner; labelOwner?: Owner }>();
  for (const p of problems) {
    const text = `${p.message} ${p.details ?? ""}`;
    const field = /prepOwner/i.test(text) ? "prepOwner" : /labelOwner/i.test(text) ? "labelOwner" : null;
    const accepted = /Accepted values:\s*\[([^\]]+)\]/i.exec(text)?.[1].split(",").map((v) => v.trim()) ?? [];
    // The longest match, since one SKU can be the start of another.
    const sku = skus.filter((s) => text.includes(s)).sort((a, b) => b.length - a.length)[0];
    const pick = (["SELLER", "NONE"] as const).find((o) => accepted.includes(o)); // never AMAZON: that's a paid service
    if (field && sku && pick) fixes.set(sku, { ...fixes.get(sku), [field]: pick });
  }
  return fixes;
}

// Books need no special prep, and Amazon wants that said once per SKU.
async function answerPrepQuestions(skus: string[]): Promise<void> {
  const mp = marketplaceId();
  const unknown: string[] = [];
  for (let i = 0; i < skus.length; i += 25) {
    const qs = new URLSearchParams({ marketplaceId: mp, mskus: skus.slice(i, i + 25).join(",") });
    const page = await call<{ mskuPrepDetails?: { msku: string; prepCategory: string }[] }>("GET", `/items/prepDetails?${qs}`, "prep check");
    unknown.push(...(page.mskuPrepDetails ?? []).filter((d) => d.prepCategory === "UNKNOWN").map((d) => d.msku));
  }
  for (let i = 0; i < unknown.length; i += 100) {
    await finish(
      await call("POST", "/items/prepDetails", "prep details", {
        marketplaceId: mp,
        mskuPrepDetails: unknown.slice(i, i + 100).map((msku) => ({ msku, prepCategory: "NONE", prepTypes: ["ITEM_NO_PREP"] })),
      }),
      "save the prep details",
    );
  }
}

export function sendPlan(id: number): FbaShipment {
  const s = getShipment(id);
  guard(s, "plan");
  return inBackground(id, "Telling Amazon what's coming", async () => {
    const settings = getSettings();
    const from = settings.addresses[settings.defaultAddress] ?? settings.addresses[0];
    const skus = s.items.map((i) => i.sku);
    await answerPrepQuestions(skus);
    const owners = new Map<string, { prepOwner?: Owner; labelOwner?: Owner }>();
    let planId = "";
    for (let attempt = 0; ; attempt++) {
      const plan = await call<{ inboundPlanId: string; operationId: string }>("POST", "/inboundPlans", "shipment plan", {
        destinationMarketplaces: [marketplaceId()],
        name: s.name,
        sourceAddress: Object.fromEntries(Object.entries(from).filter(([, v]) => v !== "")),
        items: s.items.map((i) => ({ msku: i.sku, quantity: i.quantity, prepOwner: "NONE", labelOwner: "SELLER", ...owners.get(i.sku) })),
      });
      try {
        await finish(plan, "make the plan");
        planId = plan.inboundPlanId;
        break;
      } catch (e) {
        const fixes = e instanceof OperationFailed ? ownerFixes(e.problems, skus) : new Map();
        if (attempt >= 3 || fixes.size === 0) throw e;
        fixes.forEach((fix, sku) => owners.set(sku, { ...owners.get(sku), ...fix }));
      }
    }
    update(id, { planId, step: "packing" });
    await loadPacking(id, planId);
  });
}

// ---- Step 2: packing groups ------------------------------------------------------------------

async function loadPacking(id: number, planId: string): Promise<void> {
  const path = `/inboundPlans/${enc(planId)}/packingOptions`;
  await finish(await call("POST", path, "packing options"), "work out the packing");
  const options = await all<{ packingOptionId: string; packingGroups: string[]; status: string; fees?: Incentive[]; discounts?: Incentive[] }>(
    path, "packingOptions", "packing options",
  );
  const choices = options.filter((o) => o.status !== "EXPIRED").map((o) => ({ id: o.packingOptionId, groups: o.packingGroups.length, fee: net(o) }));
  if (choices.length === 0) throw new FbaError("Amazon offered no way to pack this. Try again in a few minutes.");
  update(id, { packingChoices: choices });
  // Nothing to decide with one free choice.
  if (choices.length === 1 && choices[0].fee <= 0) await confirmPacking(id, planId, choices[0].id, options);
}

async function confirmPacking(id: number, planId: string, optionId: string, options?: { packingOptionId: string; packingGroups: string[] }[]): Promise<void> {
  const path = `/inboundPlans/${enc(planId)}/packingOptions`;
  const list = options ?? (await all<{ packingOptionId: string; packingGroups: string[] }>(path, "packingOptions", "packing options"));
  const chosen = list.find((o) => o.packingOptionId === optionId);
  if (!chosen) throw new FbaError("That packing choice has expired. Load them again.");
  await finish(await call("POST", `${path}/${enc(optionId)}/confirmation`, "packing choice"), "confirm the packing");
  const s = getShipment(id);
  const bySku = new Map(s.items.map((i) => [i.sku, i]));
  const groups = [];
  for (const groupId of chosen.packingGroups) {
    const items = await all<{ msku: string; fnsku: string; asin: string; quantity: number }>(
      `/inboundPlans/${enc(planId)}/packingGroups/${enc(groupId)}/items`, "items", "packing group",
    );
    groups.push({
      id: groupId,
      items: items.map((i) => ({
        sku: i.msku, fnsku: i.fnsku ?? null, asin: i.asin ?? null, quantity: i.quantity,
        title: bySku.get(i.msku)?.title ?? i.msku, isbn13: bySku.get(i.msku)?.isbn13 ?? null,
      })),
    });
  }
  update(id, { groups, boxes: [], step: "boxes" });
}

export function choosePacking(id: number, optionId: string | null): FbaShipment {
  const s = getShipment(id);
  guard(s, "packing");
  return inBackground(id, "Setting up packing", () => (optionId ? confirmPacking(id, s.planId!, optionId) : loadPacking(id, s.planId!)));
}

// ---- Step 3: boxes -----------------------------------------------------------------------------

export function saveBoxes(id: number, boxes: PackedBox[]): FbaShipment {
  const s = getShipment(id);
  guard(s, "boxes");
  const known = new Map(s.groups.map((g) => [g.id, new Set(g.items.map((i) => i.sku))]));
  for (const b of boxes) {
    if (!known.has(b.groupId)) throw new FbaError("That box isn't in this shipment");
    if (Object.keys(b.items).some((sku) => !known.get(b.groupId)!.has(sku))) throw new FbaError("A book is in a box from another packing group");
  }
  return update(id, { boxes });
}

export function sendBoxes(id: number): FbaShipment {
  const s = getShipment(id);
  guard(s, "boxes");
  const problem = packingProblem(s.groups, s.boxes);
  if (problem) throw new FbaError(problem);
  const source = getSettings().boxContents;
  return inBackground(id, "Sending box contents", async () => {
    const plan = `/inboundPlans/${enc(s.planId!)}`;
    // How Amazon wants each item described: as it answered, not as we asked.
    const owners = new Map(
      (await all<{ msku: string; labelOwner: string; prepInstructions?: { prepOwner?: string }[] }>(`${plan}/items`, "items", "plan items")).map((i) => [
        i.msku, { labelOwner: i.labelOwner, prepOwner: i.prepInstructions?.[0]?.prepOwner ?? "NONE" },
      ]),
    );
    await finish(
      await call("POST", `${plan}/packingInformation`, "box contents", {
        packageGroupings: s.groups.map((g) => ({
          packingGroupId: g.id,
          boxes: s.boxes.filter((b) => b.groupId === g.id).map((b) => ({
            contentInformationSource: source,
            dimensions: { length: b.length, width: b.width, height: b.height, unitOfMeasurement: "IN" },
            weight: { value: b.weight, unit: "LB" },
            quantity: 1,
            ...(source === "BARCODE_2D"
              ? {}
              : {
                  items: Object.entries(b.items).map(([msku, quantity]) => ({
                    msku, quantity, ...(owners.get(msku) ?? { labelOwner: "SELLER", prepOwner: "NONE" }),
                  })),
                }),
          })),
        })),
      }),
      "save the boxes",
    );
    update(id, { step: "placement" });
    await loadPlacements(id, s.planId!);
  });
}

// ---- Step 4: where it goes ------------------------------------------------------------------------

interface AmazonShipment {
  name?: string;
  shipmentConfirmationId?: string;
  destination?: { warehouseId?: string; address?: { city?: string; stateOrProvinceCode?: string } };
}

function destinationName(s: AmazonShipment): string {
  const a = s.destination?.address;
  const place = [a?.city, a?.stateOrProvinceCode].filter(Boolean).join(", ");
  return [s.destination?.warehouseId, place].filter(Boolean).join(" · ") || "Amazon decides later";
}

async function loadPlacements(id: number, planId: string): Promise<void> {
  const path = `/inboundPlans/${enc(planId)}/placementOptions`;
  await finish(await call("POST", path, "placement options", {}), "work out the warehouses");
  const options = await all<{ placementOptionId: string; shipmentIds: string[]; status: string; fees?: Incentive[]; discounts?: Incentive[] }>(
    path, "placementOptions", "placement options",
  );
  const placements = [];
  for (const o of options.filter((x) => x.status !== "EXPIRED")) {
    const destinations = [];
    for (const shipmentId of o.shipmentIds) {
      destinations.push(destinationName(await call<AmazonShipment>("GET", `/inboundPlans/${enc(planId)}/shipments/${enc(shipmentId)}`, "shipment")));
    }
    placements.push({ id: o.placementOptionId, shipmentIds: o.shipmentIds, fee: net(o), destinations });
  }
  if (placements.length === 0) throw new FbaError("Amazon offered no warehouses. Try again in a few minutes.");
  update(id, { placements: placements.sort((a, b) => a.fee - b.fee) });
}

export function reloadPlacements(id: number): FbaShipment {
  const s = getShipment(id);
  guard(s, "placement");
  return inBackground(id, "Asking which warehouses", () => loadPlacements(id, s.planId!));
}

// Gets carrier prices for one placement. Nothing is settled yet, so another
// placement can still be picked to compare.
export function quote(id: number, placementId: string, readyDate: string): FbaShipment {
  const s = getShipment(id);
  guard(s, "placement", "transport");
  const placement = s.placements.find((p) => p.id === placementId);
  if (!placement) throw new FbaError("Pick one of the placements");
  if (s.placementConfirmed && s.placementId !== placementId) throw new FbaError("The warehouses are already confirmed with Amazon");
  return inBackground(id, "Getting shipping prices", async () => {
    const path = `/inboundPlans/${enc(s.planId!)}/transportationOptions`;
    const settings = getSettings();
    const from = settings.addresses[settings.defaultAddress] ?? settings.addresses[0];
    await finish(
      await call("POST", path, "shipping options", {
        placementOptionId: placementId,
        shipmentTransportationConfigurations: placement.shipmentIds.map((shipmentId) => ({
          shipmentId,
          readyToShipWindow: { start: `${readyDate}T18:00:00Z` },
          contactInformation: { name: from.name, phoneNumber: from.phoneNumber, ...(from.email ? { email: from.email } : {}) },
        })),
      }),
      "get shipping prices",
    );
    const options = await all<{
      transportationOptionId: string; shipmentId: string; shippingMode: string; shippingSolution: string;
      carrier: { name?: string; alphaCode?: string }; quote?: { cost: { amount: number } }; preconditions?: string[];
    }>(`${path}?placementOptionId=${enc(placementId)}`, "transportationOptions", "shipping options");
    const transports = options
      .filter((o) => o.shippingMode === "GROUND_SMALL_PARCEL") // boxes, not pallets
      .map((o) => ({
        id: o.transportationOptionId, shipmentId: o.shipmentId, carrier: o.carrier.name ?? o.carrier.alphaCode ?? "Other carrier",
        mode: o.shippingMode, partnered: o.shippingSolution === "AMAZON_PARTNERED_CARRIER", cost: o.quote?.cost.amount ?? null,
        needsWindow: (o.preconditions ?? []).includes("CONFIRMED_DELIVERY_WINDOW"),
      }))
      .sort((a, b) => (a.cost ?? Infinity) - (b.cost ?? Infinity));
    if (transports.length === 0) throw new FbaError("Amazon offered no small-parcel shipping for these boxes");
    update(id, { placementId, readyDate, transports, step: "transport" });
  });
}

// ---- Step 5: pay and book -----------------------------------------------------------------------------

async function confirmWindow(plan: string, shipmentId: string, readyDate: string): Promise<void> {
  const path = `${plan}/shipments/${enc(shipmentId)}/deliveryWindowOptions`;
  await finish(await call("POST", path, "delivery dates"), "find delivery dates");
  const windows = await all<{ deliveryWindowOptionId: string; startDate: string; availabilityType: string }>(path, "deliveryWindowOptions", "delivery dates");
  // A week from the ready date is about how long ground takes.
  const earliest = new Date(new Date(`${readyDate}T00:00:00Z`).getTime() + 5 * 86_400_000).toISOString();
  const open = windows.filter((w) => w.availabilityType !== "BLOCKED").sort((a, b) => a.startDate.localeCompare(b.startDate));
  const pick = open.find((w) => w.startDate >= earliest) ?? open.at(-1);
  if (!pick) throw new FbaError("Amazon has no delivery dates open for this shipment");
  await finish(await call("POST", `${path}/${enc(pick.deliveryWindowOptionId)}/confirmation`, "delivery date"), "confirm the delivery date");
}

// Charges the shown shipping and placement fees to the seller account.
// `expected` is the total the person agreed to; a different one is refused.
export function confirmTransport(id: number, picks: Record<string, string>, expected: number): FbaShipment {
  const s = getShipment(id);
  guard(s, "transport");
  const placement = s.placements.find((p) => p.id === s.placementId)!;
  const chosen = placement.shipmentIds.map((shipmentId) => {
    const t = s.transports.find((x) => x.shipmentId === shipmentId && x.id === picks[shipmentId]);
    if (!t) throw new FbaError("Pick a carrier for every shipment");
    return t;
  });
  const total = Math.max(0, placement.fee) + chosen.reduce((n, t) => n + (t.partnered ? (t.cost ?? 0) : 0), 0);
  if (Math.abs(total - expected) > 0.005) throw new FbaError("The price changed. Check it and confirm again.");
  return inBackground(id, "Booking the shipment", async () => {
    const plan = `/inboundPlans/${enc(s.planId!)}`;
    if (!s.placementConfirmed) {
      await finish(await call("POST", `${plan}/placementOptions/${enc(placement.id)}/confirmation`, "placement"), "confirm the warehouses");
      update(id, { placementConfirmed: true });
    }
    for (const t of chosen) if (t.needsWindow) await confirmWindow(plan, t.shipmentId, s.readyDate!);
    await finish(
      await call("POST", `${plan}/transportationOptions/confirmation`, "shipping", {
        transportationSelections: chosen.map((t) => ({ shipmentId: t.shipmentId, transportationOptionId: t.id })),
      }),
      "book the shipping",
    );
    update(id, { step: "labels" });
    await loadShipments(id);
  });
}

async function loadShipments(id: number): Promise<void> {
  const s = getShipment(id);
  const plan = `/inboundPlans/${enc(s.planId!)}`;
  const placement = s.placements.find((p) => p.id === s.placementId)!;
  const partnered = new Set(s.transports.filter((t) => t.partnered).map((t) => t.shipmentId));
  const shipments: PlanShipment[] = [];
  for (const shipmentId of placement.shipmentIds) {
    const a = await call<AmazonShipment & { selectedTransportationOptionId?: string }>("GET", `${plan}/shipments/${enc(shipmentId)}`, "shipment");
    const boxes = await all<{ boxId?: string }>(`${plan}/shipments/${enc(shipmentId)}/boxes`, "boxes", "boxes");
    const booked = s.transports.find((t) => t.id === a.selectedTransportationOptionId);
    shipments.push({
      id: shipmentId, confirmationId: a.shipmentConfirmationId ?? null, name: a.name ?? s.name, destination: destinationName(a),
      boxIds: boxes.flatMap((b) => (b.boxId ? [b.boxId] : [])), partnered: booked ? booked.partnered : partnered.has(shipmentId),
    });
  }
  update(id, { shipments });
}

export function reloadShipments(id: number): FbaShipment {
  guard(getShipment(id), "labels", "done");
  return inBackground(id, "Getting box numbers", () => loadShipments(id));
}

// ---- Step 6: labels -------------------------------------------------------------------------------------

// Amazon answers with a link to a PDF that works for a short while.
export async function boxLabels(id: number, shipmentId: string): Promise<string> {
  const s = getShipment(id);
  guard(s, "labels", "done");
  const one = s.shipments.find((x) => x.id === shipmentId);
  if (!one?.confirmationId) throw new FbaError("Amazon hasn't numbered this shipment yet. Refresh in a minute.");
  const settings = getSettings();
  const qs = new URLSearchParams({
    PageType: settings.labelPage,
    LabelType: settings.boxContents === "BARCODE_2D" ? "BARCODE_2D" : "UNIQUE",
    PageSize: "1000", PageStartIndex: "0",
  });
  if (one.boxIds.length) qs.set("PackageLabelsToPrint", one.boxIds.join(","));
  const page = await spRequest<{ payload?: { DownloadURL?: string } }>("GET", `/fba/inbound/v0/shipments/${enc(one.confirmationId)}/labels?${qs}`, "box labels");
  if (!page.payload?.DownloadURL) throw new FbaError("Amazon didn't return the labels. Try again in a minute.");
  return page.payload.DownloadURL;
}

// Tracking numbers when the boxes go with your own carrier.
export function saveTracking(id: number, shipmentId: string, tracking: Record<string, string>): FbaShipment {
  const s = getShipment(id);
  guard(s, "labels", "done");
  const items = Object.entries(tracking).filter(([, t]) => t.trim()).map(([boxId, t]) => ({ boxId, trackingId: t.trim() }));
  if (items.length === 0) throw new FbaError("Enter a tracking number");
  return inBackground(id, "Sending tracking numbers", async () => {
    await finish(
      await call("PUT", `/inboundPlans/${enc(s.planId!)}/shipments/${enc(shipmentId)}/trackingDetails`, "tracking numbers", {
        trackingDetails: { spdTrackingDetail: { spdTrackingItems: items } },
      }),
      "save the tracking numbers",
    );
  });
}

export function markDone(id: number): FbaShipment {
  const s = getShipment(id);
  // Also for a plan finished by hand in Seller Central.
  if (s.busy) throw new FbaError(`Still working: ${s.busy}`);
  return update(id, { step: "done", error: null });
}

export function cancel(id: number): FbaShipment {
  const s = getShipment(id);
  if (s.busy) throw new FbaError(`Still working: ${s.busy}`);
  if (!s.planId) return update(id, { step: "cancelled", error: null });
  return inBackground(id, "Cancelling with Amazon", async () => {
    await finish(await call("PUT", `/inboundPlans/${enc(s.planId!)}/cancellation`, "cancellation"), "cancel the plan");
    update(id, { step: "cancelled" });
  });
}
