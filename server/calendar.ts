import { googleToken, readServiceAccount } from "./google";
import type { ServiceAccount } from "./google";
import type { PickupRequest } from "@shared/schema";

/**
 * Puts each pickup request on a Google Calendar on the customer's preferred
 * date: 2 hours for 21+ boxes, 1 hour otherwise. The day's first pickup starts
 * at 9 AM Pacific; later requests for the same day follow
 * back-to-back. The real time is set by moving the event once confirmed.
 *
 * Uses a Google Cloud service account (no googleapis dependency):
 *   GOOGLE_SERVICE_ACCOUNT_JSON -> the service account's JSON key file contents
 *   GOOGLE_CALENDAR_ID          -> the calendar to write to, shared with the
 *                                  service account ("Make changes to events")
 *
 * If either is missing, calendar sync is simply skipped.
 */

// Trimmed: values pasted into Render's dashboard can pick up stray whitespace
// or a trailing newline, which makes Google answer "Not Found".
function calendarId(): string {
  return (process.env.GOOGLE_CALENDAR_ID || "").trim();
}

function serviceAccount(): ServiceAccount | null {
  return calendarId() ? readServiceAccount() : null;
}

const accessToken = (sa: ServiceAccount) => googleToken(sa, "https://www.googleapis.com/auth/calendar.events");

export function calendarConfigured(): boolean {
  return serviceAccount() !== null;
}

const TIME_ZONE = "America/Los_Angeles";
const PICKUP_DAY_START = 9 * 60; // minutes after midnight: 9:00 AM

/** How long a pickup takes, in minutes. Boxing the books ourselves takes about twice as long. */
export function pickupMinutes(
  r: Pick<PickupRequest, "numberOfBoxes" | "fullService">
): number {
  const minutes = /^21\+/.test(r.numberOfBoxes) ? 120 : 60;
  return r.fullService ? minutes * 2 : minutes;
}

function clock(minutes: number): string {
  const h = String(Math.floor(minutes / 60)).padStart(2, "0");
  const m = String(minutes % 60).padStart(2, "0");
  return `${h}:${m}:00`;
}

/** Calendar title: "Pickup" (or "Pickup + boxing") and the city; customer details stay in the description. */
export function pickupTitle(
  r: Pick<PickupRequest, "city" | "fullService" | "customDate">
): string {
  const confirm = r.customDate ? " (confirm date)" : "";
  return `${r.fullService ? "Pickup + boxing" : "Pickup"}${confirm} – ${r.city.trim()}`;
}

/**
 * @param earlierSameDay requests for the same date submitted before this one;
 * this pickup is scheduled after them.
 */
export function pickupEvent(
  r: PickupRequest,
  earlierSameDay: Pick<PickupRequest, "numberOfBoxes" | "fullService">[] = []
) {
  const start =
    PICKUP_DAY_START + earlierSameDay.reduce((sum, e) => sum + pickupMinutes(e), 0);
  const end = start + pickupMinutes(r);
  return {
    summary: pickupTitle(r),
    location: `${r.pickupAddress}, ${r.city}, CA`,
    description: [
      `Name: ${r.fullName}`,
      `Phone: ${r.phone || "(not given)"}`,
      `Email: ${r.email}`,
      `Address: ${r.pickupAddress}, ${r.city}`,
      `Boxes: ${r.numberOfBoxes}`,
      `Service: ${r.fullService ? "We box the books and carry them out" : "Books set out for pickup"}`,
      ...(r.customDate
        ? [`Date: the donor's own date (none of the offered dates worked). Confirm it with them.`]
        : []),
      `Notes: ${r.notes || "(none)"}`,
      `Photo: ${r.photo ? "yes, attached to the pickup request email" : "(none)"}`,
      ``,
      `Request #${r.id}, submitted ${r.createdAt}`,
    ].join("\n"),
    start: { dateTime: `${r.preferredDate}T${clock(start)}`, timeZone: TIME_ZONE },
    end: { dateTime: `${r.preferredDate}T${clock(end)}`, timeZone: TIME_ZONE },
  };
}

/** Creates the calendar event and returns its id, or null if not configured. */
export async function addPickupToCalendar(
  r: PickupRequest,
  earlierSameDay: Pick<PickupRequest, "numberOfBoxes" | "fullService">[] = []
): Promise<string | null> {
  const sa = serviceAccount();
  if (!sa) return null;
  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId())}/events`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await accessToken(sa)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(pickupEvent(r, earlierSameDay)),
    }
  );
  if (!res.ok) {
    throw new Error(`Google Calendar insert failed: ${res.status} ${await res.text()}`);
  }
  const event = (await res.json()) as { id: string };
  return event.id;
}

/**
 * Sets an existing event's title to the current format. Only the title is
 * changed, so a time someone moved by hand on the calendar is kept.
 */
export async function retitlePickupOnCalendar(
  r: PickupRequest,
  eventId: string
): Promise<boolean> {
  const sa = serviceAccount();
  if (!sa) return false;
  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId())}/events/${encodeURIComponent(eventId)}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${await accessToken(sa)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ summary: pickupTitle(r) }),
    }
  );
  if (!res.ok) {
    throw new Error(`Google Calendar update failed: ${res.status} ${await res.text()}`);
  }
  return true;
}
