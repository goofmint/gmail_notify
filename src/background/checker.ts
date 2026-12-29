import { discoverGmailAccounts } from '../providers/gmail';
import { fetchIcloudState } from '../providers/icloud';
import type { MailActionTarget } from '../shared/messages';
import { loadSettings } from '../shared/settings';
import { loadResult, loadSeenIds, saveResult, saveSeenIds } from '../shared/storage';
import type { AccountState, Provider } from '../shared/types';
import { updateBadge } from './badge';
import { detectNewMail, nextSeenIds } from './diff';
import { notifyNewMail } from './notifications';

/** プロバイダごとの取得処理。reject されたときの error アカウントの accountKey も持つ。 */
type ProviderTask = { provider: Provider; accountKey: string; run: () => Promise<AccountState[]> };

/** 実行中の runCheck。同時に複数のチェックが動かないよう、呼び出し元で共有する。 */
let inFlight: Promise<void> | null = null;

/** チェックとメール操作による保存・バッジ更新を直列化する。 */
let resultQueue = Promise.resolve();

function updateResult(run: () => Promise<void>): Promise<void> {
  const next = resultQueue.then(run);
  resultQueue = next.catch(() => undefined);
  return next;
}

// Gmail の未読フィードなどに操作前の結果が残る間は、操作済みの行の再表示を抑える。
const ACTION_GRACE_MS = 60_000;
const handled = new Map<string, { ids: Set<string>; expires: number }>();
const accountIdentity = (accountKey: string, email: string | null): string =>
  JSON.stringify([accountKey, email?.toLowerCase()]);

function hideHandled(accounts: AccountState[]): AccountState[] {
  const now = Date.now();
  for (const [key, entry] of handled) {
    if (entry.expires <= now) {
      handled.delete(key);
    }
  }
  return accounts.map((account) => {
    const entry = handled.get(accountIdentity(account.accountKey, account.email));
    if (entry === undefined) {
      return account;
    }
    const items = account.items.filter((item) => !entry.ids.has(item.id));
    const unreadCount = Math.max(items.length, account.unreadCount - (account.items.length - items.length));
    return { ...account, items, unreadCount };
  });
}

export function recordMailActions(targets: MailActionTarget[]): Promise<void> {
  return updateResult(async () => {
    for (const { accountKey, email, ids } of targets) {
      const key = accountIdentity(accountKey, email);
      const now = Date.now();
      const entry = handled.get(key);
      const previous = entry !== undefined && entry.expires > now ? entry.ids : [];
      handled.set(key, { ids: new Set([...previous, ...ids]), expires: now + ACTION_GRACE_MS });
    }
    const result = await loadResult();
    if (result !== null) {
      const accounts = hideHandled(result.accounts);
      await saveResult({ ...result, accounts });
      await updateBadge(accounts);
    }
  });
}

/** reject されたプロバイダを、1 件の error アカウントにする。 */
function rejectedAccount(task: ProviderTask, errorMessage: string): AccountState {
  return {
    provider: task.provider,
    accountKey: task.accountKey,
    email: null,
    status: 'error',
    unreadCount: 0,
    items: [],
    errorMessage,
    errorKind: null,
  };
}

/** 有効なプロバイダを並列に実行する。一方が reject しても、もう一方の結果は使う。 */
async function collectAccounts(tasks: ProviderTask[]): Promise<AccountState[]> {
  const results = await Promise.allSettled(tasks.map((task) => task.run()));
  return results.flatMap((result, i) => {
    const task = tasks[i];
    if (task === undefined) {
      throw new Error(`プロバイダの結果と取得処理の数が合わない: ${i}`);
    }
    if (result.status === 'fulfilled') {
      return result.value;
    }
    const { reason } = result;
    return [rejectedAccount(task, reason instanceof Error ? reason.message : String(reason))];
  });
}

/**
 * 設定 ignoreUnreachableAccounts が ON のとき、応答が得られなかった error のアカウント（errorKind が unreachable）を除く。
 * 除いたアカウントは保存結果・バッジ・通知のいずれにも渡らない。既知 id は nextSeenIds が前回の値を残す。
 */
function excludeIgnoredAccounts(accounts: AccountState[], ignoreUnreachable: boolean): AccountState[] {
  if (!ignoreUnreachable) {
    return accounts;
  }
  return accounts.filter((account) => !(account.status === 'error' && account.errorKind === 'unreachable'));
}

/** 1 回分のチェック（設計 §8.2）。 */
async function check(): Promise<void> {
  const settings = await loadSettings();
  const tasks: ProviderTask[] = [];
  if (settings.gmailEnabled) {
    tasks.push({ provider: 'gmail', accountKey: 'gmail:u/0', run: discoverGmailAccounts });
  }
  if (settings.icloudEnabled) {
    tasks.push({ provider: 'icloud', accountKey: 'icloud', run: async () => [await fetchIcloudState()] });
  }
  const fetched = excludeIgnoredAccounts(await collectAccounts(tasks), settings.ignoreUnreachableAccounts);

  await updateResult(async () => {
    const accounts = hideHandled(fetched);
    const prevSeen = await loadSeenIds();
    const groups = detectNewMail(prevSeen, accounts);
    await saveSeenIds(nextSeenIds(prevSeen, fetched));
    await saveResult({ checkedAt: new Date().toISOString(), accounts });
    await updateBadge(accounts);
    if (settings.notificationsEnabled && groups.length > 0) {
      await notifyNewMail(groups);
    }
  });
}

/** 実行中のチェックが完了したら、最新の設定でもう一度チェックするか。設定変更が実行中のチェックに追い越されないようにする。 */
let rerunRequested = false;

export type RunCheckOptions = {
  /**
   * 実行中なら、その完了後に最新の設定でもう一度チェックする。設定変更時に使う。
   * 実行中のチェックは変更前の設定を読んでいるため、これが無いと変更が次の定期チェックまで反映されない。
   */
  rerunIfInFlight?: boolean;
};

/**
 * メールをチェックする。実行中に呼ばれたら、実行中の Promise を返す。失敗は呼び出し元に伝える。
 * rerunIfInFlight が指定されて実行中なら、完了後の再チェックを予約する。返す Promise は再チェックの完了まで待つ。
 */
export function runCheck(options: RunCheckOptions = {}): Promise<void> {
  if (inFlight !== null) {
    if (options.rerunIfInFlight === true) {
      rerunRequested = true;
    }
    return inFlight;
  }
  const current = check()
    .finally(() => {
      if (inFlight === current) {
        inFlight = null;
      }
    })
    .then(
      () => {
        if (rerunRequested) {
          rerunRequested = false;
          return runCheck();
        }
        return undefined;
      },
      (error) => {
        // 失敗したら予約は捨てる。次の定期チェックや手動更新で最新の設定が使われる。
        rerunRequested = false;
        throw error;
      },
    );
  inFlight = current;
  return current;
}
