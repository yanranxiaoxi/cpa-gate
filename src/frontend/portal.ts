import type { CustomKey, DeniedInfo, PortalData, ProtocolEndpoint } from './types';
import { CUSTOM_KEY_NAME_MAX_LENGTH, CUSTOM_KEY_NAME_RE } from '../shared/key-rules';
import { getSiteTitle, loadPortal } from './api';
import { closeModal, openLoginModal, openModal } from './auth';
import { t } from './i18n';
import { ApiError } from './types';
import { copyText, el, toast } from './ui';
import { usageSection } from './usage';

export interface PortalHandlers {
	/** 轮换后重新加载页面数据 */
	onRotate: () => Promise<void>;
	/** 创建自定义密钥；成功时返回新密钥（供弹窗展示），失败返回 null */
	onCreateCustom: (name: string) => Promise<CustomKey | null>;
	/** 轮换指定名称的自定义密钥；成功时返回新密钥，失败返回 null */
	onRotateCustom: (name: string) => Promise<CustomKey | null>;
	/** 删除指定名称的自定义密钥 */
	onDeleteCustom: (name: string) => Promise<void>;
}

/** 「完整 URL」开关的 localStorage 键 */
const FULL_URL_KEY = 'cpa-full-url';

/** 「KeyCordon 隐私保护」开关的 localStorage 键 */
const KEYCORDON_KEY = 'cpa-keycordon';

/**
 * 是否展示完整接口地址
 *
 * 关闭（默认）：显示客户端环境变量该填的基址，如 `https://cpa.example.com/v1`
 * 打开：显示可直接调用的完整接口地址，如 `https://cpa.example.com/v1/chat/completions`
 */
let showFullUrl = readFullUrlPreference();

/**
 * 是否把调用地址切换到 KeyCordon
 *
 * `null` 表示用户从未选择过，此时采用服务端下发的 `defaultOn`；
 * 一旦用户手动切换过，就以 localStorage 为准（环境变量只作首次默认值）。
 */
let useKeycordon: boolean | null = readKeycordonPreference();

/** 安全读取开关偏好（隐私模式下 localStorage 可能抛错） */
function readFullUrlPreference(): boolean {
	try {
		return localStorage.getItem(FULL_URL_KEY) === '1';
	}
	catch {
		return false;
	}
}

/** 持久化开关偏好 */
function saveFullUrlPreference(value: boolean): void {
	try {
		localStorage.setItem(FULL_URL_KEY, value ? '1' : '0');
	}
	catch {
		// 忽略
	}
}

/** 按当前开关状态选择要显示的地址 */
function currentUrl(base: string, full: string): string {
	return showFullUrl ? full : base;
}

/** 安全读取 KeyCordon 开关偏好；`null` 表示用户从未选择过 */
function readKeycordonPreference(): boolean | null {
	try {
		const raw = localStorage.getItem(KEYCORDON_KEY);
		return raw === '1' ? true : raw === '0' ? false : null;
	}
	catch {
		return null;
	}
}

/** 持久化 KeyCordon 开关偏好 */
function saveKeycordonPreference(value: boolean): void {
	try {
		localStorage.setItem(KEYCORDON_KEY, value ? '1' : '0');
	}
	catch {
		// 忽略
	}
}

/**
 * 定下本次渲染使用的 KeyCordon 开关状态
 *
 * 强制模式下恒为开启且忽略 localStorage：页面此时只提供 KeyCordon 地址，
 * 一个关掉的开关会把用户指向一个按设计不该展示的地址。
 * 其余情况：用户从未选择过时采用服务端下发的 `defaultOn`；
 * 服务端未启用集成时恒为关闭。
 */
function resolveKeycordon(data: PortalData): boolean {
	if (!data.keycordon) {
		useKeycordon = false;
		return false;
	}
	if (isKeycordonForced(data)) {
		useKeycordon = true;
		return true;
	}
	if (useKeycordon === null) {
		useKeycordon = data.keycordon.defaultOn === true;
	}
	return useKeycordon;
}

/** 服务端是否强制把开关固定为开启 */
function isKeycordonForced(data: PortalData): boolean {
	return data.keycordon?.defaultOn === 'force';
}

/**
 * 生成一个可切换显示形态的 URL 元素
 *
 * 四个 `data-*` 保存「直连 / KeyCordon」×「基址 / 完整路径」的全部组合，
 * 切换开关时只改文本、不重建 DOM；复制按钮在点击时读取当前文本，
 * 因此复制的就是屏幕上看到的地址。
 *
 * `KEYCORDON_DEFAULT_ON=force` 时服务端不下发直连地址，传进来的 `base` / `full`
 * 为 `undefined`：此时整个属性都不写，别让内网地址留在 DOM 里被开发者工具看见。
 *
 * @param base - 直连的基址
 * @param full - 直连的完整接口地址
 * @param className - 附加到 `code` 元素上的样式类
 * @param alt - KeyCordon 对应的同一协议地址；未启用集成时省略
 */
