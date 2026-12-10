import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  analyzeSession,
  getExerciseHistoryWithPRs,
  getUpcomingPlan,
  loadActivePainAreas,
} from "../analysis";
import type { ActivePainArea } from "../painNotes";
import { resetFakeDb, seed } from "../../test/fakeDexie";
import { exercise, resetBuilders, session, sets, slot, template } from "../../test/builders";

// analysis.ts turns stored workouts into the plan, the post-workout summary and
// the history screen. These tests run it, and the real src/db/repo.ts, against
// an in-memory stand-in for the tables.
vi.mock("../../db/db", async () => {
  const { fakeDb } = await import("../../test/fakeDexie");
  return { db: fakeDb, REFERENCE_TABLES: [] };
});

const BENCH = exercise({ id: "bench", name: "Bench Press" });
const ROW = exercise({
  id: "row",
  name: "Chest-Supported Row",
  primaryMuscles: ["back", "lats"],
  secondaryMuscles: ["rear delts", "biceps"],
  movementPattern: "Row/Pull",
});
const PEC_DECK = exercise({
  id: "pec-deck",
  name: "Pec Deck",
  type: "isolation",
  movementPattern: "Isolation/Core",
  defaultRepMin: 12,
  defaultRepMax: 20,
  progressionRule: "Rep Progression",
});
const CABLE_FLY = exercise({ ...PEC_DECK, id: "cable-fly", name: "Cable Fly" });
// In the library, but in no slot of Upper A.
const CURL = exercise({
  id: "curl",
  name: "Incline Dumbbell Curl",
  type: "isolation",
  primaryMuscles: ["biceps"],
  movementPattern: "Isolation/Core",
  defaultRepMin: 10,
  defaultRepMax: 15,
  progressionRule: "Rep Progression",
});

const UPPER_A = template();
const PROGRAM = {
  exercises: [BENCH, ROW, PEC_DECK, CABLE_FLY, CURL],
  workoutTemplates: [UPPER_A],
  templateExercises: [
    slot({ id: "upper-a:1", exerciseId: "bench", order: 1, isMainLift: true }),
    slot({ id: "upper-a:2", exerciseId: "row", order: 2, targetSets: 3, repMin: 8, repMax: 12 }),
    slot({
      id: "upper-a:3",
      exerciseId: "pec-deck",
      order: 3,
      repMin: 10,
      repMax: 15,
      progressionRule: "Rep Progression",
      exerciseType: "isolation",
      alternativeExerciseIds: ["cable-fly"],
    }),
  ],
};

// A note the pain-note parser places in the left shoulder (see painNotes.test.ts).
const SHOULDER_NOTE = "left shoulder pinch on incline";

beforeEach(() => {
  resetFakeDb();
  resetBuilders();
});

