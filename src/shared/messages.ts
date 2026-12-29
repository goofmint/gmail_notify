/** popup から Service Worker へ、すぐにチェックするよう依頼する。 */
export type CheckNowMessage = { type: 'check-now' };

/** check-now の応答。runCheck の成否だけを伝え、結果は storage から読む。失敗時は理由を返す。 */
export type CheckNowResponse = { ok: true } | { ok: false; error: string };

export type MailAction = 'mark-read' | 'archive';

export type MailActionTarget = {
  accountKey: string;
  email: string;
  ids: string[];
};

export type MailActionMessage = {
  type: 'mail-action';
  action: MailAction;
  targets: MailActionTarget[];
};

export type MailActionResponse = CheckNowResponse;

/** runtime.onMessage で受け取るメッセージ。type で分岐する。 */
export type RuntimeMessage = CheckNowMessage | MailActionMessage;
