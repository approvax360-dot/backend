import { Response, Request } from 'express';
import { AuthRequest } from '../middleware/auth';
import { buildMomentumSummary } from '../services/momentumService';
import prisma from '../database';

export const getMyMomentumSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const summary = await buildMomentumSummary(userId);
    res.json(summary);
  } catch (error: any) {
    console.error('[Momentum] Summary error:', error);
    // If it's a table missing error, return empty summary instead of 500
    if (error.code === 'P2021' || error.message?.includes('does not exist') || error.message?.includes('collection')) {
      console.warn('[Momentum] Tables not found. Returning empty summary. Run: npx prisma db push');
      res.json({
        windowDays: 30,
        totalSignals: 0,
        signalsByType: {},
        recentSignals: [],
        badges: [],
      });
      return;
    }
    res.status(500).json({ error: 'Failed to fetch momentum summary', details: process.env.NODE_ENV === 'development' ? error.message : undefined });
  }
};

/**
 * Diagnostic endpoint to verify Momentum OS data collection
 * GET /api/momentum/diagnostic
 */
export const getMomentumDiagnostic = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // Check if user is admin (optional - you can remove this if you want all users to access)
    const isAdmin = req.user?.role === 'admin';
    
    const diagnostic: any = {
      timestamp: new Date().toISOString(),
      userId,
      checks: {},
      data: {},
      errors: [],
      recommendations: [],
    };

    // Check 1: Prisma client recognition
    try {
      const hasMomentumSignal = typeof prisma.momentumSignal !== 'undefined';
      const hasMomentumBadge = typeof prisma.momentumBadge !== 'undefined';
      
      diagnostic.checks.prismaClient = {
        momentumSignal: hasMomentumSignal,
        momentumBadge: hasMomentumBadge,
        status: hasMomentumSignal && hasMomentumBadge ? 'ok' : 'error',
      };

      if (!hasMomentumSignal || !hasMomentumBadge) {
        diagnostic.errors.push('Prisma client does not recognize Momentum models. Run: npx prisma generate');
        diagnostic.recommendations.push('Run: npx prisma generate && npx prisma db push');
      }
    } catch (error: any) {
      diagnostic.checks.prismaClient = {
        status: 'error',
        error: error.message,
      };
      diagnostic.errors.push(`Prisma client check failed: ${error.message}`);
    }

    // Check 2: Database table existence
    try {
      if (prisma.momentumSignal && prisma.momentumBadge) {
        // Try to query tables
        const signalCount = await prisma.momentumSignal.count();
        const badgeCount = await prisma.momentumBadge.count();
        
        diagnostic.checks.databaseTables = {
          status: 'ok',
          momentumSignalTable: { exists: true, recordCount: signalCount },
          momentumBadgeTable: { exists: true, recordCount: badgeCount },
        };
      } else {
        diagnostic.checks.databaseTables = {
          status: 'error',
          error: 'Prisma client does not have Momentum models',
        };
        diagnostic.errors.push('Database tables may not exist or Prisma client not generated');
      }
    } catch (error: any) {
      diagnostic.checks.databaseTables = {
        status: 'error',
        error: error.message,
        code: error.code,
      };
      
      if (error.code === 'P2021' || error.message?.includes('does not exist') || error.message?.includes('collection')) {
        diagnostic.errors.push('Momentum tables do not exist in database');
        diagnostic.recommendations.push('Run: npx prisma db push');
      } else {
        diagnostic.errors.push(`Database check failed: ${error.message}`);
      }
    }

    // Check 3: User's signal data
    try {
      if (prisma.momentumSignal) {
        const userSignals = await prisma.momentumSignal.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          take: 100,
        });

        const totalSignals = await prisma.momentumSignal.count({
          where: { userId },
        });

        const signalsByType = userSignals.reduce<Record<string, number>>((acc, signal) => {
          acc[signal.signalType] = (acc[signal.signalType] ?? 0) + 1;
          return acc;
        }, {});

        const oldestSignal = userSignals.length > 0 
          ? userSignals[userSignals.length - 1].createdAt 
          : null;
        const newestSignal = userSignals.length > 0 
          ? userSignals[0].createdAt 
          : null;

        diagnostic.data.userSignals = {
          total: totalSignals,
          last100: userSignals.length,
          signalsByType,
          oldestSignal: oldestSignal ? oldestSignal.toISOString() : null,
          newestSignal: newestSignal ? newestSignal.toISOString() : null,
          recentSignals: userSignals.slice(0, 10).map(s => ({
            id: s.id,
            signalType: s.signalType,
            createdAt: s.createdAt.toISOString(),
            sourceType: s.sourceType,
            sourceId: s.sourceId,
          })),
        };

        if (totalSignals === 0) {
          diagnostic.recommendations.push('No signals recorded yet. Create some tasks to generate signals.');
        }
      }
    } catch (error: any) {
      diagnostic.data.userSignals = {
        error: error.message,
      };
      diagnostic.errors.push(`Failed to fetch user signals: ${error.message}`);
    }

    // Check 4: User's badges
    try {
      if (prisma.momentumBadge) {
        const userBadges = await prisma.momentumBadge.findMany({
          where: { userId },
          orderBy: { earnedAt: 'desc' },
        });

        diagnostic.data.userBadges = {
          total: userBadges.length,
          badges: userBadges.map(b => ({
            badgeKey: b.badgeKey,
            badgeName: b.badgeName,
            earnedAt: b.earnedAt.toISOString(),
          })),
        };
      }
    } catch (error: any) {
      diagnostic.data.userBadges = {
        error: error.message,
      };
      diagnostic.errors.push(`Failed to fetch user badges: ${error.message}`);
    }

    // Check 5: Organization-wide stats (if admin)
    if (isAdmin && req.user?.organizationId) {
      try {
        if (prisma.momentumSignal && prisma.momentumBadge) {
          const orgSignals = await prisma.momentumSignal.count({
            where: { organizationId: req.user.organizationId },
          });

          // Get all users in organization first, then count their badges
          const orgUsers = await prisma.user.findMany({
            where: { organizationId: req.user.organizationId },
            select: { id: true },
          });
          const orgUserIds = orgUsers.map(u => u.id);
          
          const orgBadges = await prisma.momentumBadge.count({
            where: {
              userId: { in: orgUserIds },
            },
          });

          diagnostic.data.organizationStats = {
            totalSignals: orgSignals,
            totalBadges: orgBadges,
            totalUsers: orgUsers.length,
          };
        }
      } catch (error: any) {
        diagnostic.data.organizationStats = {
          error: error.message,
        };
      }
    }

    // Overall status
    const hasErrors = diagnostic.errors.length > 0;
    const hasData = diagnostic.data.userSignals?.total > 0 || diagnostic.data.userBadges?.total > 0;
    
    diagnostic.status = hasErrors 
      ? 'error' 
      : hasData 
        ? 'ok' 
        : 'warning';
    
    diagnostic.summary = hasErrors
      ? 'Momentum OS has configuration issues'
      : hasData
        ? 'Momentum OS is working correctly'
        : 'Momentum OS is configured but no data collected yet';

    res.json(diagnostic);
  } catch (error: any) {
    console.error('[Momentum] Diagnostic error:', error);
    res.status(500).json({
      error: 'Failed to run diagnostic',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });
  }
};

