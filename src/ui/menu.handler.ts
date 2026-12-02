import { WhatsAppService } from '../services/whatsapp.service.js';
import { SessionManager, type Contact } from '../services/session.manager.js';
import { validatePhoneNumber, type RecentConversationSummary } from '../models/whatsapp.types.js';
import { RecentsService } from '../services/recents.service.js';
import { showMessageDetailView } from './message-detail.view.js';
import { showMessageReplyView } from './message-reply.view.js';
import { printPairingQr } from './pairing-qr.js';
import { selectPaginated } from './paginated-select.js';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { t } from '../i18n.js';

interface GroupedRecentEntry {
    conversations: RecentConversationSummary[];
    sharedPreview: string;
    sharedTime: number;
}

export class MenuHandler {
    private readonly printedAllowedContacts: string[] = [];
    private readonly printedAllowedGroups: string[] = [];

    constructor(
        private readonly whatsappService: WhatsAppService,
        private readonly sessionManager: SessionManager,
        private readonly recentsService: RecentsService
    ) {}

    async handleCommand(ctx: ExtensionCommandContext) {
        const status = this.whatsappService.getEffectiveStatus();
        const registered = await this.sessionManager.isRegistered();
        const title = t('menu.whatsapp.title', { status });
        const recentsLabel = t('menu.root.recents');
        const allowedContactsLabel = t('menu.root.allowedNumbers');
        const allowedGroupsLabel = t('menu.root.allowedGroups');
        const disconnectWhatsAppLabel = t('menu.root.disconnectWhatsApp');
        const connectWhatsAppLabel = t('menu.root.connectWhatsApp');
        const logoffDeleteSessionLabel = t('menu.root.logoffDeleteSession');
        const backLabel = t('menu.root.back');
        const options: string[] = [];

        if (status === 'connected') {
            options.push(recentsLabel);
            options.push(allowedContactsLabel);
            options.push(allowedGroupsLabel);
            options.push(disconnectWhatsAppLabel);
        } else {
            options.push(connectWhatsAppLabel);
        }

        if (registered) {
            options.push(logoffDeleteSessionLabel);
        }

        const historyScopeLabel = t('archive.menu.scope');
        if (this.recentsService.getArchiveState?.()?.enabled) {
            if (status !== 'connected') options.push(recentsLabel);
            options.push(historyScopeLabel);
        }
        options.push(backLabel);

        const choice = await ctx.ui.select(title, options);

        switch (choice) {
            case connectWhatsAppLabel:
                if (status === 'connected') {
                    ctx.ui.notify(t('menu.root.alreadyConnected'), 'info');
                    break;
                }
                this.whatsappService.setQRCodeCallback(printPairingQr);
                await this.whatsappService.start();
                ctx.ui.notify(registered ? t('menu.root.reconnectStarted') : t('menu.root.pairingStarted'), 'info');
                break;
            case disconnectWhatsAppLabel:
                if (status !== 'connected') {
                    ctx.ui.notify(t('menu.root.alreadyDisconnected'), 'info');
                    break;
                }
                await this.whatsappService.stop();
                ctx.ui.notify(t('menu.root.agentDisconnected'), 'warning');
                break;
            case logoffDeleteSessionLabel: {
                const confirmLogoff = await ctx.ui.confirm(t('menu.root.logoffTitle'), t('menu.root.logoffConfirmMessage'));
                if (confirmLogoff) {
                    await this.whatsappService.logout();
                    ctx.ui.notify(t('menu.root.loggedOffAndDeleted'), 'info');
                }
                break;
            }
            case allowedContactsLabel:
                await this.manageAllowList(ctx);
                break;
            case allowedGroupsLabel:
                await this.manageAllowedGroups(ctx);
                break;
            case recentsLabel:
                await this.manageRecents(ctx);
                break;
            case historyScopeLabel:
                await this.manageHistoryScope(ctx);
                break;
        }
    }

