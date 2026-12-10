import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDeloadAssessment } from "../deload";
import { seedProgramMeta } from "../../db/seed";
import { resetFakeDb, seed } from "../../test/fakeDexie";
import { exercise, resetBuilders, session, sets } from "../../test/builders";
import type { ReadinessLog, SetEntry, WorkoutSession } from "../../types";

// getDeloadAssessment reads its inputs through the query layer. These tests run
// it, and the real src/db/repo.ts, against an in-memory stand-in for the tables.
vi.mock("../../db/db", async () => {
  const { fakeDb } = await import("../../test/fakeDexie");
  return { db: fakeDb, REFERENCE_TABLES: [] };
});

const BENCH = exercise({ id: "bench", name: "Bench Press" });
const ROW = exercise({
  id: "row",
  name: "Barbell Row",
  primaryMuscles: ["back"],
  movementPattern: "Row/Pull",
});

// "Today" is 2026-06-15. Five weekly workouts lead up to the day before.
const DATES = ["2026-05-17", "2026-05-24", "2026-05-31", "2026-06-07", "2026-06-14"];

function finished(count: number): WorkoutSession[] {
  return DATES.slice(-count).map((date, i) => session(`s${i + 1}`, date));
}

/** One working set at 100 per workout, so a workout's volume is 100 x its reps. */
function log(workouts: WorkoutSession[], exerciseId: string, reps: number[]): SetEntry[] {
  return workouts.flatMap((workout, i) => sets(workout, exerciseId, [reps[i]], 100));
}

const STEADY = [10, 10, 10, 10];
const FALLING = [10, 10, 9, 8]; // down in each of the last two workouts

const NOTHING = { recommended: false, reasons: [], fatiguedLifts: [], prescription: null };

