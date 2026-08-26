import { taskPolicy, subtaskPolicy } from '../policies/taskPolicy';
import { AuthorizationSubject, ResourceContext } from '../types';

const subject = (overrides: Partial<AuthorizationSubject> = {}): AuthorizationSubject => ({
  userId: 'user-1',
  organizationId: 'org-1',
  role: 'creator',
  isSuperAdmin: false,
  email: 'user@example.com',
  name: 'User One',
  ...overrides,
});

describe('task policy', () => {
  const base: ResourceContext = {
    resourceId: 'task-1',
    organizationId: 'org-1',
    departmentId: 'dept-1',
    creatorId: 'creator',
    assigneeId: 'assignee',
    approverIds: ['approver'],
  };

  it.each([
    ['creator', true],
    ['assignee', true],
    ['approver', true],
    ['unrelated', false],
  ])('preserves task view participation for %s', (userId, expected) => {
    expect(taskPolicy.legacyAuthorize(subject({ userId }), 'view', base)).toBe(expected);
  });

  it('preserves creator-only legacy editing', () => {
    expect(taskPolicy.legacyAuthorize(subject({ userId: 'creator' }), 'edit', base)).toBe(true);
    expect(taskPolicy.legacyAuthorize(subject({ userId: 'assignee' }), 'edit', base)).toBe(false);
  });

  it.each([
    ['creator', true],
    ['assignee', true],
    ['approver', true],
    ['unrelated', false],
  ])('allows task participants to attach for %s', (userId, expected) => {
    expect(taskPolicy.legacyAuthorize(subject({ userId }), 'attach', base)).toBe(expected);
  });

  it('interprets own edit/delete as task ownership', () => {
    expect(taskPolicy.isOwn(subject({ userId: 'creator' }), 'edit', base)).toBe(true);
    expect(taskPolicy.isOwn(subject({ userId: 'assignee' }), 'edit', base)).toBe(false);
  });

  it('treats attach own-scope as any task participant', () => {
    expect(taskPolicy.isOwn(subject({ userId: 'assignee' }), 'attach', base)).toBe(true);
    expect(taskPolicy.isOwn(subject({ userId: 'approver' }), 'attach', base)).toBe(true);
    expect(taskPolicy.isOwn(subject({ userId: 'unrelated' }), 'attach', base)).toBe(false);
  });
});

describe('subtask policy', () => {
  const base: ResourceContext = {
    resourceId: 'subtask-1',
    organizationId: 'org-1',
    departmentId: 'dept-1',
    creatorId: 'subtask-creator',
    assigneeId: 'subtask-assignee',
    parentCreatorId: 'parent-creator',
    parentAssigneeId: 'parent-assignee',
  };

  it.each([
    ['subtask-assignee', true],
    ['parent-creator', true],
    ['parent-assignee', true],
    ['unrelated', false],
  ])('preserves subtask edit participation for %s', (userId, expected) => {
    expect(subtaskPolicy.legacyAuthorize(subject({ userId }), 'edit', base)).toBe(expected);
  });

  it('preserves parent-creator-only legacy deletion', () => {
    expect(subtaskPolicy.legacyAuthorize(subject({ userId: 'parent-creator' }), 'delete', base)).toBe(true);
    expect(subtaskPolicy.legacyAuthorize(subject({ userId: 'subtask-assignee' }), 'delete', base)).toBe(false);
  });
});