    private async manageHistoryScope(ctx: ExtensionCommandContext) {
        let scopes: Awaited<ReturnType<RecentsService['getHistoryScopes']>>;
        let hasLegacy: boolean;
        try {
            [scopes, hasLegacy] = await Promise.all([
                this.recentsService.getHistoryScopes(),
                this.recentsService.hasLegacyHistory()
            ]);
        } catch {
            ctx.ui.notify(t('archive.degraded'), 'error');
            return;
        }

        const state = this.recentsService.getArchiveState();
        const selectedScope = this.recentsService.getSelectedHistoryScope();
        const formatAccount = (account: string) => {
            const phone = /^(\d+)@s\.whatsapp\.net$/.exec(account);
            return phone ? `+${phone[1]}` : account;
        };
        const accountScopes = scopes.filter(scope => scope.account && scope.id !== state?.scopeId);
        const names = [
            ...(state?.account ? [formatAccount(state.account)] : []),
            ...accountScopes.map(scope => formatAccount(scope.account!))
        ];
        const nameCounts = new Map<string, number>();
        for (const name of names) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
        const nameIndexes = new Map<string, number>();
        const distinctName = (name: string) => {
            if (nameCounts.get(name) === 1) return name;
            const index = (nameIndexes.get(name) ?? 0) + 1;
            nameIndexes.set(name, index);
            return t('archive.menu.disambiguate', { account: name, index });
        };
        const markSelected = (label: string, selected: boolean) =>
            selected ? t('archive.menu.selected', { label }) : label;
        const currentLabel = state?.account
            ? t(this.whatsappService.getEffectiveStatus() === 'connected' ? 'archive.menu.currentAccount' : 'archive.menu.lastAccount',
                { account: distinctName(formatAccount(state.account)) })
            : t('archive.menu.noAccount');
        const entries: Array<{ label: string; scope?: string }> = [{
            label: markSelected(currentLabel, !selectedScope || selectedScope === state?.scopeId)
        }];
        for (const scope of accountScopes) {
            const account = distinctName(formatAccount(scope.account!));
            entries.push({
                label: markSelected(t('archive.menu.account', { account }), selectedScope === scope.id),
                scope: scope.id
            });
        }
        if (hasLegacy) entries.push({
            label: markSelected(t('archive.menu.legacy'), selectedScope === 'legacy-unassigned'),
            scope: 'legacy-unassigned'
        });

        const choice = await selectPaginated(ctx.ui, {
            title: t('archive.menu.title'), items: entries, label: entry => entry.label
        });
        if (choice.kind === 'item') {
            await this.recentsService.selectHistoryScope(choice.item.scope);
            await this.manageRecents(ctx);
        }
    }

    private async manageAllowList(ctx: ExtensionCommandContext, page = 0) {
        const list = this.sortContactsAlphabetically(this.sessionManager.getAllowList());
        const title = t('menu.allowed.title');
        const addNumberLabel = t('menu.allowed.addNumber');
        const choice = await selectPaginated(ctx.ui, {
            title, items: list, label: contact => this.formatAllowedContactOption(contact), page,
            actions: [{ id: 'add', label: addNumberLabel }]
        });

        if (choice.kind === 'action' && choice.action === 'add') {
            const num = await ctx.ui.input(t('menu.allowed.enterNumber'));
            if (num && validatePhoneNumber(num)) {
                await this.sessionManager.addNumber(num);
                ctx.ui.notify(t('menu.allowed.addedToAllowList', { number: num }), 'info');
            } else {
                ctx.ui.notify(t('menu.allowed.invalidNumber'), 'error');
            }
            await this.manageAllowList(ctx, choice.page);
            return;
        }

        if (choice.kind === 'back') {
            await this.handleCommand(ctx);
            return;
        }

        if (choice.kind === 'item') await this.manageAllowedContact(ctx, choice.item, choice.page);
    }

