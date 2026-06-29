import {
  computeDueDateAttention,
  truncateComment,
} from '../information/utils/dueDateAttention';

describe('dueDateAttention', () => {
  const today = new Date('2026-06-30T12:00:00.000Z');

  test('marks past due dates as overdue', () => {
    const result = computeDueDateAttention('2026-06-28', 'open', today);
    expect(result.urgency).toBe('overdue');
    expect(result.label).toBe('Overdue');
    expect(result.sortPriority).toBe(0);
  });

  test('marks today and tomorrow', () => {
    expect(computeDueDateAttention('2026-06-30', 'open', today).label).toBe('Today');
    expect(computeDueDateAttention('2026-07-01', 'open', today).label).toBe('Tomorrow');
  });

  test('status overdue without due date still ranks first', () => {
    const result = computeDueDateAttention(null, 'overdue', today);
    expect(result.urgency).toBe('overdue');
    expect(result.sortPriority).toBe(0);
  });

  test('truncates comment teaser at max length', () => {
    const long = 'a'.repeat(150);
    const out = truncateComment(long, 120);
    expect(out.length).toBeLessThanOrEqual(120);
    expect(out.endsWith('…')).toBe(true);
  });
});