describe("analyzeSession", () => {
  it("returns null for a workout that does not exist", async () => {
    await seed(PROGRAM);

    expect(await analyzeSession("missing")).toBeNull();
  });

  it("compares each lift with last time, grades it against its slot and totals the working sets", async () => {
    const before = session("before", "2026-06-08");
    const today = session("today", "2026-06-15", { endedAt: "2026-06-15T18:02:40.000Z" });
    await seed({
      ...PROGRAM,
      workoutSessions: [before, today],
      setEntries: [
        ...sets(before, "bench", [9, 9, 9, 9], 100),
        ...sets(today, "bench", [10], 45, { isWarmup: true }),
        ...sets(today, "bench", [10, 10, 10, 10], 100),
        ...sets(today, "row", [10, 10, 10], 80),
      ],
    });

    const analysis = await analyzeSession("today");

    expect(analysis?.template?.name).toBe("Upper A");
    expect(analysis?.exercises.map((e) => e.exerciseId)).toEqual(["bench", "row"]);
    const [bench, row] = analysis!.exercises;
    expect(bench.comparison).toMatchObject({
      trend: "improved",
      deltaTotalReps: 4,
      deltaTotalVolume: 400,
    });
    // Four sets of ten fills the slot's 4 x 6-10, so the next step is more weight.
    expect(bench.suggestion).toMatchObject({
      kind: "increase-weight",
      suggestedWeight: 105,
      readyToProgress: true,
    });
    expect(row.comparison.trend).toBe("new");
    expect(row.suggestion).toMatchObject({
      kind: "add-reps",
      suggestedWeight: 80,
      targetRepLow: 8,
      targetRepHigh: 12,
    });
    // The warm-up set is in neither the comparison nor the totals.
    expect(analysis!.totals).toEqual({
      workingSets: 7,
      totalReps: 70,
      totalVolume: 6400,
      durationMin: 63,
    });
    expect(analysis!.flags).toEqual([
      expect.objectContaining({ kind: "ready-to-progress", ref: "bench", refLabel: "Bench Press" }),
    ]);
  });

  it("grades a swapped-in lift against the slot it filled", async () => {
    // The row machine was taken, so curls went into the row slot (3 x 8-12).
    const today = session("today", "2026-06-15", { swaps: { "upper-a:2": "curl" } });
    await seed({
      ...PROGRAM,
      workoutSessions: [today],
      setEntries: sets(today, "curl", [12, 12, 12], 20),
    });

    const analysis = await analyzeSession("today");

    // Twelve tops the slot's range. It would not top the curl's own 10-15.
    expect(analysis!.exercises[0].suggestion).toMatchObject({
      exerciseId: "curl",
      rule: "Rep Progression",
      kind: "small-increase",
      targetRepLow: 8,
      targetRepHigh: 12,
      readyToProgress: true,
    });
  });

  it("grades a declared alternative against its slot", async () => {
    const today = session("today", "2026-06-15", { swaps: { "upper-a:3": "cable-fly" } });
    await seed({
      ...PROGRAM,
      workoutSessions: [today],
      setEntries: sets(today, "cable-fly", [15, 15, 15, 15], 30),
    });

    const analysis = await analyzeSession("today");

    // The slot asks for 4 x 10-15. Cable Fly's own default range is 12-20.
    expect(analysis!.exercises[0].suggestion).toMatchObject({
      exerciseId: "cable-fly",
      kind: "small-increase",
      suggestedWeight: 35,
      targetRepLow: 10,
      targetRepHigh: 15,
    });
  });

  it("falls back to three sets of the lift's own range when no slot holds it", async () => {
    const today = session("today", "2026-06-15");
    const orphaned = session("orphaned", "2026-06-14", { templateId: "deleted-template" });
    await seed({
      ...PROGRAM,
      workoutSessions: [today, orphaned],
      setEntries: [
        ...sets(today, "curl", [15, 15, 15], 20),
        ...sets(orphaned, "bench", [10, 10, 10], 100),
      ],
    });

    const extra = await analyzeSession("today");
    expect(extra!.exercises[0].suggestion).toMatchObject({
      kind: "small-increase",
      targetRepLow: 10,
      targetRepHigh: 15,
      readyToProgress: true,
    });

    // A workout whose template no longer exists is still analysed.
    const lost = await analyzeSession("orphaned");
    expect(lost!.template).toBeNull();
    expect(lost!.exercises[0].suggestion).toMatchObject({
      kind: "increase-weight",
      targetRepLow: 6,
      targetRepHigh: 10,
    });
  });

  it("puts a noted pain area first and ready-to-progress last", async () => {
    const today = session("today", "2026-06-15");
    const bench = sets(today, "bench", [10, 10, 10, 10], 100);
    bench[1].notes = SHOULDER_NOTE;
    await seed({ ...PROGRAM, workoutSessions: [today], setEntries: bench });

    const flags = (await analyzeSession("today"))!.flags;

    expect(flags.map((f) => [f.kind, f.ref])).toEqual([
      ["pain-note", "shoulder"],
      ["pain-note", "bench"],
      ["ready-to-progress", "bench"],
    ]);
    expect(flags[0].refLabel).toBe("left shoulder");
    expect(flags[0].message).toMatch(/^Left shoulder: you noted pain here\./);
  });

  it("raises the area flag from a readiness note logged the same day", async () => {
    const today = session("today", "2026-06-15");
    await seed({
      ...PROGRAM,
      workoutSessions: [today],
      setEntries: sets(today, "row", [10, 10, 10], 80),
      readinessLogs: [
        { id: "r1", date: "2026-06-15", notes: SHOULDER_NOTE },
        { id: "r2", date: "2026-06-14", notes: "right knee hurts" },
      ],
    });

    const flags = (await analyzeSession("today"))!.flags;

    expect(flags.map((f) => [f.kind, f.ref])).toEqual([["pain-note", "shoulder"]]);
  });

  it("flags a lift that has dropped two workouts running", async () => {
    const first = session("first", "2026-06-01");
    const second = session("second", "2026-06-08");
    const today = session("today", "2026-06-15");
    await seed({
      ...PROGRAM,
      workoutSessions: [first, second, today],
      setEntries: [
        ...sets(first, "bench", [10], 100),
        ...sets(second, "bench", [9], 100),
        ...sets(today, "bench", [8], 100),
      ],
    });

    const flags = (await analyzeSession("today"))!.flags;

    expect(flags).toEqual([expect.objectContaining({ kind: "fatigue", ref: "bench" })]);
  });

  it("gives no duration while a workout is open, and never a negative one", async () => {
    const open = session("open", "2026-06-15", { endedAt: undefined });
    // Ended before it started: the device clock moved back mid-workout.
    const skewed = session("skewed", "2026-06-14", { endedAt: "2026-06-14T16:30:00.000Z" });
    await seed({
      ...PROGRAM,
      workoutSessions: [open, skewed],
      setEntries: [...sets(open, "bench", [10], 100), ...sets(skewed, "bench", [10], 100)],
    });

    expect((await analyzeSession("open"))!.totals.durationMin).toBeNull();
    expect((await analyzeSession("skewed"))!.totals.durationMin).toBe(0);
  });
});

