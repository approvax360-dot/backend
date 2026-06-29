import {
  encodeCursor,
  decodeCursor,
  paginateAttentionItems,
  sortAttentionItems,
} from '../information/mappers/approvalAttention.mapper';
import { ApprovalAttentionItemDto } from '../information/dtos/approvalAttention.dto';

describe('approvalAttention.mapper', () => {
  const sampleItems: ApprovalAttentionItemDto[] = [
    {
      id: 'a',
      type: 'task',
      status: 'pending',
      title: 'T1',
      requesterName: 'U1',
      submittedAt: '2026-01-02T00:00:00.000Z',
      approvalStep: '1 of 2',
      canActNow: true,
      levelOrder: 1,
      actionAt: null,
      dueDate: null,
      targetUrl: '/tasks/t1',
      targetId: 't1',
    },
    {
      id: 'b',
      type: 'document',
      status: 'pending',
      title: 'D1',
      requesterName: 'U2',
      submittedAt: '2026-01-01T00:00:00.000Z',
      approvalStep: '1 of 1',
      canActNow: true,
      levelOrder: 1,
      actionAt: null,
      dueDate: null,
      targetUrl: '/documents/d1',
      targetId: 'd1',
    },
  ];

  it('sorts by submittedAt descending', () => {
    const sorted = sortAttentionItems(sampleItems);
    expect(sorted[0].id).toBe('a');
    expect(sorted[1].id).toBe('b');
  });

  it('paginates with cursor', () => {
    const { page, nextCursor } = paginateAttentionItems(sampleItems, 1, null);
    expect(page).toHaveLength(1);
    expect(page[0].id).toBe('a');
    expect(nextCursor).toBeTruthy();

    const decoded = decodeCursor(nextCursor!);
    expect(decoded?.id).toBe('a');

    const second = paginateAttentionItems(sampleItems, 1, nextCursor);
    expect(second.page[0].id).toBe('b');
    expect(second.nextCursor).toBeNull();
  });

  it('round-trips cursor encoding', () => {
    const cursor = encodeCursor('2026-01-01T00:00:00.000Z', 'x');
    expect(decodeCursor(cursor)).toEqual({
      submittedAt: '2026-01-01T00:00:00.000Z',
      id: 'x',
    });
  });
});
