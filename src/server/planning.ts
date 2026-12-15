import type { PlanningEpic, PlanningGoal, Progress } from '../contracts/items.js';
import { readableIds, type SpaceCtx } from './access.js';
import { listEpics, listGoals, listIssues, listMilestones, listProjects } from './work.js';

/**
 * YG-139: the planning rows a member sees. Readable epics with their issues, readable goals, projects and milestones,
 * and, title-only, the goal/project/milestone above a readable epic or project (the path, contract §7). Nothing else:
 * an out-of-scope sibling is not listed or counted. Without a context (or for the owner, scope all) everything.
 * ponytail: lists all rows then filters in memory, like the tree did; push the filter into SQL if spaces grow large.
 */
export async function visiblePlanning(ownerId: string, ctx?: SpaceCtx) {
  let [goals, projects, milestones, epics, issues] = await Promise.all([listGoals(ownerId), listProjects(ownerId), listMilestones(ownerId), listEpics(ownerId), listIssues(ownerId)]);
  if (!ctx) return { goals, projects, milestones, epics, issues };
  const [g, p, m, e] = await Promise.all((['goal', 'project', 'milestone', 'epic'] as const).map((type) => readableIds(ctx, type)));
  if (e === 'all') return { goals, projects, milestones, epics, issues };
  const has = (set: Set<string> | 'all', id: string | null) => id !== null && (set === 'all' || set.has(id));
  epics = epics.filter((epic) => has(e, epic.id));
  issues = issues.filter((issue) => has(e, issue.epicId));
  milestones = milestones.filter((milestone) => has(m, milestone.id) || epics.some((epic) => epic.milestoneId === milestone.id));
  projects = projects.filter((project) => has(p, project.id) || epics.some((epic) => epic.projectId === project.id));
  goals = goals.filter((goal) => has(g, goal.id) || projects.some((project) => project.goalId === goal.id) || epics.some((epic) => epic.goalId === goal.id));
  return { goals, projects, milestones, epics, issues };
}

/**
 * YG-112 Goal → Project → Milestone → Epic → Issue. Each epic sits exactly once: under its milestone, else its project (마일스톤 미배정),
 * else its goal (미배정). A placement that does not match the tree (should not happen) falls back to the level above, so nothing is dropped.
 * Every progress counts the issues below it once.
 */
export async function planningTree(ownerId: string, ctx?: SpaceCtx): Promise<PlanningGoal[]> {
  const { goals, projects, milestones, epics, issues } = await visiblePlanning(ownerId, ctx);
  const issuesByEpic = grouped(issues, (issue) => issue.epicId);
  const planned: PlanningEpic[] = epics.map((epic) => { const epicIssues = issuesByEpic.get(epic.id) ?? []; return { ...epic, issues: epicIssues, progress: progress(epicIssues) }; });
  const epicsByGoal = grouped(planned, (epic) => epic.goalId);
  const projectsByGoal = grouped(projects, (project) => project.goalId);
  const milestonesByProject = grouped(milestones, (milestone) => milestone.projectId);
  const below = (items: PlanningEpic[]) => progress(items.flatMap((epic) => epic.issues));

  return goals.map((goal) => {
    const goalEpics = epicsByGoal.get(goal.id) ?? [];
    const goalProjects = projectsByGoal.get(goal.id) ?? [];
    const projectIds = new Set(goalProjects.map((project) => project.id));
    return {
      ...goal,
      progress: below(goalEpics),
      epics: goalEpics.filter((epic) => !epic.projectId || !projectIds.has(epic.projectId)),
      projects: goalProjects.map((project) => {
        const projectEpics = goalEpics.filter((epic) => epic.projectId === project.id);
        const projectMilestones = milestonesByProject.get(project.id) ?? [];
        const milestoneIds = new Set(projectMilestones.map((milestone) => milestone.id));
        return {
          ...project,
          progress: below(projectEpics),
          epics: projectEpics.filter((epic) => !epic.milestoneId || !milestoneIds.has(epic.milestoneId)),
          milestones: projectMilestones.map((milestone) => {
            const milestoneEpics = projectEpics.filter((epic) => epic.milestoneId === milestone.id);
            return { ...milestone, progress: below(milestoneEpics), epics: milestoneEpics };
          })
        };
      })
    };
  });
}

function progress(issues: { status: string }[]): Progress {
  const total = issues.length;
  const done = issues.filter((issue) => issue.status === 'done').length;
  return { done, total, ratio: total ? done / total : 0 };
}

function grouped<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  return items.reduce((groups, item) => {
    const id = key(item);
    groups.set(id, [...(groups.get(id) ?? []), item]);
    return groups;
  }, new Map<string, T[]>());
}
