import { describe, it, expect } from "vitest";
import {
  renderContextPrefix,
  renderRecentTrainingMessage,
  lastShownNotes,
  notesInView,
} from "../context";
import { routeLabel } from "@/lib/route-label";

describe("routeLabel", () => {
  it("maps known routes to friendly labels", () => {
    expect(routeLabel("/today")).toMatch(/Today/);
    expect(routeLabel("/training")).toMatch(/Training/);
    expect(routeLabel("/plans")).toMatch(/Plans/);
    expect(routeLabel("/settings")).toMatch(/Settings/);
  });
  it("returns null for unknown / missing routes", () => {
    expect(routeLabel(undefined)).toBeNull();
    expect(routeLabel("/some/random/path")).toBeNull();
  });
  it("labels plan detail routes with the plan id", () => {
    expect(routeLabel("/plans/3f2c4a91-aa11-4cb1-9f2d-12345678abcd")).toBe(
      "Plan detail (plan id: 3f2c4a91-aa11-4cb1-9f2d-12345678abcd)"
    );
  });
  it("labels plan workout drill-in routes with id and date", () => {
    expect(routeLabel("/plans/3f2c4a91-aa11-4cb1-9f2d-12345678abcd/2026-05-04")).toBe(
      "Workout detail (plan id: 3f2c4a91-aa11-4cb1-9f2d-12345678abcd, date: 2026-05-04)"
    );
  });
  it("still labels static routes", () => {
    expect(routeLabel("/today")).toBe("Today view");
  });
});

describe("renderContextPrefix", () => {
  it("includes date, units, active plan, notes, and from-route", () => {
    const out = renderContextPrefix({
      today: "2026-04-26",
      units: "mi",
      activePlan: { title: "Boston Build", weeks_left: 8, workout_count: 84, completed: 46 },
      coachNotes: "Goal: sub-3:05 Boston. No injuries.",
      fromLabel: "Today view",
    });
    expect(out).toContain("2026-04-26");
    expect(out).toContain("mi");
    expect(out).toContain("Boston Build");
    expect(out).toContain("General coach notes:");
    expect(out).toContain("Goal: sub-3:05 Boston");
    expect(out).toContain("Today view");
  });

  it("omits sections that are empty", () => {
    const out = renderContextPrefix({
      today: "2026-04-26",
      units: "km",
      activePlan: null,
      coachNotes: "",
      fromLabel: null,
    });
    expect(out).not.toContain("Active plan:");
    expect(out).not.toContain("coach notes:");
    expect(out).not.toContain("opened coach from:");
  });
});

describe("notes in the context block", () => {
  const base = {
    today: "2026-11-25",
    units: "mi" as const,
    activePlan: null,
    fromLabel: null,
  };
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

  it("writes notes out in full, inside tags, when they aren't in view", () => {
    const out = renderContextPrefix({
      ...base,
      coachNotes: "Prefers mornings.",
      planCoachNotes: "Goal: sub-1:10 half.",
    });
    expect(out).toContain("General coach notes:\n<general_coach_notes>\nPrefers mornings.\n</general_coach_notes>");
    expect(out).toContain("Plan notes (this plan only):\n<plan_notes>\nGoal: sub-1:10 half.\n</plan_notes>");
  });

  it("says unchanged instead of repeating notes already in view", () => {
    const out = renderContextPrefix({
      ...base,
      coachNotes: "Prefers mornings.",
      planCoachNotes: "Goal: sub-1:10 half.",
      coachNotesShown: true,
      planNotesShown: true,
    });
    expect(out).toContain("General coach notes: unchanged since they were last shown");
    expect(out).toContain("Plan notes (this plan only): unchanged since they were last shown");
    expect(out).not.toContain("Prefers mornings.");
    expect(out).not.toContain("<plan_notes>");
  });

  it("finds the newest copy written out, skipping messages that said unchanged", () => {
    const older = renderContextPrefix({ ...base, coachNotes: "Old notes." });
    const newer = renderContextPrefix({ ...base, coachNotes: "New notes.\n\nSecond paragraph." });
    const unchanged = renderContextPrefix({ ...base, coachNotes: "x", coachNotesShown: true });
    const history = [user(older), { role: "assistant", content: [] }, user(newer), user(unchanged)];
    expect(lastShownNotes(history, "general")).toBe("New notes.\n\nSecond paragraph.");
    expect(notesInView(history, "general", "New notes.\n\nSecond paragraph.\n")).toBe(true);
    // An older copy matching doesn't count: the model's newest copy says otherwise.
    expect(notesInView(history, "general", "Old notes.")).toBe(false);
    // Nor does the start of the newest copy.
    expect(notesInView(history, "general", "New notes.")).toBe(false);
  });

  it("reads only athlete messages, and treats no copy or no notes as not in view", () => {
    const shown = renderContextPrefix({ ...base, coachNotes: "Notes." });
    expect(notesInView([{ role: "assistant", content: [{ type: "text", text: shown }] }], "general", "Notes.")).toBe(false);
    expect(notesInView([], "general", "Notes.")).toBe(false);
    expect(notesInView([user(shown)], "general", "")).toBe(false);
    expect(notesInView([user(shown)], "plan", "Notes.")).toBe(false);
  });
});

