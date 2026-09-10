// Shared status derivation for a plain GET /api/projects row — same logic
// ProjectCard used to have inline, now reused by Dashboard/Projects for
// filtering and summary counts too, so the three views can never disagree
// on what "Live"/"Building"/"Failed" means for the same row.
export function getProjectStatus(project) {
  if (project.stageStatus === 'failed') return { tone: 'failed', label: 'Failed' };
  if (project.stage === 'live' && project.stageStatus === 'done') return { tone: 'live', label: 'Live' };
  if (project.stage) return { tone: 'running', label: 'Building' };
  return { tone: 'neutral', label: 'No builds yet' };
}

// Filter chips for the Projects page — tone is what getProjectStatus()
// above actually returns, so a chip can never drift out of sync with the
// badges rendered on the cards themselves.
export const STATUS_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Live' },
  { value: 'running', label: 'Building' },
  { value: 'failed', label: 'Failed' },
  { value: 'neutral', label: 'No builds yet' },
];