function urlCode(base: string | undefined, full: string | undefined, className: string, alt?: ProtocolEndpoint): HTMLElement {
	const attrs: Record<string, string> = { class: `${className} mono url-value` };
	if (base) {
		attrs['data-base'] = base;
	}
	if (full) {
		attrs['data-full'] = full;
	}
	if (alt) {
		attrs['data-kc-base'] = alt.base;
		attrs['data-kc-full'] = alt.full;
	}
	const initial = showFullUrl ? (full ?? alt?.full ?? '') : (base ?? alt?.base ?? '');
	return el('code', attrs, [initial]);
}

/** 一个地址元素在「两个开关」下的最终文本；缺少必要数据时返回 null */
function resolveUrlText(node: HTMLElement, kc: boolean): string | null {
	const { base, full, kcBase, kcFull } = node.dataset;
	// force 模式下服务端不下发直连地址，此时无论如何都只能给 KeyCordon 的
	const useKc = kc || !base;
	const chosenBase = useKc ? (kcBase ?? base) : base;
	const chosenFull = useKc ? (kcFull ?? full) : full;
	if (!chosenBase || !chosenFull) {
		return null;
	}
	return currentUrl(chosenBase, chosenFull);
}

/** 就地刷新所有 URL 元素与快速配置链接 */
function applyUrls(): void {
	const kc = useKeycordon === true;
	for (const node of document.querySelectorAll<HTMLElement>('.url-value')) {
		const text = resolveUrlText(node, kc);
		if (text !== null) {
			node.textContent = text;
		}
	}
	applyQuickConfigHrefs(kc);
}

/** 「完整 URL」开关 */
function fullUrlSwitch(): HTMLElement {
	const input = el('input', { class: 'switch-input', type: 'checkbox' }) as HTMLInputElement;
	input.checked = showFullUrl;
	input.addEventListener('change', () => {
		showFullUrl = input.checked;
		saveFullUrlPreference(showFullUrl);
		applyUrls();
	});
	return el('label', { class: 'switch', title: t('fullUrlHint') }, [
		input,
		el('span', { class: 'switch-track' }),
		el('span', { class: 'switch-text' }, [t('fullUrlToggle')]),
	]);
}

/**
 * 「KeyCordon 隐私保护」开关（仅在后端下发 keycordon 字段时渲染）
 *
 * 强制模式下仍然渲染，但只读：不带 change 监听、`disabled` 让浏览器拒绝
 * 键盘与指针操作，样式上加 `.switch-locked` 让「不可操作」看得出来。
 */
function keycordonSwitch(data: PortalData): HTMLElement {
	const forced = isKeycordonForced(data);
	const input = el('input', { class: 'switch-input', type: 'checkbox' }) as HTMLInputElement;
	input.checked = forced || useKeycordon === true;
	if (forced) {
		input.disabled = true;
		input.setAttribute('aria-readonly', 'true');
	}
	else {
		input.addEventListener('change', () => {
			useKeycordon = input.checked;
			saveKeycordonPreference(useKeycordon);
			applyUrls();
		});
	}
	const attrs: Record<string, string> = {
		class: forced ? 'switch switch-locked' : 'switch',
		title: t(forced ? 'keycordonForcedHint' : 'keycordonHint'),
	};
	return el('label', attrs, [
		input,
		el('span', { class: 'switch-track' }),
		el('span', { class: 'switch-text' }, [t('keycordonToggle')]),
	]);
}

/** 复制按钮：点击时读取目标元素当前文本，跟随开关状态 */
function copyUrlButton(node: HTMLElement): HTMLButtonElement {
	return attachCopy('btn small ghost', () => node.textContent ?? '');
}

/** 复制按钮：成功后 toast 提示 */
function copyButton(value: string): HTMLButtonElement {
	return attachCopy('btn small ghost', () => value);
}

/**
 * 弹窗内的复制按钮
 *
 * 弹窗里的按钮统一用 `.modal-action`（更宽的内边距、被拉伸到弹框宽度），
 * 直接复用列表里的 `small` 小按钮会明显矮一截。
 */
function copyModalButton(value: string): HTMLButtonElement {
	return attachCopy('btn ghost modal-action', () => value);
}