    private async manageAllowedContact(ctx: ExtensionCommandContext, contact: Contact, page = 0) {
        const displayName = this.formatAllowedContactOption(contact);
        const title = t('menu.allowed.contact.title', { displayName });
        const historyLabel = t('menu.allowed.contact.history');
        const sendMessageLabel = t('menu.allowed.contact.sendMessage');
        const printNumberLabel = t('menu.allowed.contact.printNumber');
        const removeAliasLabel = t('menu.allowed.contact.removeAlias');
        const addAliasLabel = t('menu.allowed.contact.addAlias');
        const removeNumberLabel = t('menu.allowed.contact.removeNumber');
        const addSendNumberLabel = t('menu.allowed.contact.addNumber');
        const removeSendNumberLabel = t('menu.allowed.contact.removeSendNumber');
        const backLabel = t('menu.allowed.contact.back');
        const options = [historyLabel];
        if (contact.sendNumber) {
            options.push(sendMessageLabel);
            options.push(removeSendNumberLabel);
        } else {
            options.push(addSendNumberLabel);
        }
        options.push(printNumberLabel);
        if (contact.name) {
            options.push(removeAliasLabel);
        } else {
            options.push(addAliasLabel);
        }
        options.push(removeNumberLabel, backLabel);

        const choice = await ctx.ui.select(title, options);

        if (choice === addSendNumberLabel) {
            const input = await ctx.ui.input(t('menu.allowed.contact.enterNumber', { displayName }));
            const trimmed = input?.trim() || '';
            if (!validatePhoneNumber(trimmed)) {
                ctx.ui.notify(t('menu.allowed.invalidNumber'), 'error');
                await this.manageAllowedContact(ctx, contact, page);
                return;
            }
            await this.sessionManager.setContactSendNumber(contact.number, trimmed);
            ctx.ui.notify(t('menu.allowed.contact.numberAdded', { displayName }), 'info');
            await this.manageAllowedContact(ctx, { ...contact, sendNumber: trimmed }, page);
            return;
        }

        if (choice === removeSendNumberLabel) {
            await this.sessionManager.removeContactSendNumber(contact.number);
            ctx.ui.notify(t('menu.allowed.contact.numberRemoved', { displayName }), 'info');
            await this.manageAllowedContact(ctx, { ...contact, sendNumber: undefined }, page);
            return;
        }

        if (choice === sendMessageLabel) {
            await this.sendMessageToAllowedContact(ctx, contact);
            await this.manageAllowedContact(ctx, contact, page);
            return;
        }

        if (choice === historyLabel) {
            await this.showConversationHistoryForContact(ctx, contact.number, displayName);
            await this.manageAllowedContact(ctx, contact, page);
            return;
        }

        if (choice === printNumberLabel) {
            this.printAllowedContact(ctx, contact.number);
            await this.manageAllowedContact(ctx, contact, page);
            return;
        }

        if (choice === addAliasLabel) {
            const alias = await ctx.ui.input(t('menu.allowed.enterAlias', { number: contact.number }));
            const trimmedAlias = alias?.trim() || '';

            if (!trimmedAlias) {
                ctx.ui.notify(t('menu.allowed.pleaseEnterAlias'), 'error');
                await this.manageAllowedContact(ctx, contact, page);
                return;
            }

            await this.sessionManager.setAllowedContactAlias(contact.number, trimmedAlias);
            ctx.ui.notify(t('menu.allowed.aliasAdded', { number: contact.number }), 'info');
            await this.manageAllowedContact(ctx, { ...contact, name: trimmedAlias }, page);
            return;
        }

        if (choice === removeAliasLabel) {
            await this.sessionManager.removeAllowedContactAlias(contact.number);
            ctx.ui.notify(t('menu.allowed.aliasRemoved', { number: contact.number }), 'info');
            await this.manageAllowedContact(ctx, { ...contact, name: undefined }, page);
            return;
        }

        if (choice === removeNumberLabel) {
            const ok = await ctx.ui.confirm(t('menu.allowed.removeConfirmTitle'), t('menu.allowed.removeConfirmMessage', { displayName }));
            if (ok) {
                await this.sessionManager.removeNumber(contact.number);
                ctx.ui.notify(t('menu.allowed.removed', { displayName }), 'info');
            }
            await this.manageAllowList(ctx, page);
            return;
        }

        await this.manageAllowList(ctx, page);
    }

