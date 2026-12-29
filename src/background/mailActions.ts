import { prepareGmailAction } from '../providers/gmailActions';
import { prepareIcloudAction } from '../providers/icloud';
import type { MailActionMessage, MailActionResponse, MailActionTarget } from '../shared/messages';
import { recordMailActions } from './checker';

const REQUESTS_PER_ACCOUNT = 5;
let actionQueue = Promise.resolve();

async function execute({ action, targets }: MailActionMessage): Promise<MailActionResponse> {
  const errors = new Set<string>();
  const successes = await Promise.all(targets.map(async (target): Promise<MailActionTarget> => {
    const ids: string[] = [];
    try {
      const prepare = target.accountKey === 'icloud' ? prepareIcloudAction : prepareGmailAction;
      const apply = await prepare(target, action);
      const uniqueIds = Array.from(new Set(target.ids));
      for (let offset = 0; offset < uniqueIds.length; offset += REQUESTS_PER_ACCOUNT) {
        const batch = uniqueIds.slice(offset, offset + REQUESTS_PER_ACCOUNT);
        await Promise.all(batch.map(async (id) => {
          try {
            await apply(id);
            ids.push(id);
          } catch (error) {
            errors.add(error instanceof Error ? error.message : String(error));
          }
        }));
      }
    } catch (error) {
      errors.add(error instanceof Error ? error.message : String(error));
    }
    return { ...target, ids };
  }));

  const completed = successes.filter((target) => target.ids.length > 0);
  if (completed.length > 0) {
    await recordMailActions(completed);
  }
  if (errors.size === 0) {
    return { ok: true };
  }
  const count = completed.reduce((sum, target) => sum + target.ids.length, 0);
  const summary = count > 0 ? `${count} 件を処理しました。一部のメールを処理できませんでした` : 'メールを処理できませんでした';
  return { ok: false, error: [summary, ...errors].join('\n') };
}

export function runMailAction(message: MailActionMessage): Promise<MailActionResponse> {
  const next = actionQueue.then(() => execute(message)).catch((error): MailActionResponse => ({
    ok: false,
    error: `操作後の一覧を更新できませんでした（${error instanceof Error ? error.message : String(error)}）`,
  }));
  actionQueue = next.then(() => undefined);
  return next;
}
