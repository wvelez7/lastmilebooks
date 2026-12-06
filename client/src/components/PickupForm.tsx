import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation } from "@tanstack/react-query";
import {
  insertPickupRequestSchema,
  PICKUP_WEEKDAYS,
  type InsertPickupRequest,
} from "@shared/schema";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CheckCircle2, ImagePlus, X } from "lucide-react";

const BOX_OPTIONS = [
  "1–2 boxes",
  "3–5 boxes",
  "6–10 boxes",
  "11–20 boxes",
  "21+ boxes",
];

const CITY_SUGGESTIONS = ["Temecula", "Murrieta", "Menifee", "Palm Springs"];

declare global {
  interface Window {
    lmbTrackLead?: () => void;
  }
}

const PHOTO_MAX_SIDE = 1600;

// Shrink a phone photo to a JPEG data URL small enough to upload and email.
function resizePhoto(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("no canvas"));
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.8));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("unreadable image"));
    };
    img.src = url;
  });
}

const WEEKS_AHEAD = 6;

// Select value for "None of these work", which lets the donor type a date.
const OTHER_DATE = "other";

// Tomorrow as YYYY-MM-DD in the donor's time zone: the earliest date they can type in.
function tomorrowIso() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}

// Upcoming Tuesdays and Wednesdays, starting tomorrow.
function upcomingPickupDates() {
  const dates: { value: string; label: string }[] = [];
  const d = new Date();
  for (let i = 1; i <= WEEKS_AHEAD * 7; i++) {
    d.setDate(d.getDate() + 1);
    if (!PICKUP_WEEKDAYS.includes(d.getDay())) continue;
    const value = [
      d.getFullYear(),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    ].join("-");
    const label = d.toLocaleDateString("en-US", {
      weekday: "long",
      month: "long",
      day: "numeric",
    });
    dates.push({ value, label });
  }
  return dates;
}