describe("getUpcomingPlan", () => {
  it("plans each slot from the last workout other than the one being worked on", async () => {
    const before = session("before", "2026-06-08");
    // Finished, then reopened for editing: it must not be its own baseline.
    const current = session("current", "2026-06-15");
    await seed({
      ...PROGRAM,
      workoutSessions: [before, current],
      setEntries: [
        ...sets(before, "bench", [10, 10, 10, 10], 100),
        ...sets(before, "pec-deck", [12, 12, 12, 12], 50),
        ...sets(current, "bench", [5], 105),
      ],
    });

    const plan = await getUpcomingPlan(UPPER_A, "current");

    expect(plan.items.map((i) => i.exercise.id)).toEqual(["bench", "row", "pec-deck"]);
    const [bench, row, fly] = plan.items;
    expect(bench.previousSets?.map((s) => s.sessionId)).toEqual([
      "before",
      "before",
      "before",
      "before",
    ]);
    expect(bench.previousStats?.totalReps).toBe(40);
    expect(bench.suggestion).toMatchObject({ kind: "increase-weight", suggestedWeight: 105 });
    // Never logged: nothing to compare with yet.
    expect(row.previousSets).toBeNull();
    expect(row.previousStats).toBeNull();
    expect(row.suggestion.kind).toBe("establish");
    // Only a slot that declares alternatives offers a variant toggle.
    expect(bench.variants).toEqual([]);
    expect(fly.variants.map((e) => e.id)).toEqual(["pec-deck", "cable-fly"]);
    expect(plan.items.every((i) => i.swappedFrom === null && i.painLabels.length === 0)).toBe(true);
    expect(plan.pain).toEqual([]);
  });

  it("gives a swapped slot the substitute's history and the slot's prescription", async () => {
    const before = session("before", "2026-06-08");
    await seed({
      ...PROGRAM,
      workoutSessions: [before],
      setEntries: [
        ...sets(before, "pec-deck", [12, 12, 12, 12], 50),
        ...sets(before, "cable-fly", [15, 15, 15, 15], 30),
      ],
    });

    const plan = await getUpcomingPlan(UPPER_A, undefined, { "upper-a:3": "cable-fly" });

    const fly = plan.items[2];
    expect(fly.exercise.id).toBe("cable-fly");
    expect(fly.swappedFrom?.id).toBe("pec-deck");
    expect(fly.templateExercise).toMatchObject({
      id: "upper-a:3",
      exerciseId: "cable-fly",
      targetSets: 4,
      repMin: 10,
      repMax: 15,
    });
    expect(fly.previousSets?.every((s) => s.exerciseId === "cable-fly")).toBe(true);
    expect(fly.suggestion).toMatchObject({ kind: "small-increase", suggestedWeight: 35 });
    expect(fly.variants.map((e) => e.id)).toEqual(["pec-deck", "cable-fly"]);
  });

  it("ignores a swap to an exercise that is not in the library", async () => {
    await seed(PROGRAM);

    const plan = await getUpcomingPlan(UPPER_A, undefined, { "upper-a:1": "not-in-the-library" });

    expect(plan.items[0].exercise.id).toBe("bench");
    expect(plan.items[0].swappedFrom).toBeNull();
  });

  it("labels the lifts a recent pain note affects", async () => {
    const shoulder: ActivePainArea = {
      area: "shoulder",
      label: "left shoulder",
      lastNoted: "2026-06-08",
      quote: SHOULDER_NOTE,
      cleanSessionsSince: 0,
    };
    await seed(PROGRAM);

    const plan = await getUpcomingPlan(UPPER_A, undefined, undefined, [shoulder]);

    // Presses and flies load the shoulder; a chest-supported row is left alone.
    expect(plan.pain).toHaveLength(1);
    expect(plan.pain[0].affected.map((e) => e.id)).toEqual(["bench", "pec-deck"]);
    expect(plan.items.map((i) => i.painLabels)).toEqual([["left shoulder"], [], ["left shoulder"]]);
  });
});

