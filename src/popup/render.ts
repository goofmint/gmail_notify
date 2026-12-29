import { accountHomeUrl } from '../shared/accountUrl';
import { GMAIL_LOGIN_URL, ICLOUD_MAIL_URL } from '../shared/constants';
import type { MailAction, MailActionTarget } from '../shared/messages';
import type { AccountState, CheckResult, MailItem, Provider } from '../shared/types';

// ポップアップの描画。chrome API は使わず、タブを開く処理は onOpenUrl で呼び出し元に任せる。
// メール内容による XSS を防ぐため、文字列はすべて textContent で設定する（設計 §9）。

/** 画面に表示する文言。 */
export const POPUP_TEXT = {
  noTotal: '—',
  notChecked: '未取得',
  noResult: 'まだ確認していません',
  noUnread: '未読なし',
  signedOut: 'ログインしてください',
  login: 'ログインページを開く',
  unknownError: 'エラーが発生しました',
} as const;

const PROVIDER_LABELS: Record<Provider, string> = { gmail: 'G', icloud: 'iCloud' };
const LOGIN_URLS: Record<Provider, string> = { gmail: GMAIL_LOGIN_URL, icloud: ICLOUD_MAIL_URL };

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** ISO8601 の日時をブラウザのロケールで表示する。解釈できない場合は元の文字列を表示する。 */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return dateFormat.format(date);
}

function textElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string | null,
  text: string,
): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  if (className !== null) {
    element.className = className;
  }
  element.textContent = text;
  return element;
}

/** ヘッダーの合計未読数と最終チェック時刻を描画する。result が null なら未取得と表示する。 */
export function renderHeader(root: { total: HTMLElement; checkedAt: HTMLElement }, result: CheckResult | null): void {
  if (result === null) {
    root.total.textContent = POPUP_TEXT.noTotal;
    root.checkedAt.textContent = POPUP_TEXT.notChecked;
    return;
  }
  const total = result.accounts.reduce((sum, account) => sum + account.unreadCount, 0);
  root.total.textContent = String(total);
  root.checkedAt.textContent = formatDate(result.checkedAt);
}

function renderHeading(doc: Document, account: AccountState, onOpenUrl: (url: string) => void): HTMLHeadingElement {
  const heading = doc.createElement('h2');
  heading.append(textElement(doc, 'span', 'badge', PROVIDER_LABELS[account.provider]));
  if (account.email !== null) {
    // アカウント名は、そのアカウントのトップページを開くリンクにする。どの status でも開ける。
    const homeUrl = accountHomeUrl(account);
    const link = textElement(doc, 'a', 'email', account.email);
    link.href = homeUrl;
    link.addEventListener('click', (event) => {
      event.preventDefault();
      onOpenUrl(homeUrl);
    });
    heading.append(link);
  }
  heading.append(textElement(doc, 'span', 'count', String(account.unreadCount)));
  return heading;
}

type MailActions = {
  disabled: boolean;
  apply: (action: MailAction, targets: MailActionTarget[]) => void;
};

const ACTION_LABELS: Record<MailAction, string> = { 'mark-read': '既読にする', archive: 'アーカイブ' };

function renderActions(
  doc: Document,
  actions: MailActions,
  targets: MailActionTarget[],
  scope: string,
  bulk = false,
): HTMLElement {
  const group = doc.createElement('div');
  group.className = bulk ? 'mail-actions bulk-actions' : 'mail-actions';
  if (bulk) {
    group.append(textElement(doc, 'span', 'muted', scope));
  }
  for (const action of ['mark-read', 'archive'] as const) {
    const label = `${scope}を${ACTION_LABELS[action]}`;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'mail-action';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.disabled = actions.disabled;
    const icon = textElement(doc, 'span', `action-icon icon-${action}`, '');
    icon.setAttribute('aria-hidden', 'true');
    button.append(icon);
    button.addEventListener('click', () => actions.apply(action, targets));
    group.append(button);
  }
  return group;
}

function renderMail(
  doc: Document,
  item: MailItem,
  onOpenUrl: (url: string) => void,
  actions: MailActions | undefined,
  target: MailActionTarget | null,
): HTMLLIElement {
  const row = doc.createElement('li');
  row.className = 'mail';

  const open = doc.createElement('button');
  open.type = 'button';
  open.className = 'mail-open';

  const top = doc.createElement('span');
  top.className = 'row';
  top.append(textElement(doc, 'span', 'from', item.from), textElement(doc, 'span', 'date', formatDate(item.date)));
  open.append(top, textElement(doc, 'span', 'subject', item.subject), textElement(doc, 'span', 'snippet', item.snippet));
  open.addEventListener('click', () => onOpenUrl(item.openUrl));
  row.append(open);
  if (actions !== undefined && target !== null) {
    row.append(renderActions(doc, actions, [{ ...target, ids: [item.id] }], 'このメール'));
  }
  return row;
}

function actionTarget(account: AccountState): MailActionTarget | null {
  if (account.status !== 'ok' || account.email === null || account.unreadCount === 0 || account.items.length === 0) {
    return null;
  }
  return { accountKey: account.accountKey, email: account.email, ids: account.items.map((item) => item.id) };
}

function renderBody(
  doc: Document,
  account: AccountState,
  onOpenUrl: (url: string) => void,
  actions: MailActions | undefined,
  target: MailActionTarget | null,
): HTMLElement[] {
  switch (account.status) {
    case 'ok': {
      if (account.unreadCount === 0) {
        return [textElement(doc, 'p', 'muted', POPUP_TEXT.noUnread)];
      }
      if (account.items.length === 0) {
        // 件数だけ分かり一覧を取得できない場合は、見出しの件数だけを表示する。
        return [];
      }
      const list = doc.createElement('ul');
      list.append(...account.items.map((item) => renderMail(doc, item, onOpenUrl, actions, target)));
      return [list];
    }
    case 'signedOut': {
      const loginUrl = LOGIN_URLS[account.provider];
      const link = textElement(doc, 'a', 'login', POPUP_TEXT.login);
      link.href = loginUrl;
      link.addEventListener('click', (event) => {
        event.preventDefault();
        onOpenUrl(loginUrl);
      });
      const paragraph = textElement(doc, 'p', null, POPUP_TEXT.signedOut);
      return [paragraph, link];
    }
    case 'error': {
      const message = account.errorMessage === null ? POPUP_TEXT.unknownError : account.errorMessage;
      return [textElement(doc, 'p', 'error', message)];
    }
  }
}

/** アカウントごとのセクションを描画する。container の中身は置き換える。 */
export function renderAccounts(
  container: HTMLElement,
  result: CheckResult | null,
  onOpenUrl: (url: string) => void,
  actions?: MailActions,
): void {
  const doc = container.ownerDocument;
  container.replaceChildren();
  if (result === null) {
    container.append(textElement(doc, 'p', null, POPUP_TEXT.noResult));
    return;
  }
  const targets = result.accounts.flatMap((account) => actionTarget(account) ?? []);
  if (actions !== undefined && targets.length > 0) {
    const count = targets.reduce((sum, target) => sum + target.ids.length, 0);
    container.append(renderActions(doc, actions, targets, `表示中の ${count} 件`, true));
  }
  for (const account of result.accounts) {
    const section = doc.createElement('section');
    section.className = `account status-${account.status}`;
    section.append(renderHeading(doc, account, onOpenUrl), ...renderBody(doc, account, onOpenUrl, actions, actionTarget(account)));
    container.append(section);
  }
}
