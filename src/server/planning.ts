import type { PlanningEpic, PlanningGoal, Progress } from '../contracts/items.js';
import { listEpics, listGoals, listIssues, listMilestones, listProjects } from './work.js';

/**
 * YG-112 Goal → Project → Milestone → Epic → Issue. Each epic sits exactly once: under its milestone, else its project (마일스톤 미배정),
 * else its goal (미배정). A placement that does not match the tree (should not happen) falls back to the level above, so nothing is dropped.
 * Every progress counts the issues below it once.
 */
export async function planningTree(ownerId: string): Promise<PlanningGoal[]> {
  const [goals, projects, milestones, epics, issues] = await Promise.all([listGoals(ownerId), listProjects(ownerId), listMilestones(ownerId), listEpics(ownerId), listIssues(ownerId)]);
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
