# Notion Cards

Installable, phone-friendly dashboard that uses a Notion database as its only
data store. The app is served by a Cloudflare Worker. A strong passphrase
protects the API using a short-lived, signed, `HttpOnly` cookie; the Notion
integration secret stays in Cloudflare Worker secrets and is never sent to
the browser.

The `workers.dev` address is publicly reachable, but record data and write
operations are gated by the passphrase. Anyone with the URL can see the
sign-in screen; do not treat the URL itself as a secret.

## App behavior

- Records with `Notification` checked appear first.
- Within each group, records sort by `Score` descending:
  `Inactive ? 0 : Rating 1 + Rating 2 + Rating 3 + Rating 4 + Rating 5`.
- “Mark as read” changes `Notification` in the Notion database.
- Records whose `Status` is `Absent` show a yellow button. Clicking it checks
  the `Present` checkbox, which refreshes Notion's automatic last-edited
  value. The checkbox must exist in the database; if it is already checked,
  the app briefly unchecks and rechecks it so the edit timestamp is refreshed.
- The app checks Notion every 30 seconds while open and visible, and syncs
  again when you return to its tab. **Refresh Notion** remains available for
  an immediate manual refresh. Updates are not instantaneous push notifications.
- An automation app (such as MacroDroid or Tasker) can send the source app and
  notification title to the webhook. The app searches active records for the
  same app whose name contains the notification title, ignoring case and
  accents. A single match is marked automatically; multiple matches go to the
  private review queue. Notifications with no matching active record are
  ignored, not queued.
- **Add record** creates a Notion record. **Edit** updates its name, country,
  profile, notes, **Daily Talk Plan**, app, and available numeric ratings
  (`Rating 1` … `Rating 5`) directly in Notion. The `Inactive` checkbox can
  also be edited there. If the database has a `Flagged` checkbox, it can also
  be edited, and the **Flagged** button lists all records with it checked.
- **Daily Talk Plan** is a Text (`rich_text`) property shown on each card when
  filled. The Worker creates the `Daily Talk Plan` property automatically the
  first time the schema is loaded or a record is created/edited, so no manual
  setup is usually needed. If your Notion integration cannot update the
  database schema, create it manually instead: open the database in Notion,
  add a property named `Daily Talk Plan` of type **Text**, then reload the app.
- **Delete** on a card moves the record to the Notion Trash (the API has no
  hard delete). The record disappears from the app immediately and can be
  restored from Notion's Trash for about 30 days. A confirmation dialog asks
  before anything is sent to Notion.

The Worker discovers the title property and editable fields from the Notion
data source. It uses `Country` and `App` when present, and includes the other
non-empty Notion properties on each card. After changing the app code,
deploy the new version with `npm run deploy`.

### Expected Notion database schema

Create a database with these properties (exact names, English UI):

| Property | Notion type | Required | Notes |
| --- | --- | --- | --- |
| *(title property, any name)* | Title | Yes | The record name |
| `Country` | Text or Select | No | Country filter and charts |
| `Profile` | Text | No | Short profile text |
| `Rating 1` … `Rating 5` | Number | No | Generic ratings; sum = Score |
| `Notes` | Text | No | Free-form notes |
| `Daily Talk Plan` | Text | No | Auto-created by the Worker |
| `App` | Text | No | Source app used by webhook matching |
| `Inactive` | Checkbox | No | Excluded from matching, Score 0 |
| `Flagged` | Checkbox | No | Shown in the Flagged dialog |
| `Notification` | Checkbox | No | “Mark as read” target |
| `Present` | Checkbox | No | Presence button target; needs `Status` |

## Setup and deploy

1. Use Node.js 22 or newer (`nvm use` in this project directory selects the
   version in `.nvmrc`). In `wrangler.jsonc`, replace
   `REPLACE_WITH_YOUR_NOTION_DATABASE_ID` with the ID of your Notion database.
2. Create a Notion internal integration with read-content and update-content
   capabilities. Share the real Notion database with the integration.
