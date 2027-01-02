import path from 'path';
import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import { createNotification } from '../services/notificationService';
import {
  findHrDepartmentIds,
  isHigherSubmitter,
  isHrUser,
  listHrRequestRecipients,
  logActivity,
  orgId,
  parseIdList,
} from '../services/recruitment/recruitmentAccess';
import { sendInterviewScheduledMails, sendOfferLetterMail, recruitmentWorkspaceUrl } from '../services/recruitment/recruitmentMail';
import { previewResumeHtml, resolveResumeDiskPath, resumeContentType, scanResumeFile } from '../services/recruitment/resumeScan';
import { addJobRole, listJobRoles } from '../services/recruitment/jobRoles';
import { addWorkLocation, DEFAULT_WORK_LOCATION, listWorkLocations, updateWorkLocation } from '../services/recruitment/workLocations';
import { getOfferExtras, saveOfferExtras, type OfferExtras, type OfferFile } from '../services/recruitment/offerExtras';
import { getOfferTemplate, renderOfferTemplate, saveOfferTemplate } from '../services/recruitment/offerTemplate';
import { getEvaluationCloseout, saveEvaluationCloseout } from '../services/recruitment/evaluationCloseout';
import {
  applyTemplateRounds,
  bindRequisitionTemplate,
  ensureRequisitionPipeline,
  getDefaultEvaluationTemplate,
  getDefaultEvaluationTemplateId,
  getEvaluationTemplate,
  getRequisitionEvaluationTemplate,
  listEvaluationTemplates,
  normalizeEvaluationScores,
  setDefaultEvaluationTemplate,
  stagesForTemplate,
} from '../services/recruitment/evaluationTemplates';
import { syncInterviewCalendar } from '../services/recruitment/recruitmentCalendar';
import {
  getInterviewConfirmation,
  interviewResponseUrls,
  resetInterviewConfirmation,
} from '../services/recruitment/interviewConfirmation';

const REQUISITION_PRIORITY_DAYS: Record<string, number> = { p0: 15, p1: 30, p2: 45, p3: 60 };

function requisitionTargetDate(priority: unknown, rawDate: unknown): Date | null {
  if (typeof rawDate === 'string' && rawDate.trim()) {
    const parsed = new Date(rawDate);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const key = ['p0', 'p1', 'p2', 'p3'].includes(String(priority)) ? String(priority) : 'p3';
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + REQUISITION_PRIORITY_DAYS[key]);
  return date;
}

const RECRUITMENT_OPEN = ['approved', 'recruitment_in_progress', 'partially_fulfilled'];
const OFFER_SLOT_STATUSES = ['selected', 'offer_released', 'offer_accepted', 'joined'];

function requestedPositions(value?: number | null) {
  return Math.max(1, Number(value) || 1);
}

function interviewFinished(app: { interviews?: { status?: string; evaluations?: unknown[] }[] }) {
  const interviews = app.interviews || [];
  if (!interviews.length) return false;
  return interviews.some((iv) => iv.status === 'completed' || (iv.evaluations || []).length > 0);
}

function occupyingOfferSlots(apps: { id: string; status: string }[], ignoreId?: string) {
  return apps.filter((app) => app.id !== ignoreId && OFFER_SLOT_STATUSES.includes(app.status)).length;
}

function recruitmentOpen(status: string) {
  return RECRUITMENT_OPEN.includes(status);
}

function serializeStage(stage: { interviewerIds: string } & Record<string, unknown>) {
  return { ...stage, interviewerIds: parseIdList(stage.interviewerIds) };
}

function serializeSchedule(row: { id: string; interviewerIds: string } & Record<string, unknown>) {
  return {
    ...row,
    interviewerIds: parseIdList(row.interviewerIds),
    candidateConfirmation: getInterviewConfirmation(row.id),
  };
}

const MAX_RESCHEDULES_PER_ROUND = 2;

function rescheduleMessage(stageName: string, candidateName: string) {
  return `${stageName} rescheduled for ${candidateName}`;
}

async function nextCode(organizationId: string): Promise<string> {
  const count = await prisma.recruitmentRequisition.count({ where: { organizationId } });
  return `REQ-${String(count + 1).padStart(4, '0')}`;
}

async function canViewRequisition(req: AuthRequest, requisition: { requestedById: string; assignedHrUserId: string; departmentId: string; organizationId: string }) {
  if (req.user?.isSuperAdmin || req.user?.role === 'admin') return true;
  if (await isHrUser(req)) return true;
  if (requisition.requestedById === req.user?.userId) return true;
  if (requisition.assignedHrUserId === req.user?.userId) return true;
  if (req.user?.role === 'hod') {
    const me = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { departmentId: true } });
    return me?.departmentId === requisition.departmentId;
  }
  return false;
}

export const getRecruitmentMeta = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const [departments, hrUsers, users, hrDepartmentIds] = await Promise.all([
      prisma.department.findMany({
        where: { organizationId, isDiscontinued: false },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
      listHrRequestRecipients(organizationId),
      prisma.user.findMany({
        where: { organizationId, active: true },
        select: { id: true, name: true, email: true, role: true, departmentId: true },
        orderBy: { name: 'asc' },
      }),
      findHrDepartmentIds(organizationId),
    ]);
    const departmentName = Object.fromEntries(departments.map((d) => [d.id, d.name.trim()]));
    res.json({
      canSubmit: isHigherSubmitter(req),
      isHr: await isHrUser(req),
      departments,
      hrDepartmentId: hrDepartmentIds[0] || null,
      hrDepartmentIds,
      hrUsers,
      users: users.map((u) => ({
        ...u,
        departmentName: u.departmentId ? departmentName[u.departmentId] || 'Unassigned' : 'Unassigned',
      })),
      jobRoles: listJobRoles(organizationId),
      workLocations: listWorkLocations(organizationId),
      defaultWorkLocation: DEFAULT_WORK_LOCATION,
      offerTemplate: getOfferTemplate(organizationId),
      evaluationTemplates: listEvaluationTemplates(),
      defaultEvaluationTemplateId: getDefaultEvaluationTemplateId(organizationId),
    });
  } catch (e) {
    console.error('getRecruitmentMeta', e);
    res.status(500).json({ error: 'Failed to load recruitment setup' });
  }
};

export const getRecruitmentOfferTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    res.json(getOfferTemplate(organizationId));
  } catch (e) {
    console.error('getRecruitmentOfferTemplate', e);
    res.status(500).json({ error: 'Failed to load offer template' });
  }
};

export const getRecruitmentEvaluationTemplates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    res.json({
      templates: listEvaluationTemplates(),
      defaultTemplateId: getDefaultEvaluationTemplateId(organizationId),
    });
  } catch (e) {
    console.error('getRecruitmentEvaluationTemplates', e);
    res.status(500).json({ error: 'Failed to load evaluation templates' });
  }
};

export const saveRecruitmentDefaultEvaluationTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const template = setDefaultEvaluationTemplate(organizationId, String(req.body?.templateId || ''));
    res.json({
      templates: listEvaluationTemplates(),
      defaultTemplateId: template.id,
    });
  } catch (e: any) {
    console.error('saveRecruitmentDefaultEvaluationTemplate', e);
    res.status(400).json({ error: e?.message || 'Failed to save default evaluation template' });
  }
};

export const applyRequisitionEvaluationTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const organizationId = orgId(req);
    const row = await prisma.recruitmentRequisition.findUnique({ where: { id: req.params.id } });
    if (!row || row.organizationId !== organizationId) {
      res.status(404).json({ error: 'Requisition not found' });
      return;
    }
    if (!recruitmentOpen(row.status) && row.status !== 'on_hold') {
      res.status(400).json({ error: 'Approve the requisition before applying an evaluation template' });
      return;
    }
    const template = getEvaluationTemplate(String(req.body?.templateId || getDefaultEvaluationTemplateId(organizationId!)));
    bindRequisitionTemplate(row.id, template.id);
    const applyRounds = req.body?.applyRounds !== false;
    const result = applyRounds ? await applyTemplateRounds(row.id, template) : { applied: false };
    const stages = await prisma.interviewStage.findMany({ where: { requisitionId: row.id }, orderBy: { roundOrder: 'asc' } });
    await logActivity({
      requisitionId: row.id,
      actorId: req.user!.userId,
      type: 'pipeline',
      message: result.applied
        ? `${template.name} applied. Interview rounds now follow this template.`
        : `${template.name} selected for evaluations.${result.reason ? ` ${result.reason}` : ''}`,
    });
    res.json({
      evaluationTemplate: template,
      stages: stages.map(serializeStage),
      applied: result.applied,
      reason: result.reason || null,
    });
  } catch (e: any) {
    console.error('applyRequisitionEvaluationTemplate', e);
    res.status(500).json({ error: e?.message || 'Failed to apply evaluation template' });
  }
};

export const saveRecruitmentOfferTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const template = saveOfferTemplate(organizationId, {
      subject: req.body?.subject,
      body: req.body?.body,
    });
    res.json(template);
  } catch (e) {
    console.error('saveRecruitmentOfferTemplate', e);
    res.status(500).json({ error: 'Failed to save offer template' });
  }
};

export const createJobRole = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const role = addJobRole(organizationId, {
      designation: req.body?.designation,
      department: req.body?.department,
    });
    res.status(201).json({ role, jobRoles: listJobRoles(organizationId) });
  } catch (e: any) {
    console.error('createJobRole', e);
    res.status(400).json({ error: e?.message || 'Failed to add job role' });
  }
};

export const createWorkLocation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const location = addWorkLocation(organizationId, req.body?.name);
    res.status(201).json({ location, workLocations: listWorkLocations(organizationId) });
  } catch (e: any) {
    console.error('createWorkLocation', e);
    res.status(400).json({ error: e?.message || 'Failed to add work location' });
  }
};

export const saveWorkLocation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const location = updateWorkLocation(organizationId, req.body?.from, req.body?.to);
    res.json({ location, workLocations: listWorkLocations(organizationId) });
  } catch (e: any) {
    console.error('saveWorkLocation', e);
    res.status(400).json({ error: e?.message || 'Failed to update work location' });
  }
};

async function requisitionVisibilityWhere(req: AuthRequest, organizationId: string) {
  const hr = await isHrUser(req);
  const where: any = { organizationId };
  if (!hr && !req.user?.isSuperAdmin && req.user?.role !== 'admin') {
    if (req.user?.role === 'hod') {
      const me = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { departmentId: true } });
      where.OR = [{ requestedById: req.user.userId }, { departmentId: me?.departmentId || '__none__' }];
    } else if (isHigherSubmitter(req)) {
      where.requestedById = req.user!.userId;
    } else {
      const assigned = await prisma.interviewSchedule.findMany({
        where: { organizationId },
        select: { interviewerIds: true, application: { select: { requisitionId: true } } },
      });
      const ids = assigned
        .filter((row) => parseIdList(row.interviewerIds).includes(req.user!.userId))
        .map((row) => row.application.requisitionId);
      where.id = { in: ids.length ? ids : ['__none__'] };
    }
  }
  return where;
}

function interviewBucket(status: string, scheduledAt: Date) {
  if (status === 'completed') return 'done';
  if (status === 'cancelled') return 'cancelled';
  if (new Date(scheduledAt).getTime() <= Date.now()) return 'under_process';
  if (status === 'rescheduled') return 'rescheduled';
  return 'scheduled';
}

export const getRecruitmentOverview = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const where = await requisitionVisibilityWhere(req, organizationId);
    const requisitions = await prisma.recruitmentRequisition.findMany({
      where,
      select: {
        id: true,
        requisitionCode: true,
        jobTitle: true,
        applications: {
          select: {
            id: true,
            status: true,
            candidate: { select: { name: true, email: true } },
            interviews: {
              select: {
                id: true,
                scheduledAt: true,
                status: true,
                mode: true,
                durationMinutes: true,
                stage: { select: { name: true } },
              },
              orderBy: { scheduledAt: 'asc' },
            },
          },
        },
      },
    });
    const interviews = requisitions.flatMap((requisition) =>
      requisition.applications.flatMap((app) =>
        app.interviews.map((iv) => ({
          id: iv.id,
          scheduledAt: iv.scheduledAt,
          status: iv.status,
          bucket: interviewBucket(iv.status, iv.scheduledAt),
          mode: iv.mode,
          durationMinutes: iv.durationMinutes,
          stageName: iv.stage?.name || 'Interview',
          candidateName: app.candidate?.name || 'Candidate',
          candidateEmail: app.candidate?.email || '',
          applicationStatus: app.status,
          requisitionId: requisition.id,
          requisitionCode: requisition.requisitionCode,
          jobTitle: requisition.jobTitle,
        })),
      ),
    );
    const applications = requisitions.flatMap((requisition) => requisition.applications);
    const countStatus = (statuses: string[]) => applications.filter((app) => statuses.includes(app.status)).length;
    res.json({
      interviews: {
        total: interviews.length,
        scheduled: interviews.filter((iv) => iv.bucket === 'scheduled').length,
        rescheduled: interviews.filter((iv) => iv.status === 'rescheduled' && iv.bucket !== 'done' && iv.bucket !== 'cancelled').length,
        underProcess: interviews.filter((iv) => iv.bucket === 'under_process').length,
        done: interviews.filter((iv) => iv.bucket === 'done').length,
        cancelled: interviews.filter((iv) => iv.bucket === 'cancelled').length,
      },
      candidates: {
        listed: applications.length,
        underReview: countStatus(['received', 'under_review']),
        shortlisted: countStatus(['shortlisted']),
        onHold: countStatus(['on_hold']),
        notSuitable: countStatus(['not_suitable']),
        inInterview: countStatus(['interview_scheduled', 'in_progress']),
        selected: countStatus(['selected', 'offer_released', 'offer_accepted', 'joined']),
      },
      rows: interviews.sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime()),
    });
  } catch (e) {
    console.error('getRecruitmentOverview', e);
    res.status(500).json({ error: 'Failed to load recruitment overview' });
  }
};

