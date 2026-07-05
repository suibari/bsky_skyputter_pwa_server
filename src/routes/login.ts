import { Router, type Request, type Response, type IRouter } from 'express';

const router: IRouter = Router();

// POST /login/app-password
// App Password で認証する
router.post('/app-password', async (req: Request, res: Response) => {
  const identifier = (req.body as { identifier?: string }).identifier;
  const password = (req.body as { password?: string }).password;

  if (!identifier || !password) {
    res.status(400).json({ error: 'identifier and password are required' });
    return;
  }

  try {
    // サーバー用セッション（DMポーラーが管理）
    const serverLoginRes = await fetch('https://bsky.social/xrpc/com.atproto.server.createSession', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    if (!serverLoginRes.ok) throw new Error(`Login request failed: ${serverLoginRes.status}`);
    const serverResult = await serverLoginRes.json() as { did: string; handle: string; accessJwt: string; refreshJwt?: string };
    await upsertUser(serverResult.did, serverResult.handle, serverResult.accessJwt, serverResult.refreshJwt);

    // クライアント用セッション（独立したトークンチェーン）
    // サーバーとクライアントが同じトークンを共有するとDMポーラーによるローテーションで
    // クライアントのリフレッシュトークンが無効化されるため、別セッションを発行する。
    const clientLoginRes = await fetch('https://bsky.social/xrpc/com.atproto.server.createSession', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    if (!clientLoginRes.ok) throw new Error(`Client login request failed: ${clientLoginRes.status}`);
    const { did, handle, accessJwt, refreshJwt } = await clientLoginRes.json() as { did: string; handle: string; accessJwt: string; refreshJwt?: string };

    res.json({ did, handle, accessJwt, refreshJwt });
  } catch (err) {
    console.error('[oauth] App Password login failed:', err);
    res.status(401).json({ error: 'Login failed' });
  }
});

export async function upsertUser(
  did: string,
  handle: string,
  accessJwt?: string,
  refreshJwt?: string
): Promise<void> {
  const { sql } = await import('../db.js');
  const { addRegisteredUser } = await import('../jetstream.js');
  if (accessJwt && refreshJwt) {
    await sql`
      INSERT INTO skyputter.users (did, handle, access_jwt, refresh_jwt)
      VALUES (${did}, ${handle}, ${accessJwt}, ${refreshJwt})
      ON CONFLICT (did) DO UPDATE
      SET handle = ${handle}, access_jwt = ${accessJwt}, refresh_jwt = ${refreshJwt}, updated_at = NOW()
    `;
  } else {
    await sql`
      INSERT INTO skyputter.users (did, handle)
      VALUES (${did}, ${handle})
      ON CONFLICT (did) DO UPDATE
      SET handle = ${handle}, updated_at = NOW()
    `;
  }
  addRegisteredUser(did);
  console.log(`[oauth] User upserted: ${handle} (${did})`);
}

export default router;
