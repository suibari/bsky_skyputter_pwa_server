import { WebSocket } from 'ws';
import { sql } from './db.js';
import { sendPushToUser, type PushPayload } from './webpush.js';

// 表示名キャッシュ（DID -> displayName || handle）
const displayNameCache = new Map<string, string>();
// 投稿テキストキャッシュ（URI -> truncated text）
const postTextCache = new Map<string, string>();

// 登録済みユーザー一覧のキャッシュ（DID -> Set<投稿URI prefix>）
// 通知判定のたびにDBを叩かないようにメモリに持つ
let registeredDids = new Set<string>();

// RepostNextPost 機能をONにしているユーザーのキャッシュ
// リポスト検出時に「このリポストを記録すべきか」を判定するために持つ
let repostEnabledDids = new Set<string>();

// repost_next_post テーブルの状態のメモリキャッシュ。
// 全投稿・全リポストでDBを叩くと処理が追いつかずイベントが廃棄されるため、
// 該当するリポスト主のイベントのときだけDBにアクセスする。
// repost_next_post の書き込みはこのファイル内（直列キュー）でのみ行う前提。
// - repostersWithRows: 行（未発火・発火済み問わず）を持つ reposter_did（DELETE 判定用）
// - pendingReposters : 未発火（new_post_uri IS NULL）の行を持つ reposter_did（UPDATE 判定用）
let repostersWithRows = new Set<string>();
let pendingReposters = new Set<string>();

// 起動時にDBからDID一覧を読み込む
export async function reloadRegisteredUsers(): Promise<void> {
  const rows = await sql`SELECT did FROM skyputter.users`;
  registeredDids = new Set(rows.map((r) => r.did as string));
  console.log(`[jetstream] Loaded ${registeredDids.size} registered user(s).`);
}

// RepostNextPost をONにしているユーザーをDBから読み込む
export async function reloadRepostNextPostUsers(): Promise<void> {
  const rows = await sql`SELECT did FROM skyputter.users WHERE repost_next_post_enabled = true`;
  repostEnabledDids = new Set(rows.map((r) => r.did as string));
  console.log(`[jetstream] Loaded ${repostEnabledDids.size} RepostNextPost user(s).`);
}

// repost_next_post の既存行からリポスト主キャッシュを構築する
export async function reloadRepostNextPostRows(): Promise<void> {
  const rows = await sql`
    SELECT reposter_did, bool_or(new_post_uri IS NULL) AS pending
    FROM skyputter.repost_next_post
    GROUP BY reposter_did
  `;
  repostersWithRows = new Set(rows.map((r) => r.reposter_did as string));
  pendingReposters = new Set(rows.filter((r) => r.pending).map((r) => r.reposter_did as string));
  console.log(
    `[jetstream] Loaded RepostNextPost rows: ${repostersWithRows.size} reposter(s), ${pendingReposters.size} pending.`
  );
}

// ユーザー追加時に単一DIDを追加（全件リロード不要）
export function addRegisteredUser(did: string): void {
  registeredDids.add(did);
}

// RepostNextPost のON/OFFをメモリキャッシュに即時反映
export function setRepostNextPostEnabled(did: string, enabled: boolean): void {
  if (enabled) repostEnabledDids.add(did);
  else repostEnabledDids.delete(did);
}

// 表示名取得（キャッシュ付き、displayName 優先 → handle → did）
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

// Jetstreamイベントの型（最小限）
type JetstreamEvent = {
  did: string; // 送信者DID
  time_us?: number; // イベント時刻（unix マイクロ秒）。再接続時の cursor に使う
  commit?: {
    collection: string;
    rkey?: string;
    cid?: string;
    record?: Record<string, unknown>;
  };
};