/** 复制按钮的共同实现：样式由调用方给，取值时机由 `read` 决定 */
function attachCopy(className: string, read: () => string): HTMLButtonElement {
	const button = el('button', { class: className, type: 'button' }, [t('copy')]);
	button.addEventListener('click', async () => {
		const ok = await copyText(read());
		toast(ok ? t('copied') : t('copyFailed'), ok ? 'success' : 'error');
	});
	return button;
}

/**
 * 用户 ID（UUID）展示块
 *
 * 失去资格或登录被拒时，用户需要把自己的 ID 交给管理员加入 ALLOWED_USERS，
 * 因此单独展示并支持复制。
 */
function userIdBlock(userId: string, username?: string): HTMLElement {
	const wrapper = el('div', { class: 'user-id-block' });
	wrapper.append(el('div', { class: 'user-id-label' }, [t('userIdLabel')]));
	const row = el('div', { class: 'user-id-row' });
	row.append(el('code', { class: 'user-id-value mono' }, [userId]), copyButton(userId));
	wrapper.append(row);
	if (username) {
		wrapper.append(el('p', { class: 'user-id-hint dim' }, [t('usernameLabel', { name: username })]));
	}
	wrapper.append(el('p', { class: 'user-id-hint dim' }, [t('userIdHint')]));
	return wrapper;
}

/**
 * 模型标签：点击即复制模型名
 *
 * 用 button 而不是 span，键盘可聚焦、可回车触发；视觉上保持胶囊样式。
 */
function modelChip(model: string): HTMLButtonElement {
	const chip = el('button', {
		'class': 'model-chip mono',
		'type': 'button',
		'title': t('copyModel'),
		'aria-label': t('copyModelAria', { name: model }),
	}, [model]);
	chip.addEventListener('click', async () => {
		const ok = await copyText(model);
		toast(ok ? t('copiedModel', { name: model }) : t('copyFailed'), ok ? 'success' : 'error');
	});
	return chip;
}

/** 一项兼容地址：协议名 + 用途 + 值 + 复制 */
function endpointRow(label: string, hint: string, base: string, full: string, alt?: ProtocolEndpoint): HTMLElement {
	const row = el('div', { class: 'endpoint-item' });
	const meta = el('div', { class: 'endpoint-meta' });
	meta.append(
		el('span', { class: 'endpoint-name' }, [label]),
		el('span', { class: 'endpoint-hint dim mono' }, [hint]),
	);
	const code = urlCode(base, full, 'endpoint-value', alt);
	row.append(meta, code, copyUrlButton(code));
	return row;
}

/**
 * API 密钥值：默认呈毛玻璃模糊态，悬停 / 聚焦 / 点击后清晰显示
 *
 * 模糊作用在内层文字节点上，而不是用一层不透明遮罩盖住：
 * 前者能看出「这里有字，但被模糊了」，后者只会显示成一条空白。
 *
 * 遮挡期间额外设 `user-select: none`，避免用全选把明文复制出来；
 * 复制按钮读的是原始字符串（`copyButton(data.token)`），与是否可见无关。
 *
 * 触屏没有 hover，用点击切换；键盘用 Enter / 空格，与按钮的习惯一致。
 */
function secretValue(value: string): HTMLElement {
	const code = el('code', { class: 'portal-value mono secret-value', tabindex: '0' }, [
		el('span', { class: 'secret-text' }, [value]),
	]);

	const toggle = () => code.classList.toggle('is-revealed');
	code.addEventListener('click', toggle);
	code.addEventListener('keydown', (ev) => {
		if (ev.key === 'Enter' || ev.key === ' ') {
			ev.preventDefault();
			toggle();
		}
	});
	return code;
}

/** 一项信息：标签 + 值 + 操作按钮（可选协议提示与右侧控件） */
function section(
	label: string,
	value: HTMLElement,
	actions: HTMLButtonElement[],
	hint?: string,
	headExtra?: HTMLElement,
): HTMLElement {
	const wrapper = el('div', { class: 'portal-section' });
	const head = el('div', { class: 'portal-label' }, [label]);
	if (hint) {
		head.append(el('span', { class: 'portal-hint mono' }, [hint]));
	}
	if (headExtra) {
		head.append(el('span', { class: 'portal-label-extra' }, [headExtra]));
	}
	const row = el('div', { class: 'portal-row' });
	row.append(value, ...actions);
	wrapper.append(head, row);
	return wrapper;
}

