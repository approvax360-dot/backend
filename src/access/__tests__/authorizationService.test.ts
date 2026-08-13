const mockFindMembership = jest.fn();
const mockCreateAudit = jest.fn();

jest.mock('../../database', () => ({
  __esModule: true,
  default: {
    departmentMembership: { findUnique: mockFindMembership },
    authorizationAudit: { create: mockCreateAudit },
  },
}));

import { authorize } from '../authorizationService';
import { AuthorizationSubject, ResourceContext } from '../types';

const subject: AuthorizationSubject = {
  userId: 'user-1',
  organizationId: 'org-1',
  role: 'creator',
  isSuperAdmin: false,
  email: 'user@example.com',
  name: 'User One',
};

const task: ResourceContext = {
  resourceId: 'task-1',
  organizationId: 'org-1',
  departmentId: 'dept-1',
  creatorId: 'user-1',
  assigneeId: 'user-2',
};

describe('authorize', () => {
  beforeEach(() => {
    mockFindMembership.mockReset();
    mockCreateAudit.mockReset();
  });

  it('denies cross-organization access before membership resolution', async () => {
    const decision = await authorize({
      subject,
      resourceType: 'task',
      action: 'view',
      context: { ...task, organizationId: 'org-2' },
    });
    expect(decision.allowed).toBe(false);
    expect(decision.source).toBe('tenant');
    expect(mockFindMembership).not.toHaveBeenCalled();
  });

  it('applies an active membership override before profile capability', async () => {
    mockFindMembership.mockResolvedValue({
      organizationId: 'org-1',
      accessProfile: { capabilities: [{ scope: 'all' }] },
      overrides: [{ scope: 'none' }],
    });
    const decision = await authorize({
      subject,
      resourceType: 'task',
      action: 'edit',
      context: task,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.source).toBe('membership_override');
  });

  it('uses own profile scope through the task relationship policy', async () => {
    mockFindMembership.mockResolvedValue({
      organizationId: 'org-1',
      accessProfile: { capabilities: [{ scope: 'own' }] },
      overrides: [],
    });
    const decision = await authorize({
      subject,
      resourceType: 'task',
      action: 'edit',
      context: task,
    });
    expect(decision.allowed).toBe(true);
    expect(decision.source).toBe('access_profile');
  });

  it('falls back to legacy policy when no membership capability exists', async () => {
    mockFindMembership.mockResolvedValue(null);
    const decision = await authorize({
      subject,
      resourceType: 'task',
      action: 'edit',
      context: task,
    });
    expect(decision.allowed).toBe(true);
    expect(decision.source).toBe('legacy_policy');
  });

  it('preserves the organization admin bypass', async () => {
    const decision = await authorize({
      subject: { ...subject, role: 'admin' },
      resourceType: 'task',
      action: 'delete',
      context: task,
    });
    expect(decision.allowed).toBe(true);
    expect(decision.source).toBe('admin');
  });
});