export function PickupForm() {
  const [submitted, setSubmitted] = useState(false);
  const [pickupDates] = useState(upcomingPickupDates);

  const form = useForm<InsertPickupRequest>({
    resolver: zodResolver(insertPickupRequestSchema),
    defaultValues: {
      fullName: "",
      email: "",
      phone: "",
      pickupAddress: "",
      city: "",
      numberOfBoxes: "",
      preferredDate: "",
      customDate: false,
      notes: "",
      photo: null,
      // Ad landing pages link here with ?service=full to preselect boxing.
      fullService:
        new URLSearchParams(window.location.search).get("service") === "full",
    },
  });
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [otherDate, setOtherDate] = useState(false);

  const mutation = useMutation({
    mutationFn: async (data: InsertPickupRequest) => {
      return apiRequest("POST", "/api/pickup-requests", data);
    },
    onSuccess: () => {
      setSubmitted(true);
      form.reset();
      setOtherDate(false);
      window.lmbTrackLead?.(); // ad conversion, see public/tracking.js
    },
  });

  if (submitted) {
    return (
      <div
        className="rounded-2xl border border-border bg-card p-8 text-center md:p-12"
        data-testid="status-submitted"
      >
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
          <CheckCircle2 className="h-7 w-7" />
        </div>
        <h3 className="mt-5 font-serif text-2xl font-semibold text-foreground">
          Thanks — we'll be in touch.
        </h3>
        <p className="mx-auto mt-3 max-w-md text-sm text-muted-foreground">
          Your pickup request was received. A team member will reach out within
          one business day to confirm the date and any details.
        </p>
        <Button
          variant="outline"
          className="mt-6"
          onClick={() => setSubmitted(false)}
          data-testid="button-submit-another"
        >
          Submit another request
        </Button>
      </div>
    );
  }

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit((data) => mutation.mutate(data))}
        className="space-y-5 rounded-2xl border border-border bg-card p-6 md:p-8"
        data-testid="form-pickup"
      >
        <div className="grid gap-5 md:grid-cols-2">
          <FormField
            control={form.control}
            name="fullName"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Full name</FormLabel>
                <FormControl>
                  <Input
                    placeholder="Jane Doe"
                    autoComplete="name"
                    {...field}
                    data-testid="input-full-name"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="email"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Email</FormLabel>
                <FormControl>
                  <Input
                    type="email"
                    placeholder="jane@example.com"
                    autoComplete="email"
                    {...field}
                    data-testid="input-email"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="phone"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Phone (optional)</FormLabel>
                <FormControl>
                  <Input
                    type="tel"
                    placeholder="(951) 555-0100"
                    autoComplete="tel"
                    {...field}
                    data-testid="input-phone"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="city"
            render={({ field }) => (
              <FormItem>
                <FormLabel>City</FormLabel>
                <FormControl>
                  <Input
                    placeholder="Temecula, Murrieta, Menifee, Palm Springs…"
                    autoComplete="address-level2"
                    list="city-suggestions"
                    {...field}
                    data-testid="input-city"
                  />
                </FormControl>
                <datalist id="city-suggestions">
                  {CITY_SUGGESTIONS.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <FormField
          control={form.control}
          name="pickupAddress"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Pickup address</FormLabel>
              <FormControl>
                <Input
                  placeholder="123 Jefferson Ave"
                  autoComplete="street-address"
                  {...field}
                  data-testid="input-pickup-address"
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="fullService"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Where are the books now?</FormLabel>
              <FormControl>
                <RadioGroup
                  value={field.value ? "full" : "set-out"}
                  onValueChange={(v) => field.onChange(v === "full")}
                  className="grid gap-3 sm:grid-cols-2"
                >
                  {[
                    {
                      value: "set-out",
                      title: "Boxed or bagged",
                      body: "I'll set them out by the door.",
                    },
                    {
                      value: "full",
                      title: "Still on the shelves",
                      body: "Box them up and carry them out for me. Free.",
                    },
                  ].map((o) => (
                    <label
                      key={o.value}
                      htmlFor={`service-${o.value}`}
                      className="flex cursor-pointer items-start gap-3 rounded-md border border-border px-4 py-3 text-sm has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/5"
                    >
                      <RadioGroupItem
                        value={o.value}
                        id={`service-${o.value}`}
                        className="mt-0.5"
                        data-testid={`radio-service-${o.value}`}
                      />
                      <span>
                        <span className="block font-medium text-foreground">
                          {o.title}
                        </span>
                        <span className="block text-muted-foreground">
                          {o.body}
                        </span>
                      </span>
                    </label>
                  ))}
                </RadioGroup>
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <div className="grid gap-5 md:grid-cols-2">
          <FormField
            control={form.control}
            name="numberOfBoxes"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Approximate number of boxes</FormLabel>
                <Select
                  value={field.value || undefined}
                  onValueChange={field.onChange}
                >
                  <FormControl>
                    <SelectTrigger data-testid="select-boxes">
                      <SelectValue placeholder="Pick a range" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {BOX_OPTIONS.map((opt) => (
                      <SelectItem key={opt} value={opt}>
                        {opt}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  A full bookshelf is about 6–8 boxes. A guess is fine.
                </p>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="preferredDate"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Preferred pickup date</FormLabel>
                <Select
                  value={otherDate ? OTHER_DATE : field.value || undefined}
                  onValueChange={(value) => {
                    const other = value === OTHER_DATE;
                    setOtherDate(other);
                    form.setValue("customDate", other);
                    field.onChange(other ? "" : value);
                  }}
                >
                  <FormControl>
                    <SelectTrigger data-testid="input-preferred-date">
                      <SelectValue placeholder="Pick a Tuesday or Wednesday" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {pickupDates.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                    <SelectItem value={OTHER_DATE} data-testid="option-other-date">
                      None of these work
                    </SelectItem>
                  </SelectContent>
                </Select>
                {otherDate && (
                  <Input
                    type="date"
                    min={tomorrowIso()}
                    aria-label="Your preferred date"
                    value={field.value}
                    onChange={(e) => field.onChange(e.target.value)}
                    onBlur={field.onBlur}
                    data-testid="input-custom-date"
                  />
                )}
                <p className="text-xs text-muted-foreground">
                  {otherDate
                    ? "Pick any day that suits you. We'll reach out to confirm it."
                    : "Pickups run Tuesdays and Wednesdays."}
                </p>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <FormField
          control={form.control}
          name="notes"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Notes (optional)</FormLabel>
              <FormControl>
                <Textarea
                  rows={4}
                  placeholder="Anything we should know? Gate codes, parking, types of books, time-of-day preference…"
                  {...field}
                  value={field.value || ""}
                  data-testid="input-notes"
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="photo"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Photo of your donation (optional)</FormLabel>
              {field.value ? (
                <div className="space-y-2">
                  <img
                    src={field.value}
                    alt="Your donation"
                    className="max-h-48 rounded-md border border-border"
                    data-testid="img-photo-preview"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => field.onChange(null)}
                    data-testid="button-remove-photo"
                  >
                    <X className="mr-1 h-4 w-4" />
                    Remove photo
                  </Button>
                </div>
              ) : (
                <FormControl>
                  <label className="flex cursor-pointer items-center gap-3 rounded-md border border-dashed border-border px-4 py-5 text-sm text-muted-foreground hover:bg-muted/40">
                    <ImagePlus className="h-5 w-5" />
                    <span>Add a photo of your books or boxes</span>
                    <input
                      type="file"
                      accept="image/*"
                      className="sr-only"
                      data-testid="input-photo"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (!file) return;
                        setPhotoError(null);
                        try {
                          field.onChange(await resizePhoto(file));
                        } catch {
                          setPhotoError(
                            "We couldn't read that photo. Please try a JPG or PNG."
                          );
                        }
                      }}
                    />
                  </label>
                </FormControl>
              )}
              <p className="text-xs text-muted-foreground">
                Helps us bring the right vehicle. Not required.
              </p>
              {photoError && (
                <p className="text-sm font-medium text-destructive">
                  {photoError}
                </p>
              )}
              <FormMessage />
            </FormItem>
          )}
        />

        {mutation.isError && (
          <div
            className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
            data-testid="status-error"
          >
            Something went wrong submitting the form. Please try again or
            email{" "}
            <a className="underline" href="mailto:thelastmilebooks@gmail.com">
              thelastmilebooks@gmail.com
            </a>
            .
          </div>
        )}

        <div className="flex flex-col items-start justify-between gap-4 pt-2 sm:flex-row sm:items-center">
          <p className="text-xs text-muted-foreground">
            We typically respond within one business day.
          </p>
          <Button
            type="submit"
            size="lg"
            disabled={mutation.isPending}
            className="w-full sm:w-auto"
            data-testid="button-submit"
          >
            {mutation.isPending ? "Sending…" : "Request pickup"}
          </Button>
        </div>
      </form>
    </Form>
  );
}