    private printAllowedContact(ctx: ExtensionCommandContext, contactNumber: string) {
        this.printedAllowedContacts.push(contactNumber);
        const output = this.printedAllowedContacts
            .map((entry) => `  • ${entry}`)
            .join('\n');
        console.log([
            t('menu.allowed.printAllowedNumbersTitle'),
            output
        ].join('\n'));
        ctx.ui.notify(this.printedAllowedContacts.join('\n'), 'info');
    }

    private async manageAllowedGroups(ctx: ExtensionCommandContext, page = 0) {
        const list = this.sortContactsAlphabetically(this.sessionManager.getAllowedGroups());
        const title = t('menu.allowedGroups.title');
        const addGroupLabel = t('menu.allowedGroups.addGroup');
        const choice = await selectPaginated(ctx.ui, {
            title, items: list, label: group => this.formatAllowedGroupOption(group), page,
            actions: [{ id: 'add', label: addGroupLabel }]
        });

        if (choice.kind === 'action' && choice.action === 'add') {
            const groupJid = await ctx.ui.input(t('menu.allowedGroups.enterGroup'));
            if (groupJid && SessionManager.isGroupJid(groupJid)) {
                await this.sessionManager.addAllowedGroup(groupJid);
                ctx.ui.notify(t('menu.allowedGroups.addedToAllowList', { groupJid }), 'info');
            } else {
                ctx.ui.notify(t('menu.allowedGroups.invalidGroup'), 'error');
            }
            await this.manageAllowedGroups(ctx, choice.page);
            return;
        }

        if (choice.kind === 'back') {
            await this.handleCommand(ctx);
            return;
        }

        if (choice.kind === 'item') await this.manageAllowedGroup(ctx, choice.item, choice.page);
    }

    private async manageAllowedGroup(ctx: ExtensionCommandContext, group: Contact, page = 0) {
        const displayName = this.formatAllowedGroupOption(group);
        const title = t('menu.allowedGroups.group.title', { displayName });
        const historyLabel = t('menu.allowedGroups.group.history');
        const sendMessageLabel = t('menu.allowedGroups.group.sendMessage');
        const printGroupLabel = t('menu.allowedGroups.group.printGroup');
        const removeAliasLabel = t('menu.allowedGroups.group.removeAlias');
        const addAliasLabel = t('menu.allowedGroups.group.addAlias');
        const removeGroupLabel = t('menu.allowedGroups.group.removeGroup');
        const backLabel = t('menu.allowedGroups.group.back');
        const options = [historyLabel, sendMessageLabel, printGroupLabel];
        if (group.name) {
            options.push(removeAliasLabel);
        } else {
            options.push(addAliasLabel);
        }
        options.push(removeGroupLabel, backLabel);

        const choice = await ctx.ui.select(title, options);

        if (choice === sendMessageLabel) {
            await this.sendMessageToAllowedGroup(ctx, group);
            await this.manageAllowedGroup(ctx, group, page);
            return;
        }

        if (choice === historyLabel) {
            await this.showConversationHistoryForContact(ctx, group.number, displayName);
            await this.manageAllowedGroup(ctx, group, page);
            return;
        }

        if (choice === printGroupLabel) {
            this.printAllowedGroup(ctx, group.number);
            await this.manageAllowedGroup(ctx, group, page);
            return;
        }

        if (choice === addAliasLabel) {
            const alias = await ctx.ui.input(t('menu.allowedGroups.enterAlias', { groupJid: group.number }));
            const trimmedAlias = alias?.trim() || '';

            if (!trimmedAlias) {
                ctx.ui.notify(t('menu.allowedGroups.pleaseEnterAlias'), 'error');
                await this.manageAllowedGroup(ctx, group, page);
                return;
            }

            await this.sessionManager.setAllowedGroupAlias(group.number, trimmedAlias);
            ctx.ui.notify(t('menu.allowedGroups.aliasAdded', { groupJid: group.number }), 'info');
            await this.manageAllowedGroup(ctx, { ...group, name: trimmedAlias }, page);
            return;
        }

        if (choice === removeAliasLabel) {
            await this.sessionManager.removeAllowedGroupAlias(group.number);
            ctx.ui.notify(t('menu.allowedGroups.aliasRemoved', { groupJid: group.number }), 'info');
            await this.manageAllowedGroup(ctx, { ...group, name: undefined }, page);
            return;
        }

        if (choice === removeGroupLabel) {
            const ok = await ctx.ui.confirm(t('menu.allowedGroups.removeConfirmTitle'), t('menu.allowedGroups.removeConfirmMessage', { displayName }));
            if (ok) {
                await this.sessionManager.removeAllowedGroup(group.number);
                ctx.ui.notify(t('menu.allowedGroups.removed', { displayName }), 'info');
            }
            await this.manageAllowedGroups(ctx, page);
            return;
        }

        await this.manageAllowedGroups(ctx, page);
    }

