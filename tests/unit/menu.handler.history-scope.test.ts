import { afterEach, describe, expect, it, vi } from 'vitest';
import { initI18n, resetI18n } from '../../src/i18n.ts';
import { MenuHandler } from '../../src/ui/menu.handler.ts';

const accountA = { id: 'scope-a', profile: 'auth', account: '553288314794@s.whatsapp.net', readOnly: true };
const accountB = { id: 'scope-b', profile: 'other', account: '15550000001@s.whatsapp.net', readOnly: true };
const legacy = { id: 'legacy-unassigned', profile: 'legacy-unassigned', readOnly: true };

function fixture() {
    const whatsapp = { getEffectiveStatus: vi.fn().mockReturnValue('connected') };
    const session = { isRegistered: vi.fn().mockResolvedValue(false) };
    const recents = {
        getArchiveState: vi.fn().mockReturnValue({ enabled: true, account: accountA.account, scopeId: accountA.id }),
        getHistoryScopes: vi.fn().mockResolvedValue([legacy, accountA, accountB]),
        getSelectedHistoryScope: vi.fn().mockReturnValue(undefined),
        hasLegacyHistory: vi.fn().mockResolvedValue(false),
        selectHistoryScope: vi.fn().mockResolvedValue(undefined),
        getRecentConversations: vi.fn().mockResolvedValue([])
    };
    const choices: string[] = [];
    const ctx = {
        ui: {
            select: vi.fn(async () => choices.shift() ?? 'Back'),
            notify: vi.fn()
        }
    };
    const handler = new MenuHandler(whatsapp as never, session as never, recents as never);
    const open = async (choice = 'Back', root = 'History') => {
        choices.push(root, choice);
        await handler.handleCommand(ctx as never);
    };
    return { whatsapp, handler, recents, ctx, open };
}

afterEach(() => {
    resetI18n();
    vi.unstubAllEnvs();
});

describe('conversation history selector', () => {
    it('shows the current account once and returns to following it when selected', async () => {
        const { recents, ctx, open } = fixture();
        recents.getSelectedHistoryScope.mockReturnValue(accountA.id);
        await open('Current account: +553288314794 [selected]');

        expect(ctx.ui.select).toHaveBeenNthCalledWith(2, 'Choose history (does not change the connected account)', [
            'Current account: +553288314794 [selected]',
            'Account: +15550000001',
            'Back'
        ]);
        expect(recents.selectHistoryScope).toHaveBeenCalledWith(undefined);
    });

    it('selects another account and marks the existing selection', async () => {
        const { recents, ctx, open } = fixture();
        recents.getSelectedHistoryScope.mockReturnValue(accountB.id);
        await open('Account: +15550000001 [selected]');

        expect(ctx.ui.select.mock.calls[1][1]).toContain('Account: +15550000001 [selected]');
        expect(recents.selectHistoryScope).toHaveBeenCalledWith(accountB.id);
    });

    it('identifies the last known account while disconnected', async () => {
        const { whatsapp, ctx, open } = fixture();
        whatsapp.getEffectiveStatus.mockReturnValue('disconnected');
        await open();

        expect(ctx.ui.select.mock.calls[1][1]).toContain('Last known account: +553288314794 [selected]');
    });

    it('shows older history only when populated and can select it without an account', async () => {
        const { recents, ctx, open } = fixture();
        recents.getArchiveState.mockReturnValue({ enabled: true, account: undefined, scopeId: undefined });
        recents.getHistoryScopes.mockResolvedValue([legacy]);
        recents.hasLegacyHistory.mockResolvedValue(true);
        await open('Older history (account unknown, read-only)');

        expect(ctx.ui.select.mock.calls[1][1]).toEqual([
            'Current account: not known (uses older history) [selected]',
            'Older history (account unknown, read-only)',
            'Back'
        ]);
        expect(recents.selectHistoryScope).toHaveBeenCalledWith('legacy-unassigned');
    });

    it('distinguishes archives for the same account without exposing raw storage IDs', async () => {
        const { recents, ctx, open } = fixture();
        recents.getHistoryScopes.mockResolvedValue([legacy, accountA, { ...accountA, id: 'another', profile: 'other' }]);
        await open('Account: +553288314794 (archive 2)');

        expect(ctx.ui.select.mock.calls[1][1]).toEqual([
            'Current account: +553288314794 (archive 1) [selected]',
            'Account: +553288314794 (archive 2)',
            'Back'
        ]);
        expect(recents.selectHistoryScope).toHaveBeenCalledWith('another');
    });

    it('selects a history account from a later page', async () => {
        const { recents, ctx, handler } = fixture();
        const accounts = Array.from({ length: 11 }, (_, index) => ({
            id: `scope-${index}`, profile: `profile-${index}`, account: `155500000${index}@s.whatsapp.net`, readOnly: true
        }));
        recents.getHistoryScopes.mockResolvedValue([legacy, accountA, ...accounts]);
        ctx.ui.select.mockImplementationOnce(async () => 'History')
            .mockImplementationOnce(async (title, options) => {
                expect(title).toContain('Page 1 of 2');
                expect(options).toContain('Next page');
                return 'Next page';
            })
            .mockImplementationOnce(async (title, options) => {
                expect(title).toContain('Page 2 of 2');
                return options[1];
            });

        await handler.handleCommand(ctx as never);
        expect(recents.selectHistoryScope).toHaveBeenCalledWith(accounts[10].id);
    });

    it('leaves the selection unchanged on Back and keeps unfamiliar account IDs intact', async () => {
        const { recents, ctx, open } = fixture();
        recents.getHistoryScopes.mockResolvedValue([legacy, accountA, { ...accountB, account: 'opaque@lid' }]);
        await open();

        expect(ctx.ui.select.mock.calls[1][1]).toContain('Account: opaque@lid');
        expect(recents.selectHistoryScope).not.toHaveBeenCalled();
    });

    it('reports a legacy archive read failure instead of treating it as empty', async () => {
        const { recents, ctx, open } = fixture();
        recents.hasLegacyHistory.mockRejectedValue(new Error('corrupt archive'));
        await open();

        expect(ctx.ui.select).toHaveBeenCalledTimes(1);
        expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining('Archive unavailable'), 'error');
        expect(recents.selectHistoryScope).not.toHaveBeenCalled();
    });

    it.each([
        ['pt-BR', 'Histórico', 'Conta atual: +553288314794 [selecionado]'],
        ['es', 'Historial', 'Cuenta actual: +553288314794 [seleccionado]'],
        ['fr', 'Historique', 'Compte actuel : +553288314794 [sélectionné]']
    ])('localizes the selector in %s', async (locale, root, current) => {
        vi.stubEnv('WHATSAPP_PI_LOCALE', locale);
        initI18n(undefined);
        const { ctx, open } = fixture();
        await open('not an option', root);

        expect(ctx.ui.select.mock.calls[1][1]).toContain(current);
    });
});
