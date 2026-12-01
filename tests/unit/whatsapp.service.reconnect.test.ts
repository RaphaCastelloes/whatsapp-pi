import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetI18n } from '../../src/i18n.ts';

const baileysMocks = vi.hoisted(() => {
    const sockets: any[] = [];

    const createSocket = () => {
        const handlers = new Map<string, (event: any) => Promise<void>>();
        const socket = {
            handlers,
            ev: {
                on: vi.fn((event: string, handler: (event: any) => Promise<void>) => {
                    handlers.set(event, handler);
                }),
                removeAllListeners: vi.fn()
            },
            end: vi.fn(),
            logout: vi.fn().mockResolvedValue(undefined)
        };
        sockets.push(socket);
        return socket;
    };

    return {
        sockets,
        makeWASocket: vi.fn((_config: any) => createSocket()),
        fetchLatestWaWebVersion: vi.fn().mockResolvedValue({ version: [2, 3000, 1], isLatest: true }),
        makeCacheableSignalKeyStore: vi.fn((_keys: any, _logger: any) => _keys),
        reset() {
            sockets.length = 0;
            this.makeWASocket.mockReset().mockImplementation((_config: any) => createSocket());
            this.fetchLatestWaWebVersion.mockReset().mockResolvedValue({ version: [2, 3000, 1], isLatest: true });
            this.makeCacheableSignalKeyStore.mockReset().mockImplementation((_keys: any, _logger: any) => _keys);
        }
    };
});

vi.mock('baileys', () => ({
    makeWASocket: baileysMocks.makeWASocket,
    fetchLatestWaWebVersion: baileysMocks.fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore: baileysMocks.makeCacheableSignalKeyStore,
    DisconnectReason: {
        loggedOut: 401,
        badSession: 500,
        connectionReplaced: 440
    }
}));

const createSessionManager = () => ({
    getAuthState: vi.fn().mockResolvedValue({
        state: { creds: {}, keys: {} },
        saveCreds: vi.fn().mockResolvedValue(undefined)
    }),
    markAuthStateAvailable: vi.fn().mockResolvedValue(undefined),
    getStatus: vi.fn().mockReturnValue('connected'),
    setStatus: vi.fn().mockResolvedValue(undefined),
    deleteAuthState: vi.fn().mockResolvedValue(undefined),
    isAllowed: vi.fn().mockReturnValue(true),
    isConversationAllowed: vi.fn().mockReturnValue(true)
});

const unexpectedClose = {
    connection: 'close',
    lastDisconnect: { error: { message: 'connection lost', output: { statusCode: 408 } } }
};