describe("getDeloadAssessment", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15, 12));
    resetFakeDb();
    resetBuilders();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("says nothing until four workouts are finished", async () => {
    const done = finished(3);
    const open = session("open", "2026-06-15", { endedAt: undefined });
    await seed({
      exercises: [BENCH, ROW],
      programMeta: [seedProgramMeta],
      workoutSessions: [...done, open],
      setEntries: [
        ...log(done, "bench", [10, 9, 8]),
        ...log(done, "row", [10, 9, 8]),
        ...sets(open, "bench", [5], 100, { notes: "shoulder hurts" }),
      ],
    });

    expect(await getDeloadAssessment()).toEqual(NOTHING);
  });

  it("recommends a deload when two lifts are down two workouts running", async () => {
    const done = finished(4);
    await seed({
      exercises: [BENCH, ROW],
      programMeta: [seedProgramMeta],
      workoutSessions: done,
      setEntries: [...log(done, "bench", FALLING), ...log(done, "row", FALLING)],
    });

    expect(await getDeloadAssessment()).toEqual({
      recommended: true,
      reasons: ["2 lifts down 2 sessions running (Bench Press, Barbell Row)"],
      fatiguedLifts: ["Bench Press", "Barbell Row"],
      prescription: "Cut working sets 30–50% for 1 week, keep movement patterns, avoid failure.",
    });
  });

  it("names a single falling lift without recommending anything", async () => {
    const done = finished(4);
    await seed({
      exercises: [BENCH, ROW],
      programMeta: [seedProgramMeta],
      workoutSessions: done,
      setEntries: [...log(done, "bench", FALLING), ...log(done, "row", STEADY)],
    });

    expect(await getDeloadAssessment()).toEqual({
      recommended: false,
      reasons: [],
      fatiguedLifts: ["Bench Press"],
      prescription: null,
    });
  });

  it("does not read a half-logged workout as a drop", async () => {
    const done = finished(4);
    const open = session("open", "2026-06-15", { endedAt: undefined });
    const dippedOnce = [10, 10, 10, 9];
    await seed({
      exercises: [BENCH, ROW],
      programMeta: [seedProgramMeta],
      workoutSessions: [...done, open],
      setEntries: [
        ...log(done, "bench", dippedOnce),
        ...log(done, "row", dippedOnce),
        // Counted as workouts, these would be a second drop in a row for both lifts.
        ...sets(open, "bench", [3], 100),
        ...sets(open, "row", [3], 100),
      ],
    });

    expect(await getDeloadAssessment()).toEqual(NOTHING);
  });

  describe("discomfort notes", () => {
    // Five finished workouts, s1 (oldest) to s5, one steady bench set in each.
    // A discomfort note goes on a set of `setNoteIn` and on the workout `workoutNoteIn`.
    async function seedNotes(setNoteIn: string, workoutNoteIn: string): Promise<void> {
      const done = finished(5).map((workout) =>
        workout.id === workoutNoteIn ? { ...workout, notes: "lower back felt sore all day" } : workout
      );
      await seed({
        exercises: [BENCH],
        programMeta: [seedProgramMeta],
        workoutSessions: done,
        setEntries: done.flatMap((workout) =>
          sets(workout, "bench", [10], 100, {
            notes: workout.id === setNoteIn ? "left knee hurts on the way up" : undefined,
          })
        ),
      });
    }

    it("recommends a deload when two of the last four workouts mention it", async () => {
      await seedNotes("s4", "s5");

      const result = await getDeloadAssessment();
      expect(result.recommended).toBe(true);
      expect(result.reasons).toEqual(["Discomfort noted in multiple recent sessions"]);
      expect(result.fatiguedLifts).toEqual([]);
    });

    it("ignores a note older than the last four workouts", async () => {
      await seedNotes("s1", "s5");

      expect(await getDeloadAssessment()).toEqual(NOTHING);
    });
  });

  describe("low readiness", () => {
    async function seedReadiness(readinessLogs: ReadinessLog[], benchReps = FALLING): Promise<void> {
      const done = finished(4);
      await seed({
        exercises: [BENCH, ROW],
        programMeta: [seedProgramMeta],
        workoutSessions: done,
        setEntries: [...log(done, "bench", benchReps), ...log(done, "row", STEADY)],
        readinessLogs,
      });
    }

    it("recommends a deload when two low days this week meet one falling lift", async () => {
      await seedReadiness([
        { id: "r1", date: "2026-06-14", sleep: 2 },
        // Seven days back still counts as this week.
        { id: "r2", date: "2026-06-08", soreness: 4 },
      ]);

      const result = await getDeloadAssessment();
      expect(result.recommended).toBe(true);
      expect(result.reasons).toEqual(["Low readiness alongside dropping performance"]);
      expect(result.fatiguedLifts).toEqual(["Bench Press"]);
    });

    it("counts days, not entries: a low day eight days back is too old", async () => {
      await seedReadiness([
        { id: "r1", date: "2026-06-14", energy: 1 },
        { id: "r2", date: "2026-06-07", sleep: 1 },
      ]);

      expect((await getDeloadAssessment()).recommended).toBe(false);
    });

    it("does not recommend a deload on low readiness alone", async () => {
      await seedReadiness(
        [
          { id: "r1", date: "2026-06-14", sleep: 1 },
          { id: "r2", date: "2026-06-13", energy: 1 },
          { id: "r3", date: "2026-06-12", soreness: 5 },
        ],
        STEADY
      );

      expect(await getDeloadAssessment()).toEqual(NOTHING);
    });

    it("treats an entry with no scores as a normal day", async () => {
      await seedReadiness([
        { id: "r1", date: "2026-06-14", sleep: 2 },
        { id: "r2", date: "2026-06-13", notes: "slept fine" },
        { id: "r3", date: "2026-06-12", sleep: 3, energy: 3, soreness: 3 },
      ]);

      expect((await getDeloadAssessment()).recommended).toBe(false);
    });
  });

  it("recommends without a prescription when the program has no deload settings", async () => {
    const done = finished(4);
    await seed({
      exercises: [BENCH, ROW],
      workoutSessions: done,
      setEntries: [...log(done, "bench", FALLING), ...log(done, "row", FALLING)],
    });

    const result = await getDeloadAssessment();
    expect(result.recommended).toBe(true);
    expect(result.prescription).toBeNull();
  });
});