    private printAllowedGroup(ctx: ExtensionCommandContext, groupJid: string) {
        this.printedAllowedGroups.push(groupJid);
        const output = this.printedAllowedGroups
            .map((entry) => `  • ${entry}`)
            .join('\n');
        console.log([
            t('menu.allowedGroups.printAllowedGroupsTitle'),
            output
        ].join('\n'));
        ctx.ui.notify(this.printedAllowedGroups.join('\n'), 'info');
    }

    private async manageRecents(ctx: ExtensionCommandContext, page = 0) {
        const recentConversations = await this.recentsService.getRecentConversations(undefined, { all: true });
        const groupedEntries = this.groupRecentConversations(recentConversations);

        if (groupedEntries.length === 0) {
            ctx.ui.notify(t('menu.recents.empty'), 'info');
            await this.handleCommand(ctx);
            return;
        }

        const choice = await selectPaginated(ctx.ui, {
            title: t('menu.recents.title'), items: groupedEntries,
            label: entry => this.formatGroupedRecentOption(entry), page
        });
        if (choice.kind === 'back') {
            await this.handleCommand(ctx);
        } else if (choice.kind === 'item') {
            await this.manageRecentConversation(ctx, choice.item.conversations[0], choice.page);
        }
    }

    private async manageRecentConversation(ctx: ExtensionCommandContext, conversation: RecentConversationSummary, page = 0) {
        const displayName = this.getConversationDisplayName(conversation);
        const isGroup = SessionManager.isGroupJid(conversation.senderNumber);
        const allowedContact = isGroup
            ? this.sessionManager.getAllowedGroup(conversation.senderNumber)
            : this.sessionManager.getAllowedContact(conversation.senderNumber);
        const title = t('menu.recents.contact.title', { displayName });
        const historyLabel = t('menu.recents.contact.history');
        const allowContactLabel = isGroup
            ? t('menu.recents.contact.allowGroup')
            : t('menu.recents.contact.allowNumber');
        const removeAliasLabel = t('menu.recents.contact.removeAlias');
        const backLabel = t('menu.recents.contact.back');
        const options: string[] = [historyLabel];

        if (!allowedContact) {
            options.push(allowContactLabel);
        }

        if (allowedContact?.name) {
            options.push(removeAliasLabel);
        }

        options.push(backLabel);

        const choice = await ctx.ui.select(title, options);

        if (choice === allowContactLabel) {
            if (this.sessionManager.isConversationAllowed(conversation.senderNumber)) {
                ctx.ui.notify(t('menu.recents.alreadyAllowed', { number: conversation.senderNumber }), 'info');
            } else if (isGroup) {
                await this.sessionManager.addAllowedGroup(conversation.senderNumber, conversation.senderName);
                ctx.ui.notify(t('menu.recents.addedGroupToAllowList', { groupJid: conversation.senderNumber }), 'info');
            } else {
                await this.sessionManager.addNumber(conversation.senderNumber, conversation.senderName);
                ctx.ui.notify(t('menu.recents.addedToAllowList', { number: conversation.senderNumber }), 'info');
            }
            await this.manageRecentConversation(ctx, conversation, page);
            return;
        }

        if (choice === removeAliasLabel) {
            if (isGroup) {
                await this.sessionManager.removeAllowedGroupAlias(conversation.senderNumber);
            } else {
                await this.sessionManager.removeAllowedContactAlias(conversation.senderNumber);
            }
            ctx.ui.notify(t('menu.recents.aliasRemoved', { number: conversation.senderNumber }), 'info');
            await this.manageRecentConversation(ctx, {
                ...conversation,
                senderName: undefined
            }, page);
            return;
        }

        if (choice === historyLabel) {
            await this.showConversationHistory(ctx, conversation);
            await this.manageRecentConversation(ctx, conversation, page);
            return;
        }

        await this.manageRecents(ctx, page);
    }

