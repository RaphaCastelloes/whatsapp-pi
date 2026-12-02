import { afterEach, describe, expect, it, vi } from 'vitest';
import { initI18n, resetI18n } from '../../src/i18n.ts';
import { selectPaginated } from '../../src/ui/paginated-select.ts';

afterEach(() => {
    resetI18n();
    vi.unstubAllEnvs();
});

describe('paginated selection', () => {
    it('disambiguates duplicate entries and labels that collide with controls', async () => {
        const items = ['Back', 'Back', 'Back (1)', 'Next page'].map((label, id) => ({ label, id }));
        const select = vi.fn(async (_title: string, labels: string[]) => {
            expect(labels).toEqual(['Back (2)', 'Back (3)', 'Back (1)', 'Next page', 'Back']);
            return 'Back (3)';
        });
        const result = await selectPaginated({ select }, { title: 'List', items, label: item => item.label });
        expect(result).toEqual({ kind: 'item', item: items[1], page: 0 });
    });

    it('distinguishes a navigation label from an entry on a multipage list', async () => {
        const items = ['Next page', ...Array.from({ length: 10 }, (_, index) => `Item ${index}`)];
        const select = vi.fn(async (_title: string, labels: string[]) => {
            expect(labels[0]).toBe('Next page (1)');
            expect(labels.at(-2)).toBe('Next page');
            return labels[0];
        });
        expect(await selectPaginated({ select }, { title: 'List', items, label: item => item }))
            .toEqual({ kind: 'item', item: 'Next page', page: 0 });
    });

    it('clamps a stale page after entries are removed', async () => {
        const select = vi.fn().mockResolvedValue('Back');
        const result = await selectPaginated({ select }, {
            title: 'List', items: ['only'], label: item => item, page: 3
        });
        expect(select).toHaveBeenCalledWith('List', ['only', 'Back']);
        expect(result).toEqual({ kind: 'back', page: 0 });
    });

    it.each([
        ['pt-BR', 'Página 1 de 2', 'Próxima página', 'Página anterior'],
        ['es', 'Página 1 de 2', 'Página siguiente', 'Página anterior'],
        ['fr', 'Page 1 sur 2', 'Page suivante', 'Page précédente']
    ])('localizes navigation in %s', async (locale, pageTitle, next, previous) => {
        vi.stubEnv('WHATSAPP_PI_LOCALE', locale);
        initI18n(undefined);
        const items = Array.from({ length: 11 }, (_, index) => `Item ${index}`);
        const select = vi.fn()
            .mockImplementationOnce(async (title: string, labels: string[]) => {
                expect(title).toContain(pageTitle);
                expect(labels).toContain(next);
                return next;
            })
            .mockImplementationOnce(async (_title: string, labels: string[]) => {
                expect(labels).toContain(previous);
                return labels[0];
            });
        expect(await selectPaginated({ select }, { title: 'List', items, label: item => item }))
            .toEqual({ kind: 'item', item: 'Item 10', page: 1 });
    });
});