export const listRequisitions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const where = await requisitionVisibilityWhere(req, organizationId);
    const rows = await prisma.recruitmentRequisition.findMany({
      where,
      include: {
        department: { select: { id: true, name: true } },
        requestedBy: { select: { id: true, name: true } },
        assignedHrUser: { select: { id: true, name: true, email: true } },
        _count: { select: { applications: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json(rows);
  } catch (e) {
    console.error('listRequisitions', e);
    res.status(500).json({ error: 'Failed to list requisitions' });
  }
};

export const createRequisition = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isHigherSubmitter(req)) {
      res.status(403).json({ error: 'Only HOD, admin, and higher roles can submit a requisition' });
      return;
    }
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const hrUsers = await listHrRequestRecipients(organizationId);
    const assignedHrUserId = String(req.body?.assignedHrUserId || '');
    if (!hrUsers.some((u) => u.id === assignedHrUserId)) {
      res.status(400).json({ error: 'Select an HR user from the HR department' });
      return;
    }
    const departmentId = String(req.body?.departmentId || '');
    const department = await prisma.department.findFirst({ where: { id: departmentId, organizationId } });
    if (!department) {
      res.status(400).json({ error: 'Select a department' });
      return;
    }
    if (!req.body?.jobTitle) {
      res.status(400).json({ error: 'Job title is required' });
      return;
    }
    const created = await prisma.recruitmentRequisition.create({
      data: {
        organizationId,
        requisitionCode: await nextCode(organizationId),
        departmentId,
        requestedById: req.user!.userId,
        assignedHrUserId,
        jobTitle: String(req.body.jobTitle).trim(),
        positions: Math.max(1, Number(req.body.positions) || 1),
        employmentType: req.body.employmentType || 'permanent',
        jobDescription: req.body.jobDescription || null,
        requiredSkills: req.body.requiredSkills || null,
        experienceMin: req.body.experienceMin !== undefined && req.body.experienceMin !== '' ? Number(req.body.experienceMin) : null,
        experienceMax: req.body.experienceMax !== undefined && req.body.experienceMax !== '' ? Number(req.body.experienceMax) : null,
        qualification: req.body.qualification || null,
        salaryMin: req.body.salaryMin !== undefined && req.body.salaryMin !== '' ? Number(req.body.salaryMin) : null,
        salaryMax: req.body.salaryMax !== undefined && req.body.salaryMax !== '' ? Number(req.body.salaryMax) : null,
        workLocation: req.body.workLocation || null,
        priority: ['p0', 'p1', 'p2', 'p3'].includes(req.body.priority) ? req.body.priority : 'p3',
        targetJoiningDate: requisitionTargetDate(req.body.priority, req.body.targetJoiningDate),
        justification: req.body.justification || null,
        vacancyType: req.body.vacancyType || 'new',
        replacementEmployee: req.body.replacementEmployee || null,
        jdAttachmentUrl: req.body.jdAttachmentUrl || null,
        status: 'submitted',
      },
    });
    await logActivity({
      requisitionId: created.id,
      actorId: req.user!.userId,
      type: 'submitted',
      message: `${req.user!.name} submitted ${created.requisitionCode} to HR`,
    });
    await createNotification({
      userId: assignedHrUserId,
      type: 'recruitment_requisition',
      title: 'New manpower requisition',
      message: `${created.requisitionCode}: ${created.jobTitle}`,
      link: `/recruitment/requisitions/${created.id}`,
    }).catch(() => undefined);
    res.status(201).json(created);
  } catch (e) {
    console.error('createRequisition', e);
    res.status(500).json({ error: 'Failed to create requisition' });
  }
};

export const getRequisition = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    const row = await prisma.recruitmentRequisition.findUnique({
      where: { id: req.params.id },
      include: {
        department: { select: { id: true, name: true } },
        requestedBy: { select: { id: true, name: true, email: true } },
        assignedHrUser: { select: { id: true, name: true, email: true } },
        stages: { orderBy: { roundOrder: 'asc' } },
        activities: { orderBy: { createdAt: 'desc' }, take: 40 },
        applications: {
          include: {
            candidate: true,
            submissions: { include: { consultancy: true } },
            interviews: { include: { stage: true, evaluations: true }, orderBy: { scheduledAt: 'asc' } },
            offer: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!row || row.organizationId !== organizationId) {
      res.status(404).json({ error: 'Requisition not found' });
      return;
    }
    if (!(await canViewRequisition(req, row))) {
      const interviewer = row.applications.some((app) =>
        app.interviews.some((iv) => parseIdList(iv.interviewerIds).includes(req.user!.userId)),
      );
      if (!interviewer) {
        res.status(403).json({ error: 'Not allowed' });
        return;
      }
    }
    if (recruitmentOpen(row.status) || row.status === 'on_hold') {
      await ensureRequisitionPipeline(organizationId!, row.id);
      row.stages = await prisma.interviewStage.findMany({ where: { requisitionId: row.id }, orderBy: { roundOrder: 'asc' } });
    }
    const evaluationTemplate = getRequisitionEvaluationTemplate(row.id, organizationId!);
    const rescheduleLogs = await prisma.recruitmentActivity.findMany({
      where: { requisitionId: row.id, type: 'interview_rescheduled' },
      select: { applicationId: true, message: true },
    });
    const interviewerIds = [
      ...new Set(row.applications.flatMap((app) => app.interviews.flatMap((iv) => parseIdList(iv.interviewerIds)))),
      ...new Set(row.stages.flatMap((stage) => parseIdList(stage.interviewerIds))),
      ...new Set(row.applications.flatMap((app) => app.interviews.flatMap((iv) => iv.evaluations.map((ev) => ev.interviewerId)))),
    ];
    const panelUsers = interviewerIds.length
      ? await prisma.user.findMany({
          where: { id: { in: interviewerIds } },
          select: { id: true, name: true, email: true, role: true, departmentId: true },
        })
      : [];
    const panelById = Object.fromEntries(panelUsers.map((u) => [u.id, u]));
    let canReview = row.requestedById === req.user?.userId || !!req.user?.isSuperAdmin || req.user?.role === 'admin';
    if (!canReview && req.user?.role === 'hod') {
      const me = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { departmentId: true } });
      canReview = me?.departmentId === row.departmentId;
    }
    res.json({
      ...row,
      stages: row.stages.map((stage) => {
        const serialized = serializeStage(stage);
        return {
          ...serialized,
          interviewers: serialized.interviewerIds.map((id) => panelById[id]).filter(Boolean),
        };
      }),
      applications: row.applications.map((app) => ({
        ...app,
        offer: app.offer ? { ...app.offer, ...getOfferExtras(app.id) } : null,
        offerExtras: getOfferExtras(app.id),
        evaluationCloseout: getEvaluationCloseout(app.id),
        interviews: app.interviews.map((iv) => {
          const serialized = serializeSchedule(iv);
          const rescheduleCount = rescheduleLogs.filter((log) =>
            log.applicationId === app.id && log.message === rescheduleMessage(iv.stage.name, app.candidate.name),
          ).length;
          return {
            ...serialized,
            rescheduleCount,
            reschedulesRemaining: Math.max(0, MAX_RESCHEDULES_PER_ROUND - rescheduleCount),
            interviewers: serialized.interviewerIds.map((id) => panelById[id]).filter(Boolean),
            evaluations: iv.evaluations.map((ev) => ({
              ...ev,
              interviewer: panelById[ev.interviewerId] || null,
            })),
          };
        }),
      })),
      isHr: await isHrUser(req),
      canSubmit: isHigherSubmitter(req),
      canReview,
      recruitmentOpen: recruitmentOpen(row.status),
      evaluationTemplate,
      defaultEvaluationTemplateId: getDefaultEvaluationTemplateId(organizationId!),
    });
  } catch (e) {
    console.error('getRequisition', e);
    res.status(500).json({ error: 'Failed to load requisition' });
  }
};

export const updateRequisitionStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const organizationId = orgId(req);
    const row = await prisma.recruitmentRequisition.findUnique({ where: { id: req.params.id } });
    if (!row || row.organizationId !== organizationId) {
      res.status(404).json({ error: 'Requisition not found' });
      return;
    }
    const status = String(req.body?.status || '');
    const allowed = ['submitted', 'returned', 'approved', 'rejected', 'recruitment_in_progress', 'on_hold', 'fulfilled', 'closed', 'cancelled'];
    if (!allowed.includes(status)) {
      res.status(400).json({ error: 'Invalid status' });
      return;
    }
    const updated = await prisma.recruitmentRequisition.update({
      where: { id: row.id },
      data: { status, hrRemarks: req.body?.hrRemarks !== undefined ? String(req.body.hrRemarks) : row.hrRemarks },
    });
    if (status === 'approved' || status === 'recruitment_in_progress') {
      const existing = await prisma.interviewStage.count({ where: { requisitionId: row.id } });
      if (!existing) {
        const template = getDefaultEvaluationTemplate(organizationId!);
        bindRequisitionTemplate(row.id, template.id);
        await prisma.interviewStage.createMany({
          data: stagesForTemplate(template).map((s) => ({ ...s, requisitionId: row.id })),
        });
      } else {
        await ensureRequisitionPipeline(organizationId!, row.id);
      }
      if (status === 'approved') {
        await prisma.recruitmentRequisition.update({
          where: { id: row.id },
          data: { status: 'recruitment_in_progress' },
        });
        updated.status = 'recruitment_in_progress';
      }
    }
    await logActivity({
      requisitionId: row.id,
      actorId: req.user!.userId,
      type: 'status',
      message: `Status set to ${updated.status}`,
    });
    res.json(updated);
  } catch (e) {
    console.error('updateRequisitionStatus', e);
    res.status(500).json({ error: 'Failed to update requisition' });
  }
};

