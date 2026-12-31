import type { UsageReport, UsageRow } from '../shared/usage';
import { sameOriginJson } from './api';
import { getLang, t } from './i18n';
import { el } from './ui';

function amount(row: UsageRow): string {
	if (!row.currency) {
		return row.unpriced ? '—' : '0';
	}
	const value = (row.cost_nano / 1e9).toLocaleString(getLang(), { minimumFractionDigits: 2, maximumFractionDigits: 9 });
	return `${value} ${row.currency}`;
}

function breakdown(title: string, rows: UsageRow[]) {
	const details = el('details', { class: 'usage-details' }, [el('summary', {}, [title])]);
	const scroll = el('div', { 'class': 'usage-scroll', 'tabindex': '0', 'role': 'region', 'aria-label': title });
	const table = el('table');
	const headers = [title, 'Tokens', t('usageRequests'), t('usageCost'), t('usageUnpriced'), t('usageFailed'), t('usageInput'), t('usageOutput'), t('usageRead'), t('usageWrite'), t('usageReasoning')];
	table.append(el('thead', {}, [el('tr', {}, headers.map(text => el('th', { scope: 'col' }, [text])))]));
	const body = el('tbody');
	const max = Math.max(1, ...rows.map(row => row.total));
	for (const row of rows) {
		const label = row.label.replace(/T(\d\d):00:00Z$/, ' $1:00');
		const bar = el('progress', { 'max': String(max), 'value': String(row.total), 'aria-hidden': 'true' });
		const values = [row.total, row.requests, amount(row), row.unpriced, row.failed, row.input, row.output, row.read, row.write, row.reasoning];
		body.append(el('tr', {}, [el('th', { scope: 'row' }, [label, bar]), ...values.map(value => el('td', {}, [typeof value === 'string' ? value : value.toLocaleString(getLang())]))]));
	}
	table.append(body);
	scroll.append(table);
	details.append(scroll);
	return details;
}

function renderUsage(output: HTMLElement, report: UsageReport) {
	const { totals, models, trend } = report;
	const sum = (field: Exclude<keyof UsageRow, 'label' | 'name' | 'currency' | 'cost_nano'>) => totals.reduce((n, row) => n + row[field], 0).toLocaleString(getLang());
	if (!totals.some(row => row.requests)) {
		output.replaceChildren(el('p', { class: 'dim' }, [t('usageEmpty')]));
		return;
	}
	const metric = (label: string, value: string) => el('div', {}, [el('span', { class: 'dim' }, [label]), el('strong', {}, [value])]);
	const costs = totals.filter(row => row.currency || !row.unpriced).map(amount);
	output.replaceChildren(
		el('div', { class: 'usage-metrics' }, [
			metric('Tokens', sum('total')),
			metric(t('usageRequests'), sum('requests')),
			metric(t('usageCost'), costs.join(' · ') || '—'),
		]),
		el('div', { class: 'usage-counts' }, [
			metric(t('usageInput'), sum('input')),
			metric(t('usageOutput'), sum('output')),
			metric(t('usageRead'), sum('read')),
			metric(t('usageWrite'), sum('write')),
			metric(t('usageReasoning'), sum('reasoning')),
			metric(t('usageFailed'), sum('failed')),
		]),
		el('p', { class: totals.some(row => row.unpriced) ? 'usage-warning' : 'dim' }, [`${t('usageUnpriced')}: ${sum('unpriced')} · ${t('usageNote')}`]),
		breakdown(t('usageModel'), models),
		breakdown(t('usageTrend'), trend),
	);
	if (report.limited) {
		output.append(el('p', { class: 'dim' }, [t('usageLimited')]));
	}
}

export function usageSection(): HTMLElement {
	const refresh = el('button', { type: 'button', class: 'btn small ghost' }, [t('usageRefresh')]);
	const period = el('select', { 'class': 'select', 'aria-label': t('usagePeriod') }, ['day', 'week', 'month', 'all'].map(value => el('option', { value }, [t(`usage_${value}`)])));
	period.value = 'week';
	const all = el('option', { value: '' }, [t('usageAllKeys')]);
	const key = el('select', { 'class': 'select', 'aria-label': t('usageAllKeys') }, [all]);
	const output = el('div', { 'aria-live': 'polite' });
	const section = el('section', { class: 'portal-section usage' }, [
		el('div', { class: 'portal-label' }, [t('usageTitle'), el('span', { class: 'portal-hint' }, ['UTC']), el('div', { class: 'portal-label-extra' }, [refresh])]),
		el('div', { class: 'usage-filters' }, [key, period]),
		output,
	]);
	async function update() {
		const selected = key.value;
		const query = new URLSearchParams({ period: period.value, key: selected });
		key.disabled = period.disabled = refresh.disabled = true;
		output.replaceChildren(el('p', { class: 'dim' }, [t('usageLoading')]));
		try {
			const report = await sameOriginJson<UsageReport>(`/api/usage?${query}`);
			key.replaceChildren(all, ...report.keys.map(item => el('option', { value: item.key }, [
				`${item.name || t('personalToken')} · ${item.key.slice(0, 8)}${item.active ? '' : ` (${t('usageRevoked')})`}`,
			])));
			key.value = selected;
			renderUsage(output, report);
		}
		catch {
			output.replaceChildren(el('p', { class: 'usage-warning' }, [t('usageError')]));
		}
		finally {
			key.disabled = period.disabled = refresh.disabled = false;
		}
	}
	key.addEventListener('change', update);
	period.addEventListener('change', update);
	refresh.addEventListener('click', update);
	void update();
	return section;
}
