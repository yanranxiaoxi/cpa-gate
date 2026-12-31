export interface UsageRow {
	label: string;
	name: string;
	currency: string;
	cost_nano: number;
	requests: number;
	failed: number;
	unpriced: number;
	input: number;
	output: number;
	read: number;
	write: number;
	reasoning: number;
	total: number;
}

export interface UsageReport {
	keys: { key: string; name: string; active: boolean }[];
	totals: UsageRow[];
	models: UsageRow[];
	trend: UsageRow[];
	limited: boolean;
}