/** 调用地址区块：主地址 + 两个开关 + 其它兼容地址 */
function callSection(data: PortalData): HTMLElement {
	const kc = data.keycordon?.endpoints;
	const wrapper = el('div', { class: 'portal-section' });

	// 两个开关放在同一容器里，窄屏时整组换到独立一行
	const switches = el('div', { class: 'portal-label-extra switch-group' });
	if (data.keycordon) {
		switches.append(keycordonSwitch(data));
	}
	switches.append(fullUrlSwitch());

	const head = el('div', { class: 'portal-label' }, [
		t('callUrl'),
		el('span', { class: 'portal-hint mono' }, ['OPENAI_BASE_URL']),
		switches,
	]);

	const row = el('div', { class: 'portal-row' });
	const code = urlCode(
		data.callUrl,
		data.endpoints?.openai.full ?? data.callUrl,
		'portal-value',
		kc?.openai,
	);
	row.append(code, copyUrlButton(code));
	wrapper.append(head, row);

	// 直连地址在 force 下不下发，此时也没有「其它协议」可列
	if (data.endpoints) {
		// 主地址是 OpenAI 兼容入口；下方补充 Claude Code 与 Gemini CLI 需要的其它前缀
		const extras = el('div', { class: 'endpoint-list' });
		extras.append(el('div', { class: 'endpoint-list-label' }, [t('otherEndpoints')]));
		extras.append(
			endpointRow(t('endpointAnthropic'), 'ANTHROPIC_BASE_URL', data.endpoints.anthropic.base, data.endpoints.anthropic.full, kc?.anthropic),
			endpointRow(t('endpointGemini'), 'GOOGLE_GEMINI_BASE_URL', data.endpoints.gemini.base, data.endpoints.gemini.full, kc?.gemini),
		);
		wrapper.append(extras);
	}
	else if (kc) {
		// 同理，只是地址来自 KeyCordon
		const extras = el('div', { class: 'endpoint-list' });
		extras.append(el('div', { class: 'endpoint-list-label' }, [t('otherEndpoints')]));
		extras.append(
			endpointRow(t('endpointAnthropic'), 'ANTHROPIC_BASE_URL', kc.anthropic.base, kc.anthropic.full),
			endpointRow(t('endpointGemini'), 'GOOGLE_GEMINI_BASE_URL', kc.gemini.base, kc.gemini.full),
		);
		wrapper.append(extras);
	}
	return wrapper;
}

/**
 * 从 API 基址解析提供商标识符（用于客户端配置 ID）
 * 规则：取 host / hostname 并将非字母数字字符替换为连字符，如 https://ai-chat.sandstack.org -> ai-chat-sandstack-org
 */
export function parseProviderIdFromBaseUrl(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		const source = parsed.hostname || parsed.host;
		const id = source.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
		return id || 'cpa-gate';
	}
	catch {
		const cleaned = rawUrl.replace(/^https?:\/\//i, '').split('/')[0];
		const id = cleaned.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
		return id || 'cpa-gate';
	}
}

/**
 * 工具辅助：将字符串以 UTF-8 编码为 URL-Safe Base64（+ 转 _，/ 转 -）
 */