    private async sendMessageToAllowedContact(ctx: ExtensionCommandContext, contact: Contact) {
        await this.sendPromptedMenuMessage(ctx, {
            displayName: this.formatAllowedContactOption(contact),
            senderNumber: contact.sendNumber!,
            senderName: contact.name,
            appendPiSuffix: true
        });
    }

    private async sendMessageToAllowedGroup(ctx: ExtensionCommandContext, group: Contact) {
        await this.sendPromptedMenuMessage(ctx, {
            displayName: this.formatAllowedGroupOption(group),
            senderNumber: group.number,
            senderName: group.name,
            appendPiSuffix: true
        });
    }

    private async sendPromptedMenuMessage(
        ctx: ExtensionCommandContext,
        options: {
            displayName: string;
            senderNumber: string;
            senderName?: string;
            appendPiSuffix: boolean;
        }
    ) {
        const { displayName, senderNumber, senderName, appendPiSuffix } = options;
        for (let attempt = 0; attempt < 2; attempt++) {
            const inputText = (await ctx.ui.input(t('menu.allowed.sendPrompt', { displayName })))?.trim() || '';

            if (!inputText) {
                ctx.ui.notify(t('menu.allowed.messageRequired'), 'error');
                continue;
            }

            const messageText = appendPiSuffix ? `${inputText} π` : inputText;
            const result = await this.whatsappService.sendMenuMessage(this.toJid(senderNumber), messageText);
            if (result.success) {
                await this.recentsService.recordMessage({
                    messageId: result.messageId ?? `${Date.now()}`,
                    senderNumber,
                    senderName,
                    text: messageText,
                    direction: 'outgoing',
                    timestamp: Date.now()
                });
                ctx.ui.notify(t('menu.allowed.sendSuccess', { displayName }), 'info');
            } else {
                ctx.ui.notify(t('menu.allowed.sendFailure', { displayName, error: result.error ?? 'Unknown error' }), 'error');
            }
            return;
        }
    }

    private async showConversationHistory(ctx: ExtensionCommandContext, conversation: RecentConversationSummary) {
        await this.showConversationHistoryForContact(
            ctx,
            conversation.senderNumber,
            this.getConversationDisplayName(conversation),
            conversation.senderName
        );
    }

