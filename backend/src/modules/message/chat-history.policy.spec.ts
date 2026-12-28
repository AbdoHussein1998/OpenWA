import { DAY, limits } from './chat-history.policy';
it('releases slots independently and respects the full session lock', () => {
  const now = 2 * DAY;
  const starts = [now - DAY + 1, now - 500000, now - 300000];
  expect(limits(now, now, starts, now)).toMatchObject({
    remaining: 0,
    olderUntil: now + 180000,
    refetchUntil: now + 600000,
  });
  expect(limits(now + 1, now, starts, 0).remaining).toBe(1);
  expect(limits(now, 0, starts, 0).olderUntil).toBe(now + 1);
});
