import type { IContext } from '../src/utils/interface';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHmac } from 'node:crypto';
import process from 'node:process';
// eslint-disable-next-line test/no-import-node-test -- use the built-in runner without adding Vitest
import { test } from 'node:test';

Object.assign(process.env, {
	CPA_MANAGEMENT_URL: 'http://cpa.test',
	CPA_MANAGEMENT_KEY: 'management',
	SESSION_SECRET: 'test'.repeat(10),
	METERING_URL: 'http://meter.test/prefix/',
	METERING_SERVICE_TOKEN: 'gate-only',
	METERING_HMAC_KEY: 'ab'.repeat(32),
	LOG_LEVEL: 'error',
});
const { CONFIG } = await import('../src/config/config');
const { default: portal } = await import('../src/controller/portal.controller');
const { default: session } = await import('../src/middleware/session.middleware');
const { signSession } = await import('../src/utils/session');
const { buildCustomKey, buildKey, createCustomKey, rotateCustomKey, deleteCustomKey, rotateUserKey } = await import('../src/service/keys');
const user = { username: 'Alice', sub: 'alice' };
const primary = buildKey(user.sub);
const custom = buildCustomKey(user.sub, 'work');
const other = buildKey('bob');
const revoked = 'e'.repeat(64);
const cookie = `${CONFIG.session.cookieName}=${await signSession(user)}`;

function fingerprint(key: string) {
	return createHmac('sha256', Buffer.from('ab'.repeat(32), 'hex')).update(`native:${key}`).digest('hex');
}

async function call(query: string, credential = cookie, action = portal.usage) {
	let body = '';
	const headers = new Headers();
	const ctx = {
		req: { headers: { cookie: credential } },
		res: { setHeader: headers.set.bind(headers), write: (s: string) => { body += s; } },
		getQuery: new URLSearchParams(query),
	} as unknown as IContext;
	await session(ctx, () => action(ctx));
	assert.equal(headers.get('Cache-Control'), 'no-store');
	return { status: ctx.res.statusCode, body: JSON.parse(body) };
}

function upstream() {
	const keys = new Set([primary, custom, other, 'alice.unknown']);
	const events: string[] = [];
	const queries: URLSearchParams[] = [];
	const bindings: { subject: string; name: string; key: string }[] = [];
	const requests: RequestInit[] = [];
	globalThis.fetch = async (raw, init = {}) => {
		const url = new URL(String(raw));
		if (url.host === 'cpa.test') {
			if (init.method === 'PATCH') {
				keys.add(JSON.parse(String(init.body)).new);
			}
			if (init.method === 'DELETE') {
				const key = url.searchParams.get('value')!;
				events.push(`delete:${fingerprint(key)}`);
				keys.delete(key);
			}
			return Response.json({ 'api-keys': [...keys] });
		}
		requests.push(init);
		assert.equal(url.host, 'meter.test');
		if (url.pathname === '/prefix/api/bind') {
			for (const item of JSON.parse(String(init.body)).bindings) {
				bindings.push(item);
				events.push(`bind:${item.key}`);
			}
			return Response.json({});
		}
		assert.equal(url.pathname, '/prefix/api/me');
		queries.push(url.searchParams);
		return Response.json({ rows: url.searchParams.get('group') === 'key' ? [{ label: revoked, name: 'archive' }] : [] });
	};
	return { requests, queries, events, bindings };
}

test('a signed session is required; filters are validated before contacting either service', async () => {
	const { requests } = upstream();
	assert.equal((await call('', '')).status, 401);
	assert.equal((await call('', 'cpa_session=invalid')).status, 401);
	assert.equal((await call('key=raw')).status, 400);
	assert.equal((await call('period=invalid')).status, 400);
	assert.equal(requests.length, 0);
});

test('only verified native fingerprints are bound; every query uses the session subject even for a revoked key', async () => {
	const { queries, requests, bindings } = upstream();
	const { body, status } = await call(`subject=bob&group=provider&period=week&key=${revoked}`);
	assert.equal(status, 200);
	assert.deepEqual(bindings, [
		{ subject: user.sub, name: '', key: fingerprint(primary) },
		{ subject: user.sub, name: 'work', key: fingerprint(custom) },
	]);
	assert.deepEqual(body.keys.at(-1), { name: 'archive', key: revoked, active: false });
	assert.equal(queries.length, 4);
	for (const q of queries) {
		assert.deepEqual(q.getAll('subject'), ['alice']);
		if (q.get('group') === 'key') {
			assert.equal(q.has('key'), false);
			assert.equal(q.has('from'), false);
		}
		else {
			assert.equal(q.get('key'), revoked);
			assert.equal(Number(q.get('to')) - Number(q.get('from')), 7 * 86400);
		}
	}
	for (const init of requests) {
		assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer gate-only');
		assert.equal(init.redirect, 'error');
		assert.ok(!String(init.body).includes(primary));
	}
});

