import { ChevronRight, Flag, FolderKanban, Layers, Milestone } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Issue, IssueStatus, PlanningEpic, PlanningGoal, PlanningMilestone, PlanningProject } from '../contracts/items.js';
import { isViewer } from './space.js';
import { DueBadge, HoldBadge, PriorityBadge, ProgressBar, statusLabels } from './format.js';

export type PlanningItem = PlanningGoal | PlanningProject | PlanningMilestone | PlanningEpic | Issue;
type Props = { goals: PlanningGoal[]; selectedId?: string; onSelect: (item: PlanningItem) => void; onStatusChange: (id: string, status: IssueStatus) => void };
const row = 'flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left hover:bg-sunken aria-[current=true]:bg-accent-soft';
const branch = 'ml-4 mt-1 space-y-1 border-l border-line pl-2';

/** 'YYYY-MM-DD' → 'M/D' */
export const shortDay = (day: string) => day.slice(5).split('-').map(Number).join('/');
const issuesOf = (epics: PlanningEpic[]) => epics.flatMap((epic) => epic.issues);
const progressOf = (epics: PlanningEpic[]) => { const issues = issuesOf(epics); return { done: issues.filter((issue) => issue.status === 'done').length, total: issues.length }; };

/** YG-112: Goal → Project → Milestone → Epic → Issue. Epics without a project/milestone are listed once under 미배정. */
export function PlanningTree({ goals, selectedId, onSelect, onStatusChange }: Props) {
  const head = (item: PlanningItem, icon: ReactNode, size: string, extra?: ReactNode) => <div className="flex items-center gap-2">
    <button type="button" aria-current={item.id === selectedId || undefined} className={`${row} ${size}`} onClick={() => onSelect(item)}>{icon}<span className="truncate">{item.title}</span></button>
    {extra}{'progress' in item && <span className="shrink-0 pr-2"><ProgressBar {...item.progress} /></span>}
  </div>;
  const unassigned = (label: string, epics: PlanningEpic[]) => epics.length > 0 && <li>
    <div className="flex h-7 items-center gap-2 px-2 text-xs text-faint"><span className="flex-1">{label}</span><span className="pr-0"><ProgressBar {...progressOf(epics)} /></span></div>
    {epicList(epics)}
  </li>;
  const epicList = (epics: PlanningEpic[]) => epics.length > 0 && <ul className={branch}>{epics.map((epic) => <li key={epic.id} id={`epic-${epic.id}`}>
    {head(epic, <Layers className="size-3.5 shrink-0 text-muted" />, 'h-8 text-sm font-medium')}
    {epic.issues.length > 0 && <ul className="ml-4 border-l border-line pl-2">{epic.issues.map((issue) => <li key={issue.id} id={`issue-${issue.id}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-0.5 sm:flex-nowrap">
      <button type="button" aria-current={issue.id === selectedId || undefined} className={`${row} h-8 flex-1 basis-40 text-sm ${issue.status === 'done' ? 'text-faint line-through' : ''}`} onClick={() => onSelect(issue)}>
        <ChevronRight className="size-3 shrink-0 text-faint" /><span className="truncate">{issue.title}</span>
      </button>
      <span className="flex shrink-0 items-center gap-1 pl-7 sm:pl-0">
        <PriorityBadge priority={issue.priority} />
        {issue.hold && <HoldBadge hold={issue.hold} reason={issue.holdReason} />}
        <DueBadge issue={issue} />
        <select aria-label={`${issue.title} status`} className="field h-7 w-auto text-xs" disabled={isViewer()} value={issue.status} onChange={(event) => onStatusChange(issue.id, event.target.value as IssueStatus)}>
          {(Object.keys(statusLabels) as IssueStatus[]).map((status) => <option key={status} value={status}>{statusLabels[status]}</option>)}
        </select>
      </span>
    </li>)}</ul>}
  </li>)}</ul>;

  // YG-47: goals flow into side-by-side cards once each can be ≥560px wide.
  return <ul className="grid items-start gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,560px),1fr))]">{goals.map((goal) => <li key={goal.id} id={`goal-${goal.id}`} className="card p-2">
    {head(goal, <Flag className="size-4 shrink-0 text-accent" />, 'h-9 font-semibold')}
    {(goal.projects.length > 0 || goal.epics.length > 0) && <ul className={branch}>
      {goal.projects.map((project) => <li key={project.id} id={`project-${project.id}`}>
        {head(project, <FolderKanban className="size-4 shrink-0 text-accent" />, 'h-8 text-sm font-semibold')}
        {(project.milestones.length > 0 || project.epics.length > 0) && <ul className={branch}>
          {project.milestones.map((milestone) => <li key={milestone.id} id={`milestone-${milestone.id}`}>
            {head(milestone, <Milestone className="size-3.5 shrink-0 text-muted" />, 'h-8 text-sm font-medium',
              milestone.targetDate && <span className="badge shrink-0" title="마일스톤 목표일">목표 {shortDay(milestone.targetDate)}</span>)}
            {epicList(milestone.epics)}
          </li>)}
          {unassigned('마일스톤 미배정', project.epics)}
        </ul>}
      </li>)}
      {unassigned('미배정', goal.epics)}
    </ul>}
  </li>)}</ul>;
}
