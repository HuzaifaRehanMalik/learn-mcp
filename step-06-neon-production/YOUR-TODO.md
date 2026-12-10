# Step 06: what's left for you

## Already done by Claude

- All the code is in this folder. In Claude's sandbox the typecheck passed and **all 47 tests passed**.
- The Neon branches `step-06` (production) and `step-06-dev` are migrated: tables, demo data, the `sales_connector` role (NOBYPASSRLS) and row-level security on all 10 company tables.
- `step-06-test` is left empty on purpose, because `npm test` migrates it itself.

## 1. Run the setup script (about 5 minutes)

Get the **neondb_owner password**: Neon console, then project **learn-mcp**, then **Connect**, then show the password. It's the same on every branch.

```powershell
cd D:\Study\learn-mcp\step-06-neon-production
powershell -ExecutionPolicy Bypass -File .\setup-step06.ps1
```

Paste the password when it asks. The script does the rest and never prints a secret:

- `npm install`, plus the workerd/esbuild script fix.
- Writes `.dev.vars` and `.env.step06` (both git-ignored), with freshly generated secrets.
- Creates the D1 sign-in database, puts its id in `wrangler.jsonc`, and runs the auth migrations.
- Gives `sales_connector` new passwords on dev and production.
- Creates **Hyperdrive** with caching off, as `sales_connector`, and puts its id in `wrangler.jsonc`.
- Runs the typecheck and **all 47 tests** against `step-06-test`.
- Sets the production `BETTER_AUTH_SECRET`, deploys, and checks that `/mcp` answers 401.

If any part fails, it stops. Paste me the last 20 lines.

## 2. Connect and sign up

In claude.ai, go to Settings, then Connectors, then Add custom connector, and use `https://learn-mcp-step-06.huzaifarehan-dev.workers.dev/mcp`. This step has a new sign-in database, so **sign up again**.

## 3. Give your company the demo data

```powershell
npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name FROM organization"
powershell -ExecutionPolicy Bypass -File .\setup-step06.ps1 -SeedOrg PASTE-YOUR-ORG-ID
```

## 4. Try it in Claude, then ChatGPT, and take the screenshots

1. "Show me our 10 most recent orders." Then: "Show me the next page."
2. "List Ayesha Khan's orders that included Gel Pen Blue this year."
3. "Give me sales per month for 2026, and our top 5 products."
4. "Create an order for ayesha@karachifoods.pk: 10 Gel Pen Blue and 2 Stapler." Then: "Show me that order in the order list."
5. "Create an order for someone@nowhere.com with 1 Stapler." This should give a clear "no customer" error.

Save `claude.png` and `chatgpt.png` in this folder. Each should show **paging through orders and creating an order**. Crop out your email.

**Check that requests went through Hyperdrive:** in the Cloudflare dashboard, go to Hyperdrive, then **learn-mcp-step-06**, then **Metrics**.

## 5. Finish NOTES.md

Fill in the two `TODO` parts: your practice answers (the README's 10 questions, without AI) and three reflection lines in your own words.

## 6. Sync, commit, tag, push

```powershell
cd D:\Study\learn-mcp
git fetch upstream
git merge upstream/main
Remove-Item step-06-neon-production\YOUR-TODO.md, step-06-neon-production\setup-step06.ps1
git add step-06-neon-production
git status
git commit -m "Step 06: Hyperdrive, least-privilege role, paging/summary/write tools, row-level security"
git tag step-06-done
git push origin main
git push origin step-06-done
```

In `git status`, make sure `.dev.vars` and `.env.step06` are **not** listed.

## 7. Update the form

Update your existing response at https://forms.gle/u1m8F7UjDJxk3J9M6. Last step: **Step 06**. URL: `https://learn-mcp-step-06.huzaifarehan-dev.workers.dev/mcp`.