    private async showConversationHistoryForContact(
        ctx: ExtensionCommandContext,
        senderNumber: string,
        displayName: string,
        senderName?: string
    ) {
        const archived = this.recentsService.getArchiveState?.()?.enabled;
        const initialPage = archived ? await this.recentsService.getHistoryPage(senderNumber) : undefined;
        const history = initialPage?.messages ?? await this.recentsService.getConversationHistory(senderNumber);
        let cursor = initialPage?.nextCursor;

        if (history.length === 0) {
            ctx.ui.notify(t('menu.recents.history.empty'), 'info');
            return;
        }

        const sortedHistory = this.sortHistoryByMostRecent(history);
        let page = 0;
        for (;;) {
            const choice = await selectPaginated(ctx.ui, {
                title: t('menu.recents.history.title', { displayName }),
                items: sortedHistory,
                label: message => this.formatHistoryOption(message.timestamp, message.direction, message.text),
                page,
                hasMore: () => Boolean(cursor),
                loadMore: async () => {
                    const older = await this.recentsService.getHistoryPage(senderNumber, { cursor });
                    sortedHistory.push(...this.sortHistoryByMostRecent(older.messages));
                    cursor = older.nextCursor;
                }
            });
            page = choice.page;
            if (choice.kind !== 'item') return;
            const selectedMessage = choice.item;

            const quoteAvailable = selectedMessage.quoteAvailable !== false && Boolean(this.whatsappService.getQuotedMessage(selectedMessage.senderNumber, {
                messageId: selectedMessage.messageId, fromMe: selectedMessage.direction === 'outgoing',
                scope: selectedMessage.historyScope, participant: selectedMessage.key?.participant ?? undefined
            }));
            const detailAction = await showMessageDetailView(ctx, {
                ...selectedMessage,
                quoteAvailable,
                title: t('menu.recents.history.messageTitle', { displayName }),
                messageId: selectedMessage.messageId,
                senderNumber: selectedMessage.senderNumber,
                senderName,
                text: selectedMessage.text,
                direction: selectedMessage.direction,
                timestamp: selectedMessage.timestamp
            });

            if (detailAction === 'reply') {
                await showMessageReplyView(ctx, {
                    selectedMessage: {
                        ...selectedMessage,
                        messageId: selectedMessage.messageId,
                        senderNumber: selectedMessage.senderNumber,
                        senderName,
                        text: selectedMessage.text,
                        direction: selectedMessage.direction,
                        timestamp: selectedMessage.timestamp
                    },
                    whatsappService: this.whatsappService,
                    recentsService: this.recentsService
                });
            }
        }
    }

