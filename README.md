# Last Mile Books

Marketing site + book-donation pickup request form for Last Mile Books, serving Murrieta, Menifee, Temecula, and surrounding areas in Riverside County, CA.

## Stack

- **Frontend:** React + Vite + Tailwind CSS + shadcn/ui
- **Backend:** Express (Node) + Drizzle ORM + SQLite (`better-sqlite3`)
- **Email:** Pluggable transport — Resend or SendGrid (falls back to console log if no API key set)

Frontend and backend are served from a single Express process on one port.

## Local development

```bash
npm install
npm run dev
```

Opens on `http://localhost:5000`.

## Production build

```bash
npm run build
NODE_ENV=production node dist/index.cjs
```

The build outputs:
- `dist/public/` — static frontend
- `dist/index.cjs` — Express server bundle

## Environment variables

Set these in your hosting provider (Render, Railway, Fly, etc.):

| Variable | Required | Description |
| --- | --- | --- |
| `RESEND_API_KEY` | Recommended | Your [Resend](https://resend.com) API key. Without it, pickup requests are still saved to the database but no email is sent. |
| `EMAIL_TO` | Recommended | Extra comma-separated inboxes for new pickup requests. `thelastmilebooks@gmail.com` and `haylee@lastmilebooks.com` always receive them. |
| `EMAIL_FROM` | Recommended | Verified sender address (e.g. `pickups@lastmilebooks.com`). Must be on a domain verified in Resend. |
| `EMAIL_REPLY_TO` | Optional | Extra comma-separated inboxes for customer replies (`EMAIL_FROM` is send-only, so replies to it would bounce). `thelastmilebooks@gmail.com` and `haylee@lastmilebooks.com` always receive them. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Optional | Contents of a Google Cloud service account JSON key. With `GOOGLE_CALENDAR_ID`, each pickup request is added to Google Calendar on the preferred date: 2 hours for 21+ boxes, 1 hour otherwise, starting 9 AM Pacific and back-to-back for later requests that day. |
| `GOOGLE_CALENDAR_ID` | Optional | The Google Calendar to add pickups to (Calendar settings → "Integrate calendar" → Calendar ID). Share it with the service account's email with "Make changes to events". |
| `CALENDAR_HOST` / `CALENDAR_SETUP_CODE` | Optional | Turns on the private calendar at its own address. See [calendar/README.md](calendar/README.md). |
| `PORT` | Optional | Server port. Defaults to `5000`. Render sets this automatically. |
| `NODE_ENV` | Required in prod | Set to `production`. |

## Deploying to Render

1. Push this repo to GitHub.
2. In [Render](https://render.com): **New** → **Web Service** → connect this repo.
3. Settings:
   - Build command: `npm install && npm run build`
   - Start command: `NODE_ENV=production node dist/index.cjs`
   - Environment: Node
4. Add the environment variables above.
5. Add a custom domain under **Settings → Custom Domains**. Render issues a free SSL cert.

A `render.yaml` is included for one-click "Blueprint" deploys.

## Pickup request endpoint

- `POST /api/pickup-requests` — public, accepts a JSON pickup request, validates with Zod, persists to SQLite, and sends an email.
- `GET /api/pickup-requests` — admin endpoint listing all requests (no auth — protect or remove before exposing publicly).

## Admin dashboard

Start at `/#/admin` (enter `ADMIN_KEY`). It shows this month's sales, inventory and sync status, supplies to
reorder, the repricer, Amazon returns and upcoming pickups, plus a "needs attention" list, each linking to its
page. One endpoint, `GET /api/dashboard`, reads what the app already stored; it calls no marketplace.

## Inventory sync (Whatnot + eBay)

When a book sells on one marketplace, its quantity drops here and the new
quantity is pushed to the other marketplace (at 0 the listing comes down).
Code lives in `server/inventory/`; the admin page is `/#/inventory` (enter `ADMIN_KEY`).

- Books are matched by **SKU**: use the same SKU on the Whatnot listing and as the eBay "Custom label", then click **Import & match by SKU**. Books without a SKU (e.g. $1 live-show stock) are ignored.
- Orders on both marketplaces are checked every `INVENTORY_POLL_SECONDS` (default 60). The first check starts from "now", so older orders are never replayed. Optional Whatnot webhooks (`POST /api/webhooks/whatnot`) make Whatnot sales near-instant.
- A failed update is logged on the admin page, retried every poll, and emailed to the team inboxes once.
- Cancelled orders are **not** relisted automatically; relist by hand.
- **Whatnot page** (`/#/whatnot`, `server/inventory/whatnotListings.ts`): puts books from eBay or Amazon on Whatnot as Buy It Now and adds each to every scheduled and live show, checking for new shows every minute. When the last copy sells anywhere else, the Whatnot listing is set to 0 and deleted. Pick one of your Whatnot shipping profiles there first.
- **Offers**: every eBay listing accepts Best Offers. New ones are created that way, and any other active listing is switched on once after the 15-minute refresh, so turning offers off for one on eBay sticks. Whatnot's API has no Accept Offers setting, so the Whatnot page flags books that still need it switched on in Seller Hub.
- **eBay shipping**: new eBay listings always use the shipping policy with "Media Mail" in its name, and go up as 1.5 lb and 8 x 6 x 3 in (`PACKAGE` in `server/inventory/ebay.ts`).
- To copy eBay listings to Whatnot by file instead, run `npx tsx script/ebay-to-whatnot.ts report.csv --shipping "12-15 oz"` on the "All active listings" report, then import the output from Whatnot's Inventory page. Listings arrive as drafts without photos unless you add `--photos`, which copies each listing's eBay photo links and needs `EBAY_CLIENT_ID` and `EBAY_CLIENT_SECRET` in `.env`.

Setup:

1. **Render disk**: `render.yaml` mounts a 1 GB disk at `/var/data` and sets `DATABASE_PATH=/var/data/data.db`. Without it the database is wiped on every deploy.
2. **Whatnot**: whatnot.com/dashboard/developer → Personal access tokens → new token with `read:orders`, `read:shows`, `write:inventory` and `write:merchandising` (write includes read). A token made before the Whatnot page existed needs `read:shows` and `write:merchandising` added. Set it as `WHATNOT_API_TOKEN`.
3. **eBay**: developer.ebay.com → create a Production keyset (`EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET`), then User Tokens → add a RuName (`EBAY_RU_NAME`) whose "auth accepted URL" is `https://<site>/api/inventory/ebay/callback`. Then click **Connect eBay** on the admin page.
4. **Amazon returns** (admin page at `/#/returns`): for returns you ship yourself, download Seller Central → Orders → Return Reports and click **Upload file** (re-uploading overlapping dates doesn't double anything). Amazon's API only gives those to apps with the restricted Direct to Consumer Shipping role, which needs security controls a small seller doesn't have. **Pull from Amazon** fetches the orders report for return rates (**Inventory and Order Tracking**) and FBA returns (**Amazon Fulfillment**); the first pull covers 180 days and takes a few minutes. A report the app isn't allowed to read is skipped and noted on the page.

| Variable | Description |
| --- | --- |
| `ADMIN_KEY` | Password for the admin page and `GET /api/pickup-requests`. |
| `DATABASE_PATH` | SQLite file path (persistent disk on Render). |
| `WHATNOT_API_TOKEN` | Whatnot Seller API personal access token. |
| `WHATNOT_WEBHOOK_SECRET` | Optional. Webhook signing secret (`wn_wh_…`). |
| `EBAY_CLIENT_ID` / `EBAY_CLIENT_SECRET` / `EBAY_RU_NAME` | eBay Production app keys and RuName. |
| `EBAY_VERIFICATION_TOKEN` | Token for eBay's Marketplace Account Deletion check, required before Production keys work. The endpoint is `https://<site>/api/ebay/account-deletion`. |
| `INVENTORY_POLL_SECONDS` | Optional. Order check interval, default 60. |

## Book scanner

Phone page at `/#/scan` (enter `ADMIN_KEY`; it's remembered on the device). Scan a barcode with the camera, or use a USB/Bluetooth scanner or the text box, to see the eBay price and estimated profit. Add it to the phone's home screen to use it like an app. The camera only works over `https://`.

- Uses the eBay connection from the inventory sync, so connect eBay first. It needs no extra setup.
- Every active listing is copied into the `ebay_listings` table every 15 minutes (or with **Refresh**). ISBNs need one eBay call per listing, so the first run takes a while on a big store. They're fetched up to 1,000 at a time, then re-checked weekly.
- Without eBay API access, upload Seller Hub's "All active listings" report on the **Inventory** tab. It replaces the list, and prices stay as they were in the file until the next upload. Reports don't include shipping, so enter what buyers pay when uploading.
- A scan matches the listing's ISBN (either length) or its Custom label. Books you don't have listed show the cheapest fixed-price US listings from other sellers instead. If no listing has the ISBN, listings with the same title are shown separately; they may be another edition, so nothing is priced from them.
- Profit = book price + shipping charged − eBay fees − postage and supplies − cost of the book. eBay's fee is charged on the total including shipping and the buyer's sales tax. Set the rates and your costs on the **Costs** tab; the calculation is in `shared/profit.ts`. Calculated-shipping listings assume the buyer's shipping equals your postage. Promoted Listings fees aren't included.

## Selling tools

- **Team** (`/#/settings`): the owner signs in with `ADMIN_KEY`; add team members there with an email, a password and what each may do. The server checks every request (`server/inventory/team.ts`); an address missing from its list is for the owner only.
- **Scanner batches** (`/#/scan`): list on Amazon (shipped by you or FBA), eBay and AbeBooks. Books can carry a buy cost, supplier, purchase date, photos, and prices from your pricing rule.
- **Scout** (`/#/scout`): look a book up against your buying rules and keep a buy list that turns into a batch.
- **Orders** (`/#/orders`): orders from every marketplace. Buyers' names and addresses are never stored.
- **Shipping labels** (`/#/orders`, `server/inventory/labels.ts`): with Veeqo connected, **Buy label** finds the order in Veeqo, shows its rates, buys the one you confirm and prints the PDF. Veeqo charges your account and sends the tracking to the marketplace. The owner pastes a Veeqo API key on the page once (or set `VEEQO_API_KEY`); team members need the **Buy shipping labels** permission. Tick several orders, or all that need shipping, to price them together, buy them after one confirmed total, and print them as one PDF; Media Mail is picked first when Veeqo offers it. An order that already has a label in Veeqo is never bought again; to cancel a label, delete the shipment in Veeqo.
- **FBA** (`/#/fba`): plan, pack, pick warehouses and carriers, then print labels. Nothing is charged until you confirm the shown total. Needs the **Amazon Fulfillment** role: add it to your Amazon app, authorize again, and replace `AMAZON_REFRESH_TOKEN`.
- **Costs and P&L** (`/#/money`): expenses, book costs, suppliers, the statement, and FBA refunds Amazon may owe you.
- **Repricer templates** (`/#/repricer`): rules by channel, condition, SKU and age, with a profit floor. Your overall min and max still apply.
- **Read-only API**: `GET /api/v1/batches` and `/api/v1/batches/:id` with `Authorization: Bearer <key>`; make keys in Settings.
- AbeBooks needs `ABEBOOKS_USERNAME` and `ABEBOOKS_API_KEY`. Only the US marketplaces are supported.

## Book finder

Admin page at `/#/finder` for the books in the garage boxes. Type what a customer wants, like "world war 2 books but not pocket sized", to see what matches and which box each book is in. Copy the list for the customer, or mark books sold.

- **Live sheet** (`server/inventory/finderSheet.ts`): the "Whatnot book inventory" Google Sheet is the master list, read every minute. Books sold on the page move from its **Inventory** tab to its **Sold** tab. If Google can't be reached, sales are kept and retried. Inventory needs **Title** and **Box**; **Author**, **Qty**, **Theme**, **Format**, **Size** (Pocket or Full), **Subjects** and **Notes** are used when there.
- To set it up: put the service account key in `GOOGLE_SERVICE_ACCOUNT_JSON` (the pickup calendar uses the same one), turn on the Google Sheets API in that Google Cloud project, share the sheet with the address the page shows, and paste its link there. Until then you can upload the sheet as an Excel file.
- **Photo of sold books** (`server/inventory/finderPhoto.ts`): Claude reads the titles, `matchPhoto` in `shared/finder.ts` finds them in the boxes, and nothing is marked sold until you confirm. Needs `ANTHROPIC_API_KEY`; you pay Anthropic per photo.
- Sizes set on the page stay on the site and survive every sync.
- Requests are read by plain rules in `shared/finder.ts`, not AI, so searching is free and instant. These books are separate from the SKU-matched inventory and never sync to a marketplace.

## Shop

Public pages at `/shop`; old `/#/shop` links still work. It sells the book finder's list, so the Google Sheet is its inventory. Code: `server/inventory/shop.ts`, `server/inventory/stripe.ts`, and prices in `shared/shop.ts`.

- **Turning it on**: connect the sheet on `/#/finder`, then set `STRIPE_SECRET_KEY`. Until then the site doesn't link to the shop and checkout is off, but the page can be previewed. No webhook is needed: open checkouts are checked every minute and when the buyer returns.
- **Prices** come from the sheet's **Weight (lb)** column: under 1 lb $3, 1 to 3 lb $4, heavier $5. A blank weight is guessed from the format. **Photo** is an https picture address; without one, or when the address has no picture, the book shows only in search results. The server keeps small copies of the pictures in `shop-covers` beside the database (`server/inventory/covers.ts`).
- **Departments** (`client/src/lib/shop.ts`) come from the sheet's Theme and Subjects columns. The front page picks different books each day.
- **Shipping** is the USPS Media Mail price for the order's weight, and free from $30. Update `shippingFor` when USPS changes prices.
- **Not for sale**: books whose Notes say to check or look up their value, check for a signature, or sell them together. Clear the note to sell one. Notes about wear show to buyers; other notes never do.
- **One copy, one buyer**: starting a checkout holds its books for about 30 minutes. A paid order moves them to the sheet's **Sold** tab. If a held book is sold somewhere else meanwhile, the order email says which to refund.
- **Whatnot sales** still have to be marked sold on the finder page, or in the sheet, for the shop to drop them.
- **Orders** show on `/#/orders` and are emailed to the team. With Veeqo connected they're also created there, so **Buy label** works, and the buyer is emailed the tracking. Veeqo needs a store of the type Direct. If Veeqo refuses an order, the email has the address to copy.
- **Search engines**: `server/inventory/shopPages.ts` puts each page's words and product details in the HTML, lists the pages in `/shop/sitemap.xml`, and tells Bing about new and sold books through IndexNow. Google reads the sitemap.
- **Refunds** are made in Stripe. A full refund takes the order off the list within 20 minutes; undo the sale on the finder page to sell the book again.
- **Sales tax** is added by Stripe Tax at checkout, for the states registered under Tax → Locations in Stripe. With none registered it is $0. Stripe's Tax settings need a head office address and a preset category (Books), or checkout fails. `STRIPE_TAX=off` stops it.

`/shop/bundles` has ready-made sets from `shared/bundles.ts`. A set is a list of picks, best first; books in stock are taken until they reach the set's total ($30 unless it says otherwise), so a sold book is replaced by the next pick and a set that can't be filled disappears. Sets cost what their books cost.

**Pinterest**: `server/inventory/pins.ts` makes one pin a day, ten days ahead: a picture of a bundle, of six books from a department, or one of our own photos. `/shop/pins/upcoming.json` lists them for scheduling in Buffer. `/shop/pins/<board>.xml` feeds do the same job through Pinterest's own auto-publish; use one or the other, or pins post twice. `BOARDS` and `WEEK` in that file set the boards and their order.

Shop visitors are counted in `shop_visits` (`server/inventory/visits.ts`), one row per person per day with what sent them, and shown on the Dashboard. There is no cookie and no internet address is stored. Known bots, people who never touch the page, and any device that has signed in to the admin pages are left out. Tag links you share with `?utm_source=name` to see them by name.

The "Get new arrivals" form keeps addresses in `shop_subscribers`. The Dashboard shows the count and downloads the list. Nothing sends email to it yet; any email must carry the person's unsubscribe link, which is in the download, and our mailing address.

When the server starts it makes the product and delivery method shop orders use in Veeqo, and logs `[shop] Veeqo is ready for website orders` or what went wrong. Labels for shop orders can be bought on the Orders page or in Veeqo; ones bought in Veeqo are found within ten minutes, and the buyer is emailed the tracking number.

## ShopGoodwill finder

Admin page at `/#/goodwill`. It ranks ShopGoodwill book listings by estimated resale profit. Nothing here bids or buys.

- ShopGoodwill's terms of use (checked 2026-12-01) forbid robots, scrapers and outside apps that read the site or extract data. Its robots.txt also sets a 120-second crawl delay. So the app never contacts ShopGoodwill. Open a listing yourself, press Ctrl+A and Ctrl+C, and paste the text. The page fills in the title, item number, price, shipping, end time (read as Pacific), lot size and any ISBNs, and you correct anything it got wrong. Add ISBNs or titles you can read from the photos.
- Each book is looked up with the same Amazon (SP-API catalog and offers) and eBay (Browse) calls the scanner uses, one book at a time. Answers are cached for a day. A title with no ISBN is matched to the first Amazon catalog result, so its confidence is low.
- Profit per book is the better of Amazon (`computeAmazonProfit`, priced to match the lowest used offer) and eBay (`computeProfit`, cheapest fixed-price listing). Both use the fee rates from the scanner and the postage and supplies from `/#/profit` and `/#/supplies`. Books that wouldn't pay count as $0. Listing profit = that total − (bid + ShopGoodwill shipping) × (1 + tax). The highest bid leaves the profit you set. The calculation is in `shared/goodwill.ts`.
- Listings that ended more than a week ago are removed when the server starts.

## Service area

Murrieta · Menifee · Temecula · surrounding Riverside County, CA.

## Contact

[thelastmilebooks@gmail.com](mailto:thelastmilebooks@gmail.com)
