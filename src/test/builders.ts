import type {
  Exercise,
  SetEntry,
  TemplateExercise,
  WorkoutSession,
  WorkoutTemplate,
} from "../types";

// Row builders for tests that seed the in-memory database (see fakeDexie.ts).
// Each takes the fields a test cares about and fills in the rest.

export function exercise(over: Partial<Exercise> & Pick<Exercise, "id" | "name">): Exercise {
  return {
    type: "compound",
    primaryMuscles: ["chest"],
    secondaryMuscles: [],
    volumeMuscles: ["chest"],
    secondaryVolumeMuscles: [],
    movementPattern: "Press",
    defaultRepMin: 6,
    defaultRepMax: 10,
    perSide: false,
    defaultRestMin: 120,
    defaultRestMax: 180,
    rirTarget: "1-2",
    defaultWarmupSets: 2,
    progressionRule: "Double Progression",
    ...over,
  };
}

/** A template slot. Its id is `${templateId}:${order}`, as in the seeded program. */
export function slot(
  over: Partial<TemplateExercise> & Pick<TemplateExercise, "id" | "exerciseId" | "order">
): TemplateExercise {
  return {
    templateId: over.id.split(":")[0],
    targetSets: 4,
    repMin: 6,
    repMax: 10,
    perSide: false,
    restMin: 120,
    restMax: 180,
    rirTarget: "1-2",
    warmupSets: 2,
    countsTowardVolume: true,
    progressionRule: "Double Progression",
    exerciseType: "compound",
    isMainLift: false,
    ...over,
  };
}

export function template(over: Partial<WorkoutTemplate> = {}): WorkoutTemplate {
  return {
    id: "upper-a",
    name: "Upper A",
    type: "Upper",
    sequenceOrder: 1,
    color: "#000000",
    estMinMinutes: 60,
    estMaxMinutes: 75,
    ...over,
  };
}

/**
 * A finished workout on `date`, 17:00 to 18:00 UTC. Pass `{ endedAt: undefined }`
 * for one still in progress.
 */
export function session(
  id: string,
  date: string,
  over: Partial<WorkoutSession> = {}
): WorkoutSession {
  return {
    id,
    templateId: "upper-a",
    date,
    startedAt: `${date}T17:00:00.000Z`,
    endedAt: `${date}T18:00:00.000Z`,
    ...over,
  };
}

let logged = 0;

/** Start set ids and timestamps over. Call it before each test. */
export function resetBuilders(): void {
  logged = 0;
}

/**
 * One set per entry of `reps`, all at `weight`, logged in order after every set
 * built so far in this test. `over` applies to each of them.
 */
export function sets(
  workout: WorkoutSession,
  exerciseId: string,
  reps: number[],
  weight: number,
  over: Partial<SetEntry> = {}
): SetEntry[] {
  return reps.map((count, index) => {
    logged += 1;
    const minute = String(Math.floor(logged / 60)).padStart(2, "0");
    const second = String(logged % 60).padStart(2, "0");
    return {
      id: `set-${String(logged).padStart(4, "0")}`,
      sessionId: workout.id,
      exerciseId,
      setNumber: index + 1,
      weight,
      reps: count,
      isWarmup: false,
      createdAt: `${workout.date}T17:${minute}:${second}.000Z`,
      ...over,
    };
  });
}
