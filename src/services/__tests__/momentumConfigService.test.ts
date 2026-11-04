import {
  MomentumConfigValidationError,
  normalizeMomentumConfig,
  validateMomentumConfigPatch,
} from '../momentumConfigService';
import { DEFAULT_MOMENTUM_CONFIG } from '../momentumConfigTypes';

describe('momentumConfigService', () => {
  describe('normalizeMomentumConfig', () => {
    test('returns disabled legacy defaults for empty input', () => {
      const config = normalizeMomentumConfig(null);
      expect(config.enabled).toBe(false);
      expect(config.engineVersion).toBe('legacy');
      expect(config.points.task_completed).toBe(5);
      expect(config.points.task_forwarded).toBe(0);
      expect(config.slaAwardsEnabled).toBe(false);
    });

    test('merges valid overrides and ignores out-of-range points', () => {
      const config = normalizeMomentumConfig({
        enabled: true,
        engineVersion: 'v2',
        timezone: 'Asia/Kolkata',
        points: {
          task_completed: 7,
          completed_late: -99,
        },
      });
      expect(config.enabled).toBe(true);
      expect(config.engineVersion).toBe('v2');
      expect(config.points.task_completed).toBe(7);
      expect(config.points.completed_late).toBe(DEFAULT_MOMENTUM_CONFIG.points.completed_late);
    });
  });

  describe('validateMomentumConfigPatch', () => {
    test('accepts a valid partial patch', () => {
      const patch = validateMomentumConfigPatch({
        enabled: false,
        timezone: 'Asia/Kolkata',
        points: { task_completed: 8, completed_late: -3 },
      });
      expect(patch.enabled).toBe(false);
      expect(patch.points?.task_completed).toBe(8);
      expect(patch.points?.completed_late).toBe(-3);
    });

    test('rejects points outside −20..+20', () => {
      expect(() =>
        validateMomentumConfigPatch({ points: { task_completed: 21 } })
      ).toThrow(MomentumConfigValidationError);
    });

    test('rejects unknown point keys', () => {
      expect(() =>
        validateMomentumConfigPatch({ points: { busywork: 5 } as any })
      ).toThrow(/Unknown points key/);
    });

    test('rejects invalid timezone', () => {
      expect(() => validateMomentumConfigPatch({ timezone: 'Not/AZone' })).toThrow(
        /Invalid timezone/
      );
    });

    test('rejects non-integer points', () => {
      expect(() =>
        validateMomentumConfigPatch({ points: { task_completed: 2.5 } })
      ).toThrow(/integer/);
    });
  });
});
