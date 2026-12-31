import type { AppConfig, AuthStatus, CustomKey, PortalData } from './types';
import { getLang, t } from './i18n';
import { ApiError } from './types';

let siteConfig: AppConfig = {};
let statusCache: AuthStatus = { loggedIn: false, authEnabled: false, user: null };
type AuthListener = (status: AuthStatus) => void;
const authListeners: AuthListener[] = [];

/** 订阅登录态变化（会话过期自动登出后，界面据此刷新用户区） */
export function onAuthChange(cb: AuthListener): void {
	authListeners.push(cb);
}

/** 内部：登录态变化时通知订阅者 */
function notifyAuthChange(status: AuthStatus): void {
	authListeners.forEach(cb => cb(status));
}

/**
 * 请求同源 JSON 接口
 */
export async function sameOriginJson<T>(path: string, init?: RequestInit): Promise<T> {
	const res = await fetch(path, init);
	let data: unknown = null;
	try {
		data = await res.json();
	}
	catch {
		// 非 JSON 响应
	}
	if (!res.ok) {
		const err = data as { error?: string } | null;
		throw new ApiError(err?.error || `HTTP ${res.status}`, res.status);
	}
	return data as T;
}

/**
 * 加载站点配置（仅品牌文案）
 *
 * 失败时保留空值，前端回退到语言包默认文案，不影响登录状态渲染。
 * 调用地址不在这里：它属于 `/api/portal`，需要登录。
 */
export async function loadConfig(): Promise<AppConfig> {
	try {
		siteConfig = await sameOriginJson<AppConfig>('/api/config');
	}
	catch {
		// 使用默认文案
	}
	return siteConfig;
}

/** 读取已加载的站点配置 */
export function getSiteConfig(): AppConfig {
	return siteConfig;
}

/** 获取当前语言下的站点标题（SITE_TITLE_* 优先，否则为默认 appName） */
export function getSiteTitle(): string {
	const site = siteConfig.site?.[getLang()];
	return site?.title || t('appName');
}

/** 加载登录状态 */
export async function loadAuthStatus(): Promise<AuthStatus> {
	statusCache = await sameOriginJson<AuthStatus>('/api/auth/status');
	notifyAuthChange(statusCache);
	return statusCache;
}

/** 加载页面数据（调用地址、API 密钥、模型） */
export async function loadPortal(): Promise<PortalData> {
	try {
		return await sameOriginJson<PortalData>('/api/portal');
	}
	catch (ex) {
		if (ex instanceof ApiError && ex.status === 401) {
			statusCache = { loggedIn: false, authEnabled: statusCache.authEnabled, user: null };
			notifyAuthChange(statusCache);
		}
		throw ex;
	}
}

/** 向同源接口发 POST JSON（自定义密钥的三个操作都只需一个 name） */
async function postName<T>(path: string, name: string): Promise<T> {
	return await sameOriginJson<T>(path, {
		method: 'POST',
		// 不设 Content-Type 也能跑，但设上后服务端的错误信息更直白
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ name }),
	});
}

/** 创建自定义密钥 */
export async function createCustomKey(name: string): Promise<CustomKey> {
	return await postName<CustomKey>('/api/keys/custom', name);
}

/**
 * 轮换自定义密钥
 *
 * 与主密钥轮换一致：502 rotate_incomplete 表示新密钥已生效但旧密钥
 * 未删干净，仍然把新密钥交给用户。
 */
export async function rotateCustomKey(name: string): Promise<{ key: string; incomplete: boolean }> {
	return await postRotate('/api/keys/custom/rotate', { name });
}

/** 删除自定义密钥 */
export async function deleteCustomKey(name: string): Promise<void> {
	await postName<{ name: string }>('/api/keys/custom/delete', name);
}

/**
 * 轮换 API 密钥
 *
 * 502 rotate_incomplete 表示新密钥已生效但旧密钥未删干净：
 * 仍然返回新密钥，让用户先拿到可用的凭据。
 */
/**
 * 轮换接口的公共实现
 *
 * 主密钥与自定义密钥的轮换响应结构相同（都是 `{ token|key }` + 可能的
 * `rotate_incomplete`），因此共用一份：502 时新密钥已生效，仍要交给用户。
 */
async function postRotate(path: string, body?: unknown): Promise<{ key: string; incomplete: boolean }> {
	const res = await fetch(path, body === undefined
		? { method: 'POST' }
		: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
	const data = (await res.json().catch(() => null)) as { token?: unknown; key?: unknown; error?: unknown } | null;
	const key = typeof data?.key === 'string' ? data.key : typeof data?.token === 'string' ? data.token : '';
	if (res.status === 502 && data?.error === 'rotate_incomplete' && key) {
		return { key, incomplete: true };
	}
	if (!res.ok || !key) {
		throw new ApiError(typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`, res.status);
	}
	return { key, incomplete: false };
}

/** 轮换主密钥 */
export async function rotateToken(): Promise<{ token: string; incomplete: boolean }> {
	const { key, incomplete } = await postRotate('/api/token/rotate');
	return { token: key, incomplete };
}
