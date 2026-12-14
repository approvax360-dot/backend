import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { ChequeService } from '../services/chequeService';
import { OtpService } from '../services/otpService';
import { WorkflowTemplateService } from '../services/workflowTemplateService';
import { HandoverService } from '../services/handoverService';
import multer from 'multer';
import path from 'path';
import fs from 'fs/promises';
import {
  buildCacheKey,
  fingerprintQuery,
  invalidateChequesCachesForOrg,
  moduleReadCache,
  TAB_NS,
} from '../information/cache/tabCache';

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: async (req, file, cb) => {
    const uploadDir = path.join(process.cwd(), 'uploads', 'cheques');
    await fs.mkdir(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, `cheque-${uniqueSuffix}${path.extname(file.originalname)}`);
  },
});

export const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/csv',
    ];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only Excel and CSV files are allowed.'));
    }
  },
});

/**
 * Create a new cheque
 */
export const createCheque = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      chequeNo,
      amount,
      bank,
      branch,
      accountNumber,
      payerName,
      payeeName,
      vendorName,
      vendorMobile,
      vendorEmail,
      chequeDate,
      bankBalance,
      batchId,
    } = req.body;

    if (!chequeNo || !amount || !bank || !branch || !payerName || !payeeName || !chequeDate) {
      res.status(400).json({ error: 'Missing required fields' });
      return;
    }

    const cheque = await ChequeService.createCheque({
      chequeNo,
      amount: parseFloat(amount),
      bank,
      branch,
      accountNumber,
      payerName,
      payeeName,
      vendorName,
      vendorMobile,
      vendorEmail,
      chequeDate: new Date(chequeDate),
      bankBalance: bankBalance ? parseFloat(bankBalance) : undefined,
      initiatorId: req.user!.userId,
      organizationId: req.user!.organizationId,
      batchId,
    });

    invalidateChequesCachesForOrg(req.user?.organizationId);
    res.status(201).json(cheque);
  } catch (error: any) {
    console.error('Create cheque error:', error);
    res.status(400).json({ error: error.message || 'Failed to create cheque' });
  }
};

/**
 * Bulk upload cheques from CSV/Excel
 */
export const bulkUploadCheques = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded' });
      return;
    }

    const result = await ChequeService.bulkUploadCheques(
      req.file.path,
      req.file.originalname,
      req.user!.userId,
      req.user!.organizationId || ''
    );

    invalidateChequesCachesForOrg(req.user?.organizationId);
    res.status(200).json(result);
  } catch (error: any) {
    console.error('Bulk upload error:', error);
    res.status(400).json({ error: error.message || 'Failed to upload cheques' });
  }
};

/**
 * List cheques with filters
 */
export const listCheques = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      status,
      chequeDateFrom,
      chequeDateTo,
      search,
      role,
      limit = 50,
      offset = 0,
    } = req.query;
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;
    const key = buildCacheKey(
      TAB_NS.chequesList,
      orgId,
      userId,
      fingerprintQuery([status, chequeDateFrom, chequeDateTo, search, role, limit, offset]),
    );

    const result = await moduleReadCache.getOrLoad(
      key,
      () =>
        ChequeService.listCheques({
          status: status as string,
          dueDateFrom: chequeDateFrom ? new Date(chequeDateFrom as string) : undefined,
          dueDateTo: chequeDateTo ? new Date(chequeDateTo as string) : undefined,
          search: search as string,
          role: role as string,
          userId,
          limit: parseInt(limit as string),
          offset: parseInt(offset as string),
        }),
      { route: 'cheques-list', orgId },
    );

    res.status(200).json(result);
  } catch (error: any) {
    console.error('List cheques error:', error);
    res.status(500).json({ error: error.message || 'Failed to list cheques' });
  }
};

/**
 * Get cheque by ID with workflow
 */
export const getChequeById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const cheque = await ChequeService.getChequeWithWorkflow(id);
    res.status(200).json(cheque);
  } catch (error: any) {
    console.error('Get cheque error:', error);
    res.status(404).json({ error: error.message || 'Cheque not found' });
  }
};

/**
 * Issue cheque (Director to Accounts Collector)
 * Supports skip-level routing via targetStageOrder
 */
export const issueCheque = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { toUserId, notes, targetStageOrder } = req.body;

    if (!toUserId) {
      res.status(400).json({ error: 'toUserId is required' });
      return;
    }

    const cheque = await ChequeService.issueCheque(
      id,
      req.user!.userId,
      toUserId,
      notes,
      targetStageOrder ? parseInt(targetStageOrder) : undefined
    );
    invalidateChequesCachesForOrg(req.user?.organizationId);
    res.status(200).json(cheque);
  } catch (error: any) {
    console.error('Issue cheque error:', error);
    res.status(400).json({ error: error.message || 'Failed to issue cheque' });
  }
};

/**
 * Get available stages for skip-level routing
 */
export const getAvailableStages = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const stages = await ChequeService.getAvailableStages(id);
    res.status(200).json({ stages });
  } catch (error: any) {
    console.error('Get available stages error:', error);
    res.status(400).json({ error: error.message || 'Failed to get available stages' });
  }
};

/**
 * Accept cheque (internal transfer)
 */
