# Private calendar

A calendar, chore board, habit and goal tracker, dinner plan, a one-tap week of dinners, favorite meals, grocery list, countdowns, simple budget and photo frame for two people, for a wall screen and phones. It has its own sign-in and its own address, and is off until you turn it on.

It runs as a separate process started by `server/privateCalendar.ts`. It gets none of the site's keys except the Google service account and Plaid's, and its data stays in `calendar/` next to the site's database on the Render disk. Photos stop at 300 MB, or sooner if the disk gets low.

## Turn it on

1. In Render, open the site's service → **Settings → Custom Domains** and add the address, such as `home.example.com`. Add the DNS record it shows.
2. Under **Environment**, set `CALENDAR_HOST` to that address and `CALENDAR_SETUP_CODE` to any phrase of 12 characters or more.
3. Open the address, enter the phrase, and create the two sign-ins. The phrase can't be used again, but leave it in place if you link a bank.
4. Under **Customize → Google calendars**, follow the steps to share each calendar. This uses `GOOGLE_SERVICE_ACCOUNT_JSON`. Without it, events are kept in the calendar itself.

To turn it off, remove `CALENDAR_HOST`. Nothing is deleted.

## Link a bank

Purchases can add themselves to the budget through [Plaid](https://plaid.com). Its free Trial plan allows 10 bank links, and unlinking doesn't give one back.

1. Make a Plaid account on the Trial plan. In its dashboard, find the client ID and the **Production** secret.
2. In Render, under **Environment**, set `PLAID_CLIENT_ID` and `PLAID_SECRET`.
3. On the Budget page, choose **Link a bank** and sign in to the bank on Plaid's page.

Bank access tokens are stored encrypted with a key made from `CALENDAR_SETUP_CODE`. If you change that code, each bank has to be linked again. Without Plaid, you can still add a CSV, QFX or OFX file from your bank.

## Good to know

- Events marked private in Google show as "Busy".
- Weather comes from Open-Meteo, which is free for personal use. Only the town's coordinates are sent.
- The wall screen turns black at night, from 8:30 PM to 7 AM unless you change it under **Customize → Look and home screen**. The page can't switch the backlight off.
- Photos can carry a place name and a credit. Tap **Name** on the Photos page to change the name.
- There is no "forgot password" link.
- `npm run test:calendar` runs the tests against a stand-in for Google.
