# Personal Gym Tracker (MVP)

A local-first, mobile-first PWA for tracking your gym progress — a "Notes-app upgrade"
for fast workout logging, last-session comparison, and **deterministic** progressive-overload
suggestions. Data lives on-device (IndexedDB via Dexie), and after one online visit the app
opens and logs with no network.

**Optional cloud sync:** add Supabase env vars to enable accounts (login/signup) and per-user
cloud persistence with row-level security. With no env vars set, the app runs exactly as before —
local-only, no login. See [Cloud sync & accounts](#cloud-sync--accounts-supabase-optional).

Seeded from [`program/max_volume_upper_lower_program.md`](program/max_volume_upper_lower_program.md)
(a 4-day Upper/Lower split).

## Run it locally

```bash
npm install
npm run dev
```

Open the printed URL (defaults to <http://localhost:5173>). The dev server also binds to your
LAN, so you can open the Network URL on your phone and "Add to Home Screen" to use it as an app.

```bash
npm run build      # type-check + production build into dist/
npm run preview    # serve the production build (service worker active here)
npm run typecheck  # types only
npm test           # vitest suites: training engine, data layer, sync, service worker
```

On first launch the app seeds IndexedDB from the program file: the exercise library, the four
templates and their slots, the weekly schedule, volume targets and the progression-rule
reference. It seeds no workouts; history starts with the first session you log.

## What you can do

- **Today** — see the next workout in the rotation (sequence-based, not weekday-based), start it,
  or pick any specific day. Quick readiness check-in. Last-session recap.
- **Workout Logger** — per-exercise cards showing target sets, rep range, rest, progression rule,
  the template coaching note, **your last performance**, and the **deterministic next-set
  suggestion**. Log weight / reps / RIR / warmup vs working, optional notes; each set is saved as
  it is logged. A rest timer starts after each set (half length after a warm-up; it can be turned
  off in Settings). Finish closes the session and opens its summary.
- **Summary** (after finishing) — totals, per-exercise improved/matched/regressed vs last time,
  the suggestion for next time, rule-engine flags, and a one-tap **Coach Summary**.
- **History** — every logged exercise, with per-session best set / total reps / total volume,
  PR badges, and a volume sparkline.
- **Progress** — weekly hard sets by muscle vs the program's target ranges (low / in range / high),
  plus a bodyweight summary.
- **Settings / Backup** — units & increment settings, body metrics, JSON export/import, reset.

## How the program file maps to the app

| Program file | App |
| --- | --- |
| Exercise library | `exercises` table (33) |
| Workout templates | `workoutTemplates` (4) + `templateExercises` (33 slots) |
| Progression rules | logic in `src/engine/progression.ts` + `flags.ts`; text kept in `progressionRules` (4) |
| Slot alternatives | `alternativeExerciseIds` on a slot; the choice is a per-session swap |
| Volume targets | `volumeTargets` table (12) → the Progress dashboard |
| Weekly schedule | `weeklySchedule` table (7 days) |
| Deload and warm-up settings | `programMeta` |

Seed data is **generated** from the program file's `PROGRAM_DATA` block, so the split stays
editable/data-driven instead of hard-coded in components:

```bash
python3 scripts/gen_program.py   # rewrites src/db/seed.ts
```

## Architecture

```
src/
  types.ts            # domain model (one source of truth)
  db/                 # Dexie schema, generated seed, seed runner, repo (queries), JSON backup,
                      #   delete tombstones, rolling local snapshot
  engine/             # DETERMINISTIC training engine — the source of truth for all numbers
    stats.ts          #   per-session set statistics + est. 1RM
    comparison.ts     #   today vs last (reps / best set / volume / improved|matched|regressed)
    progression.ts    #   double / rep / conservative progression rules
    volume.ts         #   weekly hard sets by muscle vs targets
    flags.ts          #   rule-engine warnings (fatigue, pain note, volume, ready-to-progress)
    rotation.ts       #   sequence-based "next workout"; more than a week off restarts the cycle
    schedule.ts       #   weekly rhythm (lift / cardio / rest days) + the calendar month
    deload.ts         #   deload assessment (falling lifts, discomfort notes, low readiness)
    variants.ts       #   slot alternatives: carried forward, graded against their slot
    painNotes.ts      #   pain notes -> extra warm-up + stretches for affected lifts (never weights)
    activeSession.ts  #   which unfinished session counts as "in progress"
    analysis.ts       #   ties repo + engine into plan / session / history views
  sync/               # optional Supabase sync: debounced pushes, additive pulls, pull rules
  auth/               # login gate, shown only when Supabase is configured
  test/               # in-memory stand-in for the Dexie tables + row builders, for tests
  ai/                 # AI coach layer — explains engine facts, never invents numbers
    types.ts          #   CoachContext / CoachReport / CoachProvider
    coachContext.ts   #   builds the COMPACT context (never the whole DB)
    coachPrompts.ts   #   system+user prompts for a future real LLM
    coachService.ts   #   orchestrates context -> provider -> saved AiReport
    providers/        #   CoachProvider interface + MockCoachProvider
  screens/ components/ # mobile-first UI (React Router + Dexie live queries)
```

### Progression engine (deterministic, rule-based — no AI)

- **Double Progression** (compounds/machines): hold the weight until every working set reaches the
  top of the rep range, then suggest the smallest practical weight jump; otherwise "stay and add
  reps" using total reps as the comparison metric.
- **Rep Progression** (isolations): build clean reps toward the top of the range first, then a small
  load bump.
- **Conservative Progression** (heavy hinges/deadlifts): prefers "repeat weight"; only offers a small
  optional increase when sets topped out *with* reps in reserve and no fatigue/pain note.

### AI coach (skeleton, mock provider now)

The deterministic engine computes the facts first; the AI only summarizes them.

- The mock provider (`src/ai/providers/MockCoachProvider.ts`) writes a realistic summary purely from
  the engine-provided `CoachContext`. It never invents weights/reps.
- Only a small, structured `CoachContext` is built (`src/ai/coachContext.ts`) — never the whole DB.
- To add a real provider (OpenAI / Anthropic / local LLM / custom endpoint): implement
  `CoachProvider`, **POST the prompts to your own backend/serverless endpoint** that holds the API
  key, and register it in `coachService.ts`. **Do not put an API key in this frontend.** See the
  `TODO` comments in `providers/CoachProvider.ts` and `coachService.ts`.

## Cloud sync & accounts (Supabase, optional)

The app is local-first. Adding Supabase turns on accounts and a per-user cloud copy **without
changing the engine or the screens**. Dexie stays the working store and offline cache on each
device; once signed in, each device pushes its changes to Supabase and pulls what was pushed from
anywhere else.

**1. Create a Supabase project** (free tier) and, in the SQL Editor, run
[`supabase/schema.sql`](supabase/schema.sql). It creates a table for each entity the app syncs,
each shaped `(user_id, id, data jsonb, updated_at)` with **Row Level Security**
(`auth.uid() = user_id`) so a user can only ever read/write their own rows. (It also creates
`personal_notes` and `swap_groups`, left over from an earlier version: the app no longer has those
tables and nothing syncs to them.)

**2. Enable Email auth** in Supabase → Authentication → Providers → Email. (For the smoothest first
run you can turn off "Confirm email"; otherwise users confirm via email before first sign-in.)

**3. Set env vars** — copy `.env.example` to `.env.local` and fill in (Project Settings → API):

```
VITE_SUPABASE_URL=https://YOUR-PROJECT.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR-ANON-PUBLIC-KEY
```

Both are **public client values** (safe in the frontend; RLS is the security boundary). **Never**
put the `service_role` key in the app.

**Behavior once configured:**
- All app routes are protected behind a login/signup screen; sessions persist across refreshes.
- Each change writes through to Supabase (debounced); deletes propagate; **Settings → Sync now**
  forces a full reconcile.
- On first sign-in, any existing local (pre-account) data is **adopted** and pushed to your account
  rather than discarded. Signing in as a different user on the same device swaps to that user's data.
- Manual JSON **Export/Import** still works as an extra backup.
- Known MVP limit: conflict resolution is last-write-wins (single-device oriented).

## Deploy to Vercel

This is a static SPA (HashRouter), so deployment is just a static build.

1. Push the repo to GitHub and **Import** it in Vercel (framework auto-detected as Vite;
   [`vercel.json`](vercel.json) pins build `npm run build`, output `dist`, and SPA rewrites).
2. In Vercel → Project → **Settings → Environment Variables**, add `VITE_SUPABASE_URL` and
   `VITE_SUPABASE_ANON_KEY` (the same public values). Redeploy.
3. In Supabase → Authentication → URL Configuration, add your Vercel URL to the allowed redirect/site
   URLs.

The build succeeds with or without the env vars (no vars → local-only mode). On your iPhone, open
the deployed URL in Safari → **Add to Home Screen** for an installable, offline PWA.

## AI coach (already a clean placeholder)

The future-AI seam already exists and satisfies the "structured summaries, not raw state"
requirement — `src/ai/` (`types.ts`, `coachContext.ts`, `coachService.ts`,
`providers/MockCoachProvider.ts`). `coachContext.ts` builds a compact structured summary from the
deterministic engine; the provider only explains it. To add a real LLM later, implement
`CoachProvider`, route it through your own backend endpoint (see the `TODO`s), and register it in
`coachService.ts`. No API keys in the frontend.

## Notes

- **PWA**: `public/manifest.webmanifest` + `public/sw.js` + icons. The worker is registered in
  production builds only. When it installs it caches the app shell and the script and stylesheet
  the page loads, so the app opens offline after one online visit. It caches this app's own files
  only; cloud-sync requests always go to the network (see `docs/DECISIONS.md`).
- **Backups**: with no Supabase configured there is no cloud copy, so use Settings → Export JSON
  regularly; Import validates the file and restores in a single transaction (replace or merge).
- `npm audit` reports no known vulnerabilities (checked 2026-12-10, on Vite 8, Vitest 5 and
  React Router 7). That describes the advisory list on that day, so run it again rather than
  trust the date. The tooling sets the Node version: Vite 8 builds on Node 20.19+ or 22.12+,
  and Vitest 5 declares 22.12+, 24 or 26+ for the tests. `docs/DECISIONS.md` records why
  three major upgrades were needed and how the lockfile was made.
