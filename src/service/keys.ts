import { randomBytes } from 'node:crypto';
import { CONFIG } from '../config/config';
import { CUSTOM_KEY_NAME_RE } from '../shared/key-rules';
import logger from '../utils/logger';
import { deleteKey, ensureKey, listKeys } from './cpa';
import { CustomKeyExistsError, CustomKeyNotFoundError, LockTimeoutError, RotateIncompleteError } from './errors';
import { isEligible } from './keycloak';
import { binding, syncBindings } from './metering';

/**
 * 本服务创建并管理的 Key，两种形态：
 * - 主密钥：`<userId>.<43 位 base64url>`
 * - 自定义密钥：`<userId>.<name>.<43 位 base64url>`
 *
 * 两种共用同一个解析入口，靠字段数区分。`name` 的字符集比 `userId` 窄
 * （见 CUSTOM_KEY_NAME_RE），因此第二段只要不是 43 位随机串就必是名称。
 */
const RANDOM_PART_RE = /^[\w-]{43}$/;

/** 用户 ID 只允许出现在 Key 前缀中，不能包含分隔符 */
const USER_ID_RE = /^[\w-]{1,128}$/;
/** 单个 Key 操作最长等待时间（清理接口并发时返回 409） */
const LOCK_TIMEOUT_MS = 30_000;

export interface ParsedKey {
	userId: string;
	random: string;
	/** 自定义密钥的名称；主密钥为 undefined */
	name?: string;
}

export type PruneReason = 'user_not_found' | 'user_disabled' | 'not_allowed';

export interface PruneRemoved {
	userId: string;
	key: string;
	reason: PruneReason;
}

export interface PruneError {
	userId: string;
	reason: string;
}

export interface PruneReport {
	ok: true;
	dryRun: boolean;
	scannedKeys: number;
	managedKeys: number;
	unmanagedKeys: number;
	checkedUsers: number;
	validKeys: number;
	removedKeys: number;
	removed: PruneRemoved[];
	errors: PruneError[];
}

/**
 * 串行化 Key 写操作
 *
 * 无数据库时，并发 ensure/rotate/prune 会互相覆盖 Key 列表，必须在进程内排队。
 * 多副本部署时仍需依赖 CLIProxyAPI 的原子接口。
 */
class Mutex {
	private locked = false;
	private readonly waiters: Array<{ grant: () => void; timer: ReturnType<typeof setTimeout> }> = [];

	public async acquire(timeoutMs = LOCK_TIMEOUT_MS): Promise<() => void> {
		if (!this.locked) {
			this.locked = true;
			return this.releaser();
		}
		return await new Promise((resolve, reject) => {
			const waiter = {
				grant: () => {
					clearTimeout(waiter.timer);
					resolve(this.releaser());
				},
				timer: setTimeout(() => {
					const index = this.waiters.indexOf(waiter);
					if (index >= 0) {
						this.waiters.splice(index, 1);
					}
					reject(new LockTimeoutError());
				}, timeoutMs),
			};
			this.waiters.push(waiter);
		});
	}

	private releaser(): () => void {
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			const next = this.waiters.shift();
			if (next) {
				next.grant();
			}
			else {
				this.locked = false;
			}
		};
	}
}

const mutex = new Mutex();

/** 校验用户 ID 是否可作为 Key 前缀 */
export function isValidUserId(userId: string): boolean {
	return USER_ID_RE.test(userId);
}

/**
 * 解析本服务管理的 Key；非本服务 Key 返回 null
 *
 * 两种形态共用一个入口：末一段必须是 43 位随机串；
 * 除此之外只允许两段（主密钥）或三段（自定义密钥，中间是名称）。
 * 名称不满足 CUSTOM_KEY_NAME_RE 时也判为非本服务 Key，
 * 避免把别人恰好长成这个样子的 Key 当成自己的去删。
 */
export function parseManagedKey(key: string): ParsedKey | null {
	const segments = key.split('.');
	if (segments.length !== 2 && segments.length !== 3) {
		return null;
	}
	const [userId, ...rest] = segments;
	if (!USER_ID_RE.test(userId)) {
		return null;
	}
	const random = rest[rest.length - 1];
	if (!RANDOM_PART_RE.test(random)) {
		return null;
	}
	if (rest.length === 1) {
		return { userId, random };
	}
	const name = rest[0];
	if (!CUSTOM_KEY_NAME_RE.test(name)) {
		return null;
	}
	return { userId, name, random };
}

/** 仅在服务端从 CPA 已确认的密钥中筛出本人条目，不接受浏览器提交的绑定。 */
export function userBindings(subject: string, keys: string[]) {
	if (!CONFIG.metering) {
		return [];
	}
	return keys.flatMap((key) => {
		const parsed = parseManagedKey(key);
		return parsed?.userId === subject ? [binding(subject, key, parsed.name)] : [];
	});
}

