import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  getMeetingHome,
  getMeetingCalendar,
  getMeetingList,
  getMeetingWorkspace,
  getMeetingIcs,
  getMyMeetingsIcs,
} from '../controllers/meetingViewController';

const router = Router();

router.use(authenticate);

// Static routes before parameterized ones.
router.get('/home', getMeetingHome);
router.get('/calendar', getMeetingCalendar);
router.get('/calendar.ics', getMyMeetingsIcs);
router.get('/', getMeetingList);
router.get('/:id/workspace', getMeetingWorkspace);
router.get('/:id/ics', getMeetingIcs);

export default router;
