import { FETCH_TIMEOUT_MS, MAX_GMAIL_ACCOUNTS } from '../shared/constants';
import type { MailAction, MailActionTarget } from '../shared/messages';
import { fetchFeed } from './gmail';
import { prepareGmailWebAction } from './gmailWebActions';

// Gmail の簡易表示のリクエスト形式は公開実装を参照。
// https://github.com/rxliuli/gmail-notifier/blob/main/lib/api/gmail.ts
const ORIGIN = 'https://mail.google.com';

async function loadActionPage(path: URL): Promise<string> {
  const response = await fetch(path, {
    credentials: 'include',
    cache: 'no-store',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok || new URL(response.url).origin !== ORIGIN || !new URL(response.url).pathname.startsWith(path.pathname)) {
    throw new Error('Gmail にログインし直してください');
  }
  return response.text();
}

async function loadSimpleViewKey(page: URL): Promise<string | undefined> {
  const html = await loadActionPage(page);
  let key = /\bID_KEY\s*=\s*['"]([a-z\d]+)['"]/i.exec(html)?.[1];
  if (key === undefined) {
    const refreshUrl = /<meta\b[^>]*http-equiv=["']refresh["'][^>]*\bcontent=["'][^"']*\burl=([^"']+)/i.exec(html)?.[1];
    if (refreshUrl !== undefined) {
      const next = new URL(refreshUrl.replaceAll('&amp;', '&'), page);
      if (next.origin === page.origin && next.pathname === page.pathname) {
        key = /\bID_KEY\s*=\s*['"]([a-z\d]+)['"]/i.exec(await loadActionPage(next))?.[1];
      }
    }
  }
  return key;
}

/** Gmail のログイン済みセッションで、表示中のメールを操作する。 */
export async function prepareGmailAction(
  target: MailActionTarget,
  action: MailAction,
): Promise<(id: string) => Promise<void>> {
  const slot = /^gmail:u\/(\d+)$/.exec(target.accountKey)?.[1];
  if (slot === undefined || Number(slot) >= MAX_GMAIL_ACCOUNTS || target.ids.some((id) => !/^[a-f0-9]+$/i.test(id))) {
    throw new Error('Gmail の操作対象が不正です');
  }
  const feed = await fetchFeed(Number(slot));
  if (feed.kind !== 'ok' || feed.feed.email.toLowerCase() !== target.email.toLowerCase()) {
    throw new Error('Gmail のログイン状態を確認して、一覧を更新してください');
  }

  const page = new URL(`/mail/u/${slot}/s/`, ORIGIN);
  // 簡易表示が使えないアカウントは、通常版 Gmail のセッションで処理する。
  let webAction: ReturnType<typeof prepareGmailWebAction> | undefined;
  const useWebAction = (): ReturnType<typeof prepareGmailWebAction> =>
    (webAction ??= prepareGmailWebAction(slot, target.ids, action));

  const key = await loadSimpleViewKey(page).catch(() => undefined);
  if (key === undefined) {
    return useWebAction();
  }

  const code = action === 'mark-read' ? 3 : 1;
  return async (id) => {
    const cookie = await chrome.cookies.get({ url: `${ORIGIN}/mail/u/${slot}/`, name: 'GMAIL_AT' });
    if (!cookie?.value) {
      const apply = await useWebAction();
      await apply(id);
      return;
    }
    const url = new URL(page);
    url.search = new URLSearchParams({
      v: 'or', ik: key, at: cookie.value, subui: 'chrome', hl: 'en', ts: String(Date.now()),
    }).toString();
    const body = new FormData();
    body.set('s_jr', JSON.stringify([
      null,
      [
        [null, null, null, [null, code, id, id, 'l:all', [], [], []]],
        [null, null, null, null, null, null, [null, true, false]],
        [null, null, null, null, null, null, [null, true, false]],
      ],
      2, null, null, null, key,
    ]));
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Gmail の操作に失敗しました（HTTP ${response.status}）`);
    }
    const text = await response.text();
    // Gmail は操作の拒否時にも 200 とエラー情報を返すことがある。
    if (!/^\)\]\}'\s*\d+&\[null,\[\[null,null[,\]]/.test(text) || text.includes('/spreauth')) {
      throw new Error('Gmail で操作の完了を確認できませんでした');
    }
  };
}