function utf8ToBase64(text: string, urlSafe = false): string {
	const bytes = new TextEncoder().encode(text);
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	const base64 = btoa(binary);
	return urlSafe ? base64.replace(/\+/g, '_').replace(/\//g, '-') : base64;
}

/**
 * 分解调用地址，拆出 origin (apiHost) 与 pathname (apiPath)
 */
function splitHostAndPath(callUrl: string): { apiHost: string; apiPath: string } {
	try {
		const parsed = new URL(callUrl);
		return {
			apiHost: parsed.origin,
			apiPath: parsed.pathname || '/v1',
		};
	}
	catch {
		const match = callUrl.match(/^(https?:\/\/[^/]+)(\/.*)?$/i);
		if (match) {
			return { apiHost: match[1], apiPath: match[2] || '/v1' };
		}
		return { apiHost: callUrl, apiPath: '/v1' };
	}
}

/**
 * 构建 Cherry Studio 一键导入 Deep Link
 * 协议格式：cherrystudio://providers/api-keys?v=1&data={urlSafeBase64(json)}
 */
export function buildCherryStudioUrl(params: {
	id: string;
	name: string;
	baseUrl: string;
	apiKey: string;
}): string {
	const config = {
		id: params.id,
		name: params.name,
		baseUrl: params.baseUrl,
		apiKey: params.apiKey,
		type: 'openai',
	};
	const base64 = utf8ToBase64(JSON.stringify(config), true);
	return `cherrystudio://providers/api-keys?v=1&data=${base64}`;
}

/**
 * 构建 Chatbox 一键导入 Deep Link
 * 协议格式：chatbox://provider/import?config={base64(json)}
 */
export function buildChatboxUrl(params: {
	id: string;
	name: string;
	callUrl: string;
	apiKey: string;
}): string {
	const { apiHost, apiPath } = splitHostAndPath(params.callUrl);
	const config = {
		isCustom: true,
		id: params.id,
		name: params.name,
		type: 'openai',
		settings: {
			apiHost,
			apiPath,
			apiKey: params.apiKey,
		},
	};
	const base64 = utf8ToBase64(JSON.stringify(config), false);
	return `chatbox://provider/import?config=${encodeURIComponent(base64)}`;
}

/**
 * 构建 OpenCat (iOS / macOS) 一键导入 Deep Link
 * 协议格式：opencat://team/join?domain={url}&token={key}
 */
export function buildOpenCatUrl(params: {
	baseUrl: string;
	apiKey: string;
}): string {
	return `opencat://team/join?domain=${encodeURIComponent(params.baseUrl)}&token=${encodeURIComponent(params.apiKey)}`;
}

/** 快速配置区块（一键导入 Cherry Studio、Chatbox、OpenCat 等客户端） */
function quickConfigSection(data: PortalData): HTMLElement {
	const wrapper = el('div', { class: 'portal-section' });
	const head = el('div', { class: 'portal-label' }, [t('quickConfig')]);
	const row = el('div', { class: 'portal-row quick-config-row' });

	const siteName = getSiteTitle();
	const apiKey = data.token ?? '';
	const kcBase = data.keycordon?.callUrl;
	// force 下服务端不下发 callUrl，此时直连基址回退到 keycordon；两者都没有则整块不渲染
	const base = data.callUrl ?? kcBase;
	if (!base) {
		return wrapper;
	}

	// 提供商标识符取自域名，两组地址必须各算一次（域名不同 → 客户端里是两个独立条目）
	const providerId = parseProviderIdFromBaseUrl(data.endpoints?.anthropic.base ?? base);
	const kcProviderId = kcBase ? parseProviderIdFromBaseUrl(kcBase) : '';

	const tools = [
		{
			name: 'Cherry Studio',
			url: buildCherryStudioUrl({ id: providerId, name: siteName, baseUrl: base, apiKey }),
			urlKc: kcBase
				? buildCherryStudioUrl({ id: kcProviderId, name: siteName, baseUrl: kcBase, apiKey })
				: '',
			hint: t('cherryStudioHint'),
		},
		{
			name: 'Chatbox',
			url: buildChatboxUrl({ id: providerId, name: siteName, callUrl: base, apiKey }),
			urlKc: kcBase
				? buildChatboxUrl({ id: kcProviderId, name: siteName, callUrl: kcBase, apiKey })
				: '',
			hint: t('chatboxHint'),
		},
		{
			name: 'OpenCat',
			url: buildOpenCatUrl({ baseUrl: base, apiKey }),
			urlKc: kcBase ? buildOpenCatUrl({ baseUrl: kcBase, apiKey }) : '',
			hint: t('openCatHint'),
		},
	];

	for (const tool of tools) {
		const btn = el('a', {
			'class': 'btn small ghost quick-config-btn',
			'href': tool.url,
			'data-href': tool.url,
			'data-href-kc': tool.urlKc,
			'target': '_blank',
			'rel': 'noopener noreferrer',
			'title': tool.hint,
			'aria-label': tool.hint,
		}, [tool.name]);
		row.append(btn);
	}

	wrapper.append(head, row);
	return wrapper;
}

/** 切换快速配置链接；未提供 KeyCordon 版本时保持直连 */
function applyQuickConfigHrefs(kc: boolean): void {
	for (const link of document.querySelectorAll<HTMLAnchorElement>('a[data-href]')) {
		const { href, hrefKc } = link.dataset;
		link.href = kc && hrefKc ? hrefKc : href ?? link.href;
	}
}

/** 自定义密钥区块的折叠状态存储键 */
const CUSTOM_COLLAPSED_KEY = 'cpa-custom-keys-collapsed';

/** 读取折叠状态；默认展开 */
function readCustomCollapsed(): boolean {
	try {
		return localStorage.getItem(CUSTOM_COLLAPSED_KEY) === '1';
	}
	catch {
		return false;
	}
}

/** 保存折叠状态 */
function saveCustomCollapsed(collapsed: boolean): void {
	try {
		localStorage.setItem(CUSTOM_COLLAPSED_KEY, collapsed ? '1' : '0');
	}
	catch {
		// 忽略
	}
}

/**
 * 一行自定义密钥：名称 + 密钥尾缀 + 复制/轮换/删除
 *
 * 密钥只展示末尾 8 位：完整密钥比主密钥还长，列表里全部展开
 * 既占地方又没有意义；需要完整值时点「复制」即可。
 */
function customKeyRow(
	entry: CustomKey,
	handlers: PortalHandlers,
): HTMLElement {
	const row = el('div', { class: 'custom-key-row' });
	const name = el('code', { class: 'custom-key-name mono' }, [entry.name]);
	// 尾缀同样用等宽字体，但不做模糊：它不显示敏感信息
	const suffix = el('code', { class: 'custom-key-suffix mono', title: t('customKeySuffixHint') }, [
		`…${entry.key.slice(-8)}`,
	]);

	const remove = el('button', { class: 'btn small ghost danger', type: 'button' }, [t('delete')]);
	remove.addEventListener('click', () => {
		confirmAction({
			trigger: remove,
			text: t('customKeyDeleteConfirm', { name: entry.name }),
			confirmLabel: t('delete'),
			onConfirm: () => handlers.onDeleteCustom(entry.name),
		});
	});

	const rotate = el('button', { class: 'btn small ghost', type: 'button' }, [t('rotate')]);
	rotate.addEventListener('click', () => {
		confirmAction({
			trigger: rotate,
			text: t('customKeyRotateConfirm', { name: entry.name }),
			confirmLabel: t('rotate'),
			onConfirm: async () => {
				const rotated = await handlers.onRotateCustom(entry.name);
				// 轮换后直接把新值摆出来：旧值已失效，用户此刻正需要它
				if (rotated) {
					showCustomKeyModal(rotate, rotated);
				}
			},
		});
	});

	// 三个按钮单独成组，靠右对齐；窄屏换行时整组另起一行并靠左
	const actions = el('div', { class: 'custom-key-actions' }, [copyButton(entry.key), rotate, remove]);

	row.append(name, suffix, actions);
	return row;
}

/**
 * 创建/轮换后展示完整密钥的内容
 *
 * 列表只保留尾缀，但复制按钮读的是原始密钥，因此完整值随时可以再取一次。
 * 这里把新密钥摆出来只是为了省去「再去列表里找那一行」这一步。
 */
function customKeyRevealNodes(entry: CustomKey, rotated = false): HTMLElement[] {
	const done = el('button', { class: 'btn primary modal-action', type: 'button' }, [t('done')]);
	done.addEventListener('click', () => closeModal());
	return [
		el('p', { class: 'modal-text' }, [
			t(rotated ? 'customKeyRotatedTitle' : 'customKeyCreatedTitle', { name: entry.name }),
		]),
		el('code', { class: 'modal-key mono' }, [entry.key]),
		el('p', { class: 'modal-hint dim' }, [t('customKeyCreatedHint')]),
		copyModalButton(entry.key),
		done,
	];
}

/** 弹出展示完整密钥的窗口（轮换后使用） */
function showCustomKeyModal(trigger: HTMLElement, entry: CustomKey): void {
	const nodes = customKeyRevealNodes(entry, true);
	openModal(trigger, 'rotate', nodes, nodes.find(n => n instanceof HTMLButtonElement && n.classList.contains('primary')));
}

/**
 * 弹出「创建自定义密钥」窗口
 *
 * 分两步，在同一个弹窗内换内容：先填名称，创建成功后原地换成密钥内容。
 * 名称规则与后端一致（大小写字母/数字/中划线，字母开头，不以中划线结尾，≤ 32）；
 * 前端校验只为及时反馈，服务端仍会重新校验。
 */
function openCreateCustomKeyModal(trigger: HTMLElement, handlers: PortalHandlers): void {
	const step = el('div', { class: 'modal-step' });
	const error = el('p', { class: 'custom-key-error dim' });

	const input = el('input', {
		'class': 'text-input mono',
		'type': 'text',
		'placeholder': t('customKeyNamePlaceholder'),
		'maxlength': String(CUSTOM_KEY_NAME_MAX_LENGTH),
		'aria-label': t('customKeyNameLabel'),
	}) as HTMLInputElement;
	const cancel = el('button', { class: 'btn ghost modal-action', type: 'button' }, [t('cancel')]);
	const submit = el('button', { class: 'btn primary modal-action', type: 'button' }, [t('customKeyCreate')]);

	const run = async () => {
		const name = input.value.trim();
		error.textContent = '';
		if (!CUSTOM_KEY_NAME_RE.test(name)) {
			error.textContent = t('customKeyNameInvalid');
			input.focus();
			return;
		}
		// 提交期间禁用，避免连点产生同名请求（服务端仍会判重）
		submit.disabled = true;
		input.disabled = true;
		const created = await handlers.onCreateCustom(name);
		if (created) {
			// 创建成功：同一个弹窗内换成密钥内容
			step.replaceChildren(...customKeyRevealNodes(created));
			return;
		}
		submit.disabled = false;
		input.disabled = false;
	};

	cancel.addEventListener('click', () => closeModal());
	submit.addEventListener('click', () => void run());
	input.addEventListener('keydown', (ev) => {
		if (ev.key === 'Enter') {
			ev.preventDefault();
			void run();
		}
	});

	step.append(
		el('p', { class: 'modal-text' }, [t('customKeyCreateTitle')]),
		input,
		error,
		cancel,
		submit,
	);
	openModal(trigger, 'rotate', [step], input);
}

/**
 * 自定义密钥区块
 *
 * 「创建」按钮在标题右侧，与折叠按钮同排；列表整体包在一个框里。
 * 折叠时只隐藏那个框，创建按钮仍在——它是功能入口。
 */
function customKeysSection(data: PortalData, handlers: PortalHandlers): HTMLElement {
	const wrapper = el('div', { class: 'portal-section custom-keys' });
	const head = el('div', { class: 'portal-label' }, [t('customKeys')]);
	const count = el('span', { class: 'portal-hint mono' }, [String(data.customKeys.length)]);

	const create = el('button', { class: 'btn small ghost', type: 'button' }, [t('customKeyCreate')]);
	create.addEventListener('click', () => openCreateCustomKeyModal(create, handlers));

	const toggle = el('button', { class: 'collapse-toggle', type: 'button' }) as HTMLButtonElement;
	head.append(count, el('span', { class: 'portal-label-extra' }, [create, toggle]));
	wrapper.append(head);

	const bodyWrapper = el('div', { class: 'custom-keys-body' });
	const list = el('div', { class: 'custom-key-list' });
	if (data.customKeys.length) {
		for (const entry of data.customKeys) {
			list.append(customKeyRow(entry, handlers));
		}
	}
	else {
		list.append(el('p', { class: 'notice-text dim' }, [t('customKeysEmpty')]));
	}
	bodyWrapper.append(list);
	wrapper.append(bodyWrapper);

	/** 折叠状态的唯一渲染入口：列表可见性、按钮文案与 aria 都在这里同步 */
	const applyCollapsed = (collapsed: boolean) => {
		bodyWrapper.hidden = collapsed;
		toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
		toggle.replaceChildren(
			el('span', { class: 'collapse-chevron' }, [collapsed ? '\u25B8' : '\u25BE']),
			el('span', {}, [t(collapsed ? 'expand' : 'collapse')]),
		);
	};
	applyCollapsed(readCustomCollapsed());

	toggle.addEventListener('click', () => {
		const next = !bodyWrapper.hidden;
		applyCollapsed(next);
		saveCustomCollapsed(next);
	});

	return wrapper;
}

/**
 * 一个确认弹窗
 *
 * 轮换与删除都需要一次确认（都会让已配置的客户端立即失效），
 * 因此把文案、按钮文案与回调都作为参数。
 *
 * `openModal` 的 kind 只用于「登录态变化时自动关闭」，这类确认框不关心登录态，
 * 统一传 `'rotate'`；不让调用方各自传，避免同一个值写得到处都是。
 */
function confirmAction(options: {
	trigger: HTMLElement;
	text: string;
	confirmLabel: string;
	onConfirm: () => Promise<void>;
}): void {
	const text = el('p', { class: 'modal-text' }, [options.text]);
	const cancel = el('button', { class: 'btn ghost modal-action', type: 'button' }, [t('cancel')]);
	const confirm = el('button', { class: 'btn primary modal-action', type: 'button' }, [options.confirmLabel]);

	cancel.addEventListener('click', () => closeModal());
	confirm.addEventListener('click', async () => {
		confirm.disabled = true;
		cancel.disabled = true;
		closeModal(false);
		await options.onConfirm();
	});

	openModal(options.trigger, 'rotate', [text, cancel, confirm], cancel);
}

/**
 * 把卡片切换为居中提示布局
 *
 * 提示态没有 .portal-section 撑开上下留白，必须换成四边等距的 notice-card，
 * 否则 .portal-card 的 `6px 18px` 会让上下比左右窄，按钮也会贴着下边沿。
 */
function renderNotice(card: HTMLElement, children: HTMLElement[]): void {
	card.classList.add('notice-card');
	card.append(...children);
}

/** 已登录用户的页面卡片 */
export function renderPortal(container: HTMLElement, data: PortalData, handlers: PortalHandlers): void {
	const card = el('section', { class: 'card portal-card' });

	if (!data.eligible) {
		renderNotice(card, [
			el('h2', { class: 'notice-title' }, [t('notEligibleTitle')]),
			el('p', { class: 'notice-text dim' }, [t('notEligibleText')]),
			userIdBlock(data.userId),
			el('a', { class: 'btn ghost', href: '/api/auth/logout' }, [t('logout')]),
		]);
		container.replaceChildren(card);
		return;
	}

	if (!data.token) {
		const message = data.tokenError === 'verification_unavailable'
			? t('verificationUnavailable')
			: t('tokenUnavailable');
		const retry = el('button', { class: 'btn primary', type: 'button' }, [t('retry')]);
		retry.addEventListener('click', () => {
			void load(container, handlers);
		});
		renderNotice(card, [el('p', { class: 'notice-text dim' }, [message]), retry]);
		container.replaceChildren(card);
		return;
	}

	const rotate = el('button', { class: 'btn small ghost', type: 'button' }, [t('rotate')]);
	rotate.addEventListener('click', () => {
		confirmAction({
			trigger: rotate,
			text: t('rotateConfirm'),
			confirmLabel: t('rotate'),
			onConfirm: () => handlers.onRotate(),
		});
	});

	// 先定下开关状态，再构建节点：开关的初始勾选状态依赖它
	resolveKeycordon(data);

	card.append(
		callSection(data),
		section(t('personalToken'), secretValue(data.token), [copyButton(data.token), rotate]),
		customKeysSection(data, handlers),
		...(data.metering ? [usageSection()] : []),
		quickConfigSection(data),
	);

	const modelSection = el('div', { class: 'portal-section' });
	modelSection.append(el('div', { class: 'portal-label' }, [t('models')]));
	if (data.models.length) {
		const list = el('div', { class: 'model-list' });
		for (const model of data.models) {
			list.append(modelChip(model));
		}
		modelSection.append(list);
	}
	else {
		modelSection.append(el('p', { class: 'notice-text dim' }, [
			data.modelsUnavailable ? t('modelsUnavailable') : t('modelsEmpty'),
		]));
	}
	card.append(modelSection);

	container.replaceChildren(card);

	// 必须在节点入树之后：querySelectorAll 看不到游离节点
	applyUrls();
}

/** 加载中 */
export function renderPortalLoading(container: HTMLElement): void {
	const card = el('section', { class: 'card portal-card' });
	renderNotice(card, [el('p', { class: 'notice-text dim' }, [t('loading')])]);
	container.replaceChildren(card);
}

/** 未登录：登录引导卡片 */
export function renderGuest(container: HTMLElement, providerName: string): void {
	const card = el('section', { class: 'card portal-card' });
	const login = el('button', { class: 'btn primary', type: 'button' }, [t('login')]);
	login.addEventListener('click', () => openLoginModal(login, providerName));
	renderNotice(card, [
		el('h2', { class: 'notice-title' }, [t('loginRequired')]),
		el('p', { class: 'notice-text dim' }, [t('loginHint')]),
		login,
	]);
	container.replaceChildren(card);
}

/**
 * 登录被拒：说明原因并展示用户自己的 UUID
 *
 * 未登录用户没有会话，无法从 /api/portal 取到 ID，服务端会在回调失败时
 * 用短期签名 Cookie 暂存身份，由 /api/auth/status 读一次后作废。
 */
export function renderDenied(container: HTMLElement, info: DeniedInfo): void {
	const card = el('section', { class: 'card portal-card' });
	const message = info.reason === 'unavailable' ? t('loginDeniedUnavailable') : t('loginDeniedGroup');
	const retry = el('button', { class: 'btn primary', type: 'button' }, [t('retryLogin')]);
	retry.addEventListener('click', () => {
		window.location.href = '/api/auth/login';
	});
	renderNotice(card, [
		el('h2', { class: 'notice-title' }, [t('loginDeniedTitle')]),
		el('p', { class: 'notice-text dim' }, [message]),
		userIdBlock(info.userId, info.username),
		retry,
	]);
	container.replaceChildren(card);
}

/** 请求失败：错误信息 + 重试 */
export function renderPortalError(container: HTMLElement, message: string, onRetry: () => void): void {
	const card = el('section', { class: 'card portal-card' });
	const retry = el('button', { class: 'btn primary', type: 'button' }, [t('retry')]);
	retry.addEventListener('click', onRetry);
	renderNotice(card, [el('p', { class: 'notice-text dim' }, [message]), retry]);
	container.replaceChildren(card);
}

/** 加载并渲染（轮换后复用） */
export async function load(container: HTMLElement, handlers: PortalHandlers): Promise<void> {
	renderPortalLoading(container);
	try {
		const data = await loadPortal();
		renderPortal(container, data, handlers);
	}
	catch (ex) {
		if (ex instanceof ApiError && ex.status === 401) {
			// 会话过期：交给 main 的登录态订阅重新渲染登录引导
			return;
		}
		renderPortalError(container, t('loadFailed'), () => {
			void load(container, handlers);
		});
	}
}
