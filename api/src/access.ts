/* =============================================================================
 * api/src/access.ts
 *
 * Who may see and change a project, shared by the project routes and the money routes.
 *
 * A person's relationship to a project is one or more of:
 *   owner (the client) · contractor · pm (project manager) · member (professional) · admin
 * Anyone with no relationship gets a 404, so the existence of a project is never revealed.
 * ========================================================================== */

import { first, forbidden, notFound, type Ctx } from './lib'

export interface ProjectRow {
  id: string
  owner_id: string
  name: string
  description: string | null
  location: string | null
  stage: string
  status: string
  budget_kobo: number | null
  contractor_id: string | null
  pm_id: string | null
  created_at: string
  updated_at: string
}

export type MilestoneStatus = 'pending' | 'in_progress' | 'submitted' | 'under_review' | 'approved' | 'rejected' | 'disputed'

export interface MilestoneRow {
  id: string
  project_id: string
  position: number
  title: string
  description: string | null
  amount_kobo: number
  due_date: string | null
  status: MilestoneStatus
  submitted_at: string | null
  verified_by: string | null
  verified_at: string | null
  approved_at: string | null
  rejected_reason: string | null
  created_at: string
  updated_at: string
}

export type Relation = 'owner' | 'contractor' | 'pm' | 'member' | 'admin'

/** Loads a project and works out how the signed-in user relates to it. 404 when they have no relation. */
export async function access(c: Ctx, projectId: string) {
  const user = c.get('user')
  const project = await first<ProjectRow>(c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId))
  const relations = new Set<Relation>()

  if (project) {
    if (user.role === 'admin') relations.add('admin')
    if (project.owner_id === user.id) relations.add('owner')
    if (project.contractor_id === user.id) relations.add('contractor')
    if (project.pm_id === user.id) relations.add('pm')
    if (relations.size === 0 && user.role === 'professional') {
      const member = await first(
        c.env.DB.prepare('SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?').bind(projectId, user.id),
      )
      if (member) relations.add('member')
    }
  }

  if (!project || relations.size === 0) throw notFound('That project')
  return { project, relations }
}

export const has = (relations: Set<Relation>, ...allowed: Relation[]) => allowed.some((r) => relations.has(r))

export function need(relations: Set<Relation>, ...allowed: Relation[]) {
  if (!has(relations, ...allowed)) throw forbidden()
}

export async function loadMilestone(c: Ctx, id: string) {
  const milestone = await first<MilestoneRow>(c.env.DB.prepare('SELECT * FROM milestones WHERE id = ?').bind(id))
  if (!milestone) throw notFound('That milestone')
  const ctx = await access(c, milestone.project_id)
  return { milestone, ...ctx }
}

