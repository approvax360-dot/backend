import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { upload } from '../controllers/uploadController';
import {
  addCandidateToRequisition,
  createJobRole,
  createWorkLocation,
  createRequisition,
  getRecruitmentMeta,
  getRecruitmentOfferTemplate,
  getRecruitmentEvaluationTemplates,
  getRecruitmentOverview,
  getRequisition,
  listCandidates,
  listConsultancies,
  listMyInterviews,
  listRequisitions,
  saveConsultancy,
  closeInterviewsToOffer,
  saveOffer,
  sendOfferLetter,
  saveStages,
  saveRecruitmentOfferTemplate,
  saveRecruitmentDefaultEvaluationTemplate,
  applyRequisitionEvaluationTemplate,
  saveApplicationEvaluationCloseout,
  saveWorkLocation,
  previewResume,
  previewResumeFile,
  scanResume,
  scheduleInterview,
  scheduleInterviewsBulk,
  submitEvaluation,
  reviewCandidate,
  updateApplication,
  updateInterview,
  updateRequisitionStatus,
} from '../controllers/recruitmentController';

const router = Router();
router.use(authenticate);

router.get('/meta', getRecruitmentMeta);
router.get('/offer-template', getRecruitmentOfferTemplate);
router.put('/offer-template', saveRecruitmentOfferTemplate);
router.get('/evaluation-templates', getRecruitmentEvaluationTemplates);
router.put('/evaluation-templates/default', saveRecruitmentDefaultEvaluationTemplate);
router.post('/job-roles', createJobRole);
router.post('/work-locations', createWorkLocation);
router.put('/work-locations', saveWorkLocation);
router.get('/overview', getRecruitmentOverview);
router.get('/requisitions', listRequisitions);
router.post('/requisitions', createRequisition);
router.get('/requisitions/:id', getRequisition);
router.put('/requisitions/:id/status', updateRequisitionStatus);
router.post('/requisitions/:id/close-to-offer', closeInterviewsToOffer);
router.put('/requisitions/:id/stages', saveStages);
router.post('/requisitions/:id/evaluation-template', applyRequisitionEvaluationTemplate);
router.post('/resumes/scan', upload.single('file'), scanResume);
router.get('/resumes/preview', previewResume);
router.get('/resumes/file', previewResumeFile);
router.post('/requisitions/:id/candidates', addCandidateToRequisition);
router.get('/consultancies', listConsultancies);
router.post('/consultancies', saveConsultancy);
router.put('/consultancies/:id', saveConsultancy);
router.get('/candidates', listCandidates);
router.put('/applications/:applicationId', updateApplication);
router.put('/applications/:applicationId/evaluation-closeout', saveApplicationEvaluationCloseout);
router.put('/applications/:applicationId/review', reviewCandidate);
router.post('/applications/:applicationId/interviews', scheduleInterview);
router.post('/requisitions/:id/interviews/bulk', scheduleInterviewsBulk);
router.put('/interviews/:scheduleId', updateInterview);
router.post('/interviews/:scheduleId/evaluations', submitEvaluation);
router.put('/applications/:applicationId/offer', saveOffer);
router.post('/applications/:applicationId/offer/send', sendOfferLetter);
router.get('/my-interviews', listMyInterviews);

export default router;
