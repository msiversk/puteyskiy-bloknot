import { describe, expect, it } from 'vitest';
import { EDIT_GRACE_PERIOD_MS, InspectionRemark, updateRemarkWithGrace } from './db';

describe('updateRemarkWithGrace (5-minute edit rule)', () => {
  const baseRemark: InspectionRemark = {
    id: 'r-1',
    text: 'Просадка 10 мм',
    createdAt: 1_000_000,
  };

  it('does NOT set editedAt when edited within 5 minutes', () => {
    const updated = updateRemarkWithGrace(
      baseRemark,
      'Просадка 12 мм',
      baseRemark.createdAt + 4 * 60 * 1000
    );
    expect(updated.text).toBe('Просадка 12 мм');
    expect(updated.editedAt).toBeUndefined();
  });

  it('sets editedAt when edited more than 5 minutes after creation', () => {
    const editTime = baseRemark.createdAt + EDIT_GRACE_PERIOD_MS + 1000;
    const updated = updateRemarkWithGrace(baseRemark, 'Просадка 14 мм', editTime);
    expect(updated.text).toBe('Просадка 14 мм');
    expect(updated.editedAt).toBe(editTime);
  });
});
