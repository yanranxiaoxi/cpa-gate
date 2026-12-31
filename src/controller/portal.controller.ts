import type { IContext } from '../utils/interface';
import type { SessionUser } from '../utils/session';
import { CONFIG } from '../config/config';
import { listKeys, listModels } from '../service/cpa';
import { CustomKeyExistsError, CustomKeyNotFoundError, LockTimeoutError, RotateIncompleteError } from '../service/errors';
import { isEligible } from '../service/keycloak';
import { createCustomKey, deleteCustomKey, ensureUserKey, findUserKey, listCustomKeys, rotateCustomKey, rotateUserKey, userBindings } from '../service/keys';
import { meteringAvailable, syncBindings, usageReport } from '../service/metering';
import { CUSTOM_KEY_NAME_RE } from '../shared/key-rules';
import { readJsonBody } from '../utils/body';
import { isSameOriginRequest } from '../utils/csrf';
import { getSessionUser, sendJson } from '../utils/respond';
import { Controller } from './controller';

/** 取当前会话用户；未登录时写 401 并返回 null */
function requireUser(ctx: IContext): SessionUser | null {
	const user = getSessionUser(ctx.user);
	if (!user) {
		sendJson(ctx.res, 401, { error: 'unauthorized' });
		return null;
	}
	return user;
}

/** 去掉空字段，避免前端把空串当作显式配置 */
function compactSiteText(text: { title: string; subtitle: string; description: string }) {
	return {
		...(text.title ? { title: text.title } : {}),
		...(text.subtitle ? { subtitle: text.subtitle } : {}),
		...(text.description ? { description: text.description } : {}),
	};
}

/**
 * 各协议的调用地址
 *
 * CLIProxyAPI 在同一端口上暴露多套兼容接口，路径前缀各不相同：
 * - OpenAI 兼容：`/v1`（chat/completions、responses、models）
 * - Anthropic 兼容：站点根（Claude Code 自己追加 `/v1/messages`）
 * - Gemini 兼容：`/v1beta`（Gemini CLI 自己追加 `/v1beta/models/...`）
 *
 * 因此 Anthropic 那一项不能再带 `/v1`，否则会变成 `/v1/v1/messages`。
 *
 * 每项同时给出：
 * - `base`：客户端环境变量应填的值（页面默认展示）
 * - `full`：一个可直接调用的完整接口地址（页面「完整 URL」开关打开后展示）
 *
 * @param base - 站点根地址；缺省为 CLIProxyAPI 的调用基址。传入 KeyCordon 地址即可复用同一套路径规则
 */
function endpoints(base: string = CONFIG.cpa.apiBaseUrl) {
	return {
		/** OpenAI 兼容（OpenAI SDK / Codex CLI） */
		openai: {
			base: `${base}/v1`,
			full: `${base}/v1/chat/completions`,
		},
		/** Anthropic 兼容（Claude Code 的 ANTHROPIC_BASE_URL） */
		anthropic: {
			base,
			full: `${base}/v1/messages`,
		},
		/** Gemini 兼容（Gemini CLI 的 GOOGLE_GEMINI_BASE_URL） */
		gemini: {
			base: `${base}/v1beta`,
			full: `${base}/v1beta/models/{model}:generateContent`,
		},
	};
}

/** 前端展示的主调用地址（OpenAI 兼容） */
function callUrl(): string {
	return endpoints().openai.base;
}

/**
 * 页面是否只提供 KeyCordon 地址
 *
 * `force` 模式下直连地址按设计不该被展示，因此也不该下发：
 * 前端 `urlCode()` 会把它们写进 `data-base` / `data-full` 属性，
 * 即便界面上隐藏，打开开发者工具仍能看到内网地址。
 */
function keycordonOnly(): boolean {
	return CONFIG.keycordon.enabled && CONFIG.keycordon.defaultOn === 'force';
}

/**
 * KeyCordon 集成数据
 *
 * 未启用时返回 `undefined`，调用方据此把整个字段从响应里省略——
 * 前端用「字段是否存在」判断是否渲染开关，不需要额外的布尔位。
 */
function keycordonData() {
	if (!CONFIG.keycordon.enabled) {
		return undefined;
	}
	const kcEndpoints = endpoints(CONFIG.keycordon.url);
	return {
		callUrl: kcEndpoints.openai.base,
		endpoints: kcEndpoints,
		defaultOn: CONFIG.keycordon.defaultOn,
	};
}

/**
 * 页面数据控制器：调用地址、API 密钥、可用模型
 */
class Portal extends Controller {
	/**
	 * GET /api/config：前端公共配置
	 *
	 * 只下发站点文案。调用地址一律走需登录的 `/api/portal`：
	 * 这个接口匿名可访问且允许缓存一小时，放地址进去等于把
	 * `CPA_MANAGEMENT_URL` 的内网地址公开出去，而前端从未读过它。
	 */
	public async config(ctx: IContext) {
		// 配置更新不频繁，允许浏览器缓存 1 小时以减少请求；
		// 调试或换环境变量后需要立即生效时，清除浏览器缓存再刷新
		ctx.res.setHeader('Cache-Control', 'public, max-age=3600');
		sendJson(ctx.res, 200, {
			// 每个语言只下发配置过的字段，未配置时前端回退到该语言的默认文案
			site: {
				'zh-Hans': compactSiteText(CONFIG.site.zhHans),
				'en': compactSiteText(CONFIG.site.en),
			},
		});
	}

