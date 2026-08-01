import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { requireFeature } from '../../middleware/featureAccess';
import { PCS_FEATURE_KEY } from '../types';
import { requireInternalUser } from '../middleware/requireInternalUser';
import * as planningUnitTypeController from '../controllers/planningUnitTypeController';
import * as planningUnitController from '../controllers/planningUnitController';
import * as workPackageController from '../controllers/workPackageController';
import * as workItemController from '../controllers/workItemController';
import * as dependencyRuleController from '../controllers/dependencyRuleController';
import * as dependencyBindingController from '../controllers/dependencyBindingController';
import * as workfrontController from '../controllers/workfrontController';
import * as progressEventController from '../controllers/progressEventController';
import * as budgetController from '../controllers/budgetController';
import { requirePcsProject } from '../middleware/requirePcsProject';

const router = Router();

router.use(authenticate);
router.use(requireInternalUser);
router.use(requireFeature(PCS_FEATURE_KEY));

// Org-level Planning Unit type registry
router.get('/planning-unit-types', planningUnitTypeController.listTypes);
router.post('/planning-unit-types', planningUnitTypeController.createType);
router.get('/planning-unit-types/:id', planningUnitTypeController.getType);
router.put('/planning-unit-types/:id', planningUnitTypeController.updateType);
router.delete('/planning-unit-types/:id', planningUnitTypeController.deleteType);

// Org Work Package library
router.get('/work-packages', workPackageController.listLibrary);
router.post('/work-packages', workPackageController.createLibrary);
router.get('/work-packages/:id', workPackageController.getLibrary);
router.put('/work-packages/:id', workPackageController.updateLibrary);
router.delete('/work-packages/:id', workPackageController.deleteLibrary);

// Org Dependency Rule library
router.get('/dependency-rules', dependencyRuleController.listRules);
router.post('/dependency-rules', dependencyRuleController.createRule);
router.get('/dependency-rules/:id', dependencyRuleController.getRule);
router.put('/dependency-rules/:id', dependencyRuleController.updateRule);
router.delete('/dependency-rules/:id', dependencyRuleController.deleteRule);

// Project Planning Unit tree (UI label: Planning Unit; internal: ControlNode)
const projectRouter = Router({ mergeParams: true });
projectRouter.use(requirePcsProject('params', 'projectId'));

projectRouter.get('/planning-units', planningUnitController.listTree);
projectRouter.post('/planning-units', planningUnitController.createUnit);
projectRouter.put('/planning-units/reorder', planningUnitController.reorderUnits);
projectRouter.get('/planning-units/:id', planningUnitController.getUnit);
projectRouter.put('/planning-units/:id', planningUnitController.updateUnit);
projectRouter.delete('/planning-units/:id', planningUnitController.deleteUnit);

// Work Package instances (UI: Work Package on project)
projectRouter.get('/work-package-instances', workPackageController.listInstances);
projectRouter.post('/work-package-instances', workPackageController.createInstance);
projectRouter.get('/work-package-instances/:id', workPackageController.getInstance);
projectRouter.put('/work-package-instances/:id', workPackageController.updateInstance);
projectRouter.delete('/work-package-instances/:id', workPackageController.deleteInstance);
projectRouter.get('/work-package-instances/:id/transitions', workPackageController.getInstanceTransitions);
projectRouter.post('/work-package-instances/:id/transition', workPackageController.transitionInstance);
projectRouter.get(
  '/work-package-instances/:id/dependencies',
  dependencyBindingController.evaluateInstanceDependencies
);

// Work Items under a package instance
const instanceRouter = Router({ mergeParams: true });
instanceRouter.get('/work-items', workItemController.listItems);
instanceRouter.post('/work-items', workItemController.createItem);
instanceRouter.get('/work-items/:id', workItemController.getItem);
instanceRouter.put('/work-items/:id', workItemController.updateItem);
instanceRouter.delete('/work-items/:id', workItemController.deleteItem);
projectRouter.use('/work-package-instances/:instanceId', instanceRouter);

// Dependency Links (UI: Dependency Link; internal: DependencyBinding)
projectRouter.get('/dependency-bindings', dependencyBindingController.listBindings);
projectRouter.post('/dependency-bindings', dependencyBindingController.createBinding);
projectRouter.get('/dependency-bindings/:id', dependencyBindingController.getBinding);
projectRouter.put('/dependency-bindings/:id', dependencyBindingController.updateBinding);
projectRouter.delete('/dependency-bindings/:id', dependencyBindingController.deleteBinding);
projectRouter.post('/dependencies/evaluate', dependencyBindingController.evaluateProjectEntity);

// Workfronts
projectRouter.get('/workfronts', workfrontController.listAll);
projectRouter.post('/workfronts', workfrontController.createOne);
projectRouter.get('/workfronts/:id', workfrontController.getOne);
projectRouter.put('/workfronts/:id', workfrontController.updateOne);
projectRouter.delete('/workfronts/:id', workfrontController.deleteOne);

const workfrontRouter = Router({ mergeParams: true });
workfrontRouter.get('/assignments', workfrontController.listAssignments);
workfrontRouter.post('/assignments', workfrontController.createAssignment);
workfrontRouter.put('/assignments/:assignmentId', workfrontController.updateAssignment);
workfrontRouter.delete('/assignments/:assignmentId', workfrontController.deleteAssignment);
workfrontRouter.get('/progress-events', progressEventController.listEvents);
workfrontRouter.post('/progress-events', progressEventController.createEvent);
workfrontRouter.get('/progress-events/:eventId', progressEventController.getEvent);
projectRouter.use('/workfronts/:workfrontId', workfrontRouter);

// Budget vs Actual
projectRouter.get('/budget-lines', budgetController.listLines);
projectRouter.post('/budget-lines', budgetController.createLine);
projectRouter.get('/budget-lines/summary', budgetController.budgetSummary);
projectRouter.get('/budget-lines/:id', budgetController.getLine);
projectRouter.put('/budget-lines/:id', budgetController.updateLine);
projectRouter.delete('/budget-lines/:id', budgetController.deleteLine);
projectRouter.get('/actual-spends', budgetController.listSpends);
projectRouter.post('/actual-spends', budgetController.createSpend);
projectRouter.get('/actual-spends/:id', budgetController.getSpend);

router.use('/projects/:projectId', projectRouter);

export default router;
