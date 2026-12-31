import type { UsageReport, UsageRow } from '../shared/usage';
import { createHmac } from 'node:crypto';
import { CONFIG } from '../config/config';
import logger from '../utils/logger';

export interface Binding {
	key: string;
	subject: string;
	name: string;
}

const limit = 500;

let discovery: { config: typeof CONFIG.metering; expires: number; result: Promise<boolean> } | null = null;

async function detectPlugin(): Promise<boolean> {
	try {
		const res = await fetch(`${CONFIG.cpa.managementUrl}/v8/management/plugins`, {
			headers: { Authorization: `Bearer ${CONFIG.cpa.managementKey}` },
			redirect: 'error',
			signal: AbortSignal.timeout(1200),
		});
		if (!res.ok) {
			await res.body?.cancel();
			return false;
		}
		const data = await res.json() as { plugins_enabled?: boolean; plugins?: { id: string; registered: boolean; effective_enabled: boolean; fused?: boolean }[] };
		return data.plugins_enabled === true && Array.isArray(data.plugins)
			&& data.plugins.some(p => p?.id === 'metering' && p.registered === true && p.effective_enabled === true && p.fused !== true);
	}
	catch {
		return false;
	}
}

// Share the in-flight check across portal requests and key lifecycle hooks.
export function meteringAvailable(): Promise<boolean> {
	const config = CONFIG.metering;
	if (!config?.auto) {
		return Promise.resolve(Boolean(config));
	}
	if (!discovery || discovery.config !== config || Date.now() >= discovery.expires) {
		discovery = { config, expires: Date.now() + 30000, result: detectPlugin() };
	}
	return discovery.result;
}

export function binding(subject: string, raw: string, name = ''): Binding {
	const key = createHmac('sha256', CONFIG.metering!.secret).update(`native:${raw}`).digest('hex');
	return { key, subject, name };
}

async function request(path: string, body?: string) {
	const { url, token } = CONFIG.metering!;
	const res = await fetch(`${url}/api/${path}`, {
		method: body ? 'POST' : 'GET',
		body,
		headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
		redirect: 'error',
		signal: AbortSignal.timeout(body ? 1500 : 5000),
	});
	if (!res.ok) {
		await res.body?.cancel();
		throw new Error('Metering unavailable');
	}
	return res;
}

async function bindAll(items: Binding[]) {
	for (let i = 0; i < items.length; i += limit) {
		const res = await request('bind', JSON.stringify({ bindings: items.slice(i, i + limit) }));
		await res.body?.cancel();
	}
}

// 密钥操作不等待计量服务。短暂故障只保留指纹重试，避免删除后无法重新关联。
export function syncBindings(items: Binding[], attempt = 0): void {
	if (!items.length) {
		return;
	}
	const task = CONFIG.metering?.auto
		? meteringAvailable().then(enabled => enabled ? bindAll(items) : undefined)
		: CONFIG.metering ? bindAll(items) : Promise.resolve();
	void task.catch(() => {
		if (attempt < 3) {
			setTimeout(() => syncBindings(items, attempt + 1), 5000 * 3 ** attempt).unref();
		}
		else {
			logger.warn('Metering binding failed; removed keys may be absent from personal history');
		}
	});
}

export async function usageReport(subject: string, current: Binding[], period: string, key: string): Promise<UsageReport> {
	await bindAll(current);
	const day = 86400;
	const today = Math.floor(Date.now() / 1000 / day) * day;
	const days = period === 'day' ? 1 : period === 'week' ? 7 : 30;
	async function query(group: string): Promise<UsageRow[]> {
		const params = new URLSearchParams({ subject, group, limit: String(limit) });
		// 密钥选择器始终包含有用量的历史密钥，不受筛选条件影响。
		if (group !== 'key') {
			if (key) {
				params.set('key', key);
			}
			if (period !== 'all') {
				params.set('from', String(today - (days - 1) * day));
				params.set('to', String(today + day));
			}
		}
		const res = await request(`me?${params}`);
		const { rows } = await res.json() as { rows: UsageRow[] | null };
		return rows ?? [];
	}
	const [history, totals, models, trend] = await Promise.all([
		query('key'),
		query('total'),
		query('model'),
		query(period === 'all' ? 'month' : period === 'day' ? 'hour' : 'day'),
	]);
	const keys = new Map(current.map(({ key, name }) => [key, { key, name, active: true }]));
	for (const row of history) {
		if (!keys.has(row.label)) {
			keys.set(row.label, { key: row.label, name: row.name, active: false });
		}
	}
	return { keys: [...keys.values()], totals, models, trend, limited: [history, models, trend].some(rows => rows.length >= limit) };
}