export const saveStages = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const organizationId = orgId(req);
    const row = await prisma.recruitmentRequisition.findUnique({ where: { id: req.params.id } });
    if (!row || row.organizationId !== organizationId) {
      res.status(404).json({ error: 'Requisition not found' });
      return;
    }
    if (!recruitmentOpen(row.status) && row.status !== 'on_hold') {
      res.status(400).json({ error: 'Approve the requisition before setting the interview pipeline' });
      return;
    }
    const stages = Array.isArray(req.body?.stages) ? req.body.stages : [];
    if (!stages.length) {
      res.status(400).json({ error: 'Keep at least one interview stage' });
      return;
    }
    const existing = await prisma.interviewStage.findMany({
      where: { requisitionId: row.id },
      include: { _count: { select: { interviews: true } } },
    });
    const incomingIds = new Set(
      stages.map((s: any) => String(s.id || '')).filter((id: string) => existing.some((rowStage) => rowStage.id === id)),
    );
    for (const stage of existing) {
      if (incomingIds.has(stage.id)) continue;
      if (stage._count.interviews > 0) {
        res.status(400).json({ error: `Cannot remove ${stage.name} because interviews are already scheduled` });
        return;
      }
      await prisma.interviewStage.delete({ where: { id: stage.id } });
    }
    for (let i = 0; i < stages.length; i += 1) {
      const incoming = stages[i];
      const payload = {
        name: String(incoming.name || `Round ${i + 1}`).trim(),
        roundOrder: Number(incoming.roundOrder) || i + 1,
        focus: incoming.focus ? String(incoming.focus) : null,
        interviewerIds: JSON.stringify(parseIdList(incoming.interviewerIds)),
      };
      if (incoming.id && incomingIds.has(String(incoming.id))) {
        await prisma.interviewStage.update({ where: { id: String(incoming.id) }, data: payload });
      } else {
        await prisma.interviewStage.create({ data: { ...payload, requisitionId: row.id } });
      }
    }
    await logActivity({
      requisitionId: row.id,
      actorId: req.user!.userId,
      type: 'pipeline',
      message: `Interview pipeline saved with ${stages.length} stage${stages.length === 1 ? '' : 's'}`,
    });
    const next = await prisma.interviewStage.findMany({ where: { requisitionId: row.id }, orderBy: { roundOrder: 'asc' } });
    res.json(next.map(serializeStage));
  } catch (e) {
    console.error('saveStages', e);
    res.status(500).json({ error: 'Failed to save interview stages' });
  }
};

export const listConsultancies = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const rows = await prisma.consultancy.findMany({ where: { organizationId }, orderBy: { name: 'asc' } });
    res.json(rows);
  } catch (e) {
    console.error('listConsultancies', e);
    res.status(500).json({ error: 'Failed to list consultancies' });
  }
};

export const saveConsultancy = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const organizationId = orgId(req);
    if (!organizationId || !req.body?.name) {
      res.status(400).json({ error: 'Name is required' });
      return;
    }
    const data = {
      name: String(req.body.name).trim(),
      contactPerson: req.body.contactPerson || null,
      email: req.body.email || null,
      phone: req.body.phone || null,
      specialization: req.body.specialization || null,
      status: req.body.status || 'active',
      notes: req.body.notes || null,
    };
    const row = req.params.id
      ? await prisma.consultancy.update({ where: { id: req.params.id }, data })
      : await prisma.consultancy.create({ data: { ...data, organizationId } });
    res.json(row);
  } catch (e) {
    console.error('saveConsultancy', e);
    res.status(500).json({ error: 'Failed to save consultancy' });
  }
};

export const listCandidates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const rows = await prisma.candidate.findMany({
      where: { organizationId },
      include: { applications: { select: { id: true, status: true, requisitionId: true } } },
      orderBy: { name: 'asc' },
    });
    res.json(rows);
  } catch (e) {
    console.error('listCandidates', e);
    res.status(500).json({ error: 'Failed to list candidates' });
  }
};

export const scanResume = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: 'Upload a resume file to scan' });
      return;
    }
    const scanned = await scanResumeFile(req.file.path, req.file.mimetype);
    const relativePath = `uploads/general/${req.file.filename}`;
    res.json({
      resumeUrl: relativePath,
      originalName: req.file.originalname,
      ocrUsed: scanned.ocrUsed,
      fields: scanned.fields,
      filled: Object.values(scanned.fields).filter(Boolean).length,
    });
  } catch (e) {
    console.error('scanResume', e);
    res.status(500).json({ error: 'Failed to scan resume' });
  }
};

export const previewResumeFile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const disk = resolveResumeDiskPath(String(req.query.path || ''));
    if (!disk) {
      res.status(404).json({ error: 'Resume file not found' });
      return;
    }
    res.setHeader('Content-Type', resumeContentType(disk));
    res.setHeader('Content-Disposition', `inline; filename="${path.basename(disk)}"`);
    res.sendFile(disk);
  } catch (e) {
    console.error('previewResumeFile', e);
    res.status(500).json({ error: 'Failed to open resume file' });
  }
};

export const previewResume = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const disk = resolveResumeDiskPath(String(req.query.path || ''));
    if (!disk) {
      res.status(404).json({ error: 'Resume file not found' });
      return;
    }
    const ext = path.extname(disk).toLowerCase();
    if (['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext)) {
      res.json({ kind: ext === '.pdf' ? 'pdf' : 'image', path: String(req.query.path || '') });
      return;
    }
    const html = await previewResumeHtml(disk);
    res.json({ kind: 'html', html });
  } catch (e) {
    console.error('previewResume', e);
    res.status(500).json({ error: 'Failed to preview resume' });
  }
};

export const addCandidateToRequisition = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const organizationId = orgId(req);
    const requisition = await prisma.recruitmentRequisition.findUnique({ where: { id: req.params.id } });
    if (!requisition || requisition.organizationId !== organizationId) {
      res.status(404).json({ error: 'Requisition not found' });
      return;
    }
    if (!recruitmentOpen(requisition.status)) {
      res.status(400).json({ error: 'Approve the requisition before adding candidates' });
      return;
    }
    const email = String(req.body?.email || '').trim().toLowerCase();
    const name = String(req.body?.name || '').trim();
    const resumeUrl = String(req.body?.resumeUrl || '').trim();
    if (!email || !name) {
      res.status(400).json({ error: 'Candidate name and email are required' });
      return;
    }
    if (!resumeUrl) {
      res.status(400).json({ error: 'Upload the candidate resume before sending it for review' });
      return;
    }
    const candidate = await prisma.candidate.upsert({
      where: { organizationId_email: { organizationId: organizationId!, email } },
      create: {
        organizationId: organizationId!,
        name,
        email,
        phone: req.body.phone || null,
        totalExperience: req.body.totalExperience !== undefined && req.body.totalExperience !== '' ? Number(req.body.totalExperience) : null,
        currentCompany: req.body.currentCompany || null,
        currentCtc: req.body.currentCtc !== undefined && req.body.currentCtc !== '' ? Number(req.body.currentCtc) : null,
        expectedCtc: req.body.expectedCtc !== undefined && req.body.expectedCtc !== '' ? Number(req.body.expectedCtc) : null,
        noticePeriod: req.body.noticePeriod || null,
        location: req.body.location || null,
        resumeUrl: req.body.resumeUrl || null,
      },
      update: {
        name,
        phone: req.body.phone || undefined,
        totalExperience: req.body.totalExperience !== undefined && req.body.totalExperience !== '' ? Number(req.body.totalExperience) : undefined,
        currentCompany: req.body.currentCompany || undefined,
        currentCtc: req.body.currentCtc !== undefined && req.body.currentCtc !== '' ? Number(req.body.currentCtc) : undefined,
        expectedCtc: req.body.expectedCtc !== undefined && req.body.expectedCtc !== '' ? Number(req.body.expectedCtc) : undefined,
        noticePeriod: req.body.noticePeriod || undefined,
        location: req.body.location || undefined,
        resumeUrl: req.body.resumeUrl || undefined,
      },
    });
    const application = await prisma.candidateApplication.upsert({
      where: { requisitionId_candidateId: { requisitionId: requisition.id, candidateId: candidate.id } },
      create: {
        organizationId: organizationId!,
        requisitionId: requisition.id,
        candidateId: candidate.id,
        status: 'under_review',
        assignedRecruiterId: requisition.assignedHrUserId,
      },
      update: {},
    });
    await prisma.candidateSubmission.create({
      data: {
        applicationId: application.id,
        sourceType: req.body.sourceType || 'direct',
        consultancyId: req.body.consultancyId || null,
        notes: req.body.notes || null,
      },
    });
    await logActivity({
      requisitionId: requisition.id,
      applicationId: application.id,
      actorId: req.user!.userId,
      type: 'candidate_added',
      message: `${candidate.name} resume uploaded and sent to ${requisition.requestedById === req.user!.userId ? 'review' : 'the requester'} for shortlisting`,
    });
    await createNotification({
      userId: requisition.requestedById,
      type: 'recruitment_resume_review',
      title: 'Resume ready for review',
      message: `${candidate.name} · ${requisition.jobTitle}`,
      link: `/recruitment/requisitions/${requisition.id}`,
    }).catch(() => undefined);
    res.status(201).json({ candidate, application });
  } catch (e) {
    console.error('addCandidateToRequisition', e);
    res.status(500).json({ error: 'Failed to add candidate' });
  }
};

