import { sql } from './db.js';
import { sendPushToUser } from './webpush.js';

const POLL_INTERVAL_MS = 60_000;
const CHAT_API = 'https://api.bsky.chat/xrpc';
const BSKY_API = 'https://bsky.social/xrpc';

// 表示名キャッシュ（DID -> displayName || handle）
const displayNameCache = new Map<string, string>();

async function getDisplayName(did: string): Promise<string> {
  if (displayNameCache.has(did)) return displayNameCache.get(did)!;
  try {
    const res = await fetch(
      `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`
    );
    if (!res.ok) return did;
    const data = (await res.json()) as { handle?: string; displayName?: string };
    const name = data.displayName || data.handle || did;
    displayNameCache.set(did, name);
    return name;
  } catch {
    return did;
  }
}

function getJwtExp(jwt: string): number {
  try {
    const part = jwt.split('.')[1];
    if (!part) return 0;
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString()) as { exp?: number };
    return payload.exp ?? 0;
  } catch {
    return 0;
  }
}

type RefreshResult = { accessJwt: string; refreshJwt: string } | null;

async function refreshToken(refreshJwt: string): Promise<RefreshResult> {
  try {
    const res = await fetch(`${BSKY_API}/com.atproto.server.refreshSession`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${refreshJwt}` },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { accessJwt?: string; refreshJwt?: string };
    return data.accessJwt && data.refreshJwt
      ? { accessJwt: data.accessJwt, refreshJwt: data.refreshJwt }
      : null;
  } catch {
    return null;
  }
}

type ConvoLastMessage = {
  $type?: string;
  text?: string;
  sender?: { did?: string };
  sentAt?: string;
};

type Convo = {
  id: string;
  unreadCount: number;
  lastMessage?: ConvoLastMessage;
};

async function listConvos(accessJwt: string): Promise<Convo[]> {
  try {
    const res = await fetch(`${CHAT_API}/chat.bsky.convo.listConvos?limit=100`, {
      headers: { Authorization: `Bearer ${accessJwt}` },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { convos?: Convo[] };
    return data.convos ?? [];
  } catch {
    return [];
  }
}

async function pollUser(user: {
  did: string;
  access_jwt: string | null;
  refresh_jwt: string;
}): Promise<void> {
  const REFRESH_MARGIN_SEC = 5 * 60; // 残り5分以内になったら更新
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = user.access_jwt ? getJwtExp(user.access_jwt) : 0;
  let accessJwt = user.access_jwt ?? '';

  if (exp - nowSec <= REFRESH_MARGIN_SEC) {
    const refreshed = await refreshToken(user.refresh_jwt);
    if (!refreshed) {
      console.warn(`[dm-poller] refreshToken failed for ${user.did}`);
      return;
    }
    accessJwt = refreshed.accessJwt;
    // refreshしたaccessJwtとローテーション後のrefreshJwtをDBに更新
    await sql`
      UPDATE skyputter.users
      SET access_jwt = ${accessJwt}, refresh_jwt = ${refreshed.refreshJwt}
      WHERE did = ${user.did}
    `;
  }

  // DELETE前に前回のコンバーセーション別 sent_at を記録する
  const prevRows = await sql<{ convo_id: string; sent_at: Date }[]>`
    SELECT convo_id, sent_at FROM skyputter.dm_notification WHERE target_did = ${user.did}
  `;
  const prevState = new Map(prevRows.map((r) => [r.convo_id, r.sent_at.toISOString()]));

  const convos = await listConvos(accessJwt);
  console.log(`[dm-poller] ${user.did}: total convos=${convos.length}`);

  // 自分宛の未読がある会話を抽出
  const unreadConvos = convos.filter(
    (c) =>
      c.unreadCount > 0 &&
      c.lastMessage?.$type === 'chat.bsky.convo.defs#messageView' &&
      c.lastMessage.sender?.did &&
      c.lastMessage.sender.did !== user.did
  );
  console.log(`[dm-poller] ${user.did}: unread convos=${unreadConvos.length}`);

  // 現在の未読DM会話でテーブルを置き換える（既読で消えた会話は一覧からも消す）
  await sql`DELETE FROM skyputter.dm_notification WHERE target_did = ${user.did}`;
  for (const c of unreadConvos) {
    const sender = c.lastMessage?.sender?.did;
    if (!sender) continue;
    await sql`
      INSERT INTO skyputter.dm_notification (target_did, convo_id, sender_did, sent_at)
      VALUES (${user.did}, ${c.id}, ${sender}, ${c.lastMessage?.sentAt ?? new Date().toISOString()})
    `;
  }

  // 会話ごとに sent_at を比較し、新着メッセージがあるかを判定する
  let newestNewConvo: Convo | null = null;
  let newestNewSentAt = '';
  for (const c of unreadConvos) {
    const sentAt = c.lastMessage?.sentAt ?? '';
    const prevSentAt = prevState.get(c.id) ?? '';
    console.log(`[dm-poller] ${user.did}: convo=${c.id} sentAt=${sentAt} prevSentAt=${prevSentAt} isNew=${sentAt > prevSentAt}`);
    if (sentAt > prevSentAt && sentAt > newestNewSentAt) {
      newestNewSentAt = sentAt;
      newestNewConvo = c;
    }
  }

  if (!newestNewConvo?.lastMessage?.sender?.did) {
    console.log(`[dm-poller] ${user.did}: no new messages, skip push`);
    return;
  }

  const senderName = await getDisplayName(newestNewConvo.lastMessage.sender.did);
  const messageText = newestNewConvo.lastMessage.text ?? '';

  console.log(`[dm-poller] ${user.did}: sending push from ${senderName}`);
  await sendPushToUser(user.did, {
    title: `${senderName}からDMが届きました`,
    body: messageText,
    type: 'dm',
  });
}

async function pollAll(): Promise<void> {
  const users = await sql<{ did: string; access_jwt: string | null; refresh_jwt: string }[]>`
    SELECT did, access_jwt, refresh_jwt
    FROM skyputter.users
    WHERE refresh_jwt IS NOT NULL AND dm_notification_enabled = true
  `;
  console.log(`[dm-poller] polling ${users.length} user(s)`);

  await Promise.allSettled(users.map(pollUser));
}

export async function initDmPoller(): Promise<void> {
  await pollAll();
  setInterval(() => {
    pollAll().catch((err) => console.error('[dm-poller] Error:', err));
  }, POLL_INTERVAL_MS);
  console.log('[dm-poller] Started. Polling every 60s.');
}
