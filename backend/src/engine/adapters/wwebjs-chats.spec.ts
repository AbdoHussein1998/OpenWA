import type { Client } from 'whatsapp-web.js';
import { WwebjsChats } from './wwebjs-chats';
import type { WwebjsEngineHost } from './wwebjs-host';

describe('sidebar chat loading', () => {
  it('shares concurrent reads only within the same client and releases the request', async () => {
    const makeClient = () => ({
      pupPage: { evaluate: jest.fn().mockResolvedValue([{ id: '1@g.us', isGroup: true }]) },
      getChats: jest.fn(),
    });
    const first = makeClient();
    let client = first;
    const host = { ensureReady: jest.fn(), getClient: () => client as unknown as Client };
    const chats = new WwebjsChats(host as WwebjsEngineHost, {} as never);
    const a = chats.getChats();
    const b = chats.getChats();
    client = makeClient();
    const c = chats.getChats();
    const results = await Promise.all([a, b, c]);
    expect(results[0][0].id).toBe('1@g.us');
    expect(first.pupPage.evaluate).toHaveBeenCalledTimes(1);
    expect(first.getChats).not.toHaveBeenCalled();
    expect(client.pupPage.evaluate).toHaveBeenCalledTimes(1);
    client.pupPage.evaluate.mockResolvedValueOnce(null);
    client.getChats.mockResolvedValueOnce([]);
    await expect(chats.getChats()).resolves.toEqual([]);
    expect(client.getChats).toHaveBeenCalledTimes(1);
  });
});