export const updateApplication = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const app = await prisma.candidateApplication.findUnique({
      where: { id: req.params.applicationId },
      include: { requisition: true },
    });
    if (!app || app.organizationId !== orgId(req)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    if (!recruitmentOpen(app.requisition.status)) {
      res.status(400).json({ error: 'Approve the requisition before screening candidates' });
      return;
    }
    if (String(req.body.status || '') === 'selected') {
      const siblings = await prisma.candidateApplication.findMany({
        where: { requisitionId: app.requisitionId },
        select: { id: true, status: true },
      });
      const limit = requestedPositions(app.requisition.positions);
      if (occupyingOfferSlots(siblings, app.id) >= limit) {
        res.status(400).json({ error: `Only ${limit} candidate${limit === 1 ? '' : 's'} can be selected for this role` });
        return;
      }
    }
    const updated = await prisma.candidateApplication.update({
      where: { id: app.id },
      data: {
        ...(req.body.status ? { status: String(req.body.status) } : {}),
        ...(req.body.screeningRemarks !== undefined ? { screeningRemarks: String(req.body.screeningRemarks) } : {}),
        ...(req.body.decision !== undefined ? { decision: String(req.body.decision) } : {}),
      },
    });
    await logActivity({
      requisitionId: app.requisitionId,
      applicationId: app.id,
      actorId: req.user!.userId,
      type: 'application',
      message: `Application ${updated.status}${updated.decision ? ` · ${updated.decision}` : ''}`,
    });
    res.json(updated);
  } catch (e) {
    console.error('updateApplication', e);
    res.status(500).json({ error: 'Failed to update application' });
  }
};

export const saveApplicationEvaluationCloseout = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const app = await prisma.candidateApplication.findUnique({
      where: { id: req.params.applicationId },
      include: { candidate: true },
    });
    if (!app || app.organizationId !== orgId(req)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    const closeout = saveEvaluationCloseout(app.id, req.body || {});
    await logActivity({
      requisitionId: app.requisitionId,
      applicationId: app.id,
      actorId: req.user!.userId,
      type: 'evaluation',
      message: `Final evaluation saved for ${app.candidate.name}${closeout.directorDecision ? ` · ${closeout.directorDecision.replace(/_/g, ' ')}` : ''}`,
    });
    res.json(closeout);
  } catch (e: any) {
    console.error('saveApplicationEvaluationCloseout', e);
    res.status(400).json({ error: e?.message || 'Failed to save final evaluation' });
  }
};

export const reviewCandidate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const app = await prisma.candidateApplication.findUnique({
      where: { id: req.params.applicationId },
      include: { requisition: true, candidate: true },
    });
    if (!app || app.organizationId !== orgId(req)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    let canReview = app.requisition.requestedById === req.user?.userId || !!req.user?.isSuperAdmin || req.user?.role === 'admin';
    if (!canReview && req.user?.role === 'hod') {
      const me = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { departmentId: true } });
      canReview = me?.departmentId === app.requisition.departmentId;
    }
    if (!canReview) {
      res.status(403).json({ error: 'Only the requester or department HOD can shortlist this candidate' });
      return;
    }
    if (!recruitmentOpen(app.requisition.status)) {
      res.status(400).json({ error: 'Approve the requisition before reviewing candidates' });
      return;
    }
    const status = String(req.body?.status || '');
    if (!['shortlisted', 'not_suitable', 'on_hold'].includes(status)) {
      res.status(400).json({ error: 'Choose shortlist, hold, or not suitable' });
      return;
    }
    const updated = await prisma.candidateApplication.update({
      where: { id: app.id },
      data: {
        status,
        screeningRemarks: req.body.screeningRemarks !== undefined ? String(req.body.screeningRemarks) : app.screeningRemarks,
        decision: status,
      },
    });
    await logActivity({
      requisitionId: app.requisitionId,
      applicationId: app.id,
      actorId: req.user!.userId,
      type: 'shortlist',
      message: `${req.user!.name} marked ${app.candidate.name} as ${status.replace(/_/g, ' ')}`,
    });
    if (status === 'shortlisted') {
      await createNotification({
        userId: app.requisition.assignedHrUserId,
        type: 'recruitment_shortlisted',
        title: 'Candidate shortlisted',
        message: `${app.candidate.name} is ready for interview scheduling`,
        link: `/recruitment/requisitions/${app.requisitionId}`,
      }).catch(() => undefined);
    }
    res.json(updated);
  } catch (e) {
    console.error('reviewCandidate', e);
    res.status(500).json({ error: 'Failed to review candidate' });
  }
};

type ScheduleInterviewInput = {
  applicationId: string;
  stageId: string;
  scheduledAt?: string;
  durationMinutes?: number;
  timezone?: string;
  mode?: string;
  location?: string | null;
  meetingLink?: string | null;
  interviewerIds?: unknown;
  requisitionId?: string;
  actorId: string;
  actorName?: string;
  organizationId: string | null;
};

type ScheduleInterviewResult =
  | { ok: true; schedule: ReturnType<typeof serializeSchedule> & { mail?: unknown } }
  | { ok: false; status: number; error: string };

