import * as z from 'zod';
import { FETCH_TIMEOUT_MS } from '../shared/constants';
import type { MailAction } from '../shared/messages';

const ORIGIN = 'https://mail.google.com';
const json = z.json();
const rpcResponse = z.array(json);
type Json = z.infer<typeof json>;

// 通常版 Gmail のセッションとラベル変更の形式は Inboxbar の公開実装を参照。
// https://github.com/midovislam/inboxbar/blob/main/extension/gmail.js
// 検索結果の旧形式のメッセージ ID は InboxSDK の gmail-sync-response-processor を参照。
async function loadSession(slot: string) {
  const page = new URL(`/mail/u/${slot}/`, ORIGIN);
  const response = await fetch(page, {
    credentials: 'include',
    cache: 'no-store',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const final = new URL(response.url);
  if (!response.ok || final.origin !== page.origin || final.pathname !== page.pathname) {
    throw new Error('対象アカウントで Gmail にログインしてください');
  }
  const html = await response.text();
  const [, token, key] = /"w43KIf"\s*:\s*\[\s*"sdpc"\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"/.exec(html) ?? [];
  const build = /gmail\.pinto-server_\d{8}\.\d{2}_p\d+/.exec(html)?.[0];
  const globalsId = /\bGLOBALS\s*=\s*\[null,\s*null,\s*(\d+)/.exec(html)?.[1];
  if (!token || !key || !build || globalsId === undefined) {
    throw new Error('通常版 Gmail のセッション情報を取得できませんでした');
  }
  return { token, key, build, globalsId: Number(globalsId) };
}

type Session = Awaited<ReturnType<typeof loadSession>>;

async function callGmail(slot: string, path: 'bv' | 's', session: Session, body: Json): Promise<Json[]> {
  const now = new Date();
  const response = await fetch(`${ORIGIN}/sync/u/${slot}/i/${path}?hl=en&c=1&rt=r&pt=ji`, {
    method: 'POST',
    credentials: 'include',
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      'Content-Type': 'application/json',
      'X-Framework-Xsrf-Token': session.token,
      'X-Gmail-BTAI': JSON.stringify([
        null, null, null, null, session.key, null, 25, session.build, 1, 5, '',
        -now.getTimezoneOffset() * 60_000, Intl.DateTimeFormat().resolvedOptions().timeZone,
        null, null, session.globalsId, '', '', now.getTime(), null, null,
      ]),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`通常版 Gmail のリクエストに失敗しました（HTTP ${response.status}）`);
  }
  const text = await response.text();
  let data: ReturnType<typeof rpcResponse.safeParse>;
  try {
    data = rpcResponse.safeParse(JSON.parse(text.replace(/^\)\]\}'\s*/, '')));
  } catch {
    throw new Error('通常版 Gmail の応答を確認できませんでした');
  }
  if (!data.success || data.data.length === 0 || data.data[0] === 'er') {
    throw new Error('通常版 Gmail の応答を確認できませんでした');
  }
  return data.data;
}

type MessageRef = { threadId: string; messageId: string };

function findMessages(response: Json[], ids: string[]): Map<string, MessageRef> {
  const requested = new Map(ids.map((id) => [BigInt(`0x${id}`).toString(16), id]));
  const matches = new Map<string, MessageRef>();

  function visit(node: Json, depth: number): void {
    if (!Array.isArray(node) || depth > 8) {
      return;
    }
    const thread = node[0];
    if (Array.isArray(thread)) {
      const threadId = thread[3];
      const messages = thread[4];
      if (typeof threadId === 'string' && /^thread-(?:f:\d+|a:r-?\d+)$/.test(threadId) && Array.isArray(messages)) {
        for (const message of messages) {
          if (!Array.isArray(message) || typeof message[0] !== 'string') {
            continue;
          }
          const messageId = message[0];
          const numericId = /^msg-f:(\d+)$/.exec(messageId)?.[1];
          const legacyId = message[55];
          const hexId = numericId !== undefined
            ? BigInt(numericId).toString(16)
            : typeof legacyId === 'string' && /^[a-f\d]+$/i.test(legacyId) ? legacyId.toLowerCase() : '';
          const id = requested.get(hexId);
          if (id !== undefined && /^msg-(?:f:\d+|a:r-?\d+)$/.test(messageId)) {
            matches.set(id, { threadId, messageId });
          }
        }
        return;
      }
    }
    for (const child of node) {
      visit(child, depth + 1);
    }
  }

  visit(response, 0);
  return matches;
}

export async function prepareGmailWebAction(
  slot: string,
  ids: string[],
  action: MailAction,
): Promise<(id: string) => Promise<void>> {
  const session = await loadSession(slot);
  const search = await callGmail(slot, 'bv', session, [[null, 51, null, 'in:inbox is:unread']]);
  const matches = findMessages(search, ids);
  const label = action === 'mark-read' ? '^u' : '^i';

  return async (id) => {
    const message = matches.get(id);
    if (message === undefined) {
      throw new Error('通常版 Gmail の未読検索で対象メールが見つかりませんでした。一覧を更新して再試行してください');
    }
    const { threadId, messageId } = message;
    const labelChange = [null, [label], [messageId]];
    const change = [4, [threadId, [null, null, null, null, null, null, labelChange]]];
    await callGmail(slot, 's', session, [
      null, [[change]], [1, Date.now(), null, null, [null, 0], null, 1], null, 2,
    ]);
  };
}