	/** GET /api/portal */
	public async portal(ctx: IContext) {
		const user = requireUser(ctx);
		if (!user) {
			return;
		}
		ctx.res.setHeader('Cache-Control', 'no-store');

		const meteringCheck = meteringAvailable();
		let token: string | null = null;
		let tokenError: string | undefined;
		let eligible = true;

		try {
			token = await findUserKey(user.sub);
		}
		catch (ex) {
			ctx.logger.error('failed to read keys', ex);
			tokenError = 'cpa_unavailable';
		}

		// Key 不存在时才复核资格：已被清理的用户不能靠刷新页面重新拿到 Key
		if (!token && !tokenError) {
			const status = await isEligible(user.sub);
			if (status === 'eligible') {
				try {
					token = await ensureUserKey(user.sub);
				}
				catch (ex) {
					ctx.logger.error('failed to ensure key', ex);
					tokenError = 'cpa_unavailable';
				}
			}
			else if (status === 'unavailable') {
				tokenError = 'verification_unavailable';
			}
			else {
				eligible = false;
			}
		}

		const models = token ? await listModels(token) : { models: [], unavailable: true };
		const keycordon = keycordonData();
		// 自定义密钥的名称直接编码在密钥里，这里读出列表即可，无需本地存储
		const customKeys = token
			? await listCustomKeys(user.sub).catch((ex) => {
					ctx.logger.error('failed to list custom keys', ex);
					return [];
				})
			: [];

		const metering = await meteringCheck;
		if (metering && token) {
			syncBindings(userBindings(user.sub, [token, ...customKeys.map(item => item.key)]));
		}
		sendJson(ctx.res, 200, {
			eligible,
			...(metering ? { metering: true } : {}),
			// 返回用户自己的 ID，便于失去资格后向管理员核对
			userId: user.sub,
			// force 下直连地址按设计不该展示，干脆不下发，避免泄露到 data-* 属性里
			...keycordonOnly() ? {} : { callUrl: callUrl(), endpoints: endpoints() },
			token,
			...(tokenError ? { tokenError } : {}),
			models: models.models,
			modelsUnavailable: models.unavailable,
			customKeys: customKeys.map(item => ({ name: item.name, key: item.key })),
			// 未启用 KeyCordon 时整个字段省略，前端据此决定是否渲染开关
			...(keycordon ? { keycordon } : {}),
		});
	}

	/** GET /api/usage：只接受时间范围及指纹；身份始终取自已签名会话。 */
	public async usage(ctx: IContext) {
		ctx.res.setHeader('Cache-Control', 'no-store');
		const user = requireUser(ctx);
		if (!user) {
			return;
		}
		if (!await meteringAvailable()) {
			sendJson(ctx.res, 404, { error: 'not_found' });
			return;
		}
		const period = ctx.getQuery.get('period') ?? 'week';
		const key = ctx.getQuery.get('key') ?? '';
		if (!['day', 'week', 'month', 'all'].includes(period) || (key && !/^[a-f0-9]{64}$/.test(key))) {
			sendJson(ctx.res, 400, { error: 'invalid_filter' });
			return;
		}
		try {
			const current = userBindings(user.sub, await listKeys());
			sendJson(ctx.res, 200, await usageReport(user.sub, current, period, key));
		}
		catch {
			sendJson(ctx.res, 503, { error: 'metering_unavailable' });
		}
	}

	/**
	 * 自定义密钥接口的公共前置：登录、同源、资格校验
	 *
	 * 自定义密钥同样会消耗上游的客户端额度，因此与主密钥一样要求用户仍有资格；
	 * 资格无法确认时 fail closed（503），而不是先建了再在下一轮清理里删掉。
	 */
	private async guardCustomKey(ctx: IContext): Promise<SessionUser | null> {
		const user = requireUser(ctx);
		if (!user) {
			return null;
		}
		ctx.res.setHeader('Cache-Control', 'no-store');

		if (!isSameOriginRequest(ctx)) {
			ctx.logger.warn('rejected cross-site custom key request');
			sendJson(ctx.res, 403, { error: 'cross_site_request_blocked' });
			return null;
		}

		const status = await isEligible(user.sub);
		if (status === 'unavailable') {
			sendJson(ctx.res, 503, { error: 'verification_unavailable' });
			return null;
		}
		if (status !== 'eligible') {
			sendJson(ctx.res, 403, { error: 'not_eligible' });
			return null;
		}
		return user;
	}