describe("loadActivePainAreas", () => {
  const TODAY = "2026-06-15";

  async function seedNotedWorkout(date: string, endedAt?: string): Promise<void> {
    const workout = session("noted", date, { endedAt });
    const logged = sets(workout, "bench", [10, 10, 10], 100);
    logged[2].notes = SHOULDER_NOTE;
    await seed({ ...PROGRAM, workoutSessions: [workout], setEntries: logged });
  }

  it("returns an area noted in a finished workout", async () => {
    await seedNotedWorkout("2026-06-08", "2026-06-08T18:00:00.000Z");

    expect(await loadActivePainAreas(TODAY)).toEqual([
      {
        area: "shoulder",
        label: "left shoulder",
        lastNoted: "2026-06-08",
        quote: SHOULDER_NOTE,
        cleanSessionsSince: 0,
      },
    ]);
  });

  it("leaves out the notes of a workout still in progress", async () => {
    await seedNotedWorkout(TODAY, undefined);

    expect(await loadActivePainAreas(TODAY)).toEqual([]);
  });

  it("keeps a note for fourteen days and no longer", async () => {
    await seedNotedWorkout("2026-06-01", "2026-06-01T18:00:00.000Z");
    expect(await loadActivePainAreas(TODAY)).toHaveLength(1);

    resetFakeDb();
    await seedNotedWorkout("2026-05-31", "2026-05-31T18:00:00.000Z");
    expect(await loadActivePainAreas(TODAY)).toEqual([]);
  });

  it("counts a readiness note", async () => {
    await seed({
      ...PROGRAM,
      readinessLogs: [{ id: "r1", date: "2026-06-10", notes: SHOULDER_NOTE }],
    });

    expect(await loadActivePainAreas(TODAY)).toMatchObject([
      { area: "shoulder", lastNoted: "2026-06-10" },
    ]);
  });

  it("clears an area after two later workouts train it without a note", async () => {
    const noted = session("noted", "2026-06-05");
    const next = session("next", "2026-06-08");
    const last = session("last", "2026-06-11");
    await seed({
      ...PROGRAM,
      workoutSessions: [noted, next, last],
      setEntries: [
        ...sets(noted, "bench", [10], 100, { notes: SHOULDER_NOTE }),
        ...sets(next, "bench", [10], 100),
        ...sets(last, "bench", [10], 100),
      ],
    });

    expect(await loadActivePainAreas(TODAY)).toEqual([]);
  });

  it("does not count a later workout where the lift was only warmed up", async () => {
    const noted = session("noted", "2026-06-05");
    const next = session("next", "2026-06-08");
    const last = session("last", "2026-06-11");
    await seed({
      ...PROGRAM,
      workoutSessions: [noted, next, last],
      setEntries: [
        ...sets(noted, "bench", [10], 100, { notes: SHOULDER_NOTE }),
        ...sets(next, "bench", [10], 45, { isWarmup: true }),
        ...sets(next, "row", [10], 80),
        ...sets(last, "bench", [10], 45, { isWarmup: true }),
        ...sets(last, "row", [10], 80),
      ],
    });

    expect(await loadActivePainAreas(TODAY)).toMatchObject([
      { area: "shoulder", cleanSessionsSince: 0 },
    ]);
  });
});

