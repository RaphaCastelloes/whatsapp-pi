import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { t } from '../i18n.js';

const PAGE_SIZE = 10;

type Selection<T> =
    | { kind: 'item'; item: T; page: number }
    | { kind: 'action'; action: string; page: number }
    | { kind: 'back'; page: number };

interface Options<T> {
    title: string;
    items: T[];
    label: (item: T) => string;
    page?: number;
    actions?: Array<{ id: string; label: string }>;
    hasMore?: () => boolean;
    loadMore?: () => Promise<void>;
}

export async function selectPaginated<T>(
    ui: Pick<ExtensionCommandContext['ui'], 'select'>,
    options: Options<T>
): Promise<Selection<T>> {
    let page = Math.max(0, options.page ?? 0);
    for (;;) {
        const totalPages = Math.max(1, Math.ceil(options.items.length / PAGE_SIZE));
        page = Math.min(page, totalPages - 1);
        const hasMore = options.hasMore?.() ?? false;
        const start = page * PAGE_SIZE;
        const items = options.items.slice(start, start + PAGE_SIZE);
        const labels = items.map(options.label);
        const controls: Array<{ label: string; kind: 'previous' | 'next' | 'action' | 'back'; action?: string }> = [
            ...(page > 0 ? [{ label: t('menu.pagination.previous'), kind: 'previous' as const }] : []),
            ...(start + PAGE_SIZE < options.items.length || hasMore
                ? [{ label: t('menu.pagination.next'), kind: 'next' as const }] : []),
            ...(options.actions ?? []).map(action => ({ label: action.label, kind: 'action' as const, action: action.id })),
            { label: t('menu.root.back'), kind: 'back' }
        ];

        // select() returns only text, so every visible label must identify exactly one option.
        const reserved = new Set([...labels, ...controls.map(control => control.label)]);
        const used = new Set<string>();
        const unique = (label: string, mustSuffix: boolean) => {
            if (!mustSuffix && !used.has(label)) {
                used.add(label);
                return label;
            }
            let index = 1;
            let candidate = `${label} (${index})`;
            while (reserved.has(candidate) || used.has(candidate)) candidate = `${label} (${++index})`;
            used.add(candidate);
            return candidate;
        };
        const controlLabels = controls.map(control => unique(control.label, false));
        const itemLabels = labels.map(label =>
            unique(label, labels.indexOf(label) !== labels.lastIndexOf(label) || used.has(label)));
        const title = totalPages > 1 || hasMore
            ? `${options.title} · ${hasMore
                ? t('menu.pagination.page', { page: page + 1 })
                : t('menu.pagination.pageOf', { page: page + 1, total: totalPages })}`
            : options.title;
        const choice = await ui.select(title, [...itemLabels, ...controlLabels]);
        if (!choice) return { kind: 'back', page };

        const itemIndex = itemLabels.indexOf(choice);
        if (itemIndex !== -1) return { kind: 'item', item: items[itemIndex], page };
        const control = controls[controlLabels.indexOf(choice)];
        if (!control || control.kind === 'back') return { kind: 'back', page };
        if (control.kind === 'action') return { kind: 'action', action: control.action!, page };
        if (control.kind === 'previous') {
            page--;
        } else {
            if (start + PAGE_SIZE >= options.items.length && hasMore && options.loadMore) {
                await options.loadMore();
            }
            if ((page + 1) * PAGE_SIZE < options.items.length) page++;
        }
    }
}