/** 生成主密钥：<userId>.<random> */
export function buildKey(userId: string): string {
	return `${userId}.${randomBytes(32).toString('base64url')}`;
}

/** 生成自定义密钥：<userId>.<name>.<random> */
export function buildCustomKey(userId: string, name: string): string {
	return `${userId}.${name}.${randomBytes(32).toString('base64url')}`;
}

/** 日志/响应中的 Key 脱敏：保留前 8 位与后 4 位 */
export function maskKey(key: string): string {
	return key.length <= 12 ? '***' : `${key.slice(0, 8)}…${key.slice(-4)}`;
}

/**
 * 查找用户当前的 Key
 *
 * CLIProxyAPI 把新 Key 追加到列表末尾，因此从后往前找即取最新的一枚：
 * 轮换不完整（新 Key 已建、旧 Key 未删完）时也不会把旧 Key 展示给用户。
 */
export async function findUserKey(userId: string): Promise<string | null> {
	const keys = await listKeys();
	for (let i = keys.length - 1; i >= 0; i--) {
		const parsed = parseManagedKey(keys[i]);
		// 只认主密钥：自定义密钥不能冒充主密钥被展示或轮换
		if (parsed?.userId === userId && !parsed.name) {
			return keys[i];
		}
	}
	return null;
}

/**
 * 确保用户存在一枚 Key（已存在则直接复用）
 */
export async function ensureUserKey(userId: string): Promise<string> {
	const release = await mutex.acquire();
	try {
		const existing = await findUserKey(userId);
		if (existing) {
			return existing;
		}
		const key = buildKey(userId);
		await ensureKey(key);
		syncBindings(userBindings(userId, [key]));
		logger.info(`issued key for user ${userId}: ${maskKey(key)}`);
		return key;
	}
	finally {
		release();
	}
}

/**
 * 轮换用户 Key
 *
 * 顺序：先幂等新增新 Key，成功后再删除所有旧 Key。
 * 第 4 步失败时新 Key 已可用，抛出 RotateIncompleteError 让调用方把新密钥返回给用户。
 */
export async function rotateUserKey(userId: string): Promise<string> {
	const release = await mutex.acquire();
	try {
		const next = buildKey(userId);
		await ensureKey(next);
		syncBindings(userBindings(userId, [next]));
		try {
			const keys = await listKeys();
			syncBindings(userBindings(userId, keys));
			for (const key of keys) {
				const parsed = parseManagedKey(key);
				// 只删主密钥：轮换主密钥不应影响用户自建的那几枚
				if (key !== next && parsed?.userId === userId && !parsed.name) {
					await deleteKey(key);
				}
			}
		}
		catch (ex) {
			logger.error(`rotate incomplete for user ${userId}: ${(ex as Error)?.message ?? ex}`);
			throw new RotateIncompleteError(next, ex);
		}
		logger.info(`rotated key for user ${userId}: ${maskKey(next)}`);
		return next;
	}
	finally {
		release();
	}
}

/** 一枚自定义密钥的展示信息 */
export interface CustomKey {
	/** 名称（已从密钥串里解析） */
	name: string;
	/** 完整密钥，仅在创建/轮换响应中下发 */
	key: string;
}

/**
 * 按名称查找某个用户的自定义密钥
 *
 * 创建时只需判重、轮换/删除只需定位一枚，都不需要列出全部；
 * 数量不设上限后，「列全部再筛选」会随用户存量线性变慢，因此单独提供这一查找。
 */
export async function findCustomKey(userId: string, name: string): Promise<string | null> {
	const keys = await listKeys();
	for (const key of keys) {
		const parsed = parseManagedKey(key);
		if (parsed?.userId === userId && parsed.name === name) {
			return key;
		}
	}
	return null;
}

/**
 * 列出用户的自定义密钥
 *
 * 名称直接从密钥串里解析，不需要任何本地存储。
 * 排序按 CLIProxyAPI 列表顺序（即创建先后），保证页面每次刷新顺序一致。
 */
export async function listCustomKeys(userId: string): Promise<CustomKey[]> {
	const keys = await listKeys();
	const result: CustomKey[] = [];
	for (const key of keys) {
		const parsed = parseManagedKey(key);
		if (parsed?.userId === userId && parsed.name) {
			result.push({ name: parsed.name, key });
		}
	}
	return result;
}

/**
 * 创建一枚自定义密钥
 *
 * 同一用户不允许重名：名称是用户区分密钥的唯一手段，重名会让列表无法对应到具体哪一枚。
 * 数量不设上限，因此判重走 findCustomKey 只做一次扫描，不构造整份列表。
 */
