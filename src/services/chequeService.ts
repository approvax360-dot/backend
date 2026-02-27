import { PrismaClient } from '@prisma/client';
import ExcelJS from 'exceljs';
import { sheetToJson } from '../utils/excelUtils';
import { WorkflowTemplateService } from './workflowTemplateService';
import { HandoverService } from './handoverService';

const prisma = new PrismaClient();

export enum ChequeStatus {
  PRINTED = 'PRINTED', // Creator creates/prints cheque
  SIGNED = 'SIGNED', // Director signs cheque
  PENDING_ACCOUNTS = 'PENDING_ACCOUNTS', // At Accounts Manager stage
  PENDING_APPROVER = 'PENDING_APPROVER', // At Approver/Balance Checker stage
  WITH_RECEPTION = 'WITH_RECEPTION', // At Reception stage
  ISSUED = 'ISSUED', // Handed to vendor
  CANCELLED = 'CANCELLED',
}

interface CreateChequeParams {
  chequeNo: string;
  amount: number;
  bank: string;
  branch: string;
  accountNumber?: string;
  payerName: string;
  payeeName: string;
  vendorName?: string;
  vendorMobile?: string;
  vendorEmail?: string;
  chequeDate: Date; // Changed from dueDate
  bankBalance?: number;
  initiatorId: string;
  organizationId?: string;
  batchId?: string;
  attachments?: string[];
}

interface HandoverParams {
  chequeId: string;
  recipientName: string;
  idType: string;
  idNumber: string;
  recipientPhotoPath: string;
  signaturePath: string;
  handedBy: string;
  isOverride?: boolean;
  overrideApprovedBy?: string;
  overrideReason?: string;
}

export class ChequeService {
  /**
   * Create a new cheque
   */
  static async createCheque(params: CreateChequeParams) {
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
      initiatorId,
      organizationId,
      batchId,
      attachments,
    } = params;

    // Get user to get organizationId if not provided
    const user = await prisma.user.findUnique({
      where: { id: initiatorId },
      select: { organizationId: true },
    });

    const finalOrganizationId = organizationId || user?.organizationId;

    // Check if cheque number already exists (within organization)
    const existing = await prisma.cheque.findFirst({
      where: {
        chequeNo,
        organizationId: finalOrganizationId || undefined,
      },
    });

    if (existing) {
      throw new Error('Cheque number already exists');
    }

    const cheque = await prisma.cheque.create({
      data: {
        chequeNo,
        amount,
        bank,
        branch,
        accountNumber,
        payerName,
        payeeName,
        vendorName: vendorName || payeeName,
        vendorMobile,
        vendorEmail,
        chequeDate: new Date(chequeDate),
        bankBalance,
        initiatorId,
        organizationId: finalOrganizationId,
        batchId,
        attachments: attachments ? JSON.stringify(attachments) : null,
        status: ChequeStatus.PRINTED, // Initial status when creator creates cheque
      },
      include: {
        initiator: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
          },
        },
        organization: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    // Initialize workflow if organization has template
    if (finalOrganizationId) {
      try {
        const stageInstances = await WorkflowTemplateService.initializeChequeWorkflow(cheque.id, finalOrganizationId);
        
        // Update status based on first stage
        if (stageInstances.length > 0) {
          const firstStage = await prisma.workflowStageInstance.findUnique({
            where: { id: stageInstances[0].id },
          });
          if (firstStage) {
            const derivedStatus = WorkflowTemplateService.deriveStatusFromStage(firstStage.stageRole);
            await prisma.cheque.update({
              where: { id: cheque.id },
              data: { status: derivedStatus },
            });
          }
        }
      } catch (error) {
        console.error('Failed to initialize workflow:', error);
        // Continue without workflow if template not found
      }
    }

    // Log audit trail
    await prisma.auditLog.create({
      data: {
        chequeId: cheque.id,
        action: 'CHEQUE_CREATED',
        userId: initiatorId,
        details: JSON.stringify({
          chequeNo,
          amount,
          bank,
          payeeName,
          organizationId: finalOrganizationId,
        }),
      },
    });

    return cheque;
  }