async function createScheduledInterview(input: ScheduleInterviewInput): Promise<ScheduleInterviewResult> {
  const app = await prisma.candidateApplication.findUnique({
    where: { id: input.applicationId },
    include: { candidate: true, requisition: true },
  });
  if (!app || app.organizationId !== input.organizationId) {
    return { ok: false, status: 404, error: 'Application not found' };
  }
  if (input.requisitionId && app.requisitionId !== input.requisitionId) {
    return { ok: false, status: 400, error: 'Candidate does not belong to this requisition' };
  }
  if (!recruitmentOpen(app.requisition.status)) {
    return { ok: false, status: 400, error: 'Approve the requisition before scheduling interviews' };
  }
  if (!['shortlisted', 'interview_scheduled', 'in_progress'].includes(app.status)) {
    return { ok: false, status: 400, error: 'The requester must shortlist this candidate before interview scheduling' };
  }
  const stage = await prisma.interviewStage.findUnique({ where: { id: String(input.stageId || '') } });
  if (!stage || stage.requisitionId !== app.requisitionId) {
    return { ok: false, status: 400, error: 'Select an interview stage' };
  }
  const existing = await prisma.interviewSchedule.findFirst({
    where: { applicationId: app.id, stageId: stage.id, status: { not: 'cancelled' } },
    select: { id: true },
  });
  if (existing) {
    return { ok: false, status: 400, error: `${stage.name} is already scheduled for ${app.candidate.name}` };
  }
  const interviewerIds = parseIdList(
    Array.isArray(input.interviewerIds) && input.interviewerIds.length ? input.interviewerIds : stage.interviewerIds,
  );
  if (!interviewerIds.length) {
    return { ok: false, status: 400, error: `Assign at least one interviewer for ${stage.name}` };
  }
  if (!input.scheduledAt) {
    return { ok: false, status: 400, error: 'Interview date and time are required' };
  }
  const schedule = await prisma.interviewSchedule.create({
    data: {
      organizationId: app.organizationId,
      applicationId: app.id,
      stageId: stage.id,
      scheduledAt: new Date(input.scheduledAt),
      durationMinutes: Number(input.durationMinutes) || 60,
      timezone: input.timezone || 'Asia/Kolkata',
      mode: input.mode || 'online',
      location: input.location || null,
      meetingLink: input.meetingLink || null,
      interviewerIds: JSON.stringify(interviewerIds),
      status: 'scheduled',
    },
  });
  await prisma.candidateApplication.update({
    where: { id: app.id },
    data: { status: 'interview_scheduled' },
  });

  const interviewers = await prisma.user.findMany({
    where: { id: { in: interviewerIds } },
    select: { id: true, name: true, email: true },
  });
  const whenLabel = new Date(schedule.scheduledAt).toLocaleString('en-IN', { timeZone: schedule.timezone });
  resetInterviewConfirmation(schedule.id, schedule.scheduledAt, input.actorId);
  const mail = await sendInterviewScheduledMails({
    candidate: { name: app.candidate.name, email: app.candidate.email },
    interviewers,
    jobTitle: app.requisition.jobTitle,
    roundName: stage.name,
    whenLabel,
    mode: schedule.mode,
    location: schedule.location,
    meetingLink: schedule.meetingLink,
    durationMinutes: schedule.durationMinutes,
    resumeUrl: app.candidate.resumeUrl,
    jobDescription: app.requisition.jobDescription,
    panelNames: interviewers.map((u) => u.name),
    workspaceUrl: recruitmentWorkspaceUrl(app.requisitionId),
    sender: { userId: input.actorId, organizationId: input.organizationId, name: input.actorName },
    responseUrls: interviewResponseUrls(schedule.id, schedule.scheduledAt),
  });
  await prisma.interviewSchedule.update({
    where: { id: schedule.id },
    data: { mailSentAt: mail.candidateOk || mail.interviewerOk ? new Date() : null },
  });
  await syncInterviewCalendar(schedule.id).catch((err) => console.error('[recruitment] calendar', err));
  for (const interviewer of interviewers) {
    await createNotification({
      userId: interviewer.id,
      type: 'interview_scheduled',
      title: 'Interview scheduled',
      message: `${app.candidate.name} · ${stage.name}`,
      link: `/recruitment/requisitions/${app.requisitionId}`,
    }).catch(() => undefined);
  }
  await logActivity({
    requisitionId: app.requisitionId,
    applicationId: app.id,
    actorId: input.actorId,
    type: 'interview_scheduled',
    message: `${stage.name} scheduled for ${app.candidate.name}`,
  });
  return { ok: true, schedule: { ...serializeSchedule(schedule), mail } };
}

export const scheduleInterview = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const result = await createScheduledInterview({
      applicationId: req.params.applicationId,
      stageId: String(req.body.stageId || ''),
      scheduledAt: req.body.scheduledAt,
      durationMinutes: req.body.durationMinutes,
      timezone: req.body.timezone,
      mode: req.body.mode,
      location: req.body.location,
      meetingLink: req.body.meetingLink,
      interviewerIds: req.body.interviewerIds,
      actorId: req.user!.userId,
      actorName: req.user!.name,
      organizationId: orgId(req),
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(201).json(result.schedule);
  } catch (e) {
    console.error('scheduleInterview', e);
    res.status(500).json({ error: 'Failed to schedule interview' });
  }
};

export const scheduleInterviewsBulk = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) {
      res.status(400).json({ error: 'Add at least one interview slot' });
      return;
    }
    const scheduled: unknown[] = [];
    const failed: { applicationId?: string; stageId?: string; error: string }[] = [];
    for (const item of items) {
      const result = await createScheduledInterview({
        applicationId: String(item?.applicationId || ''),
        stageId: String(item?.stageId || ''),
        scheduledAt: item?.scheduledAt,
        durationMinutes: item?.durationMinutes ?? req.body.durationMinutes,
        timezone: item?.timezone || req.body.timezone,
        mode: item?.mode || req.body.mode,
        location: item?.location ?? req.body.location,
        meetingLink: item?.meetingLink ?? req.body.meetingLink,
        interviewerIds: item?.interviewerIds?.length ? item.interviewerIds : req.body.interviewerIds,
        requisitionId: req.params.id,
        actorId: req.user!.userId,
        actorName: req.user!.name,
        organizationId: orgId(req),
      });
      if (result.ok) scheduled.push(result.schedule);
      else failed.push({ applicationId: item?.applicationId, stageId: item?.stageId, error: result.error });
    }
    if (!scheduled.length) {
      res.status(400).json({ error: failed[0]?.error || 'Failed to schedule interviews', failed });
      return;
    }
    res.status(201).json({ scheduled, failed, count: scheduled.length });
  } catch (e) {
    console.error('scheduleInterviewsBulk', e);
    res.status(500).json({ error: 'Failed to schedule interviews' });
  }
};