test('creation and each rotation bind successors; old fingerprints are dispatched before DELETE', async () => {
	const { events } = upstream();
	const created = await createCustomKey(user.sub, 'fresh');
	const main = await rotateUserKey(user.sub);
	const next = await rotateCustomKey(user.sub, 'work');
	await deleteCustomKey(user.sub, 'work');
	for (const key of [created, main, next]) {
		assert.ok(events.includes(`bind:${fingerprint(key)}`));
	}
	for (const key of [primary, custom, next]) {
		const bind = events.indexOf(`bind:${fingerprint(key)}`);
		assert.ok(bind >= 0 && bind < events.indexOf(`delete:${fingerprint(key)}`));
	}
});

test('a metering outage does not block rotation or expose upstream error details', async () => {
	upstream();
	const service = globalThis.fetch;
	globalThis.fetch = async (raw, init) => String(raw).startsWith('http://meter.test/')
		? new Response('sensitive upstream detail', { status: 500 })
		: service(raw, init);
	assert.notEqual(await rotateUserKey(user.sub), primary);
	assert.deepEqual(await call(''), { status: 503, body: { error: 'metering_unavailable' } });
});

test('disabled portal omits the feature and key operations never contact metering', async () => {
	const { requests } = upstream();
	const previous = CONFIG.metering;
	Object.assign(CONFIG, { metering: null });
	try {
		assert.equal((await call('')).status, 404);
		assert.ok(!('metering' in (await call('', cookie, portal.portal)).body));
		await rotateUserKey(user.sub);
		await deleteCustomKey(user.sub, 'work');
		assert.equal(requests.length, 0);
	}
	finally {
		Object.assign(CONFIG, { metering: previous });
	}
});

test('auto discovery requires credentials and uses only the configured CPA host', async () => {
	const { resolveMetering } = await import('../src/config/config');
	const url = process.env.METERING_URL!;
	const secret = process.env.METERING_HMAC_KEY!;
	try {
		delete process.env.METERING_URL;
		const auto = resolveMetering('https://cpa.test:8317/proxy');
		assert.equal(auto?.auto, true);
		assert.equal(auto?.url, 'https://cpa.test:8321');
		delete process.env.METERING_HMAC_KEY;
		assert.equal(resolveMetering('http://cpa.test'), null);
	}
	finally {
		process.env.METERING_URL = url;
		process.env.METERING_HMAC_KEY = secret;
	}
});

test('auto mode gates the portal, usage route and bindings with a shared CPA probe', async () => {
	const previous = CONFIG.metering;
	const active = { id: 'metering', registered: true, effective_enabled: true, fused: false };
	try {
		for (const [enabled, entry, expected] of [
			[true, active, true],
			[false, active, false],
			[true, null, false],
			[true, { ...active, registered: false }, false],
			[true, { ...active, effective_enabled: false }, false],
			[true, { ...active, fused: true }, false],
			[true, { ...active, id: 'other' }, false],
			[true, 'offline', false],
		] as const) {
			Object.assign(CONFIG, { metering: { ...previous, auto: true } });
			const { requests } = upstream();
			const service = globalThis.fetch;
			let probes = 0;
			globalThis.fetch = async (raw, init) => {
				if (String(raw) !== 'http://cpa.test/v8/management/plugins') {
					return service(raw, init);
				}
				probes++;
				assert.equal(init?.redirect, 'error');
				assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer management');
				if (entry === 'offline') {
					throw new Error('offline');
				}
				return Response.json({ plugins_enabled: enabled, plugins: entry ? [entry] : [] });
			};
			const [portalData, usage] = await Promise.all([call('', cookie, portal.portal), call('')]);
			assert.equal(portalData.status, 200);
			assert.equal('metering' in portalData.body, expected);
			assert.equal(usage.status, expected ? 200 : 404);
			await rotateUserKey(user.sub);
			assert.equal(probes, 1);
			assert.equal(requests.length > 0, expected);
		}
	}
	finally {
		Object.assign(CONFIG, { metering: previous });
	}
});
