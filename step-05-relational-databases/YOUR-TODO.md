# Step 05: what you need to do

I wrote all the code and it's already in `D:\Study\learn-mcp\step-05-relational-databases`. I also created the Neon project **learn-mcp** with three branches:

- `step-05`: the deployed server reads this one.
- `step-05-dev`: your playground.
- `step-05-test`: `npm test` uses this one.

In my sandbox, the typecheck passed and all 24 tests passed against a real Postgres. What's left needs your Cloudflare login, your secrets, or your own words. Run everything in PowerShell, in order, and paste me the output of any step that fails.

```powershell
cd D:\Study\learn-mcp\step-05-relational-databases
```

---

## 1. Install packages

```powershell
npm install
npm install-scripts approve workerd esbuild
npm rebuild workerd esbuild
```

**Why:** this is the same allow-scripts fix as every new step folder. The only new package is `pg`, the Postgres driver.

## 2. Create this step's own sign-in database (D1)

```powershell
npx wrangler d1 create learn-mcp-step-05-auth
```

- If wrangler asks to add the binding to your config, answer **No**. `wrangler.jsonc` already has it.
- Copy the `database_id` it prints. Open `wrangler.jsonc` and replace `REPLACE_WITH_STEP_05_D1_ID` with that id.

```powershell
npm run auth:migrate:remote
```

Answer `y` when it asks. **Why:** AGENTS.md says each step gets its own resources, so Step 04's users and tokens stay untouched while Step 04 is graded.

## 3. Copy the three Neon connection strings

Open the Neon console and go to project **learn-mcp**, then **Connect**. Pick a branch in the dropdown and copy its connection string. Do this for `step-05`, `step-05-dev` and `step-05-test`, and keep the three strings in Notepad for now.

**Why:** each string contains a database password, so I didn't paste them into the chat. Each branch is a full copy of the database, so tests and experiments can never break what the live server reads.

## 4. Create `.dev.vars`

```powershell
copy .dev.vars.example .dev.vars
node -e "console.log(crypto.randomBytes(32).toString('base64'))"
notepad .dev.vars
```

In Notepad:

- Paste the new random value after `BETTER_AUTH_SECRET=`.
- Set `DATABASE_URL=` to the **step-05-dev** string.
- Save.

Git already ignores `.dev.vars`, and I never read it.

## 5. Build the database on the dev branch, then look at the anomalies

```powershell
npm run db:migrate
```

You should see `applied 001...` through `applied 004...` and then `4 newly applied`. Run it again and it says `0 newly applied`. That's the runner skipping files it has already applied.

**What happened:**

- `001` loads the messy spreadsheet into `staging.flat_sales`.
- `002`, `003` and `004` take it through 1NF, 2NF and 3NF.

The full walkthrough is in NOTES.md.

**Try it (Part 4 of the README):** open the Neon SQL editor on branch `step-05-dev`, paste `db\anomalies.sql`, and run it. You'll see Ayesha in two cities (update anomaly), a fake order just to add a product (insert anomaly), and Kamran's email disappearing with his orders (delete anomaly). The writes in that file are rolled back, so nothing changes.

## 6. Build the database on the step-05 branch (the one the live server uses)

```powershell
$env:DATABASE_URL = "PASTE-THE-step-05-STRING"
npm run db:migrate
Remove-Item Env:DATABASE_URL
```

**Why:** the README asks for "the migrations run cleanly on a fresh Neon branch", and this is that check. A value set with `$env:` wins over `.dev.vars`.

## 7. Typecheck and tests

```powershell
npm run typecheck
$env:NODE_OPTIONS = "--max-old-space-size=4096"
$env:TEST_DATABASE_URL = "PASTE-THE-step-05-test-STRING"
npm test
```

You should see **24 passed**. The tests migrate the test branch themselves, then call every tool against real Postgres. That includes all ten questions, a check that another company sees no rows, and Ayesha's two cities. If memory runs out, run `npm test` once more.

## 8. Secrets and deploy

```powershell
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL
npm run deploy
```

- For `BETTER_AUTH_SECRET`, paste a **new** random value (run the `node -e` command from step 4 again).
- For `DATABASE_URL`, paste the **step-05** string, not the dev one.

**Why:** in production, secrets live in Wrangler secrets. `.dev.vars` is only for local runs and is never uploaded.

Then open https://learn-mcp-step-05.huzaifarehan-dev.workers.dev/mcp in a browser. It should answer 401, which is correct because you have no token.

## 9. Connect, then give your company the demo data

1. In claude.ai, go to Settings, then Connectors, then Add custom connector, and use `https://learn-mcp-step-05.huzaifarehan-dev.workers.dev/mcp`. This step has a new sign-in database, so **sign up again**. Your company is created at sign-up, the same as in Step 04.
2. Find your company id:

   ```powershell
   npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"
   ```

3. Copy the demo sales into your company:

   ```powershell
   $env:DATABASE_URL = "PASTE-THE-step-05-STRING"
   npm run db:seed -- PASTE-YOUR-ORG-ID
   Remove-Item Env:DATABASE_URL
   ```

   You should see `customers: 8 row(s) copied`, `orders: 243 row(s) copied`, and so on.

**Why:** every row carries `org_id`, and the tools only read your token's company. Until the seed runs, your company has no rows, and that is the tenant isolation working.

## 10. Try it, and take the screenshots

Ask these in **Claude**, then add the same URL as a custom connector in **ChatGPT** and ask again:

1. "Explain how my sales database is designed. Which tables are there, and how are they linked?"
2. "What was our revenue each month, and which month was best?"
3. "Who bought the most last month?"
4. "Which products have never sold?"
5. "Why did the old spreadsheet give Ayesha Khan two different cities?"

Save `claude.png` and `chatgpt.png` in the step folder. Each one should show the schema explanation plus one business answer. Crop out your email, because your fork is public.

## 11. Finish NOTES.md

NOTES.md already starts with the live URL and has the 1NF/2NF/3NF walkthrough and the ER diagram. Fill in the `TODO` lines yourself:

- **Practice:** answer the 10 questions at the end of the README without AI, like `Practice: 1 C, 2 A, ...`, then check them.
- **Reflection:** three lines in your own words: what you learned, what was hard and how you got past it, and what you'll learn next.

## 12. Sync your fork, commit, tag, push

```powershell
cd D:\Study\learn-mcp
git remote -v
git fetch upstream
git merge upstream/main
Remove-Item step-05-relational-databases\YOUR-TODO.md   # this checklist isn't part of the submission
git add step-05-relational-databases
git status
git commit -m "Step 05: Neon sales database, normal forms, read-only tools"
git tag step-05-done
git push origin main
git push origin step-05-done
```

- If `git remote -v` shows no `upstream`, add it first: `git remote add upstream https://github.com/panaversity/learn-mcp.git`.
- Your copy of the Step 05 README is older than the bootcamp's. The merge brings in the new one, and "fork is synced" is the first item on the checklist.
- In `git status`, make sure `.dev.vars` is **not** listed.

## 13. Update the form

Update your existing response at https://forms.gle/u1m8F7UjDJxk3J9M6. Last step: **Step 05**. URL: `https://learn-mcp-step-05.huzaifarehan-dev.workers.dev/mcp`.