describe('WhatsAppService reconnect behaviour', () => {
    beforeEach(() => {
        resetI18n();
        baileysMocks.reset();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('reuses an in-flight start instead of creating concurrent sockets', async () => {
        const { WhatsAppService } = await import('../../src/services/whatsapp.service.ts');
        const sessionManager = createSessionManager();
        let resolveAuthState!: (value: any) => void;
        sessionManager.getAuthState.mockReturnValueOnce(new Promise(resolve => {
            resolveAuthState = resolve;
        }));
        const service = new WhatsAppService(sessionManager as any);

        const firstStart = service.start();
        const secondStart = service.start();
        resolveAuthState({ state: { creds: {}, keys: {} }, saveCreds: vi.fn().mockResolvedValue(undefined) });
        await Promise.all([firstStart, secondStart]);

        expect(baileysMocks.makeWASocket).toHaveBeenCalledOnce();
        await service.stop();
    });

    it('uses the current web version and refreshes it when reconnecting after a 405', async () => {
        vi.useFakeTimers();
        const { WhatsAppService } = await import('../../src/services/whatsapp.service.ts');
        const sessionManager = createSessionManager();
        const service = new WhatsAppService(sessionManager as any);
        baileysMocks.fetchLatestWaWebVersion
            .mockResolvedValueOnce({ version: [2, 3000, 100], isLatest: true })
            .mockResolvedValueOnce({ version: [2, 3000, 200], isLatest: true });

        await service.start();
        expect(baileysMocks.makeWASocket.mock.calls[0][0].version).toEqual([2, 3000, 100]);
        await baileysMocks.sockets[0].handlers.get('connection.update')!({
            connection: 'close',
            lastDisconnect: { error: { message: 'Connection Failure', output: { statusCode: 405 } } }
        });
        await vi.advanceTimersByTimeAsync(5_000);

        expect(baileysMocks.makeWASocket.mock.calls[1][0].version).toEqual([2, 3000, 200]);
        expect(sessionManager.deleteAuthState).not.toHaveBeenCalled();
        await service.stop();
    });

    it.each([
        ['failed lookup', () => baileysMocks.fetchLatestWaWebVersion.mockResolvedValueOnce({ version: [2, 3000, 0], isLatest: false })],
        ['rejected lookup', () => baileysMocks.fetchLatestWaWebVersion.mockRejectedValueOnce(new Error('network error'))]
    ])('uses the bundled version after a %s', async (_description, mockLookup) => {
        const { WhatsAppService } = await import('../../src/services/whatsapp.service.ts');
        const service = new WhatsAppService(createSessionManager() as any);
        mockLookup();

        await service.start();
        expect(baileysMocks.makeWASocket.mock.calls[0][0].version).toBeUndefined();
        await service.stop();
    });

    it('aborts a slow version lookup and falls back to the bundled version', async () => {
        vi.useFakeTimers();
        const { WhatsAppService } = await import('../../src/services/whatsapp.service.ts');
        const service = new WhatsAppService(createSessionManager() as any);
        baileysMocks.fetchLatestWaWebVersion.mockImplementationOnce(() => new Promise(() => {}));

        const start = service.start();
        await Promise.resolve();
        const signal = baileysMocks.fetchLatestWaWebVersion.mock.calls[0][0].signal as AbortSignal;
        await vi.advanceTimersByTimeAsync(10_000);
        await start;

        expect(signal.aborted).toBe(true);
        expect(baileysMocks.makeWASocket.mock.calls[0][0].version).toBeUndefined();
        await service.stop();
    });

    it.each(['stop', 'logout'] as const)('%s cancels startup while the version lookup is pending', async action => {
        const { WhatsAppService } = await import('../../src/services/whatsapp.service.ts');
        const service = new WhatsAppService(createSessionManager() as any);
        let resolveVersion!: (value: { version: number[]; isLatest: boolean }) => void;
        baileysMocks.fetchLatestWaWebVersion.mockImplementationOnce(() => new Promise(resolve => {
            resolveVersion = resolve;
        }));

        const oldStart = service.start();
        await Promise.resolve();
        await service[action]();
        await service.start();
        const activeSocket = service.getSocket();
        resolveVersion({ version: [2, 3000, 100], isLatest: true });
        await oldStart;

        expect(baileysMocks.makeWASocket).toHaveBeenCalledOnce();
        expect(service.getSocket()).toBe(activeSocket);
        await service.stop();
    });

    it('retries after start() fails during auto-reconnect', async () => {
        vi.useFakeTimers();
        const { WhatsAppService } = await import('../../src/services/whatsapp.service.ts');
        const sessionManager = createSessionManager();
        const service = new WhatsAppService(sessionManager as any);

        await service.start();
        expect(baileysMocks.makeWASocket).toHaveBeenCalledTimes(1);

        baileysMocks.makeWASocket.mockImplementationOnce(() => {
            throw new Error('socket initialization error');
        });

        await baileysMocks.sockets[0].handlers.get('connection.update')!(unexpectedClose);

        await vi.advanceTimersByTimeAsync(5_001);
        expect(baileysMocks.makeWASocket).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(10_001);
        expect(baileysMocks.makeWASocket).toHaveBeenCalledTimes(3);

        await service.stop();
    });

    it('stop() cancels a pending reconnect timer', async () => {
        vi.useFakeTimers();
        const { WhatsAppService } = await import('../../src/services/whatsapp.service.ts');
        const sessionManager = createSessionManager();
        const service = new WhatsAppService(sessionManager as any);

        await service.start();
        await baileysMocks.sockets[0].handlers.get('connection.update')!(unexpectedClose);

        expect(baileysMocks.makeWASocket).toHaveBeenCalledTimes(1);

        await service.stop();

        await vi.advanceTimersByTimeAsync(30_000);
        expect(baileysMocks.makeWASocket).toHaveBeenCalledTimes(1);
    });

    it('stop() then start() re-enables auto-reconnect for the next drop', async () => {
        vi.useFakeTimers();
        const { WhatsAppService } = await import('../../src/services/whatsapp.service.ts');
        const sessionManager = createSessionManager();
        const service = new WhatsAppService(sessionManager as any);

        await service.start();
        await service.stop();

        await service.start();
        expect(baileysMocks.makeWASocket).toHaveBeenCalledTimes(2);

        await baileysMocks.sockets[1].handlers.get('connection.update')!(unexpectedClose);

        await vi.advanceTimersByTimeAsync(5_001);
        expect(baileysMocks.makeWASocket).toHaveBeenCalledTimes(3);

        await service.stop();
    });

    it('logout() prevents auto-reconnect', async () => {
        vi.useFakeTimers();
        const { WhatsAppService } = await import('../../src/services/whatsapp.service.ts');
        const sessionManager = createSessionManager();
        const service = new WhatsAppService(sessionManager as any);

        await service.start();
        expect(baileysMocks.makeWASocket).toHaveBeenCalledTimes(1);

        await service.logout();

        await vi.advanceTimersByTimeAsync(30_000);
        expect(baileysMocks.makeWASocket).toHaveBeenCalledTimes(1);
        expect(sessionManager.deleteAuthState).toHaveBeenCalledOnce();
    });
});