	/** 从请求体取名称；缺省或非法时写响应并返回 null */
	private async requireKeyName(ctx: IContext): Promise<string | null> {
		const body = await readJsonBody(ctx);
		if (!body.ok) {
			sendJson(ctx.res, 400, { error: body.error });
			return null;
		}
		const raw = body.value.name;
		if (typeof raw !== 'string') {
			sendJson(ctx.res, 400, { error: 'invalid_name' });
			return null;
		}
		// 正则本身已含长度上限（1–32），不必再单独比较长度
		const name = raw.trim();
		if (!CUSTOM_KEY_NAME_RE.test(name)) {
			sendJson(ctx.res, 400, { error: 'invalid_name' });
			return null;
		}
		return name;
	}

	/**
	 * 把自定义密钥操作的异常映射成响应
	 *
	 * 三个接口的错误集合高度重叠，只有「哪几种错误可能出现」不同，
	 * 因此合并成一处：少写两遍相同的分支，也避免新增错误码时漏改某一路。
	 */
	private sendCustomKeyError(ctx: IContext, ex: unknown, action: 'create' | 'rotate' | 'delete'): void {
		if (ex instanceof CustomKeyExistsError) {
			sendJson(ctx.res, 409, { error: 'name_taken' });
			return;
		}
		if (ex instanceof CustomKeyNotFoundError) {
			sendJson(ctx.res, 404, { error: 'not_found' });
			return;
		}
		if (ex instanceof RotateIncompleteError) {
			// 新密钥已可用、旧密钥未删掉：把新密钥交给用户，避免他手里一枚都没有
			sendJson(ctx.res, 502, { error: 'rotate_incomplete', key: ex.token });
			return;
		}
		if (ex instanceof LockTimeoutError) {
			sendJson(ctx.res, 409, { error: 'busy' });
			return;
		}
		ctx.logger.error(`${action} custom key failed`, ex);
		sendJson(ctx.res, 502, { error: 'cpa_unavailable' });
	}

	/** POST /api/keys/custom：创建自定义密钥 */
	public async createCustom(ctx: IContext) {
		const user = await this.guardCustomKey(ctx);
		if (!user) {
			return;
		}
		const name = await this.requireKeyName(ctx);
		if (!name) {
			return;
		}

		try {
			sendJson(ctx.res, 201, { name, key: await createCustomKey(user.sub, name) });
		}
		catch (ex) {
			this.sendCustomKeyError(ctx, ex, 'create');
		}
	}

	/** POST /api/keys/custom/rotate：轮换指定名称的自定义密钥 */
	public async rotateCustom(ctx: IContext) {
		const user = await this.guardCustomKey(ctx);
		if (!user) {
			return;
		}
		const name = await this.requireKeyName(ctx);
		if (!name) {
			return;
		}

		try {
			sendJson(ctx.res, 200, { name, key: await rotateCustomKey(user.sub, name) });
		}
		catch (ex) {
			this.sendCustomKeyError(ctx, ex, 'rotate');
		}
	}

	/** POST /api/keys/custom/delete：删除指定名称的自定义密钥 */
	public async deleteCustom(ctx: IContext) {
		const user = await this.guardCustomKey(ctx);
		if (!user) {
			return;
		}
		const name = await this.requireKeyName(ctx);
		if (!name) {
			return;
		}

		try {
			await deleteCustomKey(user.sub, name);
			sendJson(ctx.res, 200, { name });
		}
		catch (ex) {
			this.sendCustomKeyError(ctx, ex, 'delete');
		}
	}

	/** POST /api/token/rotate */
	public async rotate(ctx: IContext) {
		const user = requireUser(ctx);
		if (!user) {
			return;
		}
		ctx.res.setHeader('Cache-Control', 'no-store');

		// 轮换会让旧密钥立即失效、打断用户所有已配置的客户端，
		// 因此除了 SameSite=Lax 之外再确认请求来源；浏览器同源 POST 会带
		// Sec-Fetch-Site: same-origin，正常前端调用不受影响
		if (!isSameOriginRequest(ctx)) {
			ctx.logger.warn('rejected cross-site rotate request');
			sendJson(ctx.res, 403, { error: 'cross_site_request_blocked' });
			return;
		}

		const status = await isEligible(user.sub);
		if (status === 'unavailable') {
			sendJson(ctx.res, 503, { error: 'verification_unavailable' });
			return;
		}
		if (status !== 'eligible') {
			sendJson(ctx.res, 403, { error: 'not_eligible' });
			return;
		}

		try {
			const token = await rotateUserKey(user.sub);
			sendJson(ctx.res, 200, { token });
		}
		catch (ex) {
			if (ex instanceof RotateIncompleteError) {
				// 新 Key 已经可用，旧 Key 清理不完整
				sendJson(ctx.res, 502, { error: 'rotate_incomplete', token: ex.token });
				return;
			}
			if (ex instanceof LockTimeoutError) {
				sendJson(ctx.res, 409, { error: 'busy' });
				return;
			}
			ctx.logger.error('rotate failed', ex);
			sendJson(ctx.res, 502, { error: 'cpa_unavailable' });
		}
	}
}

const portal = new Portal();
export default portal;
