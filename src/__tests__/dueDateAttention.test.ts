import {
  computeDueDateAttention,
  truncateComment,
} from '../information/utils/dueDateAttention';

describe('dueDateAttention', () => {
  const today = new Date('2026-06-30T12:00:00.000Z');

  test('marks past due dates as overdue and shows the actual date, not the word "Overdue"', () => {
    const result = computeDueDateAttention('2026-06-28', 'open', today);
    expect(result.urgency).toBe('overdue');
    expect(result.label).toBe('Jun 28, 2026');
    expect(result.sortPriority).toBe(0);
  });

  test('marks today and tomorrow', () => {
    expect(computeDueDateAttention('2026-06-30', 'open', today).label).toBe('Today');
    expect(computeDueDateAttention('2026-07-01', 'open', today).label).toBe('Tomorrow');
  });

  test('overdue status without a due date still ranks first and shows the word Overdue (nothing to render as a date)', () => {
    const result = computeDueDateAttention(null, 'overdue', today);
    expect(result.urgency).toBe('overdue');
    expect(result.label).toBe('Overdue');
    expect(result.sortPriority).toBe(0);
  });

  test('pending approval with past due date is not marked overdue', () => {
    const result = computeDueDateAttention('2026-06-28', 'pending_approval', today);
    expect(result.urgency).not.toBe('overdue');
    expect(result.label).not.toBe('Overdue');
  });

  test('truncates comment teaser at max length', () => {
    const long = 'a'.repeat(150);
    const out = truncateComment(long, 120);
    expect(out.length).toBeLessThanOrEqual(120);
    expect(out.endsWith('…')).toBe(true);
  });
});
