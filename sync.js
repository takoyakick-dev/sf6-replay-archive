
(() => {
    'use strict';

    const $ = id => document.getElementById(id);
    const SESSION = 'sf6.session.v08';
    const EMAIL = 'sf6.email.v08';

    let session = null;
    let revision = null;
    let baseline = null;
    let busy = false;

    const status = text => {
        $('cloudStatus').textContent = text;
    };

    function config() {
        const url = new URL($('cloudUrl').value);
        const key = $('cloudKey').value.trim();

        if (url.protocol !== 'https:' ||
            !url.hostname.endsWith('.supabase.co')) {
            throw Error('Supabase URLが不正です');
        }

        if (!key.startsWith('sb_publishable_')) {
            throw Error('Publishable keyを確認してください');
        }

        return { url: url.origin, key };
    }

    function readStorage(key) {
        try {
            return JSON.parse(localStorage.getItem(key));
        } catch {
            return null;
        }
    }

    function baselineKey() {
        return 'sf6.baseline.v08.' +
            config().url + '.' + session.uid;
    }

    function remember(data) {
        if (!data.access_token ||
            !data.refresh_token ||
            !data.user?.id) {
            throw Error('認証情報が不正です');
        }

        session = {
            access: data.access_token,
            refresh: data.refresh_token,
            uid: data.user.id,
            expires: Date.now() +
                Number(data.expires_in || 3600) * 1000,
            url: config().url
        };

        localStorage.setItem(
            SESSION, JSON.stringify(session)
        );
    }

    function checkpoint() {
        localStorage.setItem(
            baselineKey(),
            JSON.stringify({ revision, baseline })
        );
    }

    async function request(
        path, method = 'GET', body, extra = {}
    ) {
        const { url, key } = config();

        if (!path.startsWith('/auth/')) {
            await ensureSession();
        }

        const headers = {
            apikey: key,
            'Content-Type': 'application/json',
            ...extra
        };

        if (session &&
            !path.startsWith('/auth/v1/token')) {
            headers.Authorization =
                'Bearer ' + session.access;
        }

        const response = await fetch(url + path, {
            method,
            headers,
            ...(body === undefined ? {} : {
                body: JSON.stringify(body)
            })
        });

        const text = await response.text();

        if (!response.ok) {
            throw Error('HTTP ' + response.status +
                ' ' + text.slice(0, 150));
        }

        return text ? JSON.parse(text) : null;
    }

    async function ensureSession() {
        if (!session) {
            throw Error('ログインしてください');
        }

        if (session.url !== config().url) {
            throw Error('接続先が変更されています');
        }

        if (Date.now() < session.expires - 60000) {
            return;
        }

        const uid = session.uid;

        const data = await request(
            '/auth/v1/token?grant_type=refresh_token',
            'POST',
            { refresh_token: session.refresh }
        );

        if (data.user?.id !== uid) {
            throw Error('認証ユーザーが一致しません');
        }

        remember(data);
    }

    async function remote() {
        await ensureSession();

        const data = await request(
            '/rest/v1/archives?user_id=eq.' +
            encodeURIComponent(session.uid) +
            '&select=matches,revision'
        );

        return data[0] || null;
    }

    function normalize(data) {
        if (!Array.isArray(data)) {
            throw Error('試合データが不正です');
        }

        const result = data.map(norm);

        if (new Set(result.map(r => r.id)).size
            !== result.length) {
            throw Error('重複IDを検出しました');
        }

        return result;
    }

    async function writeRemote(snapshot, rev) {
        const data = rev === -1
            ? await request(
                '/rest/v1/archives',
                'POST',
                {
                    user_id: session.uid,
                    matches: snapshot,
                    revision: 0
                },
                { Prefer: 'return=representation' }
            )
            : await request(
                '/rest/v1/archives?user_id=eq.' +
                encodeURIComponent(session.uid) +
                '&revision=eq.' + rev,
                'PATCH',
                {
                    matches: snapshot,
                    revision: rev + 1
                },
                { Prefer: 'return=representation' }
            );

        if (!data?.length) {
            throw Error('更新競合。再同期してください');
        }

        return rev + 1;
    }

    async function pull() {
        const original = JSON.stringify(rows);
        const data = await remote();
        const incoming = normalize(data?.matches || []);

        if (JSON.stringify(rows) !== original) {
            throw Error('取得中に編集されました。再試行してください');
        }

        if (rows.length &&
            original !== JSON.stringify(incoming) &&
            !confirm(
                '端末データをクラウド版に置き換えます。' +
                '必要に応じてJSONを保存してください。続行？'
            )) {
            return;
        }

        save(incoming);
        revision = data?.revision ?? -1;
        baseline = incoming;
        checkpoint();

        status('クラウド取得完了');
    }

    async function synchronize() {
        if (!session || revision === null ||
            baseline === null) return;

        const original = JSON.stringify(rows);
        const local = normalize(rows);
        const data = await remote();

        if (JSON.stringify(rows) !== original) {
            return;
        }

        const incoming = normalize(data?.matches || []);

        const merged = mergeArchive(
            baseline, local, incoming
        );

        if (merged.conflicts.length) {
            throw Error('同期競合: ' +
                merged.conflicts.join(', '));
        }

        const snapshot = normalize(merged.rows);
        let rev = data?.revision ?? -1;

        if (JSON.stringify(snapshot) !==
            JSON.stringify(incoming)) {
            rev = await writeRemote(snapshot, rev);
        }

        if (JSON.stringify(rows) !== original) {
            const newer = mergeArchive(
                local, normalize(rows), snapshot
            );

            if (newer.conflicts.length) {
                throw Error('編集中の競合。JSONを保存してください');
            }

            save(normalize(newer.rows));
        } else if (
            original !== JSON.stringify(snapshot)
        ) {
            save(snapshot);
        }

        revision = rev;
        baseline = snapshot;
        checkpoint();

        status('同期完了 ' +
            new Date().toLocaleTimeString('ja-JP'));
    }

    async function initializeSync() {
        const previous = readStorage(baselineKey());

        if (previous &&
            Array.isArray(previous.baseline) &&
            Number.isInteger(previous.revision)) {

            revision = previous.revision;
            baseline = normalize(previous.baseline);

            await synchronize();
            return;
        }

        if (!rows.length) {
            await pull();
            return;
        }

        const original = JSON.stringify(rows);
        const data = await remote();
        const incoming = normalize(data?.matches || []);

        if (JSON.stringify(rows) === original &&
            original === JSON.stringify(incoming)) {
            revision = data?.revision ?? -1;
            baseline = incoming;
            checkpoint();
            status('ログイン・同期完了');
        } else {
            status('ログイン済み。初回クラウド取得が必要です');
        }
    }

    async function login() {
        session = null;
        revision = null;
        baseline = null;

        localStorage.removeItem(SESSION);

        const email = $('cloudEmail').value.trim();

        const data = await request(
            '/auth/v1/token?grant_type=password',
            'POST',
            {
                email,
                password: $('cloudPassword').value
            }
        );

        remember(data);
        localStorage.setItem(EMAIL, email);
        $('cloudPassword').value = '';

        await initializeSync();
    }

    async function logout() {
        try {
            if (session) {
                await request(
                    '/auth/v1/logout', 'POST'
                );
            }
        } finally {
            session = null;
            revision = null;
            baseline = null;

            localStorage.removeItem(SESSION);

            status('ログアウト済み。端末データは保持しています');
        }
    }

    async function exclusive(fn) {
        if (busy) return;

        busy = true;

        const buttons = [
            ...document.querySelectorAll('#cloud button')
        ];

        buttons.forEach(b => b.disabled = true);

        try {
            await fn();
        } catch (error) {
            status(error.message);
        } finally {
            busy = false;
            buttons.forEach(b => b.disabled = false);
        }
    }

    $('login').onclick = () => exclusive(login);
    $('logout').onclick = () => exclusive(logout);
    $('pull').onclick = () => exclusive(pull);

    $('push').onclick = () => exclusive(async () => {
        if (revision === null) {
            throw Error('先にクラウド取得を実行してください');
        }

        await synchronize();
    });

    async function restore() {
        $('cloudEmail').value =
            localStorage.getItem(EMAIL) || '';

        const saved = readStorage(SESSION);

        if (!saved) return;

        if (saved.url !== config().url) {
            status('接続先が異なるため再ログインしてください');
            return;
        }

        session = saved;

        await ensureSession();
        await initializeSync();
    }

    setInterval(() => {
        if (!document.hidden && session &&
            revision !== null) {
            exclusive(synchronize);
        }
    }, 30000);

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && session &&
            revision !== null) {
            exclusive(synchronize);
        }
    });

    exclusive(restore);
})();
