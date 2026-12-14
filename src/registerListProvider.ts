import * as vscode from 'vscode';
import { SvdTreeItem, SvdTreeProvider } from './svdProvider';

export class RegisterListProvider implements vscode.TreeDataProvider<SvdTreeItem>, vscode.Disposable {
    private readonly emitter = new vscode.EventEmitter<SvdTreeItem | undefined | void>();
    readonly onDidChangeTreeData = this.emitter.event;
    private readonly providerSubscription: vscode.Disposable;

    constructor(
        private readonly source: SvdTreeProvider,
        private readonly mode: 'favorites' | 'recent'
    ) {
        this.providerSubscription = source.onDidChangeTreeData(() => this.emitter.fire());
    }

    dispose(): void {
        this.providerSubscription.dispose();
        this.emitter.dispose();
    }

    getTreeItem(element: SvdTreeItem): vscode.TreeItem {
        const item = this.source.getTreeItem(element);
        if (element.kind === 'register') {
            item.label = element.id.replace(/^register:/, '');
        }
        return item;
    }

    async getChildren(element?: SvdTreeItem): Promise<SvdTreeItem[]> {
        if (element) {
            return element.kind === 'register' ? this.source.getChildren(element) : [];
        }
        return this.mode === 'favorites'
            ? this.source.getFavoriteRegisters()
            : this.source.getRecentRegisters();
    }
}