  /**
   * Mark cheque as ready for dispatch
   */
  static async markReadyForDispatch(chequeId: string, userId: string) {
    const cheque = await prisma.cheque.findUnique({
      where: { id: chequeId },
      include: {
        currentStage: true,
      },
    });

    if (!cheque) {
      throw new Error('Cheque not found');
    }

    // Use workflow-based status if available
    if (cheque.currentStage) {
      const derivedStatus = WorkflowTemplateService.deriveStatusFromStage(cheque.currentStage.stageRole);
      const updated = await prisma.cheque.update({
        where: { id: chequeId },
        data: { status: derivedStatus },
      });
      return updated;
    }

    // Fallback: Allow from PRINTED or SIGNED
    if (cheque.status !== ChequeStatus.SIGNED && cheque.status !== ChequeStatus.PRINTED) {
      throw new Error(
        `Invalid status transition. Current status: ${cheque.status}`
      );
    }

    const updated = await prisma.cheque.update({
      where: { id: chequeId },
      data: {
        status: ChequeStatus.PENDING_ACCOUNTS, // Default to accounts stage
      },
      include: {
        initiator: true,
      },
    });

    // Log status change
    await prisma.auditLog.create({
      data: {
        chequeId,
        action: 'STATUS_CHANGED',
        userId,
        details: JSON.stringify({
          from: cheque.status,
          to: ChequeStatus.PENDING_ACCOUNTS,
        }),
      },
    });

    return updated;
  }

  /**
   * Forward cheque to reception
   */
  static async forwardToReception(
    chequeId: string,
    userId: string,
    notes?: string
  ) {
    const cheque = await prisma.cheque.findUnique({
      where: { id: chequeId },
    });

    if (!cheque) {
      throw new Error('Cheque not found');
    }

    // Allow forwarding from multiple statuses (workflow-based)
    const allowedStatuses = [
      ChequeStatus.PENDING_ACCOUNTS,
      ChequeStatus.PENDING_APPROVER,
      ChequeStatus.SIGNED,
    ];
    
    if (!allowedStatuses.includes(cheque.status as ChequeStatus)) {
      throw new Error(
        `Invalid status for forwarding to reception. Current status: ${cheque.status}`
      );
    }

    // Update status
    const updated = await prisma.cheque.update({
      where: { id: chequeId },
      data: {
        status: ChequeStatus.WITH_RECEPTION,
      },
    });

    // Create custody log
    await prisma.custodyLog.create({
      data: {
        chequeId,
        fromRole: 'ACCOUNTS',
        toRole: 'RECEPTION',
        notes,
        createdBy: userId,
      },
    });

    // Log audit trail
    await prisma.auditLog.create({
      data: {
        chequeId,
        action: 'FORWARDED_TO_RECEPTION',
        userId,
        details: JSON.stringify({
          from: cheque.status,
          to: ChequeStatus.WITH_RECEPTION,
          notes,
        }),
      },
    });

    return updated;
  }

