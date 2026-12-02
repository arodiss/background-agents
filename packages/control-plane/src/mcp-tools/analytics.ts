/**
 * What the analytics tools report: the Cost and Reliability tabs of the web dashboard, projected
 * from the same `/analytics/dashboard` response onto the figures each tab shows.
 *
 * The figures are derived with the helpers the web app uses, so a tool and the tab it mirrors
 * agree. Amounts are US dollars and rates are fractions, both rounded only to drop float noise.
 */

import {
  getAnalyticsWindowDates,
  getCacheHitRatio,
  getDailySpendTotal,
  getMonthlySpendRunRate,
  getSpendChange,
  getTurnErrorRate,
  RUN_RATE_DAYS,
  RUN_RATE_PERIOD_DAYS,
} from "@open-inspect/shared/types/analytics";
import { z } from "zod";

/**
 * The dashboard fields these tools read. Strings stand in for the shared enums (sources, scope)
 * and unknown keys are stripped, since this server may be built from a checkout a version behind
 * the deployment it talks to; every field read still has to be there.
 */
const sourceRowKey = {
  source: z.string(),
  automationId: z.string().nullable().optional(),
  automationName: z.string().nullable().optional(),
};
const turnOutcomes = z.object({ turns: z.number(), failedTurns: z.number() });

export const dashboardSchema = z.object({
  window: z.object({
    days: z.number(),
    scope: z.string(),
    startAt: z.number(),
    endAt: z.number(),
  }),
  summary: z.object({
    totalSessions: z.number(),
    totalCost: z.number(),
    avgCost: z.number(),
    privateSessionsCostUsd: z.number().nullable(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
  }),
  breakdowns: z.object({
    provider: z.object({
      entries: z.array(
        z.object({ sessions: z.number(), subscriptionSessions: z.number().optional() })
      ),
    }),
  }),
  spend: z.object({
    daily: z.array(z.object({ date: z.string(), sources: z.record(z.string(), z.number()) })),
    sources: z.array(
      z.object({
        ...sourceRowKey,
        runs: z.number(),
        cost: z.number(),
        previousCost: z.number(),
      })
    ),
  }),
  reliability: z.object({
    daily: z.array(z.object({ date: z.string(), sources: z.record(z.string(), turnOutcomes) })),
    sources: z.array(
      turnOutcomes.extend({ ...sourceRowKey, failedCost: z.number(), previous: turnOutcomes })
    ),
    reasons: z.array(
      z.object({
        reason: z.string(),
        failures: z.number(),
        cost: z.number(),
        topSource: z.string(),
        lastFailedAt: z.number(),
      })
    ),
    recent: z.array(
      z.object({
        failedAt: z.number(),
        source: z.string(),
        sessionId: z.string(),
        sessionTitle: z.string().nullable(),
        reason: z.string(),
        cost: z.number(),
      })
    ),
    automationRuns: z.object({ runs: z.number(), failed: z.number() }),
  }),
});

type Dashboard = z.output<typeof dashboardSchema>;
type SourceRow = Dashboard["spend"]["sources"][number];

/** Dollars to the hundredth of a cent: below that is float noise, not spend. */
function dollars(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** A fraction to four places, so a rate still reads to a hundredth of a percent. */
function fraction(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10_000) / 10_000;
}

function window(dashboard: Dashboard) {
  const { days, scope, startAt, endAt } = dashboard.window;
  return {
    days,
    scope,
    startAt: new Date(startAt).toISOString(),
    endAt: new Date(endAt).toISOString(),
  };
}

/** A row's source, and for an automation which one; a deleted automation's id and name are null. */
function rowSource(row: Pick<SourceRow, "source" | "automationId" | "automationName">) {
  return row.source === "automation"
    ? {
        source: row.source,
        automationId: row.automationId ?? null,
        automationName: row.automationName ?? null,
      }
    : { source: row.source };
}

function rowKey(row: Pick<SourceRow, "source" | "automationId">): string {
  return row.source === "automation" ? `automation:${row.automationId ?? "deleted"}` : row.source;
}

/** Values of a per-source record with float noise dropped, in the order the API sent them. */
function roundedSources(sources: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(sources).map(([source, cost]) => [source, dollars(cost)])
  );
}