/**
 * Public health check endpoint (no authentication required)
 * GET /api/momentum/health
 * 
 * Checks basic system health without requiring authentication
 */
export const getMomentumHealth = async (req: Request, res: Response): Promise<void> => {
  try {
    const health: any = {
      timestamp: new Date().toISOString(),
      status: 'ok',
      checks: {},
      errors: [],
      recommendations: [],
    };

    // Check 1: Prisma client recognition
    try {
      const hasMomentumSignal = typeof prisma.momentumSignal !== 'undefined';
      const hasMomentumBadge = typeof prisma.momentumBadge !== 'undefined';
      
      health.checks.prismaClient = {
        momentumSignal: hasMomentumSignal,
        momentumBadge: hasMomentumBadge,
        status: hasMomentumSignal && hasMomentumBadge ? 'ok' : 'error',
      };

      if (!hasMomentumSignal || !hasMomentumBadge) {
        health.status = 'error';
        health.errors.push('Prisma client does not recognize Momentum models');
        health.recommendations.push('Run: npx prisma generate');
      }
    } catch (error: any) {
      health.checks.prismaClient = {
        status: 'error',
        error: error.message,
      };
      health.status = 'error';
      health.errors.push(`Prisma client check failed: ${error.message}`);
    }

    // Check 2: Database table existence
    try {
      if (prisma.momentumSignal && prisma.momentumBadge) {
        const signalCount = await prisma.momentumSignal.count();
        const badgeCount = await prisma.momentumBadge.count();
        
        health.checks.databaseTables = {
          status: 'ok',
          momentumSignalTable: { exists: true, recordCount: signalCount },
          momentumBadgeTable: { exists: true, recordCount: badgeCount },
        };
      } else {
        health.checks.databaseTables = {
          status: 'error',
          error: 'Prisma client does not have Momentum models',
        };
        health.status = 'error';
        health.errors.push('Database tables may not exist or Prisma client not generated');
      }
    } catch (error: any) {
      health.checks.databaseTables = {
        status: 'error',
        error: error.message,
        code: error.code,
      };
      health.status = 'error';
      
      if (error.code === 'P2021' || error.message?.includes('does not exist') || error.message?.includes('collection')) {
        health.errors.push('Momentum tables do not exist in database');
        health.recommendations.push('Run: npx prisma db push');
      } else {
        health.errors.push(`Database check failed: ${error.message}`);
      }
    }

    // Overall summary
    health.summary = health.status === 'ok'
      ? 'Momentum OS system is healthy'
      : 'Momentum OS has configuration issues';

    const statusCode = health.status === 'ok' ? 200 : 503;
    res.status(statusCode).json(health);
  } catch (error: any) {
    console.error('[Momentum] Health check error:', error);
    res.status(500).json({
      status: 'error',
      error: 'Failed to run health check',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
};