describe("getExerciseHistoryWithPRs", () => {
  it("returns null for an exercise that is not in the library", async () => {
    await seed(PROGRAM);

    expect(await getExerciseHistoryWithPRs("not-in-the-library")).toBeNull();
  });

  it("lists workouts newest first and marks each new best as a record", async () => {
    const one = session("one", "2026-06-01");
    const two = session("two", "2026-06-08");
    const three = session("three", "2026-06-15");
    const four = session("four", "2026-06-22");
    await seed({
      ...PROGRAM,
      workoutSessions: [one, two, three, four],
      setEntries: [
        ...sets(one, "bench", [8, 8], 100), // volume 1600
        ...sets(two, "bench", [8, 7], 105), // heavier, but volume 1575
        ...sets(three, "bench", [8, 8], 105), // same weight, volume 1680
        ...sets(four, "bench", [8, 8], 105), // equals every best: no record
      ],
    });

    const history = await getExerciseHistoryWithPRs("bench");

    expect(history?.exercise.name).toBe("Bench Press");
    expect(
      history?.entries.map((e) => ({
        workout: e.session.id,
        trend: e.trendVsPrev,
        weightPR: e.isWeightPR,
        volumePR: e.isVolumePR,
        est1rmPR: e.isEst1rmPR,
      }))
    ).toEqual([
      { workout: "four", trend: "matched", weightPR: false, volumePR: false, est1rmPR: false },
      { workout: "three", trend: "improved", weightPR: false, volumePR: true, est1rmPR: false },
      { workout: "two", trend: "regressed", weightPR: true, volumePR: false, est1rmPR: true },
      { workout: "one", trend: "new", weightPR: true, volumePR: true, est1rmPR: true },
    ]);
  });

  it("reads progress on a bodyweight lift from its reps", async () => {
    const pullUp = exercise({
      id: "pull-up",
      name: "Pull-Up",
      primaryMuscles: ["lats"],
      movementPattern: "Row/Pull",
    });
    const one = session("one", "2026-06-01");
    const two = session("two", "2026-06-08");
    const three = session("three", "2026-06-15");
    await seed({
      exercises: [pullUp],
      workoutSessions: [one, two, three],
      setEntries: [
        ...sets(one, "pull-up", [8, 8], 0),
        ...sets(two, "pull-up", [9, 8], 0),
        ...sets(three, "pull-up", [9, 8], 0),
      ],
    });

    const history = await getExerciseHistoryWithPRs("pull-up");

    // Volume is zero throughout, so the trend falls through to total reps.
    expect(history?.entries.map((e) => e.trendVsPrev)).toEqual(["matched", "improved", "new"]);
  });

  it("leaves out a workout still in progress", async () => {
    const done = session("done", "2026-06-08");
    const open = session("open", "2026-06-15", { endedAt: undefined });
    await seed({
      ...PROGRAM,
      workoutSessions: [done, open],
      setEntries: [...sets(done, "bench", [8, 8], 100), ...sets(open, "bench", [8], 120)],
    });

    const history = await getExerciseHistoryWithPRs("bench");

    expect(history?.entries.map((e) => e.session.id)).toEqual(["done"]);
  });
});