/** The Cost tab: headline totals, spend per day by source, and the by-source table. */
export function costReport(dashboard: Dashboard) {
  const { summary, spend } = dashboard;
  const spendByDate = new Map(spend.daily.map((point) => [point.date, point]));
  const providerSessions = dashboard.breakdowns.provider.entries.reduce(
    (sum, entry) => sum + entry.sessions,
    0
  );
  const subscriptionSessions = dashboard.breakdowns.provider.entries.reduce(
    (sum, entry) => sum + (entry.subscriptionSessions ?? 0),
    0
  );
  const errorRates = new Map(
    dashboard.reliability.sources.map((row) => [rowKey(row), getTurnErrorRate(row)])
  );
  // The rows the tab lists, largest spend first.
  const rows = spend.sources.filter((row) => row.cost > 0).sort((a, b) => b.cost - a.cost);
  const sourcesSpend = rows.reduce((sum, row) => sum + row.cost, 0);

  return {
    window: window(dashboard),
    totals: {
      spend: dollars(summary.totalCost),
      sessions: summary.totalSessions,
      spendPerSession: dollars(summary.avgCost),
      runRatePerMonth: dollars(getMonthlySpendRunRate(dashboard)),
      runRateBasis: `${RUN_RATE_DAYS}-day average of complete UTC days × ${RUN_RATE_PERIOD_DAYS}`,
      cacheHitRatio: fraction(getCacheHitRatio(summary)),
      subscriptionSessionShare: fraction(
        providerSessions > 0 ? subscriptionSessions / providerSessions : null
      ),
      inputTokens: summary.inputTokens,
      outputTokens: summary.outputTokens,
      // Only owners and administrators receive private-session cost; it is not in `spend`.
      ...(summary.privateSessionsCostUsd === null
        ? {}
        : { privateSessionsSpend: dollars(summary.privateSessionsCostUsd) }),
    },
    daily: getAnalyticsWindowDates(dashboard.window).map((date) => {
      const point = spendByDate.get(date);
      return {
        date,
        spend: dollars(point ? getDailySpendTotal(point) : 0),
        bySource: roundedSources(point?.sources ?? {}),
      };
    }),
    bySource: rows.map((row) => ({
      ...rowSource(row),
      runs: row.runs,
      spend: dollars(row.cost),
      share: fraction(row.cost / sourcesSpend),
      spendPerRun: dollars(row.runs > 0 ? row.cost / row.runs : 0),
      previousSpend: dollars(row.previousCost),
      changeVsPrevious: fraction(getSpendChange(row)),
      turnErrorRate: fraction(errorRates.get(rowKey(row)) ?? null),
    })),
  };
}

/** The Reliability tab: KPIs, error rate per day by source, reasons, by source, recent failures. */
export function reliabilityReport(dashboard: Dashboard) {
  const { reliability } = dashboard;
  const totals = reliability.sources.reduce(
    (sum, row) => ({
      turns: sum.turns + row.turns,
      failedTurns: sum.failedTurns + row.failedTurns,
      failedCost: sum.failedCost + row.failedCost,
    }),
    { turns: 0, failedTurns: 0, failedCost: 0 }
  );
  // Failed-turn cost is booked per day, so it is compared with spend booked on the same days.
  const windowSpend = dashboard.spend.daily.reduce(
    (sum, point) => sum + getDailySpendTotal(point),
    0
  );
  const turnsByDate = new Map(reliability.daily.map((point) => [point.date, point.sources]));
  const { runs, failed } = reliability.automationRuns;

  return {
    window: window(dashboard),
    totals: {
      turns: totals.turns,
      failedTurns: totals.failedTurns,
      turnErrorRate: fraction(getTurnErrorRate(totals)),
      failedTurnSpend: dollars(totals.failedCost),
      failedTurnSpendShare: fraction(windowSpend > 0 ? totals.failedCost / windowSpend : null),
      automationRuns: runs,
      failedAutomationRuns: failed,
      automationRunFailureRate: fraction(runs > 0 ? failed / runs : null),
    },
    daily: getAnalyticsWindowDates(dashboard.window).map((date) => {
      const sources = Object.entries(turnsByDate.get(date) ?? {});
      const day = sources.reduce(
        (sum, [, outcomes]) => ({
          turns: sum.turns + outcomes.turns,
          failedTurns: sum.failedTurns + outcomes.failedTurns,
        }),
        { turns: 0, failedTurns: 0 }
      );
      return {
        date,
        ...day,
        turnErrorRate: fraction(getTurnErrorRate(day)),
        bySource: Object.fromEntries(
          sources.map(([source, outcomes]) => [
            source,
            { ...outcomes, turnErrorRate: fraction(getTurnErrorRate(outcomes)) },
          ])
        ),
      };
    }),
    topFailureReasons: reliability.reasons.map((entry) => ({
      reason: entry.reason,
      failures: entry.failures,
      spend: dollars(entry.cost),
      topSource: entry.topSource,
      lastFailedAt: new Date(entry.lastFailedAt).toISOString(),
    })),
    // Highest error rate first, as the tab sorts it; a row with no turns this window sorts last.
    bySource: [...reliability.sources]
      .sort(
        (a, b) => (getTurnErrorRate(b) ?? -1) - (getTurnErrorRate(a) ?? -1) || b.turns - a.turns
      )
      .map((row) => {
        const rate = getTurnErrorRate(row);
        const previousRate = getTurnErrorRate(row.previous);
        return {
          ...rowSource(row),
          turns: row.turns,
          failedTurns: row.failedTurns,
          turnErrorRate: fraction(rate),
          failedTurnSpend: dollars(row.failedCost),
          previousTurnErrorRate: fraction(previousRate),
          // Percentage points as a fraction: 0.02 is two points worse than the previous window.
          errorRateChange: fraction(
            rate === null || previousRate === null ? null : rate - previousRate
          ),
        };
      }),
    recentFailures: reliability.recent.map((failure) => ({
      failedAt: new Date(failure.failedAt).toISOString(),
      source: failure.source,
      sessionId: failure.sessionId,
      sessionTitle: failure.sessionTitle,
      reason: failure.reason,
      spend: dollars(failure.cost),
    })),
  };
}