3. From this project directory, authenticate Wrangler:

   ```sh
   npx wrangler login
   ```

4. Set the Notion integration secret. Wrangler prompts for its value:

   ```sh
   npx wrangler secret put NOTION_API_KEY
   ```

5. Set a strong private-app passphrase of at least 24 characters. Use a unique
   phrase that you do not use elsewhere:

   ```sh
   npx wrangler secret put APP_PASSPHRASE
   ```

6. Generate a separate high-entropy secret for signing session cookies, then
   add it as a Worker secret:

   ```sh
   openssl rand -base64 32
   npx wrangler secret put APP_SESSION_SECRET
   ```

   Copy the generated value directly into Wrangler’s secret prompt. Do not put
   any of these secrets into the source files, GitHub, or this chat.
7. Deploy:

   ```sh
   npm install
   npm run deploy
   ```

   Wrangler publishes the configured Worker at its `workers.dev` hostname.
   The Worker’s `workers_dev` endpoint must stay enabled; preview URLs remain
   disabled.
8. Open the Worker URL on your phone, enter the passphrase, then use the
   browser’s **Add to Home screen** / **Install app** command. The PWA needs an
   internet connection to read Notion.

For local development, copy `.dev.vars.example` to `.dev.vars`, fill in your
values, and run `npm run dev`. `.dev.vars` is gitignored — never commit real
secrets.

Login attempts are rate-limited to five per minute per IP and Cloudflare
location. Cloudflare’s rate-limit counters are approximate, so use a long,
unique passphrase and rotate it if you suspect it has been shared. Sessions
expire after seven days; signing out clears the session cookie.

Never put the Notion integration secret in `public/`, in an APK, or in browser
JavaScript.

## Webhook notification matching

The Worker endpoint is `https://<your-worker>.workers.dev/api/webhook/notification`
(replace `<your-worker>` with your deployed Worker hostname). It accepts a
POST with an `Authorization: Bearer <secret>` header and either JSON
(`{"app":"ExampleApp","title":"Task name"}`) or URL-encoded form fields named
`app` and `title`. Send only the notification title, not the message preview
or body. The `app` value must match the corresponding Notion `App` value
(ignoring case and accents).

Before configuring your automation app, create a private webhook credential
in the terminal. Keep the generated value private and enter the same value
directly into both Wrangler and your automation app; never put it in this
repository or chat:

```sh
openssl rand -base64 36
npx wrangler secret put WEBHOOK_SECRET
```

Example with MacroDroid (any automation app with an HTTP request action works
the same way):

1. In the **Notification Received** trigger, select all messaging apps you want
   to monitor.
2. Add an **HTTP Request** action. Set the method to `POST` and the URL to the
   webhook endpoint above.
3. Add the header `Authorization` with value `Bearer ` followed by the
   webhook credential, and set the content type to
   `application/x-www-form-urlencoded`.
4. Send the form body with `app` set to MacroDroid's `{not_app_name}` Magic
   Text and `title` set to the notification title Magic Text (or your cleaned
   name variable). Insert app Magic Text from MacroDroid's picker.
5. Ensure each Notion `App` value matches the app name your automation app
   reports (ignoring capitalization and accents). Test each selected messaging
   app; the system never guesses when there are duplicates.

If exactly one active record's Notion name contains the notification title for
that app, `Notification` is marked immediately. If two or more records match
(the system never guesses in this case), the notification appears in
**Notifications to identify**. Select the correct record and choose
**Link and mark**. If no active name matches, the event is ignored and does
not enter the queue. Remove individual queued alerts with **Remove** or clear
all of them with **Clear queue**; queue cleanup does not change Notion. The
queue retains ambiguous items for up to seven days and up to 100 items; the
panel refreshes it every 30 seconds. No message body is sent or stored.

Test first with a notification title matching only one active Notion record.
Then test a title that is a substring of two active names to verify it enters
the queue instead of choosing a record arbitrarily. Inactive records are never
considered.

## License

MIT — see `LICENSE`.

| `Status` | Text, Select, or Formula | No | `Absent` shows the presence button |
