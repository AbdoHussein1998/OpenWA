import { PROXY_ALLOCATION_LOCK_KEYS, withProxyMutationTransaction } from './proxy-allocation-lock';

describe('proxy allocation lock / PostgreSQL contract', () => {
  it('takes the transaction-scoped lock before calling the work on the same manager', async () => {
    const order: string[] = [];
    const manager = { query: jest.fn(async () => { order.push('lock'); }) };
    const transaction = jest.fn(async (_isolation: string, work: (m: typeof manager) => Promise<number>) => work(manager));
    const source = { options: { type: 'postgres' }, transaction };
    const result = await withProxyMutationTransaction(source as never, async m => {
      expect(m).toBe(manager);
      order.push('work');
      return 7;
    });
    expect(result).toBe(7);
    expect(transaction).toHaveBeenCalledWith('READ COMMITTED', expect.any(Function));
    expect(manager.query).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock($1, $2)', [...PROXY_ALLOCATION_LOCK_KEYS]);
    expect(order).toEqual(['lock', 'work']);
  });
  it('does not enter work if lock acquisition fails', async () => {
    const source = { options: { type: 'postgres' }, transaction: async (_: string, fn: (m: unknown) => Promise<unknown>) => fn({ query: async () => { throw new Error('lock timeout'); } }) };
    const work = jest.fn();
    await expect(withProxyMutationTransaction(source as never, work)).rejects.toThrow('lock timeout');
    expect(work).not.toHaveBeenCalled();
  });
});