// 投稿テキスト取得（キャッシュ付き）
async function getPostText(uri: string): Promise<string> {
  if (postTextCache.has(uri)) return postTextCache.get(uri)!;
  try {
    const res = await fetch(
      `https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(uri)}`
    );
    if (!res.ok) return '';
    const data = (await res.json()) as { posts?: Array<{ record?: { text?: string } }> };
    const text = data.posts?.[0]?.record?.text ?? '';
    const truncated = text.length > 100 ? text.slice(0, 100) + '…' : text;
    postTextCache.set(uri, truncated);
    return truncated;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// 統計（定期的にログ出力し、廃棄状況やキュー滞留を把握する）
// ---------------------------------------------------------------------------
const STATS_INTERVAL_MS = 60_000;
const stats = {
  received: 0,
  processed: 0,
  droppedEvents: 0,
  pushQueued: 0,
  droppedPushes: 0,
};

function logStats(): void {
  const msg =
    `[jetstream] stats(${STATS_INTERVAL_MS / 1000}s): ` +
    `received=${stats.received} processed=${stats.processed} droppedEvents=${stats.droppedEvents} ` +
    `pushQueued=${stats.pushQueued} droppedPushes=${stats.droppedPushes} ` +
    `eventQueue=${eventQueue.length} pushQueue=${pushQueue.length} pushRunning=${pushRunning}`;
  if (stats.droppedEvents > 0 || stats.droppedPushes > 0) console.warn(msg);
  else console.log(msg);
  stats.received = 0;
  stats.processed = 0;
  stats.droppedEvents = 0;
  stats.pushQueued = 0;
  stats.droppedPushes = 0;
}

// ---------------------------------------------------------------------------
// Push送信キュー（イベント処理から切り離し、同時実行数を制限して非同期に送る）
// 表示名取得などの外部HTTPやWebPushが遅くても、イベント受信処理を詰まらせない。
// ---------------------------------------------------------------------------
const PUSH_CONCURRENCY = 8;
const PUSH_QUEUE_MAX = 1000;
const pushQueue: Array<() => Promise<void>> = [];
let pushRunning = 0;

function drainPushQueue(): void {
  while (pushRunning < PUSH_CONCURRENCY && pushQueue.length > 0) {
    const task = pushQueue.shift()!;
    pushRunning++;
    task()
      .catch((err) => {
        console.error('[jetstream] Error sending push:', err);
      })
      .finally(() => {
        pushRunning--;
        drainPushQueue();
      });
  }
}

// 通知を非同期で送る。payload の組み立て（表示名取得等）もキュー内で行う。
function notify(targetDid: string, buildPayload: () => Promise<PushPayload>): void {
  if (pushQueue.length >= PUSH_QUEUE_MAX) {
    pushQueue.shift();
    stats.droppedPushes++;
  }
  pushQueue.push(async () => {
    await sendPushToUser(targetDid, await buildPayload());
  });
  stats.pushQueued++;
  drainPushQueue();
}

// 通知判定
// 判定はメモリ上のキャッシュのみで行い、通知送信は notify() で非同期に投げる。
// DBアクセスを await するのは RepostNextPost の対象リポスト主のイベントのみ
// （リポスト→投稿の順序を保つため、ここは直列キュー内で処理する）。
async function handleEvent(event: JetstreamEvent): Promise<void> {
  const { did: senderDid, commit } = event;
  if (!commit?.record) return;

  const { collection, record } = commit;

  // いいね
  if (collection === 'app.bsky.feed.like') {
    const subjectUri = (record.subject as { uri?: string })?.uri;
    if (!subjectUri) return;
    const targetDid = extractDidFromUri(subjectUri);
    if (targetDid && registeredDids.has(targetDid)) {
      notify(targetDid, async () => {
        const [senderName, postText] = await Promise.all([getDisplayName(senderDid), getPostText(subjectUri)]);
        return {
          title: `${senderName}さんがいいねしました`,
          body: postText || '（テキストなし）',
          type: 'like',
        };
      });
    }
    return;
  }

  // リポスト
  if (collection === 'app.bsky.feed.repost') {
    const subjectUri = (record.subject as { uri?: string })?.uri;
    if (!subjectUri) return;
    const targetDid = extractDidFromUri(subjectUri);
    if (targetDid && registeredDids.has(targetDid)) {
      notify(targetDid, async () => {
        const [senderName, postText] = await Promise.all([getDisplayName(senderDid), getPostText(subjectUri)]);
        return {
          title: `${senderName}さんがリポストしました`,
          body: postText || '（テキストなし）',
          type: 'repost',
        };
      });
    }
    // RepostNextPost: リポスト主が別のリポストをした時点で以前の待機行をキャンセルする
    // （行を持っているリポスト主のときだけDBにアクセスする）
    if (repostersWithRows.has(senderDid)) {
      await sql`
        DELETE FROM skyputter.repost_next_post
        WHERE reposter_did = ${senderDid}
      `;
      repostersWithRows.delete(senderDid);
      pendingReposters.delete(senderDid);
    }
    // 機能ONのユーザーがリポストされた場合のみ、新しい待機行を作成する
    if (targetDid && repostEnabledDids.has(targetDid) && targetDid !== senderDid) {
      await sql`
        INSERT INTO skyputter.repost_next_post (target_did, reposter_did, new_post_uri, new_post_cid, created_at)
        VALUES (${targetDid}, ${senderDid}, NULL, NULL, now())
      `;
      repostersWithRows.add(senderDid);
      pendingReposters.add(senderDid);
    }
    return;
  }

  // フォロー
  if (collection === 'app.bsky.graph.follow') {
    const targetDid = record.subject as string | undefined;
    if (targetDid && registeredDids.has(targetDid)) {
      notify(targetDid, async () => {
        const senderName = await getDisplayName(senderDid);
        return {
          title: 'フォロー',
          body: `${senderName}さんにフォローされました`,
          type: 'follow',
        };
      });
    }
    return;
  }

  // 投稿系（リプライ・メンション・引用）
  if (collection === 'app.bsky.feed.post') {
    const postText = typeof record.text === 'string' ? record.text.trim() : '';
    const truncatedText = postText.length > 100 ? postText.slice(0, 100) + '…' : postText;

    // リプライ
    const replyParentUri = (
      record.reply as { parent?: { uri?: string } } | undefined
    )?.parent?.uri;
    if (replyParentUri) {
      const targetDid = extractDidFromUri(replyParentUri);
      if (targetDid && registeredDids.has(targetDid) && targetDid !== senderDid) {
        notify(targetDid, async () => {
          const senderName = await getDisplayName(senderDid);
          return {
            title: `${senderName}さんが返信しました`,
            body: truncatedText || '（テキストなし）',
            type: 'reply',
          };
        });
        return;
      }
    }

    // 引用
    const embed = record.embed as
      | { $type?: string; record?: { uri?: string } }
      | undefined;
    if (embed?.$type === 'app.bsky.embed.record' && embed.record?.uri) {
      const targetDid = extractDidFromUri(embed.record.uri);
      if (targetDid && registeredDids.has(targetDid) && targetDid !== senderDid) {
        notify(targetDid, async () => {
          const senderName = await getDisplayName(senderDid);
          return {
            title: `${senderName}さんが引用しました`,
            body: truncatedText || '（テキストなし）',
            type: 'quote',
          };
        });
        return;
      }
    }

    // メンション（facets内のmention）
    const facets = record.facets as
      | Array<{
          features?: Array<{ $type?: string; did?: string }>;
        }>
      | undefined;
    if (facets) {
      for (const facet of facets) {
        for (const feature of facet.features ?? []) {
          if (
            feature.$type === 'app.bsky.richtext.facet#mention' &&
            feature.did &&
            registeredDids.has(feature.did) &&
            feature.did !== senderDid
          ) {
            notify(feature.did, async () => {
              const senderName = await getDisplayName(senderDid);
              return {
                title: `${senderName}さんにメンションされました`,
                body: truncatedText || '（テキストなし）',
                type: 'mention',
              };
            });
          }
        }
      }
    }

    // RepostNextPost: 明確に他人宛でない投稿（リプライ・引用・メンションのいずれも含まない）なら、
    // この投稿主を見張っている待機行を発火させる。構造のみで判定する（宛先が登録ユーザーかは問わない）。
    // 未発火の待機行を持つリポスト主のときだけDBにアクセスする。
    if (!pendingReposters.has(senderDid)) return;
    const isReply = !!replyParentUri;
    const isQuote = embed?.$type === 'app.bsky.embed.record' && !!embed.record?.uri;
    const hasMention = !!facets?.some((facet) =>
      facet.features?.some((feature) => feature.$type === 'app.bsky.richtext.facet#mention')
    );
    if (!isReply && !isQuote && !hasMention && commit.rkey) {
      const postUri = `at://${senderDid}/app.bsky.feed.post/${commit.rkey}`;
      const fired = await sql`
        UPDATE skyputter.repost_next_post
        SET new_post_uri = ${postUri}, new_post_cid = ${commit.cid ?? ''}, created_at = now()
        WHERE reposter_did = ${senderDid} AND new_post_uri IS NULL
        RETURNING target_did
      `;
      pendingReposters.delete(senderDid);
      for (const row of fired) {
        notify(row.target_did as string, async () => {
          const senderName = await getDisplayName(senderDid);
          return {
            title: `${senderName}さんが投稿しました`,
            body: truncatedText || '（テキストなし）',
            type: 'repost-next-post',
          };
        });
      }
    }
  }
}

// at://did:plc:xxx/app.bsky.feed.post/yyy からDIDを抽出
function extractDidFromUri(uri: string): string | null {
  // at://did:plc:xxx/... または at://did:web:xxx/...
  const match = uri.match(/^at:\/\/(did:[^/]+)/);
  return match ? (match[1] ?? null) : null;
}

// ---------------------------------------------------------------------------
// イベント処理キュー（メッセージを1件ずつ順番に処理）
// 再接続をまたいで共有し、統計も通しで取る。
// ---------------------------------------------------------------------------
const EVENT_QUEUE_MAX = 1000;
const eventQueue: JetstreamEvent[] = [];
let processing = false;

async function processQueue(): Promise<void> {
  if (processing) return;
  processing = true;
  while (eventQueue.length > 0) {
    const event = eventQueue.shift()!;
    await handleEvent(event).catch((err) => {
      console.error('[jetstream] Error handling event:', err);
    });
    stats.processed++;
  }
  processing = false;
}

function enqueueEvent(event: JetstreamEvent): void {
  // キューが溢れた場合は古いイベントをドロップ（件数は定期ログで集計）
  if (eventQueue.length >= EVENT_QUEUE_MAX) {
    eventQueue.shift();
    stats.droppedEvents++;
  }
  eventQueue.push(event);
  processQueue();
}

// JetstreamProxy接続
const COLLECTIONS = [
  'app.bsky.feed.like',
  'app.bsky.feed.repost',
  'app.bsky.feed.post',
  'app.bsky.graph.follow',
];

// 最後に受信したイベントの time_us。再接続時に cursor として渡し、切断中の取りこぼしを防ぐ。
let lastTimeUs: number | null = null;
// 切断期間がこれより長い場合は cursor を使わずライブから再開する
// （大量のバックログ再生でキューが溢れるのを避けるため）
const CURSOR_MAX_GAP_US = 5 * 60 * 1_000_000;

function buildWsUrl(): string {
  const base = process.env.JETSTREAM_URL ?? 'ws://localhost:8000';
  const params = COLLECTIONS.map((c) => `wantedCollections=${encodeURIComponent(c)}`).join('&');
  let url = `${base}?${params}&onlyCommit`;
  if (lastTimeUs !== null && Date.now() * 1000 - lastTimeUs <= CURSOR_MAX_GAP_US) {
    // 最後に受信したイベントの重複を避けるため +1
    url += `&cursor=${lastTimeUs + 1}`;
  }
  return url;
}

export async function initJetstream(): Promise<void> {
  await Promise.all([reloadRegisteredUsers(), reloadRepostNextPostUsers(), reloadRepostNextPostRows()]);
  setInterval(logStats, STATS_INTERVAL_MS).unref();
  connect();
}

function connect(): void {
  const url = buildWsUrl();
  console.log(`[jetstream] Connecting to ${url}`);
  const ws = new WebSocket(url);

  ws.on('open', () => {
    console.log('[jetstream] Connected.');
  });

  ws.on('message', (data) => {
    let event: JetstreamEvent;
    try {
      event = JSON.parse(data.toString()) as JetstreamEvent;
    } catch {
      return; // JSON parse失敗は無視
    }
    stats.received++;
    if (typeof event.time_us === 'number') lastTimeUs = event.time_us;
    enqueueEvent(event);
  });

  ws.on('close', () => {
    console.warn('[jetstream] Connection closed. Reconnecting in 5s...');
    setTimeout(connect, 5000);
  });

  ws.on('error', (err) => {
    console.error('[jetstream] WebSocket error:', err);
    // closeイベントが続けて発火するため、ここでは再接続しない
  });
}