export const updateInterview = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const schedule = await prisma.interviewSchedule.findUnique({
      where: { id: req.params.scheduleId },
      include: {
        stage: true,
        application: { include: { candidate: true, requisition: true } },
      },
    });
    if (!schedule || schedule.organizationId !== orgId(req)) {
      res.status(404).json({ error: 'Interview not found' });
      return;
    }
    const rescheduled = Boolean(req.body.scheduledAt) && new Date(req.body.scheduledAt).getTime() !== new Date(schedule.scheduledAt).getTime();
    const loggedReschedules = await prisma.recruitmentActivity.count({
      where: {
        applicationId: schedule.applicationId,
        type: 'interview_rescheduled',
        message: rescheduleMessage(schedule.stage.name, schedule.application.candidate.name),
      },
    });
    const usedReschedules = loggedReschedules;
    if (rescheduled && usedReschedules >= MAX_RESCHEDULES_PER_ROUND) {
      res.status(400).json({ error: 'Only two reschedules are allowed for this round and candidate' });
      return;
    }
    const updated = await prisma.interviewSchedule.update({
      where: { id: schedule.id },
      data: {
        ...(req.body.status ? { status: String(req.body.status) } : rescheduled ? { status: 'rescheduled' } : {}),
        ...(req.body.scheduledAt ? { scheduledAt: new Date(req.body.scheduledAt) } : {}),
        ...(req.body.durationMinutes !== undefined ? { durationMinutes: Number(req.body.durationMinutes) || schedule.durationMinutes } : {}),
        ...(req.body.mode ? { mode: String(req.body.mode) } : {}),
        ...(req.body.meetingLink !== undefined ? { meetingLink: req.body.meetingLink || null } : {}),
        ...(req.body.location !== undefined ? { location: req.body.location || null } : {}),
      },
    });
    await syncInterviewCalendar(updated.id).catch((err) => console.error('[recruitment] calendar', err));
    if (rescheduled || req.body.notify) {
      const interviewerIds = parseIdList(updated.interviewerIds);
      const interviewers = await prisma.user.findMany({
        where: { id: { in: interviewerIds } },
        select: { id: true, name: true, email: true },
      });
      const whenLabel = new Date(updated.scheduledAt).toLocaleString('en-IN', { timeZone: updated.timezone });
      if (rescheduled || !getInterviewConfirmation(updated.id)) {
        resetInterviewConfirmation(updated.id, updated.scheduledAt, req.user!.userId);
      }
      await sendInterviewScheduledMails({
        candidate: { name: schedule.application.candidate.name, email: schedule.application.candidate.email },
        interviewers,
        jobTitle: schedule.application.requisition.jobTitle,
        roundName: schedule.stage.name,
        whenLabel,
        mode: updated.mode,
        location: updated.location,
        meetingLink: updated.meetingLink,
        durationMinutes: updated.durationMinutes,
        resumeUrl: schedule.application.candidate.resumeUrl,
        jobDescription: schedule.application.requisition.jobDescription,
        panelNames: interviewers.map((u) => u.name),
        workspaceUrl: recruitmentWorkspaceUrl(schedule.application.requisitionId),
        rescheduled: true,
        sender: { userId: req.user!.userId, organizationId: req.user!.organizationId, name: req.user!.name },
        responseUrls: interviewResponseUrls(updated.id, updated.scheduledAt),
      });
      for (const interviewer of interviewers) {
        await createNotification({
          userId: interviewer.id,
          type: 'interview_rescheduled',
          title: 'Interview rescheduled',
          message: `${schedule.application.candidate.name} · ${schedule.stage.name}`,
          link: `/recruitment/requisitions/${schedule.application.requisitionId}`,
        }).catch(() => undefined);
      }
      if (rescheduled) {
        await logActivity({
          requisitionId: schedule.application.requisitionId,
          applicationId: schedule.applicationId,
          actorId: req.user!.userId,
          type: 'interview_rescheduled',
          message: rescheduleMessage(schedule.stage.name, schedule.application.candidate.name),
        });
      }
    }
    const rescheduleCount = rescheduled ? usedReschedules + 1 : usedReschedules;
    res.json({
      ...serializeSchedule(updated),
      rescheduleCount,
      reschedulesRemaining: Math.max(0, MAX_RESCHEDULES_PER_ROUND - rescheduleCount),
    });
  } catch (e) {
    console.error('updateInterview', e);
    res.status(500).json({ error: 'Failed to update interview' });
  }
};

export const submitEvaluation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const schedule = await prisma.interviewSchedule.findUnique({
      where: { id: req.params.scheduleId },
      include: { application: true, stage: true },
    });
    if (!schedule || schedule.organizationId !== orgId(req)) {
      res.status(404).json({ error: 'Interview not found' });
      return;
    }
    const allowed = parseIdList(schedule.interviewerIds).includes(req.user!.userId) || (await isHrUser(req));
    if (!allowed) {
      res.status(403).json({ error: 'Only assigned interviewers can submit feedback' });
      return;
    }
    const existing = await prisma.interviewEvaluation.findUnique({
      where: { scheduleId_interviewerId: { scheduleId: schedule.id, interviewerId: req.user!.userId } },
    });
    if (existing) {
      res.status(400).json({ error: 'Feedback already submitted' });
      return;
    }
    const template = getRequisitionEvaluationTemplate(schedule.application.requisitionId, schedule.organizationId);
    const normalized = normalizeEvaluationScores(req.body.scores, template, schedule.stage);
    if (!normalized.ok) {
      res.status(400).json({ error: normalized.error });
      return;
    }
    const row = await prisma.interviewEvaluation.create({
      data: {
        scheduleId: schedule.id,
        interviewerId: req.user!.userId,
        scores: JSON.stringify(normalized.scores),
        recommendation: req.body.recommendation || null,
        strengths: req.body.strengths || null,
        improvements: req.body.improvements || null,
        remarks: req.body.remarks || null,
      },
    });
    await prisma.interviewSchedule.update({ where: { id: schedule.id }, data: { status: 'completed' } });
    await prisma.candidateApplication.update({
      where: { id: schedule.applicationId },
      data: { status: 'in_progress' },
    });
    res.status(201).json(row);
  } catch (e) {
    console.error('submitEvaluation', e);
    res.status(500).json({ error: 'Failed to submit evaluation' });
  }
};

export const closeInterviewsToOffer = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const organizationId = orgId(req);
    const requisition = await prisma.recruitmentRequisition.findUnique({
      where: { id: req.params.id },
      include: {
        applications: { include: { interviews: { include: { evaluations: true } }, candidate: true } },
      },
    });
    if (!requisition || requisition.organizationId !== organizationId) {
      res.status(404).json({ error: 'Requisition not found' });
      return;
    }
    if (!recruitmentOpen(requisition.status)) {
      res.status(400).json({ error: 'Approve the requisition before closing interviews' });
      return;
    }
    const ids = Array.isArray(req.body?.applicationIds)
      ? [...new Set(req.body.applicationIds.filter((id: unknown) => typeof id === 'string' && id.trim()))]
      : [];
    if (!ids.length) {
      res.status(400).json({ error: 'Select the candidates who will move to offer' });
      return;
    }
    const limit = requestedPositions(requisition.positions);
    const already = occupyingOfferSlots(requisition.applications);
    const remaining = Math.max(0, limit - already);
    const selectedApps = requisition.applications.filter((app) => ids.includes(app.id));
    if (selectedApps.length !== ids.length) {
      res.status(400).json({ error: 'One or more selected candidates are not on this requisition' });
      return;
    }
    const unfinished = selectedApps.filter((app) => !interviewFinished(app) && !OFFER_SLOT_STATUSES.includes(app.status));
    if (unfinished.length) {
      res.status(400).json({ error: 'Close to offer only after interview feedback is done' });
      return;
    }
    const newlySelected = selectedApps.filter((app) => !OFFER_SLOT_STATUSES.includes(app.status));
    if (newlySelected.length > remaining) {
      res.status(400).json({
        error: `This role needs ${limit} ${limit === 1 ? 'person' : 'people'}. You can send ${remaining} more candidate${remaining === 1 ? '' : 's'} to offer.`,
      });
      return;
    }
    for (const app of newlySelected) {
      await prisma.candidateApplication.update({ where: { id: app.id }, data: { status: 'selected' } });
    }
    await logActivity({
      requisitionId: requisition.id,
      actorId: req.user!.userId,
      type: 'close_to_offer',
      message: `Interviews closed. ${newlySelected.length} candidate${newlySelected.length === 1 ? '' : 's'} moved to offer for ${limit} ${limit === 1 ? 'position' : 'positions'}.`,
    });
    res.json({
      selectedIds: newlySelected.map((app) => app.id),
      positions: limit,
      selectedCount: already + newlySelected.length,
    });
  } catch (e) {
    console.error('closeInterviewsToOffer', e);
    res.status(500).json({ error: 'Failed to close interviews to offer' });
  }
};

function offerExtrasFromBody(body: Record<string, unknown> | undefined): Partial<OfferExtras> {
  const attachments = Array.isArray(body?.attachments)
    ? (body.attachments as unknown[])
        .map((row) => {
          const file = (row || {}) as { url?: unknown; name?: unknown };
          const url = String(file.url || '').trim();
          const name = String(file.name || '').trim();
          if (!url) return null;
          return { url, name: name || url };
        })
        .filter((file): file is OfferFile => file !== null)
    : undefined;
  return {
    letterUrl: body?.letterUrl !== undefined ? String(body.letterUrl || '') : undefined,
    letterName: body?.letterName !== undefined ? String(body.letterName || '') : undefined,
    attachments,
    emailSubject: body?.emailSubject !== undefined ? String(body.emailSubject || '') : undefined,
    emailBody: body?.emailBody !== undefined ? String(body.emailBody || '') : undefined,
  };
}