  /**
   * Complete handover after OTP verification
   */
  static async completeHandover(params: HandoverParams) {
    const {
      chequeId,
      recipientName,
      idType,
      idNumber,
      recipientPhotoPath,
      signaturePath,
      handedBy,
      isOverride = false,
      overrideApprovedBy,
      overrideReason,
    } = params;

    const cheque = await prisma.cheque.findUnique({
      where: { id: chequeId },
    });

    if (!cheque) {
      throw new Error('Cheque not found');
    }

    if (cheque.status !== ChequeStatus.WITH_RECEPTION) {
      throw new Error(
        `Invalid status. Cheque must be WITH_RECEPTION. Current: ${cheque.status}`
      );
    }

    // Create handover record
    const handoverRecord = await prisma.handoverRecord.create({
      data: {
        chequeId,
        recipientName,
        idType,
        idNumber,
        recipientPhotoPath,
        signaturePath,
        handedBy,
        isOverride,
        overrideApprovedBy,
        overrideReason,
      },
      include: {
        handedByUser: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    // Update cheque status
    const updated = await prisma.cheque.update({
      where: { id: chequeId },
      data: {
        status: ChequeStatus.ISSUED,
      },
      include: {
        initiator: true,
        handoverRecords: {
          include: {
            handedByUser: true,
          },
        },
      },
    });

    // Create custody log
    await prisma.custodyLog.create({
      data: {
        chequeId,
        fromRole: 'RECEPTION',
        toRole: 'VENDOR',
        notes: `Handed to ${recipientName} (${idType}: ${idNumber})`,
        createdBy: handedBy,
      },
    });

    // Log audit trail
    await prisma.auditLog.create({
      data: {
        chequeId,
        action: 'HANDOVER_COMPLETED',
        userId: handedBy,
        details: JSON.stringify({
          recipientName,
          idType,
          idNumber,
          isOverride,
          handoverRecordId: handoverRecord.id,
        }),
      },
    });

    return {
      cheque: updated,
      handoverRecord,
    };
  }

  /**
   * Cancel cheque
   */
  static async cancelCheque(
    chequeId: string,
    userId: string,
    reason: string
  ) {
    const cheque = await prisma.cheque.findUnique({
      where: { id: chequeId },
    });

    if (!cheque) {
      throw new Error('Cheque not found');
    }

    if (cheque.status === ChequeStatus.ISSUED) {
      throw new Error('Cannot cancel an already issued cheque');
    }

    const previousStatus = cheque.status;

    const updated = await prisma.cheque.update({
      where: { id: chequeId },
      data: {
        status: ChequeStatus.CANCELLED,
      },
    });

    // Log audit trail
    await prisma.auditLog.create({
      data: {
        chequeId,
        action: 'CHEQUE_CANCELLED',
        userId,
        details: JSON.stringify({
          previousStatus,
          reason,
        }),
      },
    });

    return updated;
  }

  /**
   * Get cheque by ID with full details
   */
  static async getChequeById(chequeId: string) {
    const cheque = await prisma.cheque.findUnique({
      where: { id: chequeId },
      include: {
        initiator: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
          },
        },
        custodyLogs: {
          include: {
            createdByUser: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
          orderBy: {
            createdAt: 'asc',
          },
        },
        handoverRecords: {
          include: {
            handedByUser: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        },
        auditLogs: {
          include: {
            performedBy: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
          orderBy: {
            createdAt: 'desc',
          },
        },
      },
    });

    if (!cheque) {
      throw new Error('Cheque not found');
    }

    return cheque;
  }

  /**
   * List cheques with filters
   */
  static async listCheques(filters: {
    status?: string;
    dueDateFrom?: Date;
    dueDateTo?: Date;
    search?: string;
    role?: string;
    userId?: string;
    limit?: number;
    offset?: number;
  }) {
    const {
      status,
      dueDateFrom,
      dueDateTo,
      search,
      role,
      userId,
      limit = 50,
      offset = 0,
    } = filters;

    const where: any = {};

    if (status) {
      where.status = status;
    }

    if (dueDateFrom || dueDateTo) {
      where.chequeDate = {};
      if (dueDateFrom) {
        where.chequeDate.gte = new Date(dueDateFrom);
      }
      if (dueDateTo) {
        where.chequeDate.lte = new Date(dueDateTo);
      }
    }

    if (search) {
      where.OR = [
        { chequeNo: { contains: search } },
        { payeeName: { contains: search } },
        { payerName: { contains: search } },
        { bank: { contains: search } },
      ];
    }

    // Role-based filtering using new statuses
    if (role === 'reception') {
      where.status = ChequeStatus.WITH_RECEPTION;
    } else if (role === 'accounts') {
      where.status = {
        in: [ChequeStatus.SIGNED, ChequeStatus.PENDING_ACCOUNTS],
      };
    } else if (role === 'approver') {
      where.status = ChequeStatus.PENDING_APPROVER;
    } else if (role === 'director') {
      where.status = {
        in: [ChequeStatus.PRINTED, ChequeStatus.SIGNED],
      };
      if (userId) {
        where.initiatorId = userId;
      }
    } else if (role === 'creator') {
      where.status = ChequeStatus.PRINTED;
      if (userId) {
        where.initiatorId = userId;
      }
    }

    const [cheques, total] = await Promise.all([
      prisma.cheque.findMany({
        where,
        include: {
          initiator: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
            },
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
        take: limit,
        skip: offset,
      }),
      prisma.cheque.count({ where }),
    ]);

    return {
      cheques,
      total,
      limit,
      offset,
    };
  }

  /**
   * Get audit trail for a cheque
   */
  static async getAuditTrail(chequeId: string) {
    const auditLogs = await prisma.auditLog.findMany({
      where: { chequeId },
      include: {
        performedBy: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });

    return auditLogs;
  }

  /**
   * Bulk upload cheques from CSV/Excel file
   */
  static async bulkUploadCheques(
    filePath: string,
    fileName: string,
    uploadedBy: string,
    organizationId: string
  ) {
    // Create batch record
    const batch = await prisma.chequeBatch.create({
      data: {
        organizationId,
        uploadedBy,
        fileName,
        filePath,
        status: 'PROCESSING',
        totalCheques: 0,
        successCount: 0,
        errorCount: 0,
      },
    });

    try {
      // Read Excel/CSV file
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.readFile(filePath);
      const worksheet = workbook.worksheets[0];
      if (!worksheet) {
        throw new Error('Excel file has no worksheets');
      }
      const data = sheetToJson(worksheet);

      const errors: string[] = [];
      let successCount = 0;
      let errorCount = 0;

      // Process each row
      for (let i = 0; i < data.length; i++) {
        const row = data[i] as any;
        try {
          // Map CSV/Excel columns to cheque fields
          // Expected columns: chequeNo, amount, bank, branch, accountNumber, payerName, payeeName, vendorName, vendorMobile, vendorEmail, chequeDate
          await this.createCheque({
            chequeNo: String(row.chequeNo || row['Cheque No'] || row['Cheque Number']),
            amount: parseFloat(row.amount || row.Amount),
            bank: String(row.bank || row.Bank),
            branch: String(row.branch || row.Branch),
            accountNumber: row.accountNumber || row['Account Number'] || row['Account No'],
            payerName: String(row.payerName || row['Payer Name'] || row.payer),
            payeeName: String(row.payeeName || row['Payee Name'] || row.payee),
            vendorName: row.vendorName || row['Vendor Name'] || row.vendor,
            vendorMobile: row.vendorMobile || row['Vendor Mobile'] || row['Vendor Phone'],
            vendorEmail: row.vendorEmail || row['Vendor Email'],
            chequeDate: new Date(row.chequeDate || row['Cheque Date'] || row.date),
            bankBalance: row.bankBalance ? parseFloat(row.bankBalance) : undefined,
            initiatorId: uploadedBy,
            organizationId,
            batchId: batch.id,
          });
          successCount++;
        } catch (error: any) {
          errorCount++;
          errors.push(`Row ${i + 2}: ${error.message || 'Unknown error'}`);
        }
      }

      // Update batch status
      await prisma.chequeBatch.update({
        where: { id: batch.id },
        data: {
          status: errorCount === 0 ? 'COMPLETED' : 'COMPLETED',
          totalCheques: data.length,
          successCount,
          errorCount,
          errors: errors.length > 0 ? JSON.stringify(errors) : null,
        },
      });

      return {
        batchId: batch.id,
        totalCheques: data.length,
        successCount,
        errorCount,
        errors,
      };
    } catch (error: any) {
      // Update batch with error
      await prisma.chequeBatch.update({
        where: { id: batch.id },
        data: {
          status: 'FAILED',
          errors: JSON.stringify([error.message]),
        },
      });
      throw error;
    }
  }

  /**
   * Issue cheque (Director to Accounts Collector) - using handover service
   * Supports skip-level routing via targetStageOrder parameter (only if strictFlow = false)
   */
  static async issueCheque(
    chequeId: string,
    fromUserId: string,
    toUserId: string,
    notes?: string,
    targetStageOrder?: number // Optional: skip to specific level
  ) {
    const cheque = await prisma.cheque.findUnique({
      where: { id: chequeId },
      include: {
        currentStage: {
          include: {
            template: true,
          },
        },
      },
    });

    if (!cheque) {
      throw new Error('Cheque not found');
    }

    // Check if strict flow is enabled
    if (cheque.currentStage?.template) {
      const template = await prisma.workflowTemplate.findUnique({
        where: { id: cheque.currentStage.template.id },
      });

      if (template) {
        const templateData = JSON.parse(template.stages || '[]');
        const strictFlow = template.strictFlow !== false; // Default to true

        if (strictFlow && targetStageOrder) {
          const currentOrder = cheque.currentStage.stageOrder;
          const nextOrder = currentOrder + 1;

          if (targetStageOrder !== nextOrder) {
            throw new Error('Skipping levels is not allowed in strict flow mode. Please follow the workflow sequence.');
          }
        }
      }
    }

    // Use handover service for internal transfer
    await HandoverService.issueHandover({
      entityType: 'cheque',
      entityId: chequeId,
      fromUserId,
      toUserId,
      notes,
    });

    // Update workflow stage if exists
    if (cheque.currentStageId) {
      await WorkflowTemplateService.issueStage(cheque.currentStageId, fromUserId, notes);
    }

    // Move to target stage (with auto-status update)
    await WorkflowTemplateService.moveToNextStage(chequeId, targetStageOrder);

    return await this.getChequeById(chequeId);
  }

  /**
   * Get available stages for skip-level routing
   */
  static async getAvailableStages(chequeId: string) {
    const cheque = await prisma.cheque.findUnique({
      where: { id: chequeId },
      include: {
        currentStage: true,
        stageInstances: {
          orderBy: { stageOrder: 'asc' },
          include: {
            assignedUser: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    if (!cheque || !cheque.currentStage) {
      return [];
    }

    const currentOrder = cheque.currentStage.stageOrder;
    
    // Return all stages after current stage
    return cheque.stageInstances
      .filter((stage) => stage.stageOrder > currentOrder)
      .map((stage) => ({
        stageOrder: stage.stageOrder,
        stageName: stage.stageName,
        stageRole: stage.stageRole,
        assignedUser: stage.assignedUser,
        status: stage.status,
      }));
  }

  /**
   * Accept cheque (internal transfer) - using handover service
   */
  static async acceptCheque(chequeId: string, acceptedBy: string, notes?: string, metadata?: Record<string, any>) {
    const cheque = await prisma.cheque.findUnique({
      where: { id: chequeId },
      include: { currentStage: true },
    });

    if (!cheque) {
      throw new Error('Cheque not found');
    }

    // Use handover service
    await HandoverService.acceptHandover({
      entityType: 'cheque',
      entityId: chequeId,
      acceptedBy,
      notes,
      metadata,
    });

    // Update workflow stage
    if (cheque.currentStageId) {
      await WorkflowTemplateService.acceptStage(cheque.currentStageId, acceptedBy, notes, metadata);

      // Check if this stage requires validations (e.g., Accounts Manager)
      if (cheque.currentStage?.metadata) {
        const stageMetadata = JSON.parse(cheque.currentStage.metadata || '{}');
        if (stageMetadata.validations) {
          // Perform validations
          if (stageMetadata.validations.includes('chequeDate')) {
            // Validate cheque date
            if (cheque.chequeDate > new Date()) {
              throw new Error('Cheque date cannot be in the future');
            }
          }
          if (stageMetadata.validations.includes('bankBalance')) {
            // Validate bank balance
            if (cheque.bankBalance && cheque.amount > cheque.bankBalance) {
              throw new Error('Insufficient bank balance');
            }
          }
        }

        // Check if this stage should notify vendor (Reception stage)
        if (stageMetadata.notifyVendor && cheque.vendorMobile) {
          // Notify vendor to collect cheque
          // This will be handled by notification service
          // For now, we'll create a notification record
          try {
            // You can integrate with SMS/Email service here
            console.log(`Vendor notification: ${cheque.vendorMobile} - Cheque ${cheque.chequeNo} ready for collection`);
          } catch (error) {
            console.error('Failed to notify vendor:', error);
          }
        }
      }

      // Move to next stage
      await WorkflowTemplateService.moveToNextStage(chequeId);
    }

    return await this.getChequeById(chequeId);
  }

  /**
   * Get cheque with workflow stages
   */
  static async getChequeWithWorkflow(chequeId: string) {
    const cheque = await this.getChequeById(chequeId);
    const stages = await WorkflowTemplateService.getChequeStages(chequeId);

    return {
      ...cheque,
      workflowStages: stages,
    };
  }
}

