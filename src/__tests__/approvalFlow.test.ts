import request from 'supertest';
import { app } from '../server';
import prisma from '../database';

describe('Approval Flow Integration Tests', () => {
  let authToken: string;
  let creatorToken: string;
  let hodToken: string;
  let cfoToken: string;
  let taskId: string;

  beforeAll(async () => {
    // Login as admin
    const adminRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin@example.com', password: 'password' });
    authToken = adminRes.body.token;

    // Login as creator
    const creatorRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'creator@example.com', password: 'password' });
    creatorToken = creatorRes.body.token;

    // Login as HOD
    const hodRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'hod@example.com', password: 'password' });
    hodToken = hodRes.body.token;

    // Login as CFO
    const cfoRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'cfo@example.com', password: 'password' });
    cfoToken = cfoRes.body.token;
  });

  test('Create task with 360 approval', async () => {
    const response = await request(app)
      .post('/api/tasks')
      .set('Authorization', `Bearer ${creatorToken}`)
      .send({
        title: 'Test 360 Task',
        description: 'Testing 360 approval flow',
        approvalType: '360',
      });

    expect(response.status).toBe(201);
    expect(response.body.title).toBe('Test 360 Task');
    taskId = response.body.id;
  });

  test('Forward task creates node', async () => {
    // Get assignee user
    const usersRes = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${authToken}`);
    
    const assignee = usersRes.body.find((u: any) => u.email === 'assignee@example.com');

    const response = await request(app)
      .post(`/api/tasks/${taskId}/forward`)
      .set('Authorization', `Bearer ${creatorToken}`)
      .send({ toUserId: assignee.id });

    expect(response.status).toBe(200);
    expect(response.body.toUserId).toBe(assignee.id);
  });

  test('Complete task triggers approval', async () => {
    // Get assignee token
    const assigneeRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'assignee@example.com', password: 'password' });
    const assigneeToken = assigneeRes.body.token;

    const response = await request(app)
      .post(`/api/tasks/${taskId}/complete`)
      .set('Authorization', `Bearer ${assigneeToken}`);

    expect(response.status).toBe(200);
    expect(response.body.task.status).toBe('pending_approval');
  });

  test('Approval bucket shows pending task', async () => {
    const response = await request(app)
      .get('/api/tasks/approval/bucket')
      .set('Authorization', `Bearer ${creatorToken}`);

    expect(response.status).toBe(200);
    expect(Array.isArray(response.body)).toBe(true);
  });

  test('GET /api/approvals/count returns numeric count', async () => {
    const response = await request(app)
      .get('/api/approvals/count')
      .set('Authorization', `Bearer ${creatorToken}`);

    expect(response.status).toBe(200);
    expect(typeof response.body.count).toBe('number');
  });

  test('GET /api/approvals/pending returns paged DTO', async () => {
    const response = await request(app)
      .get('/api/approvals/pending')
      .query({ limit: 20 })
      .set('Authorization', `Bearer ${creatorToken}`);

    expect(response.status).toBe(200);
    expect(Array.isArray(response.body.items)).toBe(true);
    expect(response.body).toHaveProperty('needsAttention');
    expect(response.body).toHaveProperty('nextCursor');
    expect(response.body.items.length).toBeLessThanOrEqual(20);
  });

  test('GET /api/tasks/summary returns TaskSummary page DTO', async () => {
    const response = await request(app)
      .get('/api/tasks/summary')
      .query({ page: 1, pageSize: 50 })
      .set('Authorization', `Bearer ${creatorToken}`);

    expect(response.status).toBe(200);
    expect(Array.isArray(response.body.items)).toBe(true);
    expect(response.body).toHaveProperty('total');
    expect(response.body).toHaveProperty('nextCursor');
    if (response.body.items.length > 0) {
      const item = response.body.items[0];
      expect(item).toHaveProperty('dueDateUrgency');
      expect(item).toHaveProperty('dueDateLabel');
      expect(item).toHaveProperty('counts');
      expect(item).not.toHaveProperty('subtasks');
      expect(item).not.toHaveProperty('description');
    }
  });

  test('GET /api/tasks/:id/workspace returns TaskWorkspace P0 DTO', async () => {
    const response = await request(app)
      .get(`/api/tasks/${taskId}/workspace`)
      .set('Authorization', `Bearer ${creatorToken}`);

    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty('id', taskId);
    expect(response.body).toHaveProperty('title');
    expect(response.body).toHaveProperty('actions');
    expect(response.body.actions).toHaveProperty('canApprove');
    expect(response.body.actions).toHaveProperty('primaryAction');
    expect(response.body).toHaveProperty('workflow');
    expect(Array.isArray(response.body.workflow.steps)).toBe(true);
    expect(response.body).toHaveProperty('checklist');
    expect(response.body.checklist).toHaveProperty('total');
    expect(response.body.checklist).toHaveProperty('completed');
    expect(response.body).toHaveProperty('flags');
    expect(response.body).not.toHaveProperty('description');
    expect(response.body).not.toHaveProperty('comments');
  });

  test('GET /api/workspace/focus returns focus counts DTO', async () => {
    const response = await request(app)
      .get('/api/workspace/focus')
      .set('Authorization', `Bearer ${creatorToken}`);

    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty('needsAttention');
    expect(response.body).toHaveProperty('dueToday');
    expect(response.body).toHaveProperty('overdue');
    expect(response.body).toHaveProperty('inProgress');
    expect(response.body).toHaveProperty('completedThisMonth');
  });

  test('Create task with predefined template', async () => {
    // Get Accounts department
    const deptsRes = await request(app)
      .get('/api/departments')
      .set('Authorization', `Bearer ${creatorToken}`);
    
    const accountsDept = deptsRes.body.find((d: any) => d.name === 'Accounts');

    const response = await request(app)
      .post('/api/tasks')
      .set('Authorization', `Bearer ${creatorToken}`)
      .send({
        title: 'Vendor Bill Payment',
        description: 'High value payment',
        approvalType: 'predefined',
        departmentId: accountsDept.id,
        amount: 150000,
      });

    expect(response.status).toBe(201);
    expect(response.body.approvalType).toBe('predefined');
  });
});

describe('Auth Tests', () => {
  test('Login with valid credentials', async () => {
    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin@example.com', password: 'password' });

    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty('token');
    expect(response.body).toHaveProperty('user');
  });

  test('Login with invalid credentials fails', async () => {
    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin@example.com', password: 'wrongpassword' });

    expect(response.status).toBe(401);
  });
});




























