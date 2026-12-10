# Decisions

Recorded choices that are not obvious from the code. Contradicting one is a finding.

## 2026-09-16 — Deletes converge per device, not through the cloud

Deleted rows are carried by local tombstones (`src/db/tombstones.ts`), kept 90 days: no push
uploads a tombstoned row, no pull restores one, and a pull that finds one back in the cloud
deletes it again (commit 2b8a873).

- **Rejected: a cloud deletion log (new Supabase table).** Needs a schema change the user has
  to apply by hand; the fix had to work on the deployed schema.
- **Rejected: soft-delete markers in the existing tables.** A stale device's startup full push
  overwrites the marker with its live copy, so the row comes back anyway.
- **Accepted limit:** a device that never saw the delete re-uploads the row until it is deleted
  there too; the deleting device quietly re-deletes it on each pull.

## 2026-09-16 — Empty sessions from earlier days are never auto-deleted

An unfinished session dated before today with no sets does not count as in progress
(`src/engine/activeSession.ts`); it stays on the calendar and is discarded by hand.

- **Rejected: deleting it at boot or when a workout starts.** Its sets may not have synced
  down yet — an earlier repair that deleted "empty" sessions destroyed real history that way.

## 2026-09-16 — Splitting a combined exercise keeps its id

"Pec Deck or Cable Fly" became Pec Deck + Cable Fly by pinning the existing ids in the program
file (`id`, `alternatives`), so history maps by slot (Upper A → Pec Deck, Upper B → Cable
Fly), no logged set is rewritten, and `SEED_VERSION` does not change (commit 4fd2b66).

- **Rejected: start both fresh** (history stranded under a retired name, needs a retired flag).
- **Rejected: move all past sets to one variant** (rewrites synced log data).
- User's choice. Apply the same pattern to later splits, asking which variant each slot's
  history mostly was.

## 2026-09-16 — Pain notes change prep, never weights

A pain note on a body area adds one warm-up set to lifts that load it and a stretch list,
until 2 later sessions train the area without a new note, or 14 days (commit 99c45fa).

- **Rejected: holding load on affected lifts** — user chose warm-ups and stretches only.
- **Rejected: "next workout only" and "until marked resolved"** — user chose the
  2-session / 14-day rule (no new synced state).

## 2026-09-17 — What a pain note counts as

Negated or resolved pain doesn't count: "not painful", "isn't sore", "no longer hurts",
"pain has resolved / is gone / healed / cleared up" (commit 033e4d9).

- **Still counts, deliberately:** "went away after warm-up" (the extra warm-up set is
  for exactly that), "almost gone", "hasn't gone away".
- **Accepted limit:** notes split into clauses on punctuation and "but", so "shoulder
  isn't sore and elbow hurts" flags both areas.
- **Rejected: splitting on "and"** — breaks "left elbow and right wrist sore", where one
  symptom covers both areas.

## 2026-09-17 — Sets don't record their slot; the Summary infers it

A finished session grades each exercise against the slot it was logged under: the
session's current swaps first, then each slot's declared alternatives, so a variant
toggled back after logging keeps its slot (commits decaf94, 9ddd73e).

- **Accepted limit:** an exercise used in two slots of one workout is graded once,
  against the first slot.
- **Accepted limit:** a declared alternative swapped into a different slot from the swap
  sheet, logged, then reverted is graded against the slot that declares it.
- **Rejected: storing the slot on each set** — changes the logged data format.

## 2026-09-17 — Multi-account races on one device are accepted

The app has one user. Deletes and re-uploads stay with the account that owns the local
cache through an ordinary sign-out and sign-in (commits 736e75a, 46a4c59). These
account-switch races are left open (Codex crosscheck, 2026-09-17):

- **Accepted limit:** a sync loop still running through a sign-out and another account's
  sign-in sends its remaining requests as the new account.
- **Accepted limit:** a first sync that fails before it finishes records no owner, so
  the next account to sign in adopts that local cache.
- **Accepted limit:** a row re-created while its delete is in flight across a switch can
  be lost from the first account's cloud; it survives in the snapshot taken at the next
  sign-in.
- **Rejected for now:** writing the owner key right after the account check, and stopping
  every sync loop when the account changes — wider sync changes for cases one user
  doesn't hit.

## 2026-12-10 — The service worker caches this app's own files, nothing else

