import { MACHINE_WORKSPACE_ID } from "../../../../../src/domain/workspace-scope";
import { Disclosure, DisclosureGroup } from "@heroui/react";
import type { ReactNode } from "react";
import type { ProjectSummary } from "../../../contracts/protocol";
import { useSnapshot } from "../../host/store";
import { useT } from "../../i18n";
import { Badge, Button, StatusDot, Tile } from "../../design";
import { cx } from "../../design/cx";
import { Folder, FolderOpen } from "../../design/icons";
import { rowFromBackground, SessionList } from "./session-list";

function useVisibleProjects(): ProjectSummary[] {
  const projects = useSnapshot((snapshot) => snapshot.projects);
  const workspace = useSnapshot((snapshot) => snapshot.conversation.workspace);
  const visible = projects.filter(
    (project) => project.current || !project.archived,
  );
  const current = visible.find((project) => project.current) ?? {
    path: workspace.source ?? workspace.id,
    workspaceId: workspace.id,
    name: workspace.name,
    archived: false,
    current: true,
  };
  return [current, ...visible.filter((project) => !project.current)];
}

function ProjectGroup({
  project,
  activity,
  children,
}: {
  project: Pick<ProjectSummary, "workspaceId" | "name" | "current" | "missing">;
  activity?: { count: number; isWaiting: boolean };
  children: ReactNode;
}) {
  const t = useT();
  return (
    <Disclosure
      id={project.workspaceId}
      className={cx("remote-project", project.missing && "remote-project-missing")}
    >
      <Disclosure.Heading>
        <Disclosure.Trigger className="remote-project-trigger">
          <Tile>
            {project.current ? (
              <FolderOpen className="size-5 text-accent" />
            ) : (
              <Folder className="size-5 text-muted" />
            )}
          </Tile>
          <span className="min-w-0 flex-1 truncate text-left font-medium">
            {project.name}
          </span>
          {project.missing && (
            <Badge tone="warning">{t("remote.projectMissing")}</Badge>
          )}
          {!!activity?.count && (
            <span className="remote-status">
              <StatusDot
                tone={activity.isWaiting ? "warning" : "success"}
                pulse={!activity.isWaiting}
              />
              {activity.count}
            </span>
          )}
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="remote-project-body">
          {children}
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}

function OtherProject({
  project,
  disabled,
  onOpenProject,
  onOpenSession,
}: {
  project: ProjectSummary;
  disabled: boolean;
  onOpenProject: (path: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useT();
  const background = useSnapshot((snapshot) => snapshot.background);
  const sessions = background.filter(
    (session) => session.workspaceId === project.workspaceId,
  );
  if (project.missing)
    return (
      <ProjectGroup project={project}>
        <p className="text-sm text-muted">{t("remote.projectMissingHint")}</p>
      </ProjectGroup>
    );
  return (
    <ProjectGroup
      project={project}
      activity={{
        count: sessions.length,
        isWaiting: sessions.some((session) => session.waiting),
      }}
    >
      {!!sessions.length && (
        <SessionList
          label={project.name}
          sessions={sessions.map(rowFromBackground)}
          disabled={disabled}
          onSelect={onOpenSession}
        />
      )}
      <Button
        disabled={disabled}
        icon={<FolderOpen />}
        onClick={() => onOpenProject(project.path)}
      >
        {t("remote.openProject")}
      </Button>
    </ProjectGroup>
  );
}

export function ProjectGroups({
  disabled,
  onOpenProject,
  onOpenSession,
  currentSessions,
}: {
  disabled: boolean;
  onOpenProject: (path: string) => void;
  onOpenSession: (sessionId: string) => void;
  currentSessions: ReactNode;
}) {
  const t = useT();
  const projects = useVisibleProjects();
  const currentId = projects[0]!.workspaceId;
  const background = useSnapshot((snapshot) => snapshot.background);
  const conversations = background.filter((session) => session.workspaceId === MACHINE_WORKSPACE_ID);
  return (
    <DisclosureGroup
      key={currentId}
      aria-label={t("remote.projects")}
      allowsMultipleExpanded
      defaultExpandedKeys={[currentId]}
      className="remote-projects"
    >
      {currentId !== MACHINE_WORKSPACE_ID && conversations.length > 0 && (
        <ProjectGroup
          key={MACHINE_WORKSPACE_ID}
          project={{ name: t("remote.sessions"), workspaceId: MACHINE_WORKSPACE_ID, current: false }}
          activity={{ count: conversations.length, isWaiting: conversations.some((session) => session.waiting) }}
        >
          <SessionList label={t("remote.sessions")} sessions={conversations.map(rowFromBackground)} disabled={disabled} onSelect={onOpenSession} />
        </ProjectGroup>
      )}
      {projects.map((project) =>
        project.current ? (
          <ProjectGroup key={project.workspaceId} project={project}>
            {project.missing && (
              <p className="text-sm text-muted">{t("remote.projectMissingHint")}</p>
            )}
            {currentSessions}
          </ProjectGroup>
        ) : (
          <OtherProject
            key={project.workspaceId}
            project={project}
            disabled={disabled}
            onOpenProject={onOpenProject}
            onOpenSession={onOpenSession}
          />
        ),
      )}
    </DisclosureGroup>
  );
}