export const saveOffer = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const app = await prisma.candidateApplication.findUnique({ where: { id: req.params.applicationId } });
    if (!app || app.organizationId !== orgId(req)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    const requisition = await prisma.recruitmentRequisition.findUnique({ where: { id: app.requisitionId } });
    if (!requisition || !recruitmentOpen(requisition.status)) {
      res.status(400).json({ error: 'Approve the requisition before recording an offer' });
      return;
    }
    if (!OFFER_SLOT_STATUSES.includes(app.status) && app.status !== 'offer_declined' && app.status !== 'did_not_join') {
      res.status(400).json({ error: 'Close interviews and select this candidate before recording an offer' });
      return;
    }
    const siblings = await prisma.candidateApplication.findMany({
      where: { requisitionId: app.requisitionId },
      select: { id: true, status: true },
    });
    const limit = requestedPositions(requisition.positions);
    if (!OFFER_SLOT_STATUSES.includes(app.status) && occupyingOfferSlots(siblings, app.id) >= limit) {
      res.status(400).json({ error: `Only ${limit} candidate${limit === 1 ? '' : 's'} can receive an offer for this role` });
      return;
    }
    const data = {
      offeredCtc: req.body.offeredCtc !== undefined && req.body.offeredCtc !== '' ? Number(req.body.offeredCtc) : null,
      designation: req.body.designation || requisition.jobTitle,
      departmentId: req.body.departmentId || requisition.departmentId,
      reportingManager: req.body.reportingManager || null,
      joiningDate: req.body.joiningDate ? new Date(req.body.joiningDate) : null,
      status: req.body.status || 'draft',
      notes: req.body.notes || null,
    };
    const offer = await prisma.offerRecord.upsert({
      where: { applicationId: app.id },
      create: { applicationId: app.id, ...data },
      update: data,
    });
    if (['released', 'accepted', 'declined', 'joined', 'did_not_join'].includes(offer.status)) {
      const map: Record<string, string> = {
        released: 'offer_released',
        accepted: 'offer_accepted',
        declined: 'offer_declined',
        joined: 'joined',
        did_not_join: 'did_not_join',
      };
      await prisma.candidateApplication.update({ where: { id: app.id }, data: { status: map[offer.status] } });
    }
    const extras = saveOfferExtras(app.id, offerExtrasFromBody(req.body));
    await logActivity({
      requisitionId: app.requisitionId,
      applicationId: app.id,
      actorId: req.user!.userId,
      type: 'offer',
      message: `Offer saved as ${offer.status}`,
    });
    res.json({ ...offer, ...extras });
  } catch (e) {
    console.error('saveOffer', e);
    res.status(500).json({ error: 'Failed to save offer' });
  }
};

export const sendOfferLetter = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await isHrUser(req))) {
      res.status(403).json({ error: 'HR only' });
      return;
    }
    const app = await prisma.candidateApplication.findUnique({
      where: { id: req.params.applicationId },
      include: { candidate: true, requisition: { include: { department: { select: { name: true } } } } },
    });
    if (!app || app.organizationId !== orgId(req)) {
      res.status(404).json({ error: 'Application not found' });
      return;
    }
    if (!recruitmentOpen(app.requisition.status)) {
      res.status(400).json({ error: 'Approve the requisition before sending an offer' });
      return;
    }
    if (!OFFER_SLOT_STATUSES.includes(app.status) && app.status !== 'selected') {
      res.status(400).json({ error: 'Select this candidate from interviews before sending an offer' });
      return;
    }
    const extrasPatch = offerExtrasFromBody(req.body);
    const extras = saveOfferExtras(app.id, extrasPatch);
    if (!extras.letterUrl) {
      res.status(400).json({ error: 'Upload the offer letter before sending' });
      return;
    }
    const letterDisk = resolveResumeDiskPath(extras.letterUrl);
    if (!letterDisk) {
      res.status(400).json({ error: 'Offer letter file was not found. Upload it again.' });
      return;
    }
    const data = {
      offeredCtc: req.body.offeredCtc !== undefined && req.body.offeredCtc !== '' ? Number(req.body.offeredCtc) : null,
      designation: req.body.designation || app.requisition.jobTitle,
      departmentId: req.body.departmentId || app.requisition.departmentId,
      reportingManager: req.body.reportingManager || null,
      joiningDate: req.body.joiningDate ? new Date(req.body.joiningDate) : null,
      status: 'released',
      notes: req.body.notes || null,
    };
    const offer = await prisma.offerRecord.upsert({
      where: { applicationId: app.id },
      create: { applicationId: app.id, ...data },
      update: data,
    });
    await prisma.candidateApplication.update({ where: { id: app.id }, data: { status: 'offer_released' } });
    const joiningLabel = offer.joiningDate ? offer.joiningDate.toLocaleDateString('en-IN') : '';
    const extraFiles = extras.attachments
      .map((file) => {
        const disk = resolveResumeDiskPath(file.url);
        return disk ? { filename: file.name || path.basename(disk), path: disk } : null;
      })
      .filter(Boolean) as { filename: string; path: string }[];
    const organizationId = orgId(req);
    const template = getOfferTemplate(organizationId || app.organizationId);
    const values = {
      candidateName: app.candidate.name,
      candidateEmail: app.candidate.email,
      designation: offer.designation || app.requisition.jobTitle,
      jobTitle: app.requisition.jobTitle,
      department: app.requisition.department?.name || 'Department',
      offeredCtc: offer.offeredCtc,
      joiningDate: joiningLabel,
      reportingManager: offer.reportingManager,
      employmentType: app.requisition.employmentType,
      workLocation: app.requisition.workLocation,
      notes: offer.notes,
    };
    const mail = await sendOfferLetterMail({
      candidate: { name: app.candidate.name, email: app.candidate.email },
      jobTitle: app.requisition.jobTitle,
      designation: offer.designation || app.requisition.jobTitle,
      departmentName: app.requisition.department?.name || 'Department',
      offeredCtc: offer.offeredCtc,
      joiningDate: joiningLabel,
      reportingManager: offer.reportingManager,
      employmentType: app.requisition.employmentType,
      workLocation: app.requisition.workLocation,
      notes: offer.notes,
      emailSubject: renderOfferTemplate(template.subject, values),
      emailBody: renderOfferTemplate(template.body, values),
      attachments: [
        { filename: extras.letterName || path.basename(letterDisk), path: letterDisk },
        ...extraFiles,
      ],
      sender: { userId: req.user!.userId, organizationId: req.user!.organizationId, name: req.user!.name },
    });
    await logActivity({
      requisitionId: app.requisitionId,
      applicationId: app.id,
      actorId: req.user!.userId,
      type: 'offer_sent',
      message: mail.ok
        ? `Offer letter emailed to ${app.candidate.name}`
        : `Offer saved, but mail to ${app.candidate.name} failed: ${mail.error || 'unknown error'}`,
    });
    if (!mail.ok) {
      res.status(502).json({ error: mail.error || 'Offer saved, but the candidate email could not be sent', offer });
      return;
    }
    res.json({ offer: { ...offer, ...extras }, mail });
  } catch (e) {
    console.error('sendOfferLetter', e);
    res.status(500).json({ error: 'Failed to send offer letter' });
  }
};

export const listMyInterviews = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = orgId(req);
    if (!organizationId) {
      res.status(400).json({ error: 'Organization required' });
      return;
    }
    const rows = await prisma.interviewSchedule.findMany({
      where: { organizationId },
      include: {
        stage: true,
        evaluations: true,
        application: { include: { candidate: true, requisition: { select: { id: true, jobTitle: true, requisitionCode: true } } } },
      },
      orderBy: { scheduledAt: 'asc' },
    });
    const mine = rows.filter((row) => parseIdList(row.interviewerIds).includes(req.user!.userId));
    res.json(mine.map(serializeSchedule));
  } catch (e) {
    console.error('listMyInterviews', e);
    res.status(500).json({ error: 'Failed to list interviews' });
  }
};