describe("renderRecentTrainingMessage", () => {
  it("wraps the recent-training block in tags", () => {
    const out = renderRecentTrainingMessage(
      "Recent training — planned vs actual\n2026-09-06 Sun | planned: long 16.0 mi | actual: none\n"
    );
    expect(out).toBe(
      "<recent_training>\nRecent training — planned vs actual\n2026-09-06 Sun | planned: long 16.0 mi | actual: none\n</recent_training>"
    );
  });
});

describe("renderContextPrefix from detail / deep planning", () => {
  it("appends the from detail and the deep planning flag, with no recent training", () => {
    const out = renderContextPrefix({
      today: "2026-09-07",
      units: "mi",
      activePlan: null,
      coachNotes: "",
      fromLabel: "Plan detail (plan id: abc)",
      fromDetail: "Threshold — 2026-09-10",
      deepPlanning: true,
    });
    expect(out).toContain(
      "User opened coach from: Plan detail (plan id: abc) — specifically: Threshold — 2026-09-10"
    );
    expect(out).toContain("Deep planning mode: active");
    expect(out).not.toContain("<recent_training>");
  });

  it("omits those sections when absent", () => {
    const out = renderContextPrefix({
      today: "2026-09-07",
      units: "mi",
      activePlan: null,
      coachNotes: "",
      fromLabel: "Today view",
    });
    expect(out).not.toContain("specifically:");
    expect(out).not.toContain("<recent_training>");
    expect(out).not.toContain("Deep planning mode");
  });
});

describe("renderContextPrefix planFile branch", () => {
  it("includes file-help block when planFile is provided", () => {
    const out = renderContextPrefix({
      today: "2026-04-27",
      units: "mi",
      activePlan: null,
      coachNotes: "",
      fromLabel: "Plans / manage page",
      planFile: {
        id: "f1",
        original_filename: "plan.pdf",
        status: "failed",
        extraction_error: "couldn't parse",
      },
    });
    expect(out).toContain("plan.pdf");
    expect(out).toContain("f1");
    expect(out).toContain("read_uploaded_file");
  });
  it("omits the block when planFile is null", () => {
    const out = renderContextPrefix({
      today: "2026-04-27",
      units: "mi",
      activePlan: null,
      coachNotes: "",
      fromLabel: null,
    });
    expect(out).not.toContain("read_uploaded_file");
  });
});

describe("renderContextPrefix build branch", () => {
  it("includes Cold-start plan build flag when coldStartBuild is true", () => {
    const out = renderContextPrefix({
      today: "2026-04-27",
      units: "mi",
      activePlan: null,
      coachNotes: "",
      fromLabel: null,
      coldStartBuild: true,
    });
    expect(out).toContain("Cold-start plan build: true");
  });

  it("omits Cold-start plan build line when flag is absent or false", () => {
    const out = renderContextPrefix({
      today: "2026-04-27",
      units: "mi",
      activePlan: null,
      coachNotes: "",
      fromLabel: null,
    });
    expect(out).not.toContain("Cold-start plan build");
  });

  it("includes a Strava preload section when stravaPreload is provided", () => {
    const out = renderContextPrefix({
      today: "2026-04-27",
      units: "mi",
      activePlan: null,
      coachNotes: "",
      fromLabel: null,
      coldStartBuild: true,
      stravaPreload: {
        athlete_summary: {
          four_week: {
            count: 1,
            total_distance_meters: 1,
            total_moving_time_seconds: 1,
            by_type: {},
          },
          twelve_week: {
            count: 5,
            total_distance_meters: 5,
            total_moving_time_seconds: 5,
            by_type: {},
          },
          fifty_two_week: {
            count: 10,
            total_distance_meters: 10,
            total_moving_time_seconds: 10,
            by_type: {},
          },
        },
        recent_activities_summary: {
          count: 5,
          total_distance_meters: 5,
          total_moving_time_seconds: 5,
        },
        minimal: false,
      },
    });
    expect(out).toContain("Strava preload");
    // JSON shape sanity-check (whitespace-tolerant)
    expect(out).toMatch(/"twelve_week"\s*:\s*\{[^}]*"count"\s*:\s*5/);
    expect(out).not.toContain("Strava history: minimal");
  });

  it("flags Strava history: minimal when the preload says so", () => {
    const out = renderContextPrefix({
      today: "2026-04-27",
      units: "mi",
      activePlan: null,
      coachNotes: "",
      fromLabel: null,
      coldStartBuild: true,
      stravaPreload: {
        athlete_summary: {
          four_week: {
            count: 0,
            total_distance_meters: 0,
            total_moving_time_seconds: 0,
            by_type: {},
          },
          twelve_week: {
            count: 0,
            total_distance_meters: 0,
            total_moving_time_seconds: 0,
            by_type: {},
          },
          fifty_two_week: {
            count: 0,
            total_distance_meters: 0,
            total_moving_time_seconds: 0,
            by_type: {},
          },
        },
        recent_activities_summary: {
          count: 0,
          total_distance_meters: 0,
          total_moving_time_seconds: 0,
        },
        minimal: true,
      },
    });
    expect(out).toContain("Strava history: minimal");
  });
});
