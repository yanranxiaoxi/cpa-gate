import type { IContext } from './interface';
import { Buffer } from 'node:buffer';

/** JSON 请求体的最大字节数：这些接口只收一个名称，给足余量即可 */
const MAX_BODY_BYTES = 8 * 1024;

/** 请求体读取失败的原因 */
export type BodyError = 'too_large' | 'invalid_json' | 'not_object';

/**
 * 读取 JSON 请求体
 *
 * 本项目框架从不解析请求体（`ctx.requestParams` 始终为空），因此这里自己读流。
 * 读取有上限：这些接口的合法载荷只有几十字节，无上限地 `readAll` 等于给
 * 攻击者一个廉价的内存放大器。
 *
 * 返回 `{ ok: true, value }` 或 `{ ok: false, error }`；不抛异常，便于调用方
 * 直接把错误码映射成 HTTP 状态。
 */
export async function readJsonBody(ctx: IContext): Promise<
	{ ok: true; value: Record<string, unknown> } | { ok: false; error: BodyError }
> {
	// 先看声明的长度：超大请求在读完之前就能拒绝，不必边读边攒
	const declared = Number(ctx.req.headers['content-length'] ?? 0);
	if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
		ctx.req.destroy();
		return { ok: false, error: 'too_large' };
	}

	let size = 0;
	const chunks: Buffer[] = [];

	for await (const chunk of ctx.req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buf.length;
		if (size > MAX_BODY_BYTES) {
			// 主动销毁连接，避免把剩余字节也读完
			ctx.req.destroy();
			return { ok: false, error: 'too_large' };
		}
		chunks.push(buf);
	}

	// 空请求体视为空对象：调用方按字段判断，不必区分「没传」与「传了 {}」
	const raw = Buffer.concat(chunks).toString('utf8').trim();
	if (!raw) {
		return { ok: true, value: {} };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	}
	catch {
		return { ok: false, error: 'invalid_json' };
	}

	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return { ok: false, error: 'not_object' };
	}
	return { ok: true, value: parsed as Record<string, unknown> };
}
