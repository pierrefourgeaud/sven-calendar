# Sven's calendar on Cloudflare

This is the same calendar as the Claude version, moved to your own Cloudflare account. It has its own address, only you and Sylwia can open it, and it costs nothing to run.

What's different from the Claude version:

- It lives at `https://sven.<your-subdomain>.workers.dev`, or on a domain of yours if you add one.
- Sylwia signs in with her email address and a 6-digit code that Cloudflare emails her. Neither of you needs an account anywhere.
- Your changes save without reloading the page. Sylwia's page picks them up when she opens it or switches back to it.
- Every save keeps the previous version for 60 days, so you can always go back.

Plan on about 30 minutes for the whole setup. Most of it is clicking through the Cloudflare dashboard once.

---

## How it fits together

```
 Sylwia / you
      │  https://sven.<subdomain>.workers.dev
      ▼
 Cloudflare Access ── emails a 6-digit code; lets in only the two addresses on your policy
      │  (passes on who signed in)
      ▼
 Worker "sven" ────── serves the page, plus GET/PUT /api/state
      │               re-checks the email: both of you can read, only you can save
      ▼
 Workers KV ───────── one key, "state": the calendar as JSON (+ 60 days of history)
```

Nobody reaches the Worker without getting past Access first. If Access were ever switched off, the Worker would find no signed-in identity and refuse every request (you'll see this for yourself in step 6).

## What's in this folder

| File | What it is |
|---|---|
| `wrangler.jsonc` | The Worker's settings: name, storage, and **the two email lists you fill in** |
| `src/worker.js` | The server: sign-in check, the page, and the load/save API |
| `src/index.html` | The calendar page (same design and behaviour as the Claude version) |
| `src/seed.json` | The calendar as it was in the Claude version on 13 Dec. Used until your first save. |
| `.dev.vars.example` | Settings for trying it on your own machine (step 5) |
| `package.json` | Pulls in Wrangler, Cloudflare's command-line tool, and defines `npm run dev`, `deploy`, `logs` and `backup` |

---

## Before you start

- [ ] **Node.js 22.19 or newer.** Check with `node -v`. The current Wrangler requires it. If yours is older, update via [nodejs.org](https://nodejs.org) or `brew upgrade node`.
- [ ] **The Cloudflare account** you already use for your other project.
- [ ] **Sylwia's email address.** Use the one she actually reads, because that's where her sign-in codes go.
- [ ] **A payment card, possibly.** If your account doesn't have Zero Trust yet (step 7), Cloudflare asks for payment details even for the free plan. You aren't charged.

---

## Step 1: Put in the two email addresses (2 min)

Open `wrangler.jsonc` and replace the placeholder addresses under `vars`:

```jsonc
"vars": {
  "ALLOWED_EMAILS": "pierre@yourmail.com, sylwia@hermail.com",
  "EDITOR_EMAILS": "pierre@yourmail.com"
}
```

- `ALLOWED_EMAILS` lists everyone who may open the calendar. `EDITOR_EMAILS` lists who may change it.
- Use exactly the addresses you'll sign in with. Letter case doesn't matter, and commas separate entries.
- Until both lists hold real addresses, the Worker shows a "not set up yet" message instead of the calendar.
- If you ever push this folder to a **public** Git repo, these two addresses go with it. Keep the repo private, or turn them into secrets instead: delete them from `vars` and run `npx wrangler secret put ALLOWED_EMAILS` and `npx wrangler secret put EDITOR_EMAILS` after step 6.

## Step 2: Install (1 min)

```bash
cd sven-calendar
npm install
```

This installs Wrangler into the folder. Run every later `npx wrangler …` command from inside `sven-calendar`.

## Step 3: Connect Wrangler to your Cloudflare account (2 min)

```bash
npx wrangler login
```

A browser tab opens. Sign in to Cloudflare and click **Allow**. Then check which account Wrangler will use:

```bash
npx wrangler whoami
```

If it lists **more than one account**, copy the Account ID of the one you want. In `wrangler.jsonc`, uncomment the `account_id` line and paste the ID there. With only one account, skip this.

## Step 4: Create the storage (1 min)

```bash
npx wrangler kv namespace create sven-data
```

The output ends with a snippet containing an `id`, something like `"id": "3f2a…c91"`. Copy that id into `wrangler.jsonc`, replacing `PASTE_KV_NAMESPACE_ID_HERE`:

```jsonc
"kv_namespaces": [
  { "binding": "SVEN", "id": "3f2a…c91" }
],
```

If Wrangler asks whether to add the namespace to your config for you, answer **no** and paste the id yourself. The binding has to stay named `SVEN`, because that's what the code uses.

## Step 5: Try it on your machine (optional, 3 min)

```bash
cp .dev.vars.example .dev.vars
```

Edit `.dev.vars` so the addresses match yours, then run:

```bash
npm run dev
```

Open <http://localhost:8787>. You'll see the calendar with your edit controls and "Signed in as …" at the bottom. Make a change and reload the page: it's still there.

To see Sylwia's view, set `DEV_EMAIL` in `.dev.vars` to her address and restart (`Ctrl+C`, then `npm run dev`). The edit controls disappear.

This local copy keeps its data in a hidden `.wrangler/` folder, separate from the real calendar. `.dev.vars` is never uploaded, and the Worker only honours `DEV_EMAIL` on `localhost`.

## Step 6: Deploy (1 min)

```bash
npm run deploy
```

If this is the first Worker using your account's free `workers.dev` address, Wrangler asks you to choose a subdomain. When it finishes, it prints the address:

```
https://sven.<your-subdomain>.workers.dev
```

Open it. You should see:

> This calendar only opens through Cloudflare Access.

That's correct. The Worker is live but refuses everyone, because Access isn't in front of it yet. Your data is never exposed in the meantime.

## Step 7: Turn on Zero Trust (once per account, 3 min)

Skip this step if your account already has Zero Trust. You'll see it if the Zero Trust section opens a dashboard rather than an onboarding screen.

1. Go to [dash.cloudflare.com](https://dash.cloudflare.com) and choose **Zero Trust** in the left sidebar. Newer dashboards may call it **Cloudflare One**.
2. **Choose a team name.** It becomes `<team>.cloudflareaccess.com`, the address of the sign-in page, so you and Sylwia will see it. Something like `pierre-home` works.
3. **Choose the Free plan.** It covers up to 50 users.
4. **Enter payment details** when asked. Cloudflare requires this even on the free plan, and you aren't charged.

## Step 8: Let people sign in with an emailed code (1 min)

1. In Zero Trust, go to **Integrations → Identity providers**. Older dashboards have it under **Settings → Authentication → Login methods**.
2. Click **Add new identity provider** and choose **One-time PIN**.
3. Save.

What this does: at sign-in, Cloudflare emails a 6-digit code from `noreply@notify.cloudflare.com`. The code works once and expires after 10 minutes, and Cloudflare only emails it to addresses your policy allows.

## Step 9: Create the policy listing the two of you (2 min)

1. In Zero Trust, go to **Access controls → Policies** (older dashboards: **Access → Policies**) and click **Add a policy**.
2. Fill it in:
   - **Policy name:** `Sven – Pierre and Sylwia`
   - **Action:** Allow
   - **Session duration:** 1 month. This is how often each of you has to enter a new code, so a long duration is friendlier.
   - **Include** rule: choose the selector **Emails** and enter your address, then add Sylwia's as a second value.
3. Save.

Don't use **Login Methods** as the only Include rule. It would let anyone with an email address in. The **Emails** selector is what limits sign-in to the two of you.

## Step 10: Put the Worker behind Access (2 min)

1. Go back to the main dashboard: **Workers & Pages → sven**.
2. Open the **Access** tab and click **Protect this Worker behind Access**. In some dashboards this lives under **Settings → Domains & Routes**, next to the `workers.dev` address.
3. Choose **All traffic**, not "Previews only".
4. Under **Authentication policy**, pick the existing policy **Sven – Pierre and Sylwia**. Don't pick "Cloudflare account" or "Email domain".
5. Click **Apply Access**.

Now check the sign-in options:

6. In Zero Trust, go to **Access controls → Applications** (older: **Access → Applications**). Open the application that was just created for the Worker.
7. Under **Login methods**, make sure **One-time PIN** is ticked. If it's the only method, turn on the option to skip the identity-provider choice (**Instant Auth**) if you see it. The email box then appears straight away.

## Step 11: Test it as yourself (2 min)

1. Open `https://sven.<your-subdomain>.workers.dev` in a **private window**.
2. A Cloudflare sign-in page appears. Enter your email, get the code and paste it in.
3. You land on the calendar with your edit controls, and "Signed in as you@…" at the bottom.
4. Make a small change, open the address in another browser and sign in there too. The change is there. Use **Undo last change** to revert it.

To test that strangers stay out, enter an address that isn't on the policy. Cloudflare won't send it a code.

## Step 12: Send Sylwia the link

For example:

> Hi Sylwia, Sven's calendar now has its own address: https://sven.<your-subdomain>.workers.dev
>
> The first time, enter your email address and Cloudflare will send you a 6-digit code (from noreply@notify.cloudflare.com, so check spam if it doesn't arrive). After that you stay signed in for a month. On your phone you can keep it on your home screen: in Safari use Share → Add to Home Screen, in Chrome use ⋮ → Add to Home screen.

She'll see the same calendar without the edit controls. Tapping a handover shows its time and note.

## Step 13: Retire the Claude version

Once Sylwia is using the new address, stop sharing the Claude page from its Share menu, so there's only one calendar to keep up to date.

The new calendar starts with the data as it was in the Claude version on 13 December. If you edit the Claude version before switching, make the same change in the new one.

---

## Everyday use

- **Editing works exactly as before.** Drag a handover to move it. Click one to change its time, add a note or skip it (Sven stays where he is and every later week flips). Click an empty day to add a handover. Undo reverts your last change.
- **Saving is instant.** The header shows "Saving…" for a moment.
- **Sylwia sees changes** when she opens the page or switches back to it. Cloudflare's storage can take up to about a minute to show a change everywhere.
- **Two devices at once.** If you edit on your phone and your laptop at the same moment, the second save is refused. That page loads the latest version and asks you to make the change again, so nothing is silently overwritten.

## Backups and going back

Every save also writes the previous version under `history:000001`, `history:000002` and so on, kept for 60 days.

Save a copy of the current calendar to a file:

```bash
npm run backup                     # writes backup-YYYYMMDD-HHMM.json
```

List the saved versions:

```bash
npx wrangler kv key list --binding SVEN --remote --prefix history:
```

Restore one (here version 12):

```bash
npx wrangler kv key get history:000012 --binding SVEN --remote > restore.json
npx wrangler kv key put state --path restore.json --binding SVEN --remote
```

Pages that are already open pick up the restored version the next time they're focused or reloaded.

## Changing things later

| You want to… | Do this |
|---|---|
| Let Sylwia edit too | Add her address to `EDITOR_EMAILS`, then `npm run deploy` |
| Change who can open it | Update **both** the Access policy (step 9) and `ALLOWED_EMAILS`, then `npm run deploy` |
| Change the page or the logic | Edit `src/index.html` or `src/worker.js`, then `npm run deploy` |
| Watch live logs | `npm run logs` |
| Use your own domain | **Workers & Pages → sven → Settings → Domains & Routes → Add → Custom domain**, e.g. `sven.yourdomain.com` (the domain has to be on Cloudflare). The Access rule from step 10 covers it automatically. You can then set `"workers_dev": false` in `wrangler.jsonc` and deploy, so only your domain answers. |

## How it's secured

1. **Access stops strangers first.** Only the two addresses on your policy get a code, and nothing else gets past the sign-in page.
2. **The Worker checks again.** It reads the signed-in address from Access and compares it with `ALLOWED_EMAILS`. Only addresses in `EDITOR_EMAILS` can save. Sylwia's page has no edit controls, and the server refuses a save from her even if someone forced one.
3. **It fails closed.** With no Access identity there's no calendar, as you saw in step 6.
4. **Saves are checked.** The Worker accepts only calendar-shaped data, and notes are always shown as plain text. The page also sends a strict Content-Security-Policy and can't be embedded in other sites.
5. **One outside service: Google Fonts.** The page loads its fonts from Google. If you'd rather it didn't, delete the three `fonts.googleapis.com` / `fonts.gstatic.com` lines in `src/index.html`, and it falls back to system fonts.

## Costs

Everything here fits in Cloudflare's free plans, with a lot of headroom:

- **Workers:** 100,000 requests a day. You'll use a few dozen.
- **Workers KV:** 100,000 reads and 1,000 writes a day. Each save uses 2 writes, so that's about 500 saves a day.
- **Access / Zero Trust:** free for up to 50 users. You need 2.

## Troubleshooting

**"This calendar only opens through Cloudflare Access" even after step 10.**
Check that the Worker's Access tab says **All traffic**, wait a minute, and try a private window.

If it persists, the Worker isn't receiving the identity from Access. Switch on the built-in fallback, which verifies Access's signed token itself:

1. Find your **team domain**: `<team>.cloudflareaccess.com`, the address of the sign-in page.
2. Find the **AUD tag**: Zero Trust → Access controls → Applications → the Worker's application → **Application Audience (AUD) Tag**.
3. In `wrangler.jsonc`, uncomment the `TEAM_DOMAIN` and `ACCESS_AUD` lines under `vars` and fill them in. Keep the leading comma.
4. Run `npm run deploy`.

**"The calendar is not set up yet…"**
Placeholder addresses are still in `wrangler.jsonc` (step 1). Fix them and deploy.

**"You are signed in as …, which is not on this calendar's list."**
That address passed Access but isn't in `ALLOWED_EMAILS`. It's usually a typo or a different alias. Fix the list and deploy.

**The code email doesn't arrive.**
Check spam, and that the address is exactly the one on the policy. Codes expire after 10 minutes, and requesting a new code cancels the old one.

**The sign-in page offers several methods.**
Choose **One-time PIN**, or untick the others in the application's Login methods (step 10).

**Deploy fails with a KV error.**
The `id` in `wrangler.jsonc` is still the placeholder or was mistyped (step 4). Run `npx wrangler kv namespace list` to see the real ids.

**Deploy went to the wrong account.**
Set `account_id` in `wrangler.jsonc` (step 3).

**Error 1027.**
The free daily request limit was reached. It's unrealistic for this app, and the limit resets at 00:00 UTC.