export async function createCustomKey(userId: string, name: string): Promise<string> {
	const release = await mutex.acquire();
	try {
		// 只找同名项，不列全部：数量不设上限，遍历整个列表会随用户存量线性变慢
		if (await findCustomKey(userId, name)) {
			throw new CustomKeyExistsError(name);
		}
		const key = buildCustomKey(userId, name);
		await ensureKey(key);
		syncBindings(userBindings(userId, [key]));
		logger.info(`created custom key "${name}" for user ${userId}: ${maskKey(key)}`);
		return key;
	}
	finally {
		release();
	}
}

/**
 * 轮换指定名称的自定义密钥
 *
 * 先建新、再删旧，与主密钥轮换保持同一顺序：
 * 新密钥已可用才动手删旧，中间失败也不会让用户手里一枚都不剩。
 */
export async function rotateCustomKey(userId: string, name: string): Promise<string> {
	const release = await mutex.acquire();
	try {
		const current = await findCustomKey(userId, name);
		if (!current) {
			throw new CustomKeyNotFoundError(name);
		}
		const next = buildCustomKey(userId, name);
		await ensureKey(next);
		syncBindings(userBindings(userId, [current, next]));
		try {
			await deleteKey(current);
		}
		catch (ex) {
			logger.error(`custom key rotate incomplete for user ${userId} (${name}): ${(ex as Error)?.message ?? ex}`);
			throw new RotateIncompleteError(next, ex);
		}
		logger.info(`rotated custom key "${name}" for user ${userId}: ${maskKey(next)}`);
		return next;
	}
	finally {
		release();
	}
}

/** 删除指定名称的自定义密钥 */
export async function deleteCustomKey(userId: string, name: string): Promise<void> {
	const release = await mutex.acquire();
	try {
		const current = await findCustomKey(userId, name);
		if (!current) {
			throw new CustomKeyNotFoundError(name);
		}
		syncBindings(userBindings(userId, [current]));
		await deleteKey(current);
		logger.info(`deleted custom key "${name}" for user ${userId}: ${maskKey(current)}`);
	}
	finally {
		release();
	}
}

/**
 * 扫描并清理失效 Key
 *
 * - 只处理符合本服务格式的 Key，其它 Key 原样保留。
 * - Keycloak 无法确认时保留 Key（fail safe）。
 */
export async function pruneKeys(dryRun: boolean): Promise<PruneReport> {
	const release = await mutex.acquire();
	try {
		const keys = await listKeys();
		const byUser = new Map<string, string[]>();
		let unmanagedKeys = 0;

		/*
		 * 按前缀（第一个点之前的用户 ID）分组，一枚密钥只解析一次。
		 *
		 * 密钥格式就是为这件事设计的：用户 ID 在最前面，同一用户的
		 * 主密钥与各个自定义密钥天然聚在一起，因此每个用户只需向 Keycloak
		 * 发一次查询；而完整格式校验在分组时就完成，不再重复遍历。
		 */
		for (const key of keys) {
			const parsed = parseManagedKey(key);
			if (!parsed) {
				unmanagedKeys++;
				continue;
			}
			const list = byUser.get(parsed.userId);
			if (list) {
				list.push(key);
			}
			else {
				byUser.set(parsed.userId, [key]);
			}
		}

		const removed: PruneRemoved[] = [];
		const errors: PruneError[] = [];
		let validKeys = 0;

		for (const [userId, userKeys] of byUser) {
			const eligibility = await isEligible(userId);
			if (eligibility === 'eligible') {
				validKeys += userKeys.length;
				continue;
			}
			if (eligibility === 'unavailable') {
				errors.push({ userId, reason: 'keycloak_unavailable' });
				continue;
			}
			let deleted = 0;
			if (!dryRun) {
				syncBindings(userBindings(userId, userKeys));
			}
			for (const key of userKeys) {
				if (!dryRun) {
					try {
						await deleteKey(key);
					}
					catch (ex) {
						logger.error(`failed to delete key ${maskKey(key)}: ${(ex as Error)?.message ?? ex}`);
						continue;
					}
				}
				removed.push({ userId, key: maskKey(key), reason: eligibility });
				deleted++;
			}
			// 一个用户只记一条错误：每枚密钥都推一次会让告警里出现大量重复项
			if (deleted < userKeys.length) {
				errors.push({ userId, reason: 'cpa_delete_failed' });
			}
			logger.info(`pruned ${deleted} key(s) for user ${userId}: ${eligibility}${dryRun ? ' (dry run)' : ''}`);
		}

		return {
			ok: true,
			dryRun,
			scannedKeys: keys.length,
			managedKeys: keys.length - unmanagedKeys,
			unmanagedKeys,
			checkedUsers: byUser.size,
			validKeys,
			removedKeys: removed.length,
			removed,
			errors,
		};
	}
	finally {
		release();
	}
}