export const acceptCheque = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { notes, metadata } = req.body;

    // Validate if Accounts Manager - check cheque date and bank balance
    if (req.user!.role === 'accounts') {
      const cheque = await prisma.cheque.findUnique({
        where: { id },
      });

      if (cheque) {
        // Validate cheque date
        if (cheque.chequeDate > new Date()) {
          res.status(400).json({ error: 'Cheque date cannot be in the future' });
          return;
        }

        // Validate bank balance if provided
        if (cheque.bankBalance && cheque.amount > cheque.bankBalance) {
          res.status(400).json({ error: 'Insufficient bank balance' });
          return;
        }
      }
    }

    const updatedCheque = await ChequeService.acceptCheque(id, req.user!.userId, notes, metadata);
    invalidateChequesCachesForOrg(req.user?.organizationId);
    res.status(200).json(updatedCheque);
  } catch (error: any) {
    console.error('Accept cheque error:', error);
    res.status(400).json({ error: error.message || 'Failed to accept cheque' });
  }
};

/**
 * Generate OTP for vendor handover
 */
export const generateOtp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { channel, toContact } = req.body;

    if (!channel || !toContact) {
      res.status(400).json({ error: 'channel and toContact are required' });
      return;
    }

    const cheque = await prisma.cheque.findUnique({
      where: { id },
      select: { chequeNo: true, vendorMobile: true, vendorEmail: true },
    });

    if (!cheque) {
      res.status(404).json({ error: 'Cheque not found' });
      return;
    }

    const contact = toContact || cheque.vendorMobile || cheque.vendorEmail;
    if (!contact) {
      res.status(400).json({ error: 'Vendor contact information not found' });
      return;
    }

    const result = await OtpService.generateOtp({
      chequeId: id,
      channel: channel as 'sms' | 'whatsapp' | 'email',
      toContact: contact,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    if (!result.success) {
      res.status(400).json({ error: result.error });
      return;
    }

    // Send OTP via channel
    await OtpService.sendOtp(
      channel as 'sms' | 'whatsapp' | 'email',
      contact,
      result.otpCode || '',
      cheque.chequeNo
    );

    res.status(200).json({
      otpId: result.otpId,
      expiresAt: result.expiresAt,
      message: 'OTP generated and sent successfully',
    });
  } catch (error: any) {
    console.error('Generate OTP error:', error);
    res.status(500).json({ error: error.message || 'Failed to generate OTP' });
  }
};

/**
 * Verify OTP and complete handover to vendor
 */
export const verifyOtpAndHandover = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      otp,
      recipientName,
      idType,
      idNumber,
      recipientPhotoPath,
      signaturePath,
    } = req.body;

    if (!otp || !recipientName || !idType || !idNumber) {
      res.status(400).json({ error: 'Missing required fields for handover' });
      return;
    }

    // Verify OTP
    const verifyResult = await OtpService.verifyOtp({
      chequeId: id,
      otp,
      userId: req.user!.userId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    });

    if (!verifyResult.success) {
      res.status(400).json({
        error: verifyResult.error,
        remainingAttempts: verifyResult.remainingAttempts,
        locked: verifyResult.locked,
      });
      return;
    }

    // Complete handover
    const result = await ChequeService.completeHandover({
      chequeId: id,
      recipientName,
      idType,
      idNumber,
      recipientPhotoPath: recipientPhotoPath || '',
      signaturePath: signaturePath || '',
      handedBy: req.user!.userId,
    });

    invalidateChequesCachesForOrg(req.user?.organizationId);
    res.status(200).json(result);
  } catch (error: any) {
    console.error('Verify OTP and handover error:', error);
    res.status(400).json({ error: error.message || 'Failed to complete handover' });
  }
};

/**
 * Cancel cheque
 */
export const cancelCheque = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!reason) {
      res.status(400).json({ error: 'Cancellation reason is required' });
      return;
    }

    const cheque = await ChequeService.cancelCheque(id, req.user!.userId, reason);
    invalidateChequesCachesForOrg(req.user?.organizationId);
    res.status(200).json(cheque);
  } catch (error: any) {
    console.error('Cancel cheque error:', error);
    res.status(400).json({ error: error.message || 'Failed to cancel cheque' });
  }
};

/**
 * Get audit trail for a cheque
 */
export const getAuditTrail = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const auditLogs = await ChequeService.getAuditTrail(id);
    res.status(200).json(auditLogs);
  } catch (error: any) {
    console.error('Get audit trail error:', error);
    res.status(500).json({ error: error.message || 'Failed to get audit trail' });
  }
};

/**
 * Get custody history for a cheque
 */
export const getCustodyHistory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const history = await HandoverService.getCustodyHistory('cheque', id);
    res.status(200).json(history);
  } catch (error: any) {
    console.error('Get custody history error:', error);
    res.status(500).json({ error: error.message || 'Failed to get custody history' });
  }
};

/**
 * Get workflow stages for a cheque
 */
export const getChequeWorkflow = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const stages = await WorkflowTemplateService.getChequeStages(id);
    res.status(200).json(stages);
  } catch (error: any) {
    console.error('Get workflow error:', error);
    res.status(500).json({ error: error.message || 'Failed to get workflow' });
  }
};