`public/sw.js` handles same-origin GETs and leaves every other request to the network. A
navigation goes to the network and falls back to the kept page when that fails; any other
file is answered from the cache, and fetched and kept the first time it is asked for. When
the worker installs it stores the shell and the script and stylesheet the built page
loads, so one online visit is enough to open offline. When it activates it deletes any
other-origin answers an earlier version stored.

- **A page becomes the offline copy only after its files are stored.** At install and on
  every online visit the worker stores the script and stylesheet a fetched page names, then
  the page. If one of them cannot be fetched, the page already kept stays, with its own
  files. Before this the page was replaced first: after a deploy, one failed bundle fetch
  left an installed app that had opened offline with a page it could not run (Codex
  crosscheck, 2026-12-03; the worker at `4fa1613` did the same through both paths).
- **"OK" is not proof of a file.** `vercel.json` rewrites every path with no file behind it
  to `/index.html`, so a missing file is answered with the page, status 200. The worker
  keeps a file (a bundle, the manifest, the icon) only if the answer is not HTML, and a
  page only if it is, so the fallback is never stored under a file's name and a file opened
  in its own tab never becomes the shell.
- **The newest entry wins, and the worker deletes no entry for one of its own files.** A
  URL can have more than one entry: they differ by a header that `Vary` names, and a page's
  own request and the worker's do not send the same ones. The earlier worker also kept
  anything that came back "ok", so an older entry can be the fallback page under a bundle's
  name. Every lookup takes the last entry stored under the URL (`matchAll` with
  `ignoreVary`), so a stale one is never chosen and never has to be removed. Storing is a
  single `cache.put`, which reads the whole body before it changes anything. A file that
  worked therefore always has a copy: while it is being replaced, when a download breaks
  off, and when a write fails. This rests on entries coming back in the order they were
  stored, which the Cache specification states. (Activation still drops a whole cache left
  under another name. The name has not changed since the first version, so there is none
  to drop; if it ever changes, install fills the new cache before the old one goes.)
- **Rejected: keeping exactly one entry per file.** Two ways were built and withdrawn
  (Codex follow-ups, 2026-12-03 and 2026-12-06). Deleting the old entries first: a download
  can break off after its headers arrive, so two overlapping visits after a deploy could
  end with the new page kept and its bundle gone, and a failed install could delete a
  manifest that worked. Storing first and then clearing duplicates: the clean-up had to
  delete every entry, the new one included, before storing again, which left the name
  empty for a moment and for good if that second write failed. Not deleting entries at all
  has neither problem. The price is that stale entries stay in the cache.
- **Checked in a Chromium browser** on local-only builds, against `vite preview` (which answers
  `Vary: Origin`) and against a server that gzips every answer: a first visit stores the
  whole bundle; a cache deliberately left with the page under the bundle's and the
  manifest's names serves the real files after the worker installs; and the app opens with
  the server stopped, before and after a simulated deploy. Chromium keeps one entry per
  URL, so the several-entries case is covered by the tests' cache, not by this check.

- **Why same-origin only:** the earlier worker answered every GET cache-first, whatever the
  origin. A cloud-sync pull asks Supabase for the same URL every time, so it could be handed
  the first answer from then on. Reproduced in Chromium against a stand-in API that counts
  its requests: three reads through the worker returned the same number, even with a new
  `Authorization` header and `cache: "no-store"`; without the worker they counted up.
  Whether a live pull was ever answered this way depends on the `Vary` header Supabase
  sends, which was not checked.
- **Why assets are matched on the URL alone (`ignoreVary`):** Vite loads the bundle with
  `crossorigin`. Against a host that answers `Vary: Origin` (`vite preview` does), a strict
  lookup missed the entry stored at install, and the shell opened offline with nothing to
  run. Seen in Chromium, then pinned in `src/__tests__/serviceWorker.test.ts`.
- **Rejected: Workbox or vite-plugin-pwa.** A build-time precache list does the same job
  with a new dependency and a worker that changes on every deploy. Reading the hashed file
  names out of the page it has just fetched keeps the worker a static file.
- **Accepted limit:** a file is cached the first time it is asked for and kept. The page
  is refreshed from the network on every online navigation and the bundle follows it, but
  the manifest and icons are only fetched again when the worker itself changes, and the
  bundles of earlier builds are never removed from the cache.
- **Accepted limit:** when a deploy's bundle cannot be fetched, the visitor who is online
  still gets the new page as the network sent it, and it does not run. The worker protects
  the offline copy; it does not put the old page in front of a new one.
