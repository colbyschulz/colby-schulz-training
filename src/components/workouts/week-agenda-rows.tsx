"use client";
import { useRef, useEffect } from "react";
import { addDays } from "@/lib/dates";
import { formatDistance } from "@/lib/format";
import { sessionMeters } from "@/lib/plan-stats";
import { activitySport, type Sport } from "@/lib/activity-sport";
import { WorkoutDayCard } from "./workout-day-card";
import type { WorkoutRow } from "@/types/plans";
import type { Activity } from "@/types/strava";
import styles from "./week-agenda-rows.module.scss";

const SPORT_LABEL: Record<Sport, string> = { run: "Run", bike: "Ride" };
const SPORT_NOUN: Record<Sport, string> = { run: "run", bike: "ride" };

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

interface Props {
  monday: string;
  byDate: Map<string, WorkoutRow>;
  activitiesByDate?: Map<string, Activity[]>;
  today: string;
  units: "mi" | "km";
  /** The plan's sport, whose totals are listed first. */
  planSport: string;
  isActivePlan: boolean;
  onDayClick?: (date: string) => void;
  showWeekTotal?: boolean;
  showNotes?: boolean;
}

export function WeekAgendaRows({
  monday,
  byDate,
  activitiesByDate,
  today,
  units,
  planSport,
  isActivePlan,
  onDayClick,
  showWeekTotal = true,
  showNotes = false,
}: Props) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const todayRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    todayRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  // Runs and rides are totalled apart, so one never inflates the other. A
  // Strava activity that is neither (a walk, a swim) counts toward nothing.
  //
  // The estimate is where the week will end up: what was actually done on
  // past days (a missed day counts 0), the plan for days ahead, and for today
  // what's been logged plus any planned session not yet logged, so a double
  // day keeps its second run until it's done.
  const estimating = isActivePlan && activitiesByDate != null;
  const planned: Record<Sport, number> = { run: 0, bike: 0 };
  const completed: Record<Sport, number> = { run: 0, bike: 0 };
  const estimated: Record<Sport, number> = { run: 0, bike: 0 };
  for (const d of days) {
    const w = byDate.get(d);
    const actual: Record<Sport, number> = { run: 0, bike: 0 };
    const logged: Record<Sport, number> = { run: 0, bike: 0 };
    for (const act of activitiesByDate?.get(d) ?? []) {
      const sport = activitySport(act.type);
      if (!sport) continue;
      actual[sport] += act.distance_meters == null ? 0 : Number(act.distance_meters);
      logged[sport] += 1;
    }
    for (const sport of ["run", "bike"] as const) {
      const sessions = w ? sessionMeters(w, sport) : [];
      planned[sport] += sum(sessions);
      completed[sport] += actual[sport];
      if (d < today) estimated[sport] += actual[sport];
      else if (d > today) estimated[sport] += sum(sessions);
      else estimated[sport] += actual[sport] + sum(sessions.slice(logged[sport]));
    }
  }
  const sports: Sport[] = planSport === "bike" ? ["bike", "run"] : ["run", "bike"];
  const shown = sports.filter((s) => planned[s] > 0 || completed[s] > 0);

  return (
    <div className={styles.agenda}>
      {days.map((d) => {
        const w = byDate.get(d) ?? null;
        const acts = activitiesByDate?.get(d) ?? [];
        const isToday = isActivePlan && d === today;
        const isRest = !w || w.type === "rest";
        return (
          <div key={d} ref={isToday ? todayRef : undefined}>
            <WorkoutDayCard
              date={d}
              workout={w}
              activities={acts}
              units={units}
              isToday={isToday}
              onClick={!isRest && onDayClick ? () => onDayClick(d) : undefined}
              showNotes={showNotes}
            />
          </div>
        );
      })}
      {showWeekTotal && (planned.run > 0 || planned.bike > 0) && (
        <div className={styles.weekTotal}>
          {shown.map((sport) => {
            const fmt = (m: number) => `${formatDistance(m, units)} ${units}`;
            // The first line is bold. On the active plan that's what's been
            // done so far, then where the week is heading, then the plan.
            const lines: [string, string][] = estimating
              ? [
                  [`Completed ${SPORT_NOUN[sport]}`, fmt(completed[sport])],
                  [`Estimated ${SPORT_NOUN[sport]} total`, fmt(estimated[sport])],
                  ...(planned[sport] > 0
                    ? [[`Planned ${SPORT_NOUN[sport]}`, fmt(planned[sport])] as [string, string]]
                    : []),
                ]
              : [
                  [
                    `${SPORT_LABEL[sport]} total`,
                    planned[sport] > 0 ? fmt(planned[sport]) : "—",
                  ],
                  ...(completed[sport] > 0
                    ? [[`Completed ${SPORT_NOUN[sport]}`, fmt(completed[sport])] as [string, string]]
                    : []),
                ];
            return (
              <div key={sport} className={styles.sportTotal} data-sport={sport}>
                {lines.map(([label, value], i) => (
                  <div key={label} className={styles.totalRow}>
                    <span className={i === 0 ? styles.totalLabel : styles.completedLabel}>
                      {label}
                    </span>
                    <span className={i === 0 ? styles.totalValue : styles.completedValue}>
                      {value}
                    </span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
