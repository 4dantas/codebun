import { localDayStart } from "../api/local-day";
import type { FeatureService } from "../api/host";
import {
  parseDays,
  parseScope,
  windowRange,
  type Notices,
  type PeriodDays,
  type Requests,
  type Scope,
} from "./shared";

const service: FeatureService<Requests, Notices> = (context) => ({
  handlers: {
    load: async (query = {}) => {
      const savedDays = parseDays(context.preference("days"));
      const savedScope = parseScope(context.preference("scope"));
      const days: PeriodDays = parseDays(query?.days) ?? savedDays ?? 30;
      const scope: Scope = parseScope(query?.scope) ?? savedScope ?? "project";
      if (parseDays(query?.days)) context.setPreference("days", String(days));
      if (parseScope(query?.scope)) context.setPreference("scope", scope);

      const workspace = context.workspace();
      const folder =
        workspace.folders.find(
          (candidate) => candidate.id === workspace.activeRootId,
        ) ?? workspace.folders[0];
      const projectId = folder?.id ?? workspace.activeRootId ?? workspace.id;
      const projectName = folder?.name ?? workspace.name;
      const { since, until, dates } = windowRange(days, query?.now);

      const previous = new Date(localDayStart(since));
      previous.setDate(previous.getDate() - days);
      const [metrics, rtk] = await Promise.all([
        context.metrics({
          projectId: scope === "project" ? projectId : undefined,
          since: localDayStart(since),
          previousSince: previous.toISOString(),
          until: localDayStart(until),
        }),
        context.rtkSavings(),
      ]);

      return {
        days,
        scope,
        projectId,
        projectName,
        since,
        until,
        dates,
        metrics,
        rtk,
      };
    },
  },
});

export default service;