    private getRecentsGroupKey(conversation: RecentConversationSummary): string {
        if (conversation.lastMessageDirection === 'outgoing') {
            return `outgoing::${conversation.senderNumber}`;
        }
        const d = new Date(conversation.lastMessageTime);
        const minuteKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${d.getMinutes()}`;
        return `${conversation.lastMessagePreview}::${minuteKey}`;
    }

    private groupRecentConversations(conversations: RecentConversationSummary[]): GroupedRecentEntry[] {
        const groups = new Map<string, RecentConversationSummary[]>();
        for (const conversation of conversations) {
            const key = this.getRecentsGroupKey(conversation);
            const existing = groups.get(key) ?? [];
            existing.push(conversation);
            groups.set(key, existing);
        }
        return Array.from(groups.values()).map(members => ({
            conversations: members,
            sharedPreview: members[0].lastMessagePreview,
            sharedTime: members[0].lastMessageTime
        }));
    }

    private formatGroupedRecentOption(entry: GroupedRecentEntry): string {
        if (entry.conversations.length === 1) {
            return this.formatRecentConversationOption(entry.conversations[0]);
        }
        const time = this.formatDateTime(entry.sharedTime);
        const identifiers = entry.conversations
            .map(c => c.senderName ? `[${c.senderNumber}] ${c.senderName}` : `(${c.senderNumber})`)
            .join(' ');
        return `${identifiers} • ${time} • ${entry.sharedPreview}`;
    }

    private formatRecentConversationOption(conversation: RecentConversationSummary): string {
        const displayName = this.getConversationDisplayName(conversation);
        const time = this.formatDateTime(conversation.lastMessageTime);
        return `${displayName} • ${time} • ${conversation.lastMessagePreview}`;
    }

    private formatAllowedContactOption(contact: Contact): string {
        const base = contact.name ? `${contact.name} [${contact.number}]` : contact.number;
        return contact.sendNumber ? `${base} (${contact.sendNumber})` : base;
    }

    private formatAllowedGroupOption(group: Contact): string {
        return group.name ? `${group.name} (${group.number})` : group.number;
    }


    private sortContactsAlphabetically(contacts: Contact[]): Contact[] {
        return [...contacts].sort((left, right) => {
            const leftLabel = this.formatAllowedContactSortKey(left);
            const rightLabel = this.formatAllowedContactSortKey(right);
            return leftLabel.localeCompare(rightLabel, undefined, { sensitivity: 'base' });
        });
    }

    private formatAllowedContactSortKey(contact: Contact): string {
        return contact.name ? `${contact.name} ${contact.number}` : contact.number;
    }

    private parseContactNumberOption(choice: string): string {
        if (!choice.includes('(')) {
            return choice;
        }

        const match = choice.match(/\((.*?)\)/);
        return match?.[1] ?? choice;
    }

    private sortHistoryByMostRecent<T extends { timestamp: number }>(history: T[]): T[] {
        return [...history].sort((left, right) => {
            const dayComparison = this.getDayStart(right.timestamp) - this.getDayStart(left.timestamp);
            if (dayComparison !== 0) {
                return dayComparison;
            }

            return this.getTimeOfDay(right.timestamp) - this.getTimeOfDay(left.timestamp);
        });
    }

    private getTimeOfDay(timestamp: number): number {
        const date = new Date(timestamp);
        return date.getHours() * 60 * 60 * 1000
            + date.getMinutes() * 60 * 1000
            + date.getSeconds() * 1000
            + date.getMilliseconds();
    }

    private getDayStart(timestamp: number): number {
        const date = new Date(timestamp);
        return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    }

    private formatHistoryOption(timestamp: number, direction: string, text: string): string {
        const marker = direction === 'outgoing' ? t('menu.recents.history.sent') : t('menu.recents.history.received');
        const displayText = this.truncate(text, 60) || t('menu.recents.history.noText');
        return `${this.formatDateTimeWithSeconds(timestamp)} • ${marker} • ${displayText}`;
    }

    private getConversationDisplayName(conversation: RecentConversationSummary): string {
        const isGroup = SessionManager.isGroupJid(conversation.senderNumber);
        const allowedContact = isGroup
            ? this.sessionManager.getAllowedGroup(conversation.senderNumber)
            : this.sessionManager.getAllowedContact(conversation.senderNumber);
        const displayName = allowedContact?.name || conversation.senderName;
        const prefix = isGroup ? '[Group] ' : '';
        return displayName ? `${prefix}${displayName} (${conversation.senderNumber})` : `${prefix}${conversation.senderNumber}`;
    }

    private formatDateTime(timestamp: number): string {
        return new Intl.DateTimeFormat(undefined, {
            dateStyle: 'short',
            timeStyle: 'short'
        }).format(new Date(timestamp));
    }

    private formatDateTimeWithSeconds(timestamp: number): string {
        return new Intl.DateTimeFormat(undefined, {
            dateStyle: 'short',
            timeStyle: 'medium'
        }).format(new Date(timestamp));
    }

    private truncate(value: string, maxLength: number): string {
        const normalized = value.trim().replace(/\s+/g, ' ');
        if (!normalized) {
            return '';
        }
        if (normalized.length <= maxLength) {
            return normalized;
        }
        return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
    }

    private toJid(number: string): string {
        if (number.includes('@')) {
            return number;
        }

        const normalized = number.startsWith('+') ? number.slice(1) : number;
        return `${normalized}@s.whatsapp.net`;
    }
}
