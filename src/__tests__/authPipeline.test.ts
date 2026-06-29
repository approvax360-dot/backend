import { isAuthPipelineEnabled } from '../middleware/authorizedContext';
import { assertTenant } from '../middleware/authPipeline';
import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';

describe('authPipeline', () => {
  const mockRes = () => {
    const res: Partial<Response> = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res as Response;
  };

  it('assertTenant passes when organizationId present', () => {
    const req = {
      user: { organizationId: 'org-1', isSuperAdmin: false },
    } as AuthRequest;
    const res = mockRes();
    const next = jest.fn();
    assertTenant(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it('assertTenant rejects when no organizationId', () => {
    const prev = process.env.USE_AUTH_PIPELINE;
    process.env.USE_AUTH_PIPELINE = 'true';
    const req = {
      user: { organizationId: undefined, isSuperAdmin: false },
    } as AuthRequest;
    const res = mockRes();
    const next = jest.fn();
    assertTenant(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
    process.env.USE_AUTH_PIPELINE = prev;
  });

  it('isAuthPipelineEnabled defaults true', () => {
    const prev = process.env.USE_AUTH_PIPELINE;
    delete process.env.USE_AUTH_PIPELINE;
    expect(isAuthPipelineEnabled()).toBe(true);
    process.env.USE_AUTH_PIPELINE = prev;
  });
});
